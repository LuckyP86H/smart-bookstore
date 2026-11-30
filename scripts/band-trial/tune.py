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
import contextlib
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


def split_of(key, salt: str = "j1-tune") -> str:
    """'tune' or 'holdout' by hash. Set 1 hashed the edition id; later sets
    hash the work id, so no book has editions on both sides."""
    h = int(hashlib.sha256(f"{salt}:{key}".encode()).hexdigest(), 16)
    return "tune" if h % 2 == 0 else "holdout"


def cases_path(case_set: str) -> Path:
    return out_dir() / ("tune_cases.jsonl" if case_set == "tune" else f"{case_set}_cases.jsonl")


def answers_path(case_set: str, split: str) -> Path:
    stem = "tune_answers" if case_set == "tune" else f"{case_set}_answers"
    return out_dir() / f"{stem}_{split}.jsonl"


def used_works() -> set:
    """Works any case set already holds; a new set draws only fresh works."""
    seen = set()
    for f in out_dir().glob("*cases.jsonl"):
        for line in f.open():
            c = json.loads(line)
            seen.add(int(c["work_id"]) if "work_id" in c else None)
            seen.update(int(w) for w, _ in c["works"])
            if c["suite"] == "mask":
                seen.add(int(c["label"][1:]))
    seen.discard(None)
    return seen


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

