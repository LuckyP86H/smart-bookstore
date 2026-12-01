"""WP-J1: let Jev rank the live review band, offline, and score it against
the owner's own band decisions (plan §16.3 J1, §16.4 item 14).

Read-only against live: the band, the listings and their Path B candidates
come from the Worker's API; edition and work details and the owner's
decisions come from Postgres in a read-only session. Nothing is linked or
written to the database. Jev only judges; ``decide`` holds the logic.

Per band listing, one Jev request: one Noul per proposed candidate work
plus one "any of them?" Noul. Rejected (vetoed or below-threshold)
candidates are never sent, so Jev cannot break a veto.

Every request, answer, verdict and cost goes to the run log
(``$OUT/band_trial/runs.jsonl``, the record). With ``LANGSMITH_API_KEY``
set, each Jev call is mirrored to LangSmith as a disposable copy.
A spend ledger enforces the owner's cap ($5, 2026-11-29) across runs.

Env: DATABASE_URL, TYPESAFE_API_KEY (both required unless --dry-run),
LANGSMITH_API_KEY (optional), WORKER_URL, BAND_TRIAL_MERCHANT and
BAND_TRIAL_CUSTOMER (user:password; default to the seeded demo accounts).
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import questions as Q  # noqa: E402

API = "https://api.typesafe.ai/v1/systemone"
DEFAULT_WORKER = "https://smart-bookstore.paulxu155.workers.dev"
CAP_USD = 5.00
MAX_WORKS = 5          # candidate works per listing sent to Jev
EDITIONS_PER_WORK = 3  # edition samples shown per candidate work


# ---------------------------------------------------------------- the logic

def decide(nouls: dict, any_match: float) -> dict:
    """The truth table. ``nouls`` maps work id -> P(listing is that work).

    settled_same: one work is a clear yes and every other is a clear no.
    settled_none: Jev says no candidate fits and none is above NO.
    unsettled:    anything else; the owner reads the band as usual.
    Nothing here ever links: a verdict is a number for decision 6.
    """
    ranked = sorted(nouls.items(), key=lambda kv: kv[1], reverse=True)
    top_id, top_p = ranked[0] if ranked else (None, 0.0)
    rest_clear = all(p <= Q.NO for _, p in ranked[1:])
    if top_p >= Q.YES and any_match >= Q.YES and rest_clear:
        verdict, pick = "settled_same", top_id
    elif any_match <= Q.NO and top_p <= Q.NO:
        verdict, pick = "settled_none", None
    else:
        verdict, pick = "unsettled", None
    return {"verdict": verdict, "pick": pick,
            "ranking": [w for w, _ in ranked], "top": top_id}


def _agreement(records: list, key: str, wilson) -> dict:
    labelled = [r for r in records if r.get(key) is not None]
    n = len(labelled)
    # Top-1 is a ranking metric over labels that name a work; a "none"
    # label has no work to rank first and is covered by the settled rows.
    work_labelled = [r for r in labelled if r[key] != "none"]
    top1 = sum(1 for r in work_labelled if r["decision"]["top"] == r[key])
    settled = [r for r in labelled if r["decision"]["verdict"] != "unsettled"]
    # settled_none picks None; a rejection label is "none"
    settled_ok = sum(1 for r in settled
                     if (r["decision"]["pick"] or "none") == r[key])
    return {"labelled": n,
            "top1_agrees": [top1, len(work_labelled),
                            wilson(top1, len(work_labelled))],
            "settled": [len(settled), n, wilson(len(settled), n)],
            "settled_and_right": [settled_ok, len(settled),
                                  wilson(settled_ok, len(settled))]}


def pick_rank(record: dict, key: str = "label"):
    """Where the labelled work sits in Jev's order (1 = Jev's top), or
    'not_sent' when it was not among the works Jev was asked about."""
    label = record.get(key)
    ranking = record["decision"].get("ranking") or []
    if label not in ranking:
        return "not_sent"
    return ranking.index(label) + 1


def score(records: list) -> dict:
    """Agreement with the owner's decisions (the labels) and, where S1's
    capture is joined, with the hand-verified truth (pre-registration §3)."""
    sys.path.insert(0, str(HERE.parent / "catalogue"))
    from enzh_eval import wilson  # noqa: PLC0415  (the one interval helper)

    ranks: dict = {}
    for r in records:
        if r.get("label") not in (None, "none"):
            k = str(pick_rank(r))
            ranks[k] = ranks.get(k, 0) + 1
    both = [r for r in records if r.get("label") is not None and r.get("truth") is not None]
    owner_right = sum(1 for r in both if r["label"] == r["truth"])
    label_agreement = _agreement(records, "label", wilson)
    veto_violations = sum(1 for r in records
                          if set(r["request"]["questions"]) & set(r.get("blocked_works", [])))
    veto_unknown = sum(1 for r in records if "blocked_works" not in r)
    labelled_n = label_agreement["labelled"]
    settled_n = label_agreement["settled"][0]
    settled_share = settled_n / labelled_n if labelled_n else None
    settled_right_lower = label_agreement["settled_and_right"][2][0]
    supported = None
    if labelled_n >= 40:
        supported = bool(settled_right_lower is not None
                         and settled_right_lower >= 0.90
                         and settled_share is not None and settled_share >= 0.50
                         and veto_violations == 0 and veto_unknown == 0)
    return {
        "listings": len(records),
        **label_agreement,
        "unlabelled": len(records) - labelled_n,
        "vs_truth": _agreement([r for r in records if r.get("label") is not None],
                               "truth", wilson),
        # A4: a pick that is a rule-based twin of the truth counts as right.
        # Reported beside the raw numbers; the decision-6 verdict stays raw.
        "vs_truth_twin_adjusted": _agreement(
            [{**r, "truth": r["decision"]["top"]
              if r["decision"]["top"] in r.get("truth_twins", []) else r.get("truth")}
             for r in records if r.get("label") is not None], "truth", wilson),
        "owner_agrees_with_truth": [owner_right, len(both), wilson(owner_right, len(both))],
        "owner_pick_rank": ranks,
        "veto_violations": veto_violations,
        "veto_unknown": veto_unknown,
        "decision6": {"minimum_labelled": 40, "labelled": labelled_n,
                      "settled_share": settled_share,
                      "settled_and_right_lower": settled_right_lower,
                      "veto_violations": veto_violations,
                      "veto_unknown": veto_unknown,
                      "supported": supported},
        "usd": round(sum(r["usd"] for r in records), 6),
    }


# ---------------------------------------------------------------- the data

def _post(url: str, body: dict, auth: str | None = None,
          bearer: str | None = None) -> dict:
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json",
                                          # Cloudflare 403s urllib's default UA
                                          "User-Agent": "band-trial/1"})
    if auth:
        req.add_header("Authorization",
                       "Basic " + base64.b64encode(auth.encode()).decode())
    if bearer:
        req.add_header("Authorization", f"Bearer {bearer}")
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


class Worker:
    def __init__(self, base: str, merchant: str, customer: str):
        self.base, self.merchant, self.customer = base, merchant, customer
        self.last_blocked: list = []  # vetoed or rejected works, last Suggest

    def rpc(self, svc: str, method: str, body: dict, auth: str) -> dict:
        return _post(f"{self.base}/bookstore.v1.{svc}/{method}", body, auth)

    def band_listing_ids(self, limit: int) -> list:
        band = self.rpc("MerchantService", "ListReviewBand",
                        {"limit": limit}, self.merchant)
        seen = []
        for p in band.get("proposals", []):
            if p["listingId"] not in seen:
                seen.append(p["listingId"])
        return seen

    def listing(self, listing_id: str) -> dict:
        return self.rpc("CustomerService", "GetBookDetails",
                        {"bookId": int(listing_id)}, self.customer)["book"]

    def proposed_works(self, book: dict) -> list:
        fields = {k: book[k] for k in ("title", "author", "publisher",
                                       "publicationYear", "pageCount",
                                       "language") if book.get(k)}
        cands = self.rpc("MerchantService", "SuggestIdentityCandidates",
                         fields, self.merchant).get("candidates", [])
        works: dict = {}
        proposed_ids = {c["workId"] for c in cands
                        if c.get("outcome") == "proposed" and not c.get("workVeto")}
        self.last_blocked = sorted(f"w{wid}" for wid in
                                   {c["workId"] for c in cands} - proposed_ids)
        for c in cands:
            if c.get("outcome") != "proposed" or c.get("workVeto"):
                continue  # veto-bound: Jev never sees a rejected candidate
            w = works.setdefault(c["workId"], {"author": c.get("authorDisplay"),
                                               "score": c["score"],
                                               "editions": []})
            w["editions"].append(c["editionId"])
        return sorted(works.items(), key=lambda kv: -kv[1]["score"])[:MAX_WORKS]


ORDERS = ("ranked", "oldest")


def state_recipe(order: str = "ranked") -> dict:
    """How the candidate state was built; logged beside questions_hash, since
    a run is comparable only with runs that built the state the same way."""
    return {"order": order, "max_works": MAX_WORKS,
            "editions_per_work": EDITIONS_PER_WORK}


def enrich(conn, works: list, order: str = "ranked") -> dict:
    """Candidate state from the reference tables (read-only).

    ``order="ranked"`` shows each work's editions in Path B's own order
    (closest to the listing first); ``"oldest"`` is the first recipe, which
    could hide the very edition that matched.
    """
    if order not in ORDERS:
        raise ValueError(f"order must be one of {ORDERS}, not {order!r}")
    out = {}
    for work_id, w in works:
        row = conn.execute(
            "select title, first_publish_year, subjects from public.ref_works"
            " where id = %s", (int(work_id),)).fetchone()
        ids = [int(e) for e in w["editions"]]
        eds = conn.execute(
            "select id, title, publisher, publish_year, language from"
            " public.ref_editions where id = any(%s)", (ids,)).fetchall()
        if order == "ranked":
            pos = {e: i for i, e in enumerate(ids)}
            eds.sort(key=lambda e: pos[e[0]])
        else:
            eds.sort(key=lambda e: (e[3] is None, e[3] or 0))
        out[f"w{work_id}"] = {
            "title": row[0], "author": w["author"],
            "first_published": row[1], "subjects": (row[2] or [])[:5],
            "editions": [{"title": t, "publisher": p, "year": y,
                          "language": lang}
                         for _, t, p, y, lang in eds[:EDITIONS_PER_WORK]],
        }
    return out


def owner_labels(conn) -> dict:
    """listing id -> the work the owner says it is, or 'none'.

    Latest assertion wins per (listing, work), as decision 40 reads them: a
    later rejection undoes an earlier 'same'. The label is the most recent
    work still standing as 'same'; with none standing, it is 'none'.
    """
    rows = conn.execute("""
        select a.left_id, a.relation,
               case a.right_kind when 'ref_work' then a.right_id
                    else e.work_ref_id end as work_id
          from public.assertions a
          left join public.ref_editions e
                 on a.right_kind = 'ref_edition' and e.id = a.right_id
         where a.left_kind = 'listing'
           and a.right_kind in ('ref_work', 'ref_edition')
         order by a.created_at, a.id""").fetchall()
    latest: dict = {}  # listing -> {work: relation}, in assertion order
    for listing_id, relation, work_id in rows:
        works = latest.setdefault(str(listing_id), {})
        works.pop(work_id, None)  # re-insert so order tracks the latest
        works[work_id] = relation
    labels: dict = {}
    for key, works in latest.items():
        same = [w for w, rel in works.items() if rel == "same"]
        labels[key] = f"w{same[-1]}" if same else "none"
    return labels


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


def truth_twins(conn, truth: str | None, works: list) -> list:
    """Candidate works that are Open Library twins of the truth work, by
    ``is_twin`` alone (pre-registration A4). Computed from the state before
    Jev answers, so the adjustment never depends on reading an answer."""
    if not truth or truth == "none":
        return []
    true_id = int(truth[1:])
    ids = [int(w) for w, _ in works if int(w) != true_id]
    if not ids:
        return []
    rows = dict(conn.execute(
        "select w.id, w.title_key from public.ref_works w"
        " where w.id = any(%s)", ([true_id] + ids,)).fetchall())
    true_author = conn.execute(
        "select author_display from public.works where work_ref_id = %s",
        (true_id,)).fetchone()
    if true_id not in rows or not true_author:
        return []
    authors = {int(w): d["author"] for w, d in works}
    return [f"w{i}" for i in ids if i in rows
            and is_twin(rows[i], authors[i], rows[true_id], true_author[0])]


def truth_labels(conn, books: dict, capture_csv: Path) -> tuple:
    """listing id -> S1's hand-verified truth as a label ('w<id>' or 'none').

    The capture CSV has no listing id, so a listing joins its row on title
    and first author, normalised with Path B's canonical keys (NFKC,
    traditional->simplified, punctuation folded). Unmatched and ambiguous
    listings get no truth and are returned for the owner to fix in the CSV.
    A malformed capture (a non-empty key that does not parse, a duplicate
    ``case_id``, extra fields, or a re-shoot that disagrees with its base
    row) raises ``ValueError`` before any Jev spend."""
    sys.path.insert(0, str(HERE.parent / "enzh"))
    sys.path.insert(0, str(HERE.parent / "catalogue"))
    from capture_to_cases import RESHOOT_RE, is_example_case_id, ol_key, read_capture, split_list  # noqa: PLC0415
    import facets  # noqa: PLC0415

    def key(title, authors, subtitle=None, listing=False) -> tuple:
        if listing:
            first = re.split(r"[;；、]", authors or "")[0]
        else:
            first = split_list(authors)[0] if split_list(authors) else ""
        author_key = " ".join(sorted(facets.author_name_key(first).split()))
        return (facets.canonical_title_key(title, subtitle), author_key)

    raw_rows, file_errors = read_capture(capture_csv)
    if file_errors:
        raise ValueError(f"capture CSV: {'; '.join(file_errors)}")
    rows: dict = {}
    seen: dict = {}
    base_rows: dict = {}
    reshoots = []
    bad_keys = []
    for line, row in raw_rows:
        if "__extra__" in row:
            raise ValueError(f"capture CSV line {line}: more fields than the header")
        cid = (row.get("case_id") or "").strip()
        if is_example_case_id(cid):
            continue  # template rows
        if cid in seen:
            raise ValueError(f"capture CSV: duplicate case_id {cid!r} "
                             f"(lines {seen[cid]} and {line})")
        seen[cid] = line
        raw = (row.get("true_work_key") or "").strip()
        if raw and ol_key(raw, "work") is None:
            bad_keys.append(cid)
        m = RESHOOT_RE.match(cid)
        if m:
            reshoots.append((cid, m.group("base"), row))
            continue  # a re-shoot repeats its base row
        base_rows[cid] = row
        rows.setdefault(key(row.get("title"), row.get("authors"), row.get("subtitle")),
                        []).append(row)
    if bad_keys:
        raise ValueError(f"capture CSV: unparseable true_work_key for case_id(s) "
                         f"{', '.join(bad_keys)}")
    for cid, base, row in reshoots:
        base_row = base_rows.get(base)
        if base_row is None:
            raise ValueError(f"capture CSV: re-shoot {cid!r} has no base row {base!r}")
        if (key(row.get("title"), row.get("authors"), row.get("subtitle"))
                != key(base_row.get("title"), base_row.get("authors"),
                       base_row.get("subtitle"))
                or (row.get("true_work_key") or "").strip()
                != (base_row.get("true_work_key") or "").strip()):
            raise ValueError(f"capture CSV: re-shoot {cid!r} disagrees with "
                             f"base row {base!r} on book truth")
    keys = {}
    for row in (r[0] for r in rows.values() if len(r) == 1):
        raw = (row.get("true_work_key") or "").strip()
        keys[key(row.get("title"), row.get("authors"), row.get("subtitle"))] = \
            ol_key(raw, "work") if raw else None
    ref: dict = {}
    ambiguous_ref = set()
    for source_key, work_id in conn.execute(
            "select source_key, id from public.ref_works"
            " where source = 'openlibrary' and source_key = any(%s)",
            ([k for k in keys.values() if k],)).fetchall():
        if source_key in ref and ref[source_key] != work_id:
            ambiguous_ref.add(source_key)
        ref[source_key] = work_id
    labels, unjoined = {}, []
    for lid, book in books.items():
        k = key(book.get("title"), book.get("author"), book.get("subtitle"),
                listing=True)
        if len(rows.get(k, [])) != 1 or keys.get(k) in ambiguous_ref:
            unjoined.append((lid, book.get("title"), len(rows.get(k, []))))
            continue
        wk = keys[k]
        # no true work, or one the reference lacks: no candidate can be right
        labels[str(lid)] = f"w{ref[wk]}" if wk in ref else "none"
    return labels, unjoined


def listing_state(book: dict) -> dict:
    keep = ("title", "author", "publisher", "publicationYear", "pageCount",
            "language")
    return {k: book[k] for k in keep if book.get(k)}


def build_request(book: dict, candidates: dict) -> dict:
    qs = {key: Q.same_work(key) for key in candidates}
    qs["any_match"] = Q.ANY_MATCH
    return {"model": Q.MODEL,
            "state": {"listing": listing_state(book), "candidates": candidates},
            "questions": qs}


# ---------------------------------------------------------------- the run

def questions_hash() -> str:
    return hashlib.sha256((HERE / "questions.py").read_bytes()).hexdigest()[:12]


def run_summary(log_path: Path, listing_ids: list, no_proposals: list) -> dict:
    """The scored run's numbers over exactly the supplied listing ids, with
    the counts that account for every id (pre-registration §3): supplied,
    scored, never asked because Path B proposed nothing, and missing (asked
    but no record, e.g. a failed call)."""
    supplied = [str(i) for i in listing_ids]
    records = [r for r in scored_records(log_path) if str(r["listing_id"]) in set(supplied)]
    scored = {str(r["listing_id"]) for r in records}
    empty = set(no_proposals)
    return {"listing_ids_supplied": len(supplied),
            "records_scored": len(records),
            "no_proposals": sorted(empty - scored),
            "missing": sorted(set(supplied) - scored - empty),
            **score(records)}


def scored_records(log_path: Path) -> list:
    """The scored run's records from a run log: first answer per listing,
    only records carrying the frozen wording hash, state recipe and model."""
    if not log_path.exists():
        return []
    qhash, recipe = questions_hash(), state_recipe()
    seen, out = set(), []
    for line in log_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        model = (r.get("request") or {}).get("model") or r.get("model")
        lid = str(r.get("listing_id"))
        if (r.get("questions_hash") != qhash or r.get("state_recipe") != recipe
                or model != Q.MODEL or lid in seen):
            continue
        seen.add(lid)
        out.append(r)
    return out


def connect_read_only(url: str):
    """A psycopg connection whose every transaction is BEGIN READ ONLY.

    Never rely on a startup option (`options="-c ..."` or PGOPTIONS) for this:
    the Supabase pooler drops them silently and the session stays writable
    (found 2026-12-01; plan §16.5). `read_only` is sent per transaction.
    """
    import psycopg  # noqa: PLC0415
    conn = psycopg.connect(url)
    conn.read_only = True
    return conn


class Ledger:
    def __init__(self, path: Path):
        self.path = path
        self.spent = json.loads(path.read_text())["usd"] if path.exists() else 0.0

    def check(self) -> None:
        if self.spent >= CAP_USD:
            raise SystemExit(f"spend cap reached: ${self.spent:.4f} of ${CAP_USD}")

    def add(self, usd: float) -> None:
        self.spent += usd
        self.path.write_text(json.dumps({"usd": round(self.spent, 6)}))


def make_jev(api_key: str, mirror=None):
    def ask(request: dict) -> dict:
        return _post(API, request, bearer=api_key)
    return mirror(ask) if mirror else ask


def langsmith_mirror(project: str):
    """Wrap the Jev call so each one is copied to LangSmith (optional)."""
    if not os.environ.get("LANGSMITH_API_KEY"):
        return None, None
    os.environ.setdefault("LANGSMITH_TRACING", "true")  # the SDK is off without it
    from langsmith import Client, traceable  # noqa: PLC0415
    client = Client()
    return (lambda fn: traceable(run_type="llm", name="jev_band_trial",
                                 client=client, project_name=project)(fn),
            client)


def run(listing_ids, worker, conn, ask, ledger, log_path: Path,
        labels: dict, truth: dict | None = None,
        no_proposals: list | None = None) -> list:
    records = []
    qhash = questions_hash()
    answered = {str(r.get("listing_id")) for r in scored_records(log_path)}
    for lid in listing_ids:
        if str(lid) in answered:
            continue  # first answer stands; a failed call leaves no record
        book = worker.listing(lid)
        works = worker.proposed_works(book)
        blocked = list(worker.last_blocked)
        if not works:
            if no_proposals is not None:
                no_proposals.append(str(lid))  # nothing to ask; no record
            continue
        request = build_request(book, enrich(conn, works))
        ledger.check()
        response = ask(request)
        tokens = response.get("usage", {}).get("input_tokens", 0)
        usd = tokens * Q.USD_PER_INPUT_TOKEN
        ledger.add(usd)
        answers = response["answers"]
        nouls = {k: a["noul"] for k, a in answers.items() if k != "any_match"}
        record = {
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "listing_id": lid, "questions_hash": qhash,
            "state_recipe": state_recipe(),
            "model": response.get("model"), "request": request,
            "answers": answers, "input_tokens": tokens, "usd": usd,
            "decision": decide(nouls, answers["any_match"]["noul"]),
            "label": labels.get(str(lid)),
            "truth": (truth or {}).get(str(lid)),
            "truth_twins": truth_twins(conn, (truth or {}).get(str(lid)), works),
            "blocked_works": blocked,
        }
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        records.append(record)
    return records


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--limit", type=int, default=50, help="band proposals to read")
    ap.add_argument("--listing", action="append", default=[],
                    help="only these listing ids (repeatable)")
    ap.add_argument("--out-dir", type=Path,
                    default=Path(os.environ.get("DATA_DIR", ".")) / "out")
    ap.add_argument("--project", default="smart-bookstore-j1")
    ap.add_argument("--capture", type=Path,
                    help="S1's capture CSV: score against its truth as well")
    ap.add_argument("--dry-run", action="store_true",
                    help="build and print the requests; no Jev call, no spend")
    args = ap.parse_args(argv)

    worker = Worker(os.environ.get("WORKER_URL", DEFAULT_WORKER),
                    os.environ.get("BAND_TRIAL_MERCHANT", "merchant1:password1"),
                    os.environ.get("BAND_TRIAL_CUSTOMER", "customer:password"))
    out = args.out_dir / "band_trial"
    out.mkdir(parents=True, exist_ok=True)
    ids = args.listing or worker.band_listing_ids(args.limit)
    with connect_read_only(os.environ["DATABASE_URL"]) as conn:
        if args.dry_run:
            for lid in ids:
                book = worker.listing(lid)
                req = build_request(book, enrich(conn, worker.proposed_works(book)))
                print(json.dumps(req, ensure_ascii=False, indent=1))
            return 0
        if args.capture and not args.listing:
            raise SystemExit(
                "scored run needs --listing for each shelf listing id recorded "
                "during the pass; ListReviewBand only enumerates still-proposed "
                "evidence and would miss decided listings")
        labels = owner_labels(conn)
        truth = {}
        if args.capture:
            truth, unjoined = truth_labels(
                conn, {lid: worker.listing(lid) for lid in ids}, args.capture)
            for lid, title, hits in unjoined:
                print(f"listing {lid} {title!r}: {hits} capture rows match; no truth")
        mirror, client = langsmith_mirror(args.project)
        ask = make_jev(os.environ["TYPESAFE_API_KEY"], mirror)
        empty: list = []
        records = run(ids, worker, conn, ask, Ledger(out / "spend.json"),
                      out / "runs.jsonl", labels, truth, empty)
        if client:
            client.flush()
    for r in records:
        d = r["decision"]
        print(f"listing {r['listing_id']}: {d['verdict']} top={d['top']} "
              f"label={r['label']} tokens={r['input_tokens']}")
    print(json.dumps(run_summary(out / "runs.jsonl", ids, empty)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
