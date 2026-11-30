"""Tune J1's Jev wording on B-mask / B-open, never on shelf items.

B-mask here is the live reference read the way the band sees it: a
reference edition with its ISBN hidden is typed in as a listing (in full, or
sparse -- title and author only, as a quick merchant types it), and the live
SuggestIdentityCandidates (read-only when no listing id is sent) proposes
works. Path B never auto-links, so every proposal is a band proposal.
B-open is the same case with the true work removed from the candidates.

    python tune.py build --n 300         # cases -> $DATA_DIR/out/band_trial/tune_cases.jsonl
    python tune.py ask v0 v1 --split tune   # one Jev request per case, all variants side by side
    python tune.py prune                 # drop cases whose proposals hold an OL twin
    python tune.py report --split holdout --wrong

Each request carries every variant's questions over the same state, so the
variants are compared on identical input. Cases split by a hash of the
edition id: 'tune' to read and revise wording on, 'holdout' to check the
choice on cases never looked at while tuning.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import questions as Q  # noqa: E402
import trial  # noqa: E402


def out_dir() -> Path:
    d = Path(os.environ.get("DATA_DIR", ".")) / "out" / "band_trial"
    d.mkdir(parents=True, exist_ok=True)
    return d


def split_of(edition_id) -> str:
    h = int(hashlib.sha256(f"j1-tune:{edition_id}".encode()).hexdigest(), 16)
    return "tune" if h % 2 == 0 else "holdout"


def _norm(s) -> str:
    return " ".join(str(s or "").lower().split())


def _title(tk) -> str:
    """Title key without a leading article ("the arabian nights")."""
    words = _norm(tk).split()
    return " ".join(words[1:] if words[:1] in (["the"], ["a"], ["an"]) else words)


def _author(s) -> tuple:
    """Author name as a set of words, so "Liu, Xiang" == "Xiang Liu"."""
    return tuple(sorted(_norm(str(s or "").replace(",", " ")).split()))


def is_twin(tk, author, true_tk, true_author) -> bool:
    """OL keeps duplicate works for one book; such a twin is no fair "other"."""
    return _title(tk) == _title(true_tk) and _author(author) == _author(true_author)


# ------------------------------------------------------------------ build

def sample_editions(conn, n: int) -> list:
    """Editions with an author, a third Chinese (the ISBN-less profile leans
    older and less English than the reference), deterministic order."""
    sql = """
        select e.id, e.work_ref_id, e.title, wk.author_display, e.publisher,
               e.publish_year, e.page_count, e.language, w.title_key
          from public.ref_editions e
          join public.ref_works w on w.id = e.work_ref_id
          join public.works wk on wk.work_ref_id = e.work_ref_id
         where wk.author_display is not null and e.title is not null
           and {lang}
         order by md5('j1-tune' || e.id::text) limit %s"""
    zh = n // 3
    rows = conn.execute(sql.format(lang="e.language = 'chi'"), (zh,)).fetchall()
    rows += conn.execute(sql.format(lang="coalesce(e.language, '') <> 'chi'"),
                         (n - len(rows),)).fetchall()
    return rows


def listing_for(row, sparse: bool) -> dict:
    _, _, title, author, pub, year, pages, lang, _ = row
    book = {"title": title, "author": author}
    if not sparse:
        book.update({k: v for k, v in (("publisher", pub), ("publicationYear", year),
                                        ("pageCount", pages), ("language", lang)) if v})
    return book


def suggest(worker, book: dict, pace: float = 1.1) -> list:
    """The live band proposals, paced under the Worker's 60/min limit."""
    for attempt in range(5):
        time.sleep(pace)
        try:
            return worker.proposed_works(book)
        except urllib.error.HTTPError as err:
            if err.code not in (429, 503) or attempt == 4:
                raise
            time.sleep(int(err.headers.get("Retry-After") or 60))
    return []