def sample_editions(conn, n: int, salt: str = "j1-tune", exclude=()) -> list:
    """Editions with an author, a third Chinese (the ISBN-less profile leans
    older and less English than the reference), deterministic order.

    One edition per work, and none from the works in ``exclude``, so a new
    case set shares no book with an earlier one."""
    sql = """
        select * from (
          select distinct on (e.work_ref_id)
                 e.id, e.work_ref_id, e.title, wk.author_display, e.publisher,
                 e.publish_year, e.page_count, e.language, w.title_key
            from public.ref_editions e
            join public.ref_works w on w.id = e.work_ref_id
            join public.works wk on wk.work_ref_id = e.work_ref_id
           where wk.author_display is not null and e.title is not null
             and e.work_ref_id <> all(%(ex)s) and {lang}
           order by e.work_ref_id, md5(%(salt)s || e.id::text)) one
         order by md5(%(salt)s || one.work_ref_id::text) limit %(n)s"""
    ex = sorted(exclude)
    rows = conn.execute(sql.format(lang="e.language = 'chi'"),
                        {"ex": ex, "salt": salt, "n": n // 3}).fetchall()
    rows += conn.execute(sql.format(lang="coalesce(e.language, '') <> 'chi'"),
                         {"ex": ex, "salt": salt, "n": n - len(rows)}).fetchall()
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


def build(n: int, case_set: str = "tune") -> Path:
    import psycopg  # noqa: PLC0415
    worker = trial.Worker(os.environ.get("WORKER_URL", trial.DEFAULT_WORKER),
                          os.environ.get("BAND_TRIAL_MERCHANT", "merchant1:password1"),
                          os.environ.get("BAND_TRIAL_CUSTOMER", "customer:password"))
    path = cases_path(case_set)
    done = set()
    if path.exists():  # resumable: cases already built stay as they are
        done = {json.loads(line)["edition_id"] for line in path.open()}
    salt = f"j1-{case_set}"
    exclude = set() if case_set == "tune" else used_works() - {
        int(json.loads(line)["work_id"]) for line in (path.open() if path.exists() else [])}
    kept = dup = miss = 0
    with psycopg.connect(os.environ["DATABASE_URL"],
                         options="-c default_transaction_read_only=on") as conn, \
            path.open("a", encoding="utf-8") as fh:
        rows = (sample_editions(conn, n) if case_set == "tune"
                else sample_editions(conn, n, salt, exclude))
        for i, row in enumerate(rows):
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
            split = split_of(ed_id) if case_set == "tune" else split_of(work_id, salt)
            base = {"edition_id": ed_id, "work_id": work_id, "split": split,
                    "shape": "sparse" if sparse else "full", "listing": book}
            ids = [w for w, _ in works]
            if twins:
                dup += 1
                continue
            lines = []  # an edition's cases go out in one write, so resume is safe
            if true in ids:  # B-mask: the right book is among the proposals
                lines.append({**base, "suite": "mask", "label": f"w{true}", "works": works})
                kept += 1
                rest = [(w, d) for w, d in works if w != true]
            else:
                miss += 1  # recall miss: the band would hold only wrong books
                rest = works
            if rest:  # B-open: the right book is not on offer
                lines.append({**base, "suite": "open", "label": "none", "works": rest})
            fh.write("".join(json.dumps(c, ensure_ascii=False) + "\n" for c in lines))
            fh.flush()
    print(f"mask cases {kept}, recall misses {miss}, skipped for OL twins {dup} -> {path}")
    return path


def prune(case_set: str = "tune") -> int:
    """Drop editions whose proposals hold an OL twin under the current rule.

    Applies a tightened is_twin to cases built under an older rule, the same
    way build skips them; answers to dropped cases stop counting in report.
    """
    import psycopg  # noqa: PLC0415
    path = cases_path(case_set)
    cases = [json.loads(line) for line in path.open()]
    with psycopg.connect(os.environ["DATABASE_URL"],
                         options="-c default_transaction_read_only=on") as conn:
        drop = set()
        for c in cases:
            true_id, true_tk = conn.execute(
                "select w.id, w.title_key from public.ref_editions e join"
                " public.ref_works w on w.id = e.work_ref_id where e.id = %s",
                (c["edition_id"],)).fetchone()
            c["work_id"] = true_id  # set 1 predates the field
            others = {w: d for w, d in c["works"] if w != str(true_id)}
            for wid, tk in conn.execute(
                    "select id, title_key from public.ref_works where id = any(%s)",
                    ([int(w) for w in others],)).fetchall():
                if is_twin(tk, others[str(wid)]["author"], true_tk, c["listing"]["author"]):
                    drop.add(c["edition_id"])
    kept = [c for c in cases if c["edition_id"] not in drop]
    tmp = path.with_suffix(".tmp")
    tmp.write_text("".join(json.dumps(c, ensure_ascii=False) + "\n" for c in kept),
                   encoding="utf-8")
    os.replace(tmp, path)  # all or nothing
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


def ask(variants: list, split: str, limit: int | None, order: str,
        case_set: str = "tune") -> Path:
    import psycopg  # noqa: PLC0415
    conn = psycopg.connect(os.environ["DATABASE_URL"],
                           options="-c default_transaction_read_only=on")
    cases = [json.loads(line) for line in cases_path(case_set).open()]
    cases = [c for c in cases if split == "all" or c["split"] == split][:limit]
    ledger = trial.Ledger(out_dir() / "spend.json")
    mirror, client = trial.langsmith_mirror("smart-bookstore-j1-tune")
    jev = trial.make_jev(os.environ["TYPESAFE_API_KEY"], mirror)
    stamp = {"questions_hash": trial.questions_hash(), "state_recipe": trial.state_recipe(order)}
    with contextlib.ExitStack() as stack:
        files = {}
        for case in cases:
            req = request_for(case, trial.enrich(conn, masked(case), order), variants)
            ledger.check()
            resp = jev(req)
            usd = resp.get("usage", {}).get("input_tokens", 0) * Q.USD_PER_INPUT_TOKEN
            ledger.add(usd)
            if case["split"] not in files:
                files[case["split"]] = stack.enter_context(
                    answers_path(case_set, case["split"]).open("a", encoding="utf-8"))
            files[case["split"]].write(json.dumps(
                {"edition_id": case["edition_id"], "suite": case["suite"],
                 "shape": case["shape"], "label": case["label"],
                 "variants": [f"{v}@{order}" for v in variants], "usd": usd, **stamp,
                 "answers": {k: a["noul"] for k, a in resp["answers"].items()}},
                ensure_ascii=False) + "\n")
    if client:
        client.flush()
    print(f"{len(cases)} requests, ${ledger.spent:.5f} spent in all")
    return cases_path(case_set)


# ---------------------------------------------------------------- report

def decisions(rec: dict, variant: str) -> dict:
    pre = f"{variant.split('@')[0]}__"
    nouls = {k[len(pre):]: p for k, p in rec["answers"].items()
             if k.startswith(pre) and not k.endswith("__any_match")}
    return trial.decide(nouls, rec["answers"][pre + "any_match"])


def label_noise() -> dict:
    """Cases adjudicated by reading: (set, edition, suite) -> the twin Jev picked.

    Kept in ``label_noise.json`` beside this script, each with its reason, so the
    adjudicated count can be rebuilt; report prints it next to the raw one."""
    f = HERE / "label_noise.json"
    rows = json.loads(f.read_text()) if f.exists() else []
    return {(r["set"], r["edition_id"], r["suite"]): r["pick"] for r in rows}


def report(split: str, show: str | None, case_set: str = "tune",
           work_disjoint: bool = False) -> dict:
    sys.path.insert(0, str(HERE.parent / "catalogue"))
    from enzh_eval import wilson  # noqa: PLC0415
    cases = {(c["edition_id"], c["suite"]): c
             for c in map(json.loads, cases_path(case_set).open())}
    if work_disjoint:  # drop cases whose book also has a case on the other side
        side = {}
        for c in cases.values():
            side.setdefault(c["work_id"], set()).add(c["split"])
        cases = {k: c for k, c in cases.items() if len(side[c["work_id"]]) == 1}
    splits = ("tune", "holdout") if split == "all" else (split,)
    recs = [json.loads(line) for sp in splits if answers_path(case_set, sp).exists()
            for line in answers_path(case_set, sp).open()]
    recs = [r for r in recs if (r["edition_id"], r["suite"]) in cases]
    noise = label_noise()
    latest = {}
    for r in recs:  # the newest answer per (case, variant) counts
        for v in r["variants"]:
            latest[(r["edition_id"], r["suite"], v)] = r
    by_variant: dict = {}
    for (ed, suite, v), r in sorted(latest.items(), key=lambda kv: str(kv[0])):
        d = decisions(r, v)
        right = (d["pick"] or "none") == r["label"]
        settled = d["verdict"] != "unsettled"
        key = (case_set, ed, suite)
        is_noise = settled and not right and key in noise and noise[key] == d["pick"]
        s = by_variant.setdefault(v, {})
        for bucket in ("all", suite, f"{suite}/{r['shape']}"):
            b = s.setdefault(bucket, {"n": 0, "settled": 0, "right": 0, "wrong": 0,
                                      "noise": 0})
            b["n"] += 1
            if settled:
                b["settled"] += 1
                b["right" if right else "wrong"] += 1
                b["noise"] += is_noise
        tag = ("WRONG" if settled and not right and not is_noise else
               "NOISE" if is_noise else "UNSETTLED" if not settled else None)
        if tag and (show == "all" or (show == "wrong" and tag != "UNSETTLED")):
            print(f"{tag} {v} {suite}/{r['shape']} ed={ed} label={r['label']} "
                  f"{d['verdict']} pick={d['pick']} "
                  + json.dumps({k: round(p, 2) for k, p in r["answers"].items()
                                if k.startswith(v.split("@")[0] + "__")}))
    for v, s in by_variant.items():
        print(f"\n{v}  ({case_set}/{split}{', work-disjoint' if work_disjoint else ''})")
        for bucket, b in sorted(s.items()):
            real = b["wrong"] - b["noise"]
            judged = b["right"] + real
            lo, hi = wilson(b["right"], judged) if judged else (0.0, 0.0)
            print(f"  {bucket:14} n={b['n']:4} settled={b['settled']:4} "
                  f"({b['settled'] / b['n']:.0%})  right={b['right']:4} "
                  f"wrong raw={b['wrong']:3} adjudicated={real:3}"
                  + (f"  precision {b['right'] / judged:.3f} [{lo:.3f}, {hi:.3f}]"
                     if judged else ""))
    return by_variant


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--set", dest="case_set", default="tune",
                    help="case set: 'tune' is set 1; a new name draws fresh works")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--n", type=int, default=300)
    a = sub.add_parser("ask")
    a.add_argument("variants", nargs="+", choices=sorted(Q.VARIANTS))
    a.add_argument("--split", choices=("tune", "holdout", "all"), default="tune")
    a.add_argument("--limit", type=int)
    a.add_argument("--order", choices=trial.ORDERS, default="ranked")
    sub.add_parser("prune")
    r = sub.add_parser("report")
    r.add_argument("--split", choices=("tune", "holdout", "all"), default="tune")
    r.add_argument("--show", choices=("wrong", "all"),
                   help="print each wrong case, or wrong and unsettled")
    r.add_argument("--work-disjoint", action="store_true",
                   help="leave out books with cases on both sides of the split")
    args = ap.parse_args(argv)
    if args.cmd == "build":
        build(args.n, args.case_set)
    elif args.cmd == "prune":
        prune(args.case_set)
    elif args.cmd == "ask":
        ask(args.variants, args.split, args.limit, args.order, args.case_set)
    else:
        report(args.split, args.show, args.case_set, args.work_disjoint)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
