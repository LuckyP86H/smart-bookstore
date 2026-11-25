"""PR 7 gate — EN/ZH stratum, on scratch Postgres (never live).

Proves, against a REAL Postgres, the SQL-level parts of PR 7:

  1. scripts/catalogue/pathb_compare.sql applies verbatim (the ONE
     comparison implementation, unchanged in PR 7 except its header
     comment: the band logic itself is untouched).
  2. §3.2 rule 3 fold at SQL level: a pair whose trigram band is low
     but whose embedding band is high gets title band 'high' — the
     two correlated witnesses are folded into ONE comparison, never
     scored twice.
  3. OpenCC BEFORE trigram (§3.7): the traditional title 紅樓夢,
     normalised by the Python facets path (NFKC + OpenCC), has
     pg_trgm similarity 1.0 against the simplified reference key
     红楼梦 in the database — and, for contrast, the UNnormalised
     traditional string scores below 1.0 against the same key, which
     is the failure the normalisation ordering prevents.
  4. The serving alias/pinyin lookup shapes (the SQL bodies from
     worker/src/db/pathb.ts, copied verbatim): a listing author
     typed as pinyin ("Cao Xueqin", compacted "caoxueqin") finds the
     author through ref_authors.pinyin_key; the display author's
     pinyin key is found through its name_key. name_key is not
     unique, so the display lookup orders by pinyin_key NULLS LAST:
     the collision case below (two authors sharing one name_key,
     the NULL-pinyin row inserted first) must still return the
     non-null key — an unordered LIMIT 1 can pick the NULL row.

PR 7 adds NO migration: ref_authors.pinyin_key and
listing_facets.unified_book_number already exist (PR 2 series), and
ref_author_aliases is unchanged — so this gate uses labelled
replicas of those two tables only, in the PR 5/6 gate pattern.

Connection: ENZH_GATE_ADMIN env or defaults
host=127.0.0.1 port=54331 user=nobody dbname=postgres (the scratch
cluster; see the data dir's pg_bootstrap.sh).
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "catalogue"))

import facets  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
COMPARE_SQL = REPO / "scripts/catalogue/pathb_compare.sql"
ADMIN = os.environ.get(
    "ENZH_GATE_ADMIN", "host=127.0.0.1 port=54331 user=nobody dbname=postgres")
DBNAME = "sb_pr7_gate"

FAILURES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'}: {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        FAILURES.append(name)


SCAFFOLDING = """
create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

-- Labelled replicas (PR 2 shapes, only the columns PR 7 reads).
create table public.ref_authors (
  id bigint generated always as identity primary key,
  source text not null default 'openlibrary',
  source_key text not null,
  snapshot_id text not null,
  name text not null,
  name_key text,
  pinyin_key text,
  created_at timestamptz not null default now(),
  unique (source, source_key, snapshot_id)
);
create table public.ref_author_aliases (
  id bigint generated always as identity primary key,
  author_ref_id bigint not null references public.ref_authors(id) on delete cascade,
  alias text not null,
  alias_key text,
  script text,
  source text not null default 'wikidata',
  created_at timestamptz not null default now(),
  unique (author_ref_id, alias_key, source)
);
"""

# The alias-lookup SQL body from worker/src/db/pathb.ts
# (aliasAuthorNames), verbatim apart from psycopg's %s placeholders.
ALIAS_SQL = """
SELECT ra.name AS author_name, ra.pinyin_key AS pinyin_key
 FROM public.ref_authors ra
 WHERE ra.name_key = %s
    OR ra.pinyin_key = %s
    OR ra.pinyin_key = %s
    OR EXISTS (
      SELECT 1 FROM public.ref_author_aliases ala
      WHERE ala.author_ref_id = ra.id AND ala.alias_key = %s
    )
"""

# The display-pinyin SQL body from worker/src/db/pathb.ts
# (displayPinyinKey), verbatim apart from placeholders.
DISPLAY_PINYIN_SQL = """
SELECT ra.pinyin_key AS pinyin_key
 FROM public.ref_authors ra
 WHERE ra.name_key = %s
    OR EXISTS (
      SELECT 1 FROM public.ref_author_aliases ala
      WHERE ala.author_ref_id = ra.id AND ala.alias_key = %s
    )
 ORDER BY ra.pinyin_key NULLS LAST
 LIMIT 1