def build(n: int) -> Path:
    import psycopg  # noqa: PLC0415
    worker = trial.Worker(os.environ.get("WORKER_URL", trial.DEFAULT_WORKER),
                          os.environ.get("BAND_TRIAL_MERCHANT", "merchant1:password1"),
                          os.environ.get("BAND_TRIAL_CUSTOMER", "customer:password"))
    path = out_dir() / "tune_cases.jsonl"
    done = set()
    if path.exists():  # resumable: cases already built stay as they are
        done = {json.loads(line)["edition_id"] for line in path.open()}
    kept = dup = miss = 0
    with psycopg.connect(os.environ["DATABASE_URL"],
                         options="-c default_transaction_read_only=on") as conn, \
            path.open("a", encoding="utf-8") as fh:
        for i, row in enumerate(sample_editions(conn, n)):
            ed_id, work_id, *_rest, title_key = row
            if ed_id in done:
                continue
            sparse = i % 2 == 1
            book = listing_for(row, sparse)
            try:
                works = suggest(worker, book)
            except urllib.error.HTTPError as err:
                print(f"edition {ed_id}: HTTP {err.code}, skipped", flush=True)
                continue
            true = str(work_id)
            # OL keeps duplicate works for one book: a candidate with the true
            # work's title key and author is no fair "different book".
            twins = set()
            if works:
                ids = [int(w) for w, _ in works if w != true]
                for wid, tk in conn.execute(
                        "select id, title_key from public.ref_works where id = any(%s)",
                        (ids,)).fetchall():
                    author = dict(works)[str(wid)]["author"]
                    if is_twin(tk, author, title_key, book["author"]):
                        twins.add(str(wid))
            base = {"edition_id": ed_id, "split": split_of(ed_id),
                    "shape": "sparse" if sparse else "full", "listing": book}
            ids = [w for w, _ in works]
            if twins:
                dup += 1
                continue
            if true in ids:  # B-mask: the right book is among the proposals
                fh.write(json.dumps({**base, "suite": "mask", "label": f"w{true}",
                                     "works": works},
                                    ensure_ascii=False) + "\n")
                kept += 1
                rest = [(w, d) for w, d in works if w != true]
            else:
                miss += 1  # recall miss: the band would hold only wrong books
                rest = works
            if rest:  # B-open: the right book is not on offer
                fh.write(json.dumps({**base, "suite": "open", "label": "none",
                                     "works": rest},
                                    ensure_ascii=False) + "\n")
    print(f"mask cases {kept}, recall misses {miss}, skipped for OL twins {dup} -> {path}")
    return path


def prune() -> int:
    """Drop editions whose proposals hold an OL twin under the current rule.

    Applies a tightened is_twin to cases built under an older rule, the same
    way build skips them; answers to dropped cases stop counting in report.
    """
    import psycopg  # noqa: PLC0415
    path = out_dir() / "tune_cases.jsonl"
    cases = [json.loads(line) for line in path.open()]
    with psycopg.connect(os.environ["DATABASE_URL"],
                         options="-c default_transaction_read_only=on") as conn:
        drop = set()
        for c in cases:
            true_id, true_tk = conn.execute(
                "select w.id, w.title_key from public.ref_editions e join"
                " public.ref_works w on w.id = e.work_ref_id where e.id = %s",
                (c["edition_id"],)).fetchone()
            others = {w: d for w, d in c["works"] if w != str(true_id)}
            for wid, tk in conn.execute(
                    "select id, title_key from public.ref_works where id = any(%s)",
                    ([int(w) for w in others],)).fetchall():
                if is_twin(tk, others[str(wid)]["author"], true_tk, c["listing"]["author"]):
                    drop.add(c["edition_id"])
    kept = [c for c in cases if c["edition_id"] not in drop]
    path.write_text("".join(json.dumps(c, ensure_ascii=False) + "\n" for c in kept),
                    encoding="utf-8")
    print(f"dropped {len(drop)} editions ({len(cases) - len(kept)} cases): {sorted(drop)}")
    return len(drop)


# ------------------------------------------------------------------- ask

def request_for(case: dict, candidates: dict, variants: list) -> dict:
    qs = {}
    for v in variants:
        same, any_match = Q.VARIANTS[v]
        for key in candidates:
            qs[f"{v}__{key}"] = same(key)
        qs[f"{v}__any_match"] = any_match
    return {"model": Q.MODEL,
            "state": {"listing": case["listing"], "candidates": candidates},
            "questions": qs}


def masked(case: dict) -> list:
    """The case's works with the listing's own reference edition hidden.

    The listing was typed from that edition; a real merchant listing has no
    such twin in the reference, so leaving it in hands Jev the answer.
    """
    own = str(case["edition_id"])
    return [(w, {**d, "editions": [e for e in d["editions"] if e != own]})
            for w, d in case["works"]]


