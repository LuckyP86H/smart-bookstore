"""WP-9A gate — Path C residue grouping, on scratch Postgres (never live).

Proves at SQL level, against a REAL Postgres running the REAL
migrations and the REAL worker/src/db/residue.ts (bundled by
run_gate.sh and executed through db/client.ts / postgres.js):
  * the chain A~B~C with A⊥C never yields {A,B,C};
  * a hard WORK veto in listing↔listing evidence blocks a merge at group
    level, while an edition-only veto and an edition-level not_same do
    not (two veto sets, §3.2);
  * singletons rest by decision;
  * one identity_events receipt per changed group (group_merge /
    group_split), actor = engine version, with its evidence manifest;
  * assertions and evidence are byte-identical before and after;
    a confirmed reference link, a demo_split local work, a 'proposed'
    link and a pinned group are never touched;
  * a re-run with no new input writes nothing (no receipt, no ai_runs);
  * a later not_same splits a standing group, then the system is quiet;
  * row order does not matter: the same assertions inserted in reverse
    physical order (identical ids) give the identical partition.

Folded in by WP-H4 (WP-H3's routing and sweep check, §16.6 item 36),
driving the REAL pathb.ts assertIdentity and sweep.ts runSweep through
the same driver, on a third fresh database:
  * a residue listing's `local_work` `same` is routed through a member
    listing and goes through the group check: A⊥C, A same L(B) moves A
    next to B, then C same L(B) is refused at group level; no
    local_work-kind assertion is written, so nothing is pinned;
  * one residue receipt for the change, and the translated assertion
    names the local work it was asked about;
  * a later listing-kind `same` does not shadow a ref-work `same` (the
    sweep's rederive relinks to the reference work), and pathb receipts
    carry model_version_id;
  * sweep step 1c enqueues and runs one residue_regroup task for
    SQL-written listing↔listing input, settles on the next tick, picks
    up new input, and is quiet again.

SCAFFOLDING HONESTY: all 12 migrations in supabase/migrations/ are
applied in filename order, verbatim except for these LABELLED
substitutions (printed at run time with their counts), because this
cluster has no pgvector and is not Supabase:
  S1  `create extension ... vector` is skipped;
  S2  `extensions.vector(N)` / `extensions.halfvec(N)` columns become
      `real[]` (no WP-9A code reads a vector column);
  S3  `create index ... using hnsw (...)` statements are skipped;
  P1  a prelude creates the Supabase-provided objects the base
      migrations revoke from: roles anon / authenticated and a stub
      `public.rls_auto_enable()` function.

Connection: RESIDUE_GATE_ADMIN env or the default
host=127.0.0.1 port=55431 user=postgres dbname=postgres (a scratch
cluster; see README.md). The gate DROPS and recreates the
sb_wp9a_gate, sb_wp9a_gate_b ... sb_wp9a_gate_e databases, and refuses
a non-local host.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import psycopg

REPO = Path(__file__).resolve().parents[2]
MIGRATIONS = sorted((REPO / "supabase/migrations").glob("*.sql"))
ADMIN = os.environ.get(
    "RESIDUE_GATE_ADMIN", "host=127.0.0.1 port=55431 user=postgres dbname=postgres")
DRIVER = os.environ.get("RESIDUE_GATE_DRIVER", "")
DB_A = "sb_wp9a_gate"
DB_B = "sb_wp9a_gate_b"
DB_C = "sb_wp9a_gate_c"
DB_D = "sb_wp9a_gate_d"
DB_E = "sb_wp9a_gate_e"
ENGINE = "path-c-residue@2"
RECIPE = "listing-bands@1"  # pathb.ts LISTING_BANDS_RECIPE

RESULTS: list[tuple[bool, str, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append((ok, name, detail))
    n = len(RESULTS)
    print(f"{n:2d}. {'PASS' if ok else 'FAIL'}: {name}" + (f" — {detail}" if detail else ""))


PRELUDE = """
create schema if not exists extensions;
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
end $$;
create or replace function public.rls_auto_enable() returns void language sql as $$ select $$;
"""

S1 = re.compile(r"^create extension if not exists vector\b[^;]*;", re.I | re.M)
S2 = re.compile(r"extensions\.(?:vector|halfvec)\(\d+\)", re.I)
S3 = re.compile(r"create index[^;]*?using hnsw[^;]*;", re.I | re.S)


def adapted(sql: str) -> tuple[str, dict[str, int]]:
    counts = {}
    sql, counts["S1"] = S1.subn("-- [gate S1] vector extension skipped", sql)
    sql, counts["S3"] = S3.subn("-- [gate S3] hnsw index skipped", sql)
    sql, counts["S2"] = S2.subn("real[]", sql)
    return sql, counts


def dsn_for(db: str) -> str:
    parts = dict(p.split("=", 1) for p in ADMIN.split())
    if parts.get("host") not in ("127.0.0.1", "localhost"):
        sys.exit("gate: refusing a non-local host")
    parts["dbname"] = db
    return " ".join(f"{k}={v}" for k, v in parts.items())


def url_for(db: str) -> str:
    parts = dict(p.split("=", 1) for p in ADMIN.split())
    return f"postgres://{parts.get('user', 'postgres')}@{parts['host']}:{parts.get('port', '5432')}/{db}"


def fresh_db(db: str) -> dict[str, int]:
    with psycopg.connect(dsn_for("postgres"), autocommit=True) as admin:
        admin.execute(f"drop database if exists {db}")
        admin.execute(f"create database {db}")
    totals = {"S1": 0, "S2": 0, "S3": 0}
    with psycopg.connect(dsn_for(db), autocommit=True) as conn:
        conn.execute(PRELUDE)
        for path in MIGRATIONS:
            sql, counts = adapted(path.read_text())
            for k, v in counts.items():
                totals[k] += v
            conn.execute(sql)
    return totals


def derive(db: str, op: dict | None = None) -> dict:
    """Run the driver: deriveResidueGroups with no op, or the
    assertIdentity / runSweep op given (see derive_driver.ts)."""
    argv = ["node", DRIVER, url_for(db)] + ([json.dumps(op)] if op is not None else [])
    out = subprocess.run(argv, capture_output=True, text=True, check=False)
    if out.returncode != 0:
        print(out.stderr)
        raise SystemExit("gate: driver failed")
    return json.loads(out.stdout.strip().splitlines()[-1])


# Fixture: listings by letter. A..F are residue singletons on their own
# local works; R has a CONFIRMED reference link; G sits on a demo_split
# local work; P has a 'proposed' local link; H and I are a pinned group
# (H is asserted 'same' to their local work).
LETTERS = "ABCDEFGHIPR"


def load_fixture(conn: psycopg.Connection, reverse_assertions: bool = False) -> dict[str, int]:
    store = conn.execute(
        "insert into public.stores (username, password) values ('wp9a-store', 'x') returning id"
    ).fetchone()[0]
    ids: dict[str, int] = {}
    for letter in LETTERS:
        ids[letter] = conn.execute(
            "insert into public.books (store_id, title, author, genre, price, is_synthetic) "
            "values (%s, %s, 'Anon', 'fiction', 10, true) returning id",
            (store, f"Residue {letter}"),
        ).fetchone()[0]
    lw: dict[str, int] = {}
    for letter in "ABCDEFP":
        lw[letter] = conn.execute(
            "insert into public.local_works (title, created_from) values (%s, 'residue') returning id",
            (f"Residue {letter}",),
        ).fetchone()[0]
    lw["G"] = conn.execute(
        "insert into public.local_works (title, created_from) values ('demo', 'demo_split') returning id"
    ).fetchone()[0]
    lw["H"] = conn.execute(
        "insert into public.local_works (title, created_from) values ('pinned', 'residue') returning id"
    ).fetchone()[0]
    lw["I"] = lw["H"]
    for letter in "ABCDEFGHI":
        conn.execute(
            "insert into public.listing_links (listing_id, local_work_id, status) values (%s, %s, 'automatic')",
            (ids[letter], lw[letter]),
        )
        if letter in "ABCDEF":
            conn.execute(
                "insert into public.works (work_ref_id, local_work_id, title) values (NULL, %s, %s)",
                (lw[letter], f"Residue {letter}"),
            )
    conn.execute(
        "insert into public.listing_links (listing_id, local_work_id, status) values (%s, %s, 'proposed')",
        (ids["P"], lw["P"]),
    )
    rw = conn.execute(
        "insert into public.ref_works (source_key, snapshot_id, title) values ('wp9a/w', 'gate', 'Ref') returning id"
    ).fetchone()[0]
    re_ = conn.execute(
        "insert into public.ref_editions (source_key, snapshot_id, work_ref_id, title) "
        "values ('wp9a/e', 'gate', %s, 'Ref') returning id",
        (rw,),
    ).fetchone()[0]
    conn.execute(
        "insert into public.listing_links (listing_id, edition_ref_id, work_ref_id, status) "
        "values (%s, %s, %s, 'confirmed')",
        (ids["R"], re_, rw),
    )
    # Veto evidence (listing↔listing): E–F carries a WORK veto; D–E an
    # edition-only veto (language), which must not separate works.
    conn.execute(
        "insert into public.evidence (id, listing_id, candidate_listing_id, bands, outcome) overriding system value "
        "values (9001, %s, %s, %s::jsonb, 'rejected'), (9002, %s, %s, %s::jsonb, 'rejected')",
        (ids["E"], ids["F"], json.dumps({"work_veto": ["author_conflict"], "edition_veto": []}),
         ids["D"], ids["E"], json.dumps({"work_veto": [], "edition_veto": ["language_disjoint"]})),
    )
    rows = [
        (101, "listing", ids["A"], "listing", ids["B"], "same", "work"),
        (102, "listing", ids["B"], "listing", ids["C"], "same", "work"),
        (103, "listing", ids["C"], "listing", ids["A"], "not_same", "work"),
        (104, "listing", ids["D"], "listing", ids["E"], "not_same", "edition"),
        (105, "listing", ids["D"], "listing", ids["E"], "same", "edition"),
        (106, "listing", ids["E"], "listing", ids["F"], "same", "work"),
        (107, "listing", ids["F"], "listing", ids["R"], "same", "work"),
        (108, "listing", ids["H"], "local_work", lw["H"], "same", "work"),
        (109, "listing", ids["I"], "listing", ids["A"], "same", "work"),
        (110, "listing", ids["G"], "listing", ids["C"], "same", "work"),
        (111, "listing", ids["P"], "listing", ids["C"], "same", "work"),
    ]
    if reverse_assertions:
        rows = list(reversed(rows))
    for r in rows:
        conn.execute(
            "insert into public.assertions (id, left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "overriding system value values (%s, %s, %s, %s, %s, %s, %s, 'owner')",
            r,
        )
    return ids


def digest(conn: psycopg.Connection, sql: str) -> str:
    rows = conn.execute(sql).fetchall()
    return hashlib.sha256(repr(rows).encode()).hexdigest()


ASSERTIONS_SQL = "select * from public.assertions order by id"
EVIDENCE_SQL = "select * from public.evidence order by id"


def partition(conn: psycopg.Connection, ids: dict[str, int]) -> list[str]:
    back = {v: k for k, v in ids.items()}
    rows = conn.execute(
        "select ll.local_work_id, array_agg(ll.listing_id order by ll.listing_id) "
        "from public.listing_links ll join public.local_works lw on lw.id = ll.local_work_id "
        "where lw.created_from = 'residue' and ll.status in ('automatic','confirmed') "
        "group by ll.local_work_id"
    ).fetchall()
    return sorted("".join(sorted(back[x] for x in members)) for _, members in rows)


def counts(conn: psycopg.Connection) -> tuple[int, int, int, str]:
    ev = conn.execute("select count(*) from public.identity_events").fetchone()[0]
    runs = conn.execute("select count(*) from public.ai_runs").fetchone()[0]
    lws = conn.execute("select count(*) from public.local_works").fetchone()[0]
    links = digest(conn, "select listing_id, local_work_id, edition_ref_id, work_ref_id, status, "
                         "derivation_run_id, updated_at from public.listing_links order by listing_id")
    return ev, runs, lws, links


def routing_and_sweep() -> None:
    """WP-H3's routing (item 7b) and sweep (item 7c) checks, folded in
    by WP-H4. Listings B, A, C, D, E are inserted in that order, so B
    has the lowest id and is the member that stands in for L(B)."""
    fresh_db(DB_C)
    with psycopg.connect(dsn_for(DB_C), autocommit=True) as c:
        store = c.execute(
            "insert into public.stores (username, password) values ('wp9a-routing', 'x') returning id"
        ).fetchone()[0]
        ids: dict[str, int] = {}
        for letter in "BACDE":
            ids[letter] = c.execute(
                "insert into public.books (store_id, title, author, genre, price, is_synthetic) "
                "values (%s, %s, 'Anon', 'fiction', 10, true) returning id",
                (store, f"Routing {letter}"),
            ).fetchone()[0]
        lw: dict[str, int] = {}
        for letter in "BACE":
            lw[letter] = c.execute(
                "insert into public.local_works (title, created_from) values (%s, 'residue') returning id",
                (f"Routing {letter}",),
            ).fetchone()[0]
            c.execute(
                "insert into public.listing_links (listing_id, local_work_id, status) values (%s, %s, 'automatic')",
                (ids[letter], lw[letter]),
            )
            c.execute(
                "insert into public.works (work_ref_id, local_work_id, title) values (NULL, %s, %s)",
                (lw[letter], f"Routing {letter}"),
            )
        rw = c.execute(
            "insert into public.ref_works (source_key, snapshot_id, title) "
            "values ('wp9a/routing-w', 'gate', 'Ref') returning id"
        ).fetchone()[0]

        def local_of(letter: str) -> int:
            return c.execute(
                "select local_work_id from public.listing_links where listing_id = %s", (ids[letter],)
            ).fetchone()[0]

        # 7b: A⊥C, A same L(B), C same L(B) -> A and C never together.
        derive(DB_C, {"op": "assert", "listingId": ids["A"], "kind": "listing",
                      "candidateId": ids["C"], "relation": "not_same"})
        r1 = derive(DB_C, {"op": "assert", "listingId": ids["A"], "kind": "local_work",
                           "candidateId": lw["B"], "relation": "same"})
        check("routing: A same L(B) is routed via listing B and moves A next to B",
              r1["routedVia"] == {"localWorkId": str(lw["B"]), "memberListingId": str(ids["B"])}
              and local_of("A") == local_of("B"),
              f"routedVia={r1['routedVia']} linkStatus={r1['linkStatus']}")
        host = local_of("B")
        r2 = derive(DB_C, {"op": "assert", "listingId": ids["C"], "kind": "local_work",
                           "candidateId": host, "relation": "same"})
        check("routing: C same L(B) with A⊥C is refused at group level; A and C stay apart",
              local_of("A") != local_of("C") and len(r2["residue"]["refused"]) == 1
              and r2["linkStatus"] == "unchanged",
              f"refused={json.dumps(r2['residue']['refused'])[:160]}")
        kinds = c.execute("select distinct right_kind from public.assertions").fetchall()
        check("routing: no local_work-kind assertion written (nothing pinned)",
              kinds == [("listing",)], str(kinds))
        rcpt = c.execute(
            "select event_type, actor, listing_id, model_version_id from public.identity_events order by id"
        ).fetchall()
        check("routing: one residue receipt (group_merge, engine actor, listing_id NULL)",
              rcpt == [("group_merge", ENGINE, None, None)], str(rcpt))
        reason = c.execute(
            "select reason from public.assertions where left_id = %s and relation = 'same'", (ids["C"],)
        ).fetchone()[0]
        check("routing: the translated assertion records the named local work",
              f"local_work {host} via listing {ids['B']}" in reason, reason)

        # A ref-work same, then a later listing-kind same; rederive keeps the ref link.
        # D's link is removed out of band and its rederive is queued directly:
        # since WP-H5 (§16.6 item 39) sweep step 1a ignores listing↔listing
        # assertions, so the later listing-kind same no longer re-queues D by
        # itself. The check is about deriveListingInTx's choice, not 1a.
        r3 = derive(DB_C, {"op": "assert", "listingId": ids["D"], "kind": "ref_work",
                           "candidateId": rw, "relation": "same"})
        c.execute(
            "insert into public.assertions (left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "values ('listing', %s, 'listing', %s, 'same', 'work', 'sql')", (ids["D"], ids["E"]))
        c.execute("delete from public.listing_links where listing_id = %s", (ids["D"],))
        c.execute("insert into public.tasks (kind, listing_id) values ('rederive', %s)", (ids["D"],))
        s1 = derive(DB_C, {"op": "sweep"})
        d_link = c.execute(
            "select work_ref_id, local_work_id from public.listing_links where listing_id = %s", (ids["D"],)
        ).fetchone()
        check("sweep: a later listing-kind same does not shadow the ref-work same (rederive relinks D)",
              r3["linkStatus"] == "linked" and d_link == (rw, None), f"d_link={d_link}")
        pb = c.execute(
            "select event_type, model_version_id is not null from public.identity_events "
            "where listing_id = %s order by id", (ids["D"],)).fetchall()
        check("sweep: pathb receipts (appendIdentityEvent) carry model_version_id",
              pb == [("link", True), ("link", True)], str(pb))

        # 7c: SQL-written listing↔listing input makes the residue due.
        check("sweep: step 1c enqueued and ran one residue_regroup task",
              s1["enqueuedRegroup"] == 1, json.dumps(s1))
        t = c.execute("select status, listing_id from public.tasks where kind = 'residue_regroup'").fetchall()
        check("sweep: the residue_regroup task is done, with listing_id NULL",
              t == [("done", None)], str(t))
        s2 = derive(DB_C, {"op": "sweep"})
        check("sweep: step 1c is settled on the next tick (the completed task is the marker)",
              s2["enqueuedRegroup"] == 0, json.dumps(s2))
        c.execute(
            "insert into public.assertions (left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "values ('listing', %s, 'listing', %s, 'same', 'work', 'sql')", (ids["E"], ids["B"]))
        s3 = derive(DB_C, {"op": "sweep"})
        check("sweep: a new SQL-written listing same is picked up by 1c and applied (E joins {A,B})",
              s3["enqueuedRegroup"] == 1 and local_of("E") == local_of("B") and local_of("A") == local_of("B"),
              f"E={local_of('E')} B={local_of('B')}")
        s4 = derive(DB_C, {"op": "sweep"})
        check("sweep: quiet again", s4["enqueuedRegroup"] == 0 and s4["claimed"] == 0, json.dumps(s4))


def decision_40() -> None:
    """Decision 40 on real Postgres, fourth fresh database: a local_work
    'same' from an unlinked listing (#98) or a ref-linked one (the
    ref-linked half) mints a singleton residue local work and is routed
    through the group check. A refused ref-linked listing keeps its
    reference link. B is inserted first, so it is the member that
    stands in for L(B,M)."""
    fresh_db(DB_D)
    with psycopg.connect(dsn_for(DB_D), autocommit=True) as c:
        store = c.execute(
            "insert into public.stores (username, password) values ('wp9a-d40', 'x') returning id"
        ).fetchone()[0]
        ids: dict[str, int] = {}
        for letter in "BMUVRQ":
            ids[letter] = c.execute(
                "insert into public.books (store_id, title, author, genre, price, is_synthetic) "
                "values (%s, %s, 'Anon', 'fiction', 10, true) returning id",
                (store, f"D40 {letter}"),
            ).fetchone()[0]
        lb = c.execute(
            "insert into public.local_works (title, created_from) values ('D40 L', 'residue') returning id"
        ).fetchone()[0]
        c.execute("insert into public.works (work_ref_id, local_work_id, title) values (NULL, %s, 'D40 L')", (lb,))
        for letter in "BM":
            c.execute(
                "insert into public.listing_links (listing_id, local_work_id, status) values (%s, %s, 'automatic')",
                (ids[letter], lb),
            )
        # Groups come from 'same' assertions only, so M same B holds {B,M}.
        c.execute(
            "insert into public.assertions (left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "values ('listing', %s, 'listing', %s, 'same', 'work', 'sql')", (ids["M"], ids["B"]))
        derive(DB_D)
        rw = c.execute(
            "insert into public.ref_works (source_key, snapshot_id, title) "
            "values ('wp9a/d40-w', 'gate', 'Ref') returning id"
        ).fetchone()[0]

        def link(letter: str) -> tuple:
            return c.execute(
                "select work_ref_id, local_work_id, status from public.listing_links where listing_id = %s",
                (ids[letter],),
            ).fetchone()

        def receipts(letter: str) -> list[tuple]:
            return c.execute(
                "select event_type, manifest->>'scope', manifest->>'routing_outcome', "
                "from_state->>'work_ref_id' from public.identity_events "
                "where listing_id = %s and manifest->>'decision' = '40' order by id",
                (ids[letter],),
            ).fetchall()

        def n_local() -> int:
            return c.execute("select count(*) from public.local_works").fetchone()[0]

        def assert_op(letter: str, kind: str, cand: int, relation: str = "same") -> dict:
            return derive(DB_D, {"op": "assert", "listingId": ids[letter], "kind": kind,
                                 "candidateId": cand, "relation": relation})

        # Unlinked half (#98): applied, then refused (stays on its singleton).
        r = assert_op("U", "local_work", lb)
        check("decision 40, unlinked: U is minted a singleton, routed via B and joins L",
              r["mintedLocalWorkId"] is not None and link("U")[1] == lb
              and receipts("U") == [("link", "unlinked", "applied", None)],
              f"link={link('U')} receipts={receipts('U')}")
        assert_op("V", "listing", ids["M"], "not_same")
        r = assert_op("V", "local_work", lb)
        check("decision 40, unlinked: with V⊥M the merge is refused at group level; V rests on its singleton",
              link("V")[1] not in (None, lb) and len(r["residue"]["refused"]) == 1
              and receipts("V") == [("link", "unlinked", "refused", None)],
              f"link={link('V')} receipts={receipts('V')}")

        # Ref-linked half: R's reference link comes from a human ref 'same'.
        assert_op("R", "ref_work", rw)
        before = n_local()
        r = assert_op("R", "local_work", lb)
        check("decision 40, ref-linked: R leaves its reference link and joins L, with a relink receipt",
              link("R") == (None, lb, "automatic") and r["mintedLocalWorkId"] is not None
              and n_local() == before + 1
              and receipts("R") == [("relink", "ref_linked", "applied", str(rw))],
              f"link={link('R')} receipts={receipts('R')}")
        c.execute("insert into public.tasks (kind, listing_id) values ('rederive', %s)", (ids["R"],))
        derive(DB_D, {"op": "sweep"})
        check("decision 40, ref-linked: a re-derive does not pull R back to its older ref 'same'",
              link("R") == (None, lb, "automatic"), f"link={link('R')}")

        # Ref-linked and refused: Q⊥M, then Q same L -> Q keeps its reference link.
        assert_op("Q", "ref_work", rw)
        assert_op("Q", "listing", ids["M"], "not_same")
        q_events = c.execute(
            "select count(*) from public.identity_events where listing_id = %s", (ids["Q"],)).fetchone()[0]
        before = n_local()
        r = assert_op("Q", "local_work", lb)
        persisted = c.execute(
            "select right_kind, right_id from public.assertions where id = %s", (int(r["assertionId"]),)
        ).fetchone()
        q_events_after = c.execute(
            "select count(*) from public.identity_events where listing_id = %s", (ids["Q"],)).fetchone()[0]
        check("decision 40, ref-linked: a refused merge rolls back; Q keeps its reference link, no mint, no receipt",
              link("Q") == (rw, None, "confirmed") and n_local() == before
              and r["linkStatus"] == "unchanged" and r["mintedLocalWorkId"] is None
              and r["refLinkKept"] is not None and q_events_after == q_events,
              f"link={link('Q')} refLinkKept={json.dumps(r['refLinkKept'])[:120]}")
        check("decision 40, ref-linked: the refused judgement is kept as a listing↔listing same (Q→B)",
              persisted == ("listing", ids["B"])
              and str(r["assertionId"]) in r["refLinkKept"]["assertionIds"],
              f"persisted={persisted}")
        s1 = derive(DB_D, {"op": "sweep"})
        s2 = derive(DB_D, {"op": "sweep"})
        check("decision 40: sweep 1c regroups once without moving Q, then is quiet",
              s1["enqueuedRegroup"] == 1 and link("Q") == (rw, None, "confirmed")
              and s2["enqueuedRegroup"] == 0 and s2["claimed"] == 0,
              f"s1={json.dumps(s1)} s2={json.dumps(s2)}")


def residue_blocking() -> None:
    """§16.6 items 11 and 38 on real Postgres, fifth fresh database:
    the resolve pass (sweep step 1b -> pathb_resolve) writes
    listing↔listing evidence through the real pathb_bands; its work
    veto then binds the residue group check, and a listing↔listing
    'not_same' takes the pair out of the review band."""
    fresh_db(DB_E)
    with psycopg.connect(dsn_for(DB_E), autocommit=True) as c:
        store = c.execute(
            "insert into public.stores (username, password) values ('wp9a-block', 'x') returning id"
        ).fetchone()[0]
        books = {
            "X": ("Night Buses", "Kim Ward"),
            "Y": ("Night Buses", "Kim Ward"),
            "Z": ("Night Buses", "Ann Other"),
            "W": ("Night Buses", "Kim Ward"),
            "V": ("Cooking Basics", "Pat Doe"),
            "P": ("Rare Harbour Zine", "Lee Moss"),
            "Q": ("Rare Harbour Zine", "Lee Moss"),
        }
        ids: dict[str, int] = {}
        for letter, (title, author) in books.items():
            ids[letter] = c.execute(
                "insert into public.books (store_id, title, author, genre, price, is_synthetic) "
                "values (%s, %s, %s, 'fiction', 10, true) returning id",
                (store, title, author),
            ).fetchone()[0]
        # W is linked to a reference work: never a blocking candidate.
        rw = c.execute(
            "insert into public.ref_works (source_key, snapshot_id, title) "
            "values ('wp9a/block-w', 'gate', 'Night Buses') returning id"
        ).fetchone()[0]
        c.execute("insert into public.listing_links (listing_id, work_ref_id, status) values (%s, %s, 'confirmed')",
                  (ids["W"], rw))
        name = {v: k for k, v in ids.items()}

        def pairs() -> dict[frozenset, list]:
            out: dict[frozenset, list] = {}
            for a, b, outcome, veto in c.execute(
                "select listing_id, candidate_listing_id, outcome, bands->'work_veto' "
                "from public.evidence where candidate_listing_id is not null order by id"
            ).fetchall():
                out.setdefault(frozenset((name[a], name[b])), []).append((outcome, veto))
            return out

        s = derive(DB_E, {"op": "sweep", "pathb": True})
        got = pairs()
        check("blocking: the resolve pass writes one listing↔listing row per pair, from either side",
              set(got) == {frozenset("XY"), frozenset("XZ"), frozenset("YZ"), frozenset("PQ")}
              and all(len(v) == 1 for v in got.values()),
              f"pairs={ {''.join(sorted(k)): v for k, v in got.items()} } sweep={json.dumps(s)}")
        check("blocking: a reference-linked listing (W) and an unrelated title (V) are never candidates",
              not any("W" in k or "V" in k for k in got), str(sorted(''.join(sorted(k)) for k in got)))
        check("blocking: matching pairs are proposed; a different author is a rejected author_conflict veto",
              got[frozenset("XY")][0][0] == "proposed" and got[frozenset("PQ")][0][0] == "proposed"
              and got[frozenset("XZ")][0] == ("rejected", ["author_conflict"])
              and got[frozenset("YZ")][0] == ("rejected", ["author_conflict"]), str(got))
        s2 = derive(DB_E, {"op": "sweep", "pathb": True})
        check("blocking: settled — the next sweep enqueues no resolve and writes no evidence",
              s2["enqueuedResolve"] == 0 and pairs() == got, json.dumps(s2))

        def local_of(letter: str):
            row = c.execute("select local_work_id from public.listing_links where listing_id = %s",
                            (ids[letter],)).fetchone()
            return None if row is None else row[0]

        r1 = derive(DB_E, {"op": "assert", "listingId": ids["X"], "kind": "listing",
                           "candidateId": ids["Y"], "relation": "same"})
        check("item 38: confirming X same Y mints both unlinked listings and groups them",
              local_of("X") is not None and local_of("X") == local_of("Y") and r1["mintedLocalWorkId"] is not None,
              f"X={local_of('X')} Y={local_of('Y')}")
        r2 = derive(DB_E, {"op": "assert", "listingId": ids["Z"], "kind": "listing",
                           "candidateId": ids["X"], "relation": "same"})
        blocking = [b for r in r2["residue"]["refused"] for b in r["blocking"]]
        check("item 11: the stored author_conflict veto refuses Z joining {X,Y} (§3.2 rule 5)",
              local_of("Z") is not None and local_of("Z") != local_of("X")
              and any(b["source"]["kind"] == "work_veto" for b in blocking),
              f"Z={local_of('Z')} X={local_of('X')} blocking={json.dumps(blocking)[:200]}")
        derive(DB_E, {"op": "assert", "listingId": ids["P"], "kind": "listing",
                      "candidateId": ids["Q"], "relation": "not_same"})
        check("item 38: a not_same rejects the pair's proposed evidence and mints nothing",
              pairs()[frozenset("PQ")][0][0] == "rejected" and local_of("P") is None and local_of("Q") is None,
              f"PQ={pairs()[frozenset('PQ')]} P={local_of('P')} Q={local_of('Q')}")

        # Review round 1: a 'same' whose other end is ref-linked is ignored
        # by the group check, so the unlinked side's mint rolls back and
        # only the assertion is recorded.
        n_assert = c.execute("select count(*) from public.assertions").fetchone()[0]
        r3 = derive(DB_E, {"op": "assert", "listingId": ids["V"], "kind": "listing",
                           "candidateId": ids["W"], "relation": "same"})
        v_receipts = c.execute(
            "select count(*) from public.identity_events where listing_id = %s", (ids["V"],)).fetchone()[0]
        check("item 38: V same W (ref-linked) mints nothing for V, keeps W's link, records the assertion",
              local_of("V") is None and v_receipts == 0 and r3["mintedLocalWorkId"] is None
              and c.execute("select work_ref_id from public.listing_links where listing_id = %s",
                            (ids["W"],)).fetchone()[0] == rw
              and c.execute("select count(*) from public.assertions").fetchone()[0] == n_assert + 1,
              f"V={local_of('V')} receipts={v_receipts} result={json.dumps(r3)[:200]}")

        # Review round 1: an identical ISBN outranks title similarity, so
        # it survives the top-k cut. T1 sees ten title-near decoys and T2,
        # whose title shares nothing with T1's but whose ISBN is the same.
        isbn = "9781234567897"
        extra: dict[str, int] = {}
        for letter, title, author in (
            [("T1", "Tide Tables", "Rae Lin")]
            + [(f"D{i}", f"Tide Tables {i}", "Sam Roe") for i in range(10)]
            + [("T2", "Almanac Of The Sea", "Rae Lin")]
        ):
            extra[letter] = c.execute(
                "insert into public.books (store_id, title, author, genre, price, is_synthetic) "
                "values (%s, %s, %s, 'fiction', 10, true) returning id",
                (store, title, author),
            ).fetchone()[0]
        for letter in ("T1", "T2"):
            c.execute("insert into public.listing_facets (listing_id, isbn13) values (%s, %s)",
                      (extra[letter], isbn))
        derive(DB_E, {"op": "sweep", "pathb": True})
        t_rows = c.execute(
            "select listing_id, outcome, bands->>'identifier_band' from public.evidence "
            "where (listing_id, candidate_listing_id) in ((%s, %s), (%s, %s))",
            (extra["T1"], extra["T2"], extra["T2"], extra["T1"])).fetchall()
        check("item 11: an identical ISBN survives the top-k cut from T1's side, past ten title-near decoys",
              len(t_rows) == 1 and t_rows[0][0] == extra["T1"] and t_rows[0][2] == "agree",
              f"rows={t_rows} T1={extra['T1']} T2={extra['T2']}")

        # §16.6 item 42 (owner 2026-11-28: newest bands + re-score).
        def newest(x: int, y: int):
            return c.execute(
                "select id, outcome, bands from public.evidence where candidate_listing_id is not null "
                "and least(listing_id, candidate_listing_id) = least(%s, %s) "
                "and greatest(listing_id, candidate_listing_id) = greatest(%s, %s) order by id desc limit 1",
                (x, y, x, y)).fetchone()

        # Z's author was a typo. Corrected (by SQL: no RPC edits a book),
        # then a full re-score (9B's entry point) supersedes the stale vetoes.
        c.execute("update public.books set author = 'Kim Ward' where id = %s", (ids["Z"],))
        rs = derive(DB_E, {"op": "rescore", "all": True})
        xz, yz = newest(ids["X"], ids["Z"]), newest(ids["Y"], ids["Z"])
        r4 = derive(DB_E, {"op": "assert", "listingId": ids["Z"], "kind": "listing",
                           "candidateId": ids["X"], "relation": "same"})
        check("item 42: a corrected author + re-score writes newer veto-free XZ/YZ rows; Z now joins {X,Y}",
              rs["written"] == 2 and xz[2]["work_veto"] == [] and yz[2]["work_veto"] == []
              and xz[2]["bands_recipe"] == RECIPE and local_of("Z") == local_of("X"),
              f"rescore={rs} XZ={xz[2]} YZ={yz[2]} Z={local_of('Z')} X={local_of('X')} r4={json.dumps(r4)[:160]}")

        # A newest row from an older comparison recipe drives the sweep.
        xy = newest(ids["X"], ids["Y"])
        c.execute("update public.evidence set bands = bands - 'bands_recipe' where id = %s", (xy[0],))
        s5 = derive(DB_E, {"op": "sweep", "pathb": True})
        xy2 = newest(ids["X"], ids["Y"])
        s6 = derive(DB_E, {"op": "sweep", "pathb": True})
        check("item 42: a stale-recipe newest row makes the sweep re-score it once (step 1d), then it settles",
              s5["enqueuedRescore"] == 1 and xy2[0] > xy[0] and xy2[2].get("bands_recipe") == RECIPE
              and s6["enqueuedRescore"] == 0,
              f"s5={json.dumps(s5)} s6={json.dumps(s6)} xy={xy[0]}->{xy2[0]}")

        # The band shows only a pair's newest row: D0's author changes, the
        # re-score rejects its pairs, and their older proposed rows (kept
        # as history) leave the band.
        d0 = extra["D0"]
        def band_pairs() -> set:
            return {frozenset((int(p["listingId"]), int(p["candidateListingId"])))
                    for p in derive(DB_E, {"op": "band"}) if p.get("candidateListingId") is not None}
        before = {pr for pr in band_pairs() if d0 in pr}
        c.execute("update public.books set author = 'Other Person' where id = %s", (d0,))
        derive(DB_E, {"op": "rescore", "all": True})
        after = {pr for pr in band_pairs() if d0 in pr}
        old_proposed = c.execute(
            "select count(*) from public.evidence where outcome = 'proposed' "
            "and (listing_id = %s or candidate_listing_id = %s) and candidate_listing_id is not null",
            (d0, d0)).fetchone()[0]
        check("item 42: the review band shows only a pair's newest row (superseded proposals stay as history)",
              len(before) == 9 and after == set() and old_proposed >= len(before),
              f"before={len(before)} after={len(after)} old_proposed={old_proposed}")

        # An answered pair is not asked again (2027-01-02): a 'same' leaves
        # the evidence 'proposed', so before this the pair stayed in the
        # band and every further yes changed nothing. D1=D2 and D2=D3 also
        # settle D1 and D3, which nobody answered.
        d1, d2, d3 = extra["D1"], extra["D2"], extra["D3"]
        trio = {frozenset((d1, d2)), frozenset((d2, d3)), frozenset((d1, d3))}
        asked = band_pairs() & trio
        derive(DB_E, {"op": "assert", "listingId": d1, "kind": "listing", "candidateId": d2,
                      "relation": "not_same", "level": "edition"})
        check("'a different edition' between two listings leaves the same-book question in the review band",
              band_pairs() & trio == trio, str(band_pairs() & trio))
        # Answered from the other side than the evidence row's, so both directions count.
        derive(DB_E, {"op": "assert", "listingId": d2, "kind": "listing", "candidateId": d1, "relation": "same"})
        one = band_pairs() & trio
        derive(DB_E, {"op": "assert", "listingId": d2, "kind": "listing", "candidateId": d3, "relation": "same"})
        two = band_pairs() & trio
        derive(DB_E, {"op": "rescore", "all": True})
        again = band_pairs() & trio
        kept = c.execute(
            "select count(*) from public.evidence where outcome = 'proposed' "
            "and listing_id = any(%s) and candidate_listing_id = any(%s)", ([d1, d2, d3], [d1, d2, d3])).fetchone()[0]
        works = {c.execute("select local_work_id from public.listing_links where listing_id = %s", (d,)).fetchone()[0]
                 for d in (d1, d2, d3)}
        check("an answered pair leaves the review band, and so does a pair its group already settles",
              asked == trio and one == trio - {frozenset((d1, d2))} and two == set() and again == set()
              and kept >= 3 and len(works) == 1,
              f"asked={len(asked)} one={len(one)} two={len(two)} rescored={len(again)} evidence kept={kept} works={works}")

        # A listing already linked to the suggested book is not asked about
        # it; an unlinked one (the control) is.
        ed = c.execute(
            "insert into public.ref_editions (source_key, snapshot_id, title, work_ref_id) "
            "values ('wp9a/linked-e', 'gate', 'Night Buses', %s) returning id", (rw,)).fetchone()[0]
        for listing in (ids["W"], ids["V"]):
            c.execute("insert into public.evidence (listing_id, candidate_edition_id, outcome, bands, total_score) "
                      "values (%s, %s, 'proposed', '{}', 0.9)", (listing, ed))
        suggested = {int(p["listingId"]) for p in derive(DB_E, {"op": "band"}) if p.get("editionId") == str(ed)}
        check("a listing already linked to the suggested book leaves the review band; an unlinked one stays",
              suggested == {ids["V"]}, f"suggested={suggested} W={ids['W']} V={ids['V']}")
        c.execute("delete from public.evidence where candidate_edition_id = %s", (ed,))

        # The book assistant's word search (2027-01-02): a pattern Postgres
        # refuses passes every stubbed test, so it is run here.
        zh = c.execute(
            "insert into public.books (store_id, title, author, genre, price, is_synthetic, stock_quantity) "
            "values (%s, '一个中国女人的自传', '杨步伟', 'NON_FICTION', 10, true, 3) returning id", (store,)).fetchone()[0]
        en = c.execute(
            "insert into public.books (store_id, title, author, genre, price, is_synthetic, stock_quantity) "
            "values (%s, 'Lantern Statutes', 'Ivy Long', 'NON_FICTION', 10, true, 3) returning id", (store,)).fetchone()[0]
        hits = {q: {int(b["bookId"]) for b in derive(DB_E, {"op": "words", "text": q})}
                for q in ("推荐一本中国女人的书", "old lantern law", "antern", "what + (is) \\\\ this?")}
        check("the assistant's word search runs on Postgres: Chinese anywhere, other words from their start",
              [*hits.values()] == [{zh}, {en}, set(), set()], str(hits))
        c.execute("delete from public.books where id = any(%s)", ([zh, en],))

        # §16.6 item 41 (the phase's stretch): the latest assertion per
        # ref/local pair wins in deriveListingInTx. The #102 probe on
        # real Postgres: 'same' ref_work, then 'not_same' the same work.
        l41 = c.execute(
            "insert into public.books (store_id, title, author, genre, price, is_synthetic) "
            "values (%s, 'Harbour Lights', 'Ivy Long', 'fiction', 10, true) returning id", (store,)).fetchone()[0]
        derive(DB_E, {"op": "assert", "listingId": l41, "kind": "ref_work", "candidateId": rw, "relation": "same"})
        linked = c.execute("select work_ref_id from public.listing_links where listing_id = %s", (l41,)).fetchone()
        r5 = derive(DB_E, {"op": "assert", "listingId": l41, "kind": "ref_work", "candidateId": rw, "relation": "not_same"})
        after41 = c.execute("select count(*) from public.listing_links where listing_id = %s", (l41,)).fetchone()[0]
        receipts41 = [r[0] for r in c.execute(
            "select event_type from public.identity_events where listing_id = %s order by id", (l41,)).fetchall()]
        check("item 41: 'same' a work, then 'not_same' that work, unlinks (latest assertion per pair wins)",
              linked == (rw,) and after41 == 0 and r5["linkStatus"] == "unlinked" and receipts41 == ["link", "unlink"],
              f"linked={linked} after={after41} status={r5['linkStatus']} receipts={receipts41}")


def main() -> None:
    if not DRIVER or not Path(DRIVER).exists():
        sys.exit("gate: RESIDUE_GATE_DRIVER not built (use run_gate.sh)")

    subs = fresh_db(DB_A)
    check(f"all {len(MIGRATIONS)} migrations apply in order on a fresh database",
          True, f"labelled substitutions S1={subs['S1']} S2={subs['S2']} S3={subs['S3']}")

    with psycopg.connect(dsn_for(DB_A), autocommit=True) as conn:
        ids = load_fixture(conn)
        a_before = digest(conn, ASSERTIONS_SQL)
        e_before = digest(conn, EVIDENCE_SQL)
        frozen_sql = ("select * from public.listing_links where listing_id = any(%s) order by listing_id")
        frozen_ids = [ids[x] for x in "RGPHI"]
        frozen_before = conn.execute(frozen_sql, (frozen_ids,)).fetchall()

        s1 = derive(DB_A)
        parts = partition(conn, ids)
        check("chain A~B~C with A⊥C never yields {A,B,C}; no group holds A and C",
              not any(set("ABC") <= set(p) for p in parts) and not any({"A", "C"} <= set(p) for p in parts),
              f"partition {parts}")
        check("earlier 'same' (A~B) wins; later conflicting B~C refused with a cannot-link reason",
              "AB" in parts and "C" in parts and any(
                  r["assertionIds"] == ["102"] and r["reason"] == "cannot_link_across_groups"
                  for r in s1["refused"]),
              json.dumps(s1["refused"])[:160])
        check("work veto E–F blocks the merge; edition-only veto + edition-level not_same do not split D,E",
              "DE" in parts and "F" in parts and not any({"E", "F"} <= set(p) for p in parts))
        check("singletons rest by decision (C and F stay alone on their own local works)",
              "C" in parts and "F" in parts)

        ev = conn.execute(
            "select event_type, actor, listing_id, local_work_id, from_state, to_state, evidence_ids, manifest "
            "from public.identity_events order by id").fetchall()
        check("exactly one receipt per changed group: 2 group_merge receipts, actor = engine version",
              len(ev) == 2 and all(e[0] == "group_merge" and e[1] == ENGINE and e[2] is None for e in ev)
              and s1["changedGroups"] == 2 and s1["receipts"] == 2,
              f"{[(e[0], e[1]) for e in ev]}")
        ab = next(e for e in ev if e[7]["same_assertion_ids"] == ["101"])
        de = next(e for e in ev if e[7]["same_assertion_ids"] == ["105"])
        check("receipt manifests carry assertion ids, cannot-links, refused merges and prior state",
              ab[7]["refused_merges"][0]["blocking"][0]["ids"] == ["103"]
              and len(ab[4]["groups"]) == 2 and ab[5]["listing_ids"] == [str(ids["A"]), str(ids["B"])]
              and "104" not in de[7]["same_assertion_ids"],
              f"AB from_state={ab[4]}")
        check("veto evidence on receipts: D,E receipt lists binding work veto 9001 (E–F) and non-binding edition veto 9002",
              list(de[6]) == [9001, 9002] and de[7]["edition_vetoes_not_binding"] == ["9002"]
              and de[7]["cannot_links"][0]["source"] == "work_veto",
              f"evidence_ids={list(de[6])}")
        run = conn.execute(
            "select id, status from public.ai_runs where kind = 'derive_residue_groups'").fetchall()
        moved_run = conn.execute(
            "select count(*) from public.listing_links where derivation_run_id = %s", (run[0][0],)).fetchone()[0]
        check("one ai_runs row (derive_residue_groups, ok); moved links carry its derivation_run_id",
              len(run) == 1 and run[0][1] == "ok" and moved_run == 2, f"run={run} moved={moved_run}")
        check("assertions and evidence byte-identical after the derivation (no assertion writes)",
              digest(conn, ASSERTIONS_SQL) == a_before and digest(conn, EVIDENCE_SQL) == e_before)
        check("confirmed ref link (R), demo_split (G), proposed (P) and pinned group (H,I) untouched",
              conn.execute(frozen_sql, (frozen_ids,)).fetchall() == frozen_before
              and [str(ids["H"]), str(ids["I"])] == s1["skippedPinnedListings"])
        check("assertions with a non-residue or pinned endpoint are reported ignored (107,109,110,111)",
              sorted(i["id"] for i in s1["ignored"] if i["reason"] == "endpoint_not_residue")
              == ["107", "109", "110", "111"])

        before = counts(conn)
        s2 = derive(DB_A)
        check("idempotent: a re-run writes nothing (receipts, ai_runs, local_works, links unchanged)",
              s2["changedGroups"] == 0 and s2["runId"] is None and counts(conn) == before)

        conn.execute(
            "insert into public.assertions (id, left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "overriding system value values (120, 'listing', %s, 'listing', %s, 'not_same', 'work', 'owner')",
            (ids["B"], ids["A"]))
        s3 = derive(DB_A)
        parts3 = partition(conn, ids)
        types3 = [r[0] for r in conn.execute(
            "select event_type from public.identity_events order by id offset 2").fetchall()]
        check("a later not_same B⊥A supersedes A~B: A rests alone and the formerly refused B~C now holds "
              "(1 group_split + 1 group_merge receipt, no new local work)",
              parts3 == ["A", "BC", "DE", "F", "HI"] and s3["receipts"] == 2 and s3["newLocalWorks"] == 0
              and sorted(types3) == ["group_merge", "group_split"],
              f"partition {parts3} receipts {types3}")
        conn.execute(
            "insert into public.assertions (id, left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "overriding system value values (121, 'listing', %s, 'listing', %s, 'not_same', 'work', 'owner')",
            (ids["C"], ids["B"]))
        s3b = derive(DB_A)
        parts3b = partition(conn, ids)
        types3b = [r[0] for r in conn.execute(
            "select event_type from public.identity_events order by id offset 4").fetchall()]
        check("a not_same C⊥B splits {B,C} onto a NEW local work: 2 group_split receipts",
              parts3b == ["A", "B", "C", "DE", "F", "HI"] and s3b["newLocalWorks"] == 1
              and types3b == ["group_split", "group_split"],
              f"partition {parts3b} receipts {types3b}")
        new_lw_projection = conn.execute(
            "select count(*) from public.works w join public.local_works lw on lw.id = w.local_work_id "
            "where lw.id = (select max(id) from public.local_works) and lw.created_from = 'residue'").fetchone()[0]
        check("the new local work gets its works projection row (GetWork can resolve it)",
              new_lw_projection == 1)
        before = counts(conn)
        s4 = derive(DB_A)
        check("quiet again after the split (second idempotence check)",
              s4["changedGroups"] == 0 and counts(conn) == before)
        final_a = partition(conn, ids)

    fresh_db(DB_B)
    with psycopg.connect(dsn_for(DB_B), autocommit=True) as conn:
        ids_b = load_fixture(conn, reverse_assertions=True)
        conn.execute(
            "insert into public.assertions (id, left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "overriding system value values (120, 'listing', %s, 'listing', %s, 'not_same', 'work', 'owner')",
            (ids_b["B"], ids_b["A"]))
        conn.execute(
            "insert into public.assertions (id, left_kind, left_id, right_kind, right_id, relation, level, asserted_by) "
            "overriding system value values (121, 'listing', %s, 'listing', %s, 'not_same', 'work', 'owner')",
            (ids_b["C"], ids_b["B"]))
        derive(DB_B)
        check("row-order independence: assertions inserted in reverse physical order give the same partition",
              partition(conn, ids_b) == final_a,
              f"{partition(conn, ids_b)} vs {final_a}")

    routing_and_sweep()
    decision_40()
    residue_blocking()

    failed = [name for ok, name, _ in RESULTS if not ok]
    print(f"\nWP-9A gate: {len(RESULTS) - len(failed)}/{len(RESULTS)} PASS")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