"""


def main() -> int:
    with psycopg.connect(ADMIN, autocommit=True) as admin:
        admin.execute(f"DROP DATABASE IF EXISTS {DBNAME}")
        admin.execute(f"CREATE DATABASE {DBNAME}")
    conn_str = ADMIN.replace("dbname=postgres", f"dbname={DBNAME}")
    with psycopg.connect(conn_str, autocommit=True) as conn:
        conn.execute(SCAFFOLDING)
        check("scaffolding applied (labelled replicas)", True)

        # 1. The shared comparison SQL, verbatim.
        conn.execute(COMPARE_SQL.read_text(encoding="utf-8"))
        check("pathb_compare.sql applies verbatim", True)

        # 2. Rule 3 fold: trigram low (0.50) + embedding high (0.92)
        #    -> title band 'high', exactly once.
        band = conn.execute(
            "SELECT pathb_title_band(0.50, 0.92)").fetchone()[0]
        check("pathb_title_band folds trgm+emb into the stronger band",
              band == "high", f"band={band}")
        band2 = conn.execute(
            "SELECT pathb_title_band(0.50, NULL)").fetchone()[0]
        check("pathb_title_band with no vector falls back to trigram",
              band2 == "low", f"band={band2}")

        # 3. OpenCC before trigram, end to end at SQL level.
        trad = "紅樓夢"
        simp_key = facets.normalize_text("红楼梦")
        norm_trad = facets.normalize_text(trad)
        sim_norm = conn.execute(
            "SELECT extensions.similarity(%s, %s)",
            (norm_trad, simp_key)).fetchone()[0]
        check("similarity(normalised traditional, simplified key) = 1.0",
              abs(sim_norm - 1.0) < 1e-9, f"similarity={sim_norm}")
        sim_raw = conn.execute(
            "SELECT extensions.similarity(%s, %s)",
            (trad, simp_key)).fetchone()[0]
        check("similarity(UNnormalised traditional, simplified key) < 1.0 "
              "(the failure OpenCC-first prevents)",
              sim_raw < 1.0, f"similarity={sim_raw}")

        # 4. Serving lookup shapes: pinyin + alias.
        conn.execute(
            "INSERT INTO public.ref_authors "
            "(source_key, snapshot_id, name, name_key, pinyin_key) "
            "VALUES ('/authors/OL1A', 'gate', '曹雪芹', '曹雪芹', 'cao xue qin')")
        author_id = conn.execute(
            "SELECT id FROM public.ref_authors").fetchone()[0]
        conn.execute(
            "INSERT INTO public.ref_author_aliases "
            "(author_ref_id, alias, alias_key, script, source) "
            "VALUES (%s, 'Cao Xueqin', 'cao xueqin', 'en', 'wikidata')",
            (author_id,))
        rows = conn.execute(
            ALIAS_SQL, ("cao xueqin", "cao xueqin", "caoxueqin",
                        "cao xueqin")).fetchall()
        check("alias lookup: pinyin-typed listing author finds the author",
              len(rows) == 1 and rows[0][0] == "曹雪芹"
              and rows[0][1] == "cao xue qin", f"rows={rows}")
        rows2 = conn.execute(
            ALIAS_SQL, ("cao xue qin", "cao xue qin", "caoxueqin",
                        "cao xue qin")).fetchall()
        check("alias lookup: syllable-spaced pinyin also finds the author",
              len(rows2) == 1, f"rows={rows2}")
        prow = conn.execute(
            DISPLAY_PINYIN_SQL, ("曹雪芹", "曹雪芹")).fetchone()
        check("display pinyin lookup: the Chinese display author's "
              "pinyin key is 'cao xue qin'",
              prow is not None and prow[0] == "cao xue qin",
              f"row={prow}")
        rows3 = conn.execute(
            ALIAS_SQL, ("lu xun", "lu xun", "luxun", "lu xun")).fetchall()
        check("alias lookup: an unrelated pinyin author finds nothing",
              rows3 == [], f"rows={rows3}")

        # 5. Display-pinyin collision: two ref_authors rows share
        #    one name_key; the NULL-pinyin row is inserted FIRST, so
        #    an unordered LIMIT 1 (sequential scan in insertion
        #    order) returns NULL and this check fails — the query's
        #    ORDER BY pinyin_key NULLS LAST must return the key.
        conn.execute(
            "INSERT INTO public.ref_authors "
            "(source_key, snapshot_id, name, name_key, pinyin_key) "
            "VALUES ('/authors/OL2A', 'gate', '王同名', '王同名', NULL)")
        conn.execute(
            "INSERT INTO public.ref_authors "
            "(source_key, snapshot_id, name, name_key, pinyin_key) "
            "VALUES ('/authors/OL3A', 'gate', '王同名', '王同名', "
            "'wang tong ming')")
        crow = conn.execute(
            DISPLAY_PINYIN_SQL, ("王同名", "王同名")).fetchone()
        check("display pinyin lookup: same-name collision returns the "
              "non-null pinyin key, not the first-inserted NULL row",
              crow is not None and crow[0] == "wang tong ming",
              f"row={crow}")

    print(f"GATE RESULT: {'FAIL' if FAILURES else 'PASS'} "
          f"({len(FAILURES)} failures)")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    raise SystemExit(main())