def ask(variants: list, split: str, limit: int | None, order: str) -> Path:
    import psycopg  # noqa: PLC0415
    conn = psycopg.connect(os.environ["DATABASE_URL"],
                           options="-c default_transaction_read_only=on")
    cases = [json.loads(line) for line in (out_dir() / "tune_cases.jsonl").open()]
    cases = [c for c in cases if c["split"] == split][:limit]
    ledger = trial.Ledger(out_dir() / "spend.json")
    mirror, client = trial.langsmith_mirror("smart-bookstore-j1-tune")
    jev = trial.make_jev(os.environ["TYPESAFE_API_KEY"], mirror)
    path = out_dir() / f"tune_answers_{split}.jsonl"
    with path.open("a", encoding="utf-8") as fh:
        for case in cases:
            req = request_for(case, trial.enrich(conn, masked(case), order), variants)
            ledger.check()
            resp = jev(req)
            usd = resp.get("usage", {}).get("input_tokens", 0) * Q.USD_PER_INPUT_TOKEN
            ledger.add(usd)
            fh.write(json.dumps({"edition_id": case["edition_id"], "suite": case["suite"],
                                 "shape": case["shape"], "label": case["label"],
                                 "variants": [f"{v}@{order}" for v in variants], "usd": usd,
                                 "answers": {k: a["noul"] for k, a in resp["answers"].items()}},
                                ensure_ascii=False) + "\n")
    if client:
        client.flush()
    print(f"{len(cases)} requests, ${ledger.spent:.5f} spent in all -> {path}")
    return path


# ---------------------------------------------------------------- report

def decisions(rec: dict, variant: str) -> dict:
    pre = f"{variant.split('@')[0]}__"
    nouls = {k[len(pre):]: p for k, p in rec["answers"].items()
             if k.startswith(pre) and not k.endswith("__any_match")}
    return trial.decide(nouls, rec["answers"][pre + "any_match"])


def report(split: str, show_wrong: bool) -> dict:
    sys.path.insert(0, str(HERE.parent / "catalogue"))
    from enzh_eval import wilson  # noqa: PLC0415
    recs = [json.loads(line) for line in (out_dir() / f"tune_answers_{split}.jsonl").open()]
    live = {(c["edition_id"], c["suite"]) for c in map(json.loads, (
        out_dir() / "tune_cases.jsonl").open())}
    recs = [r for r in recs if (r["edition_id"], r["suite"]) in live]
    latest = {}
    for r in recs:  # the newest answer per (case, variant) counts
        for v in r["variants"]:
            latest[(r["edition_id"], r["suite"], v)] = r
    by_variant: dict = {}
    for (ed, suite, v), r in sorted(latest.items(), key=lambda kv: str(kv[0])):
        d = decisions(r, v)
        right = (d["pick"] or "none") == r["label"]
        s = by_variant.setdefault(v, {})
        for bucket in ("all", suite, f"{suite}/{r['shape']}"):
            b = s.setdefault(bucket, {"n": 0, "settled": 0, "right": 0, "wrong": 0})
            b["n"] += 1
            if d["verdict"] != "unsettled":
                b["settled"] += 1
                b["right" if right else "wrong"] += 1
        if show_wrong and d["verdict"] != "unsettled" and not right:
            print(f"WRONG {v} {suite}/{r['shape']} ed={ed} label={r['label']} "
                  f"{d['verdict']} pick={d['pick']} "
                  + json.dumps({k: round(p, 2) for k, p in r["answers"].items()
                                if k.startswith(v.split("@")[0] + "__")}))
    for v, s in by_variant.items():
        print(f"\n{v}  ({split})")
        for bucket, b in sorted(s.items()):
            lo, hi = wilson(b["right"], b["settled"]) if b["settled"] else (None, None)
            print(f"  {bucket:14} n={b['n']:4} settled={b['settled']:4} "
                  f"({b['settled'] / b['n']:.0%})  right={b['right']:4} wrong={b['wrong']:3}"
                  + (f"  precision {b['right'] / b['settled']:.3f} [{lo:.3f}, {hi:.3f}]"
                     if b["settled"] else ""))
    return by_variant


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--n", type=int, default=300)
    a = sub.add_parser("ask")
    a.add_argument("variants", nargs="+", choices=sorted(Q.VARIANTS))
    a.add_argument("--split", choices=("tune", "holdout"), default="tune")
    a.add_argument("--limit", type=int)
    a.add_argument("--order", choices=("ranked", "oldest"), default="ranked")
    sub.add_parser("prune")
    r = sub.add_parser("report")
    r.add_argument("--split", choices=("tune", "holdout"), default="tune")
    r.add_argument("--wrong", action="store_true", help="print each settled-and-wrong case")
    args = ap.parse_args(argv)
    if args.cmd == "build":
        build(args.n)
    elif args.cmd == "prune":
        prune()
    elif args.cmd == "ask":
        ask(args.variants, args.split, args.limit, args.order)
    else:
        report(args.split, args.wrong)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
