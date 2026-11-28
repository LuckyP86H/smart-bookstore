"""Path B offline fitting harness (PR 4, plan §3.2/§3.4, Step 5).

Loads the slice + benchmark suites, generates candidates by blocking,
computes per-pair raw features, assigns comparison bands through the
ONE SQL implementation (``pathb_compare.sql``, loaded into a scratch
Postgres), fits Fellegi-Sunter weights by EM (unsupervised), applies
the term-frequency adjustment, chooses thresholds from MEASURED
precision on the calibration split, and evaluates the §3.4 gates on
held-out data.

Anti-leakage protocol (also stated in PATHB.md):

* EM is unsupervised -- it sees candidate-pair bands, never labels.
* Thresholds are chosen ONLY on the calibration split: B-pairs plus
  a deterministic fit half of B-mask (split by sha256(case_id)
  parity). B-pairs labels and fit-half labels are used for threshold
  selection and calibration checks, per §3.2 requirement 1
  ("harvested labels choose thresholds and check calibration").
* Gate metrics are reported on the held-out eval half of B-mask and
  on full B-open. B-open is never threshold-tuned per case.
* If eval-half auto-links < 1,000, precision is also reported on the
  full B-mask with thresholds frozen from the fit half, and that is
  disclosed in the report.
* A failed fitting round may change the MODEL (bands, weights,
  features) in round 2 -- never the eval protocol. Max two rounds.

Design decisions recorded here and in PATHB.md:

* Comparisons are edition-level pairs; a case's work score is the
  best non-work-vetoed edition-pair score over its candidate works.
  Edition vetoes remove a pair from edition claims but not from work
  evidence (a different volume/translation still evidences the work,
  §3.3); work vetoes remove the pair entirely.
* The embedding witness is work-level (recipe §6): a case is embedded
  with the same model and compared by cosine against reference-WORK
  vectors. For edition-edition pairs (B-pairs) the witness is
  'missing' by construction -- both editions of one work would share
  one work vector, so a work-vector cosine cannot grade edition
  pairs. The folded title band (§3.2 rule 3) therefore rests on
  trigram alone there, which the SQL fold handles naturally.
* pg_trgm neighbours come from Postgres similarity() over NORMALISED
  title strings (NFKC + OpenCC applied in Python before loading,
  §3.7); Python trigram Dice over the same normalised text is the
  scored similarity, and the harness cross-checks the SQL banding
  against the Python mirror of pathb_title_band on a fixed sample.

Usage:
    $DATA_DIR/venv/bin/python pathb.py [--round 1] [--no-pg-trgm]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent))

import facets  # noqa: E402

SEED = 20261122

FIELDS = [
    ("identifier", ["agree", "disjoint", "missing"]),
    ("title", ["high", "mid", "low", "none", "missing"]),
    ("author", ["agree", "alias", "partial", "conflict", "missing"]),
    ("year", ["exact", "near", "far", "distant", "missing"]),
    ("publisher", ["agree", "disagree", "missing"]),
    ("language", ["same", "overlap", "disjoint", "missing"]),
    ("pages", ["exact", "near", "far", "missing"]),
]
FIELD_NAMES = [name for name, _levels in FIELDS]
LEVEL_INDEX = {name: {lvl: i for i, lvl in enumerate(levels)}
               for name, levels in FIELDS}

# Band thresholds -- mirrored 1:1 from pathb_compare.sql
# (pathb_title_band). The SQL is authoritative at run time; this
# mirror exists for data-free unit tests and the cross-check.
_TRGM_BANDS = [(0.85, "high"), (0.65, "mid"), (0.40, "low")]
_EMB_BANDS = [(0.88, "high"), (0.78, "mid"), (0.65, "low")]
_BAND_RANK = {"missing": 0, "none": 1, "low": 2, "mid": 3, "high": 4}
_RANK_BAND = {v: k for k, v in _BAND_RANK.items()}


def _sim_band(sim, table):
    if sim is None:
        return "missing"
    for threshold, band in table:
        if sim >= threshold:
            return band
    return "none"


def title_band_from_sims(trgm, emb) -> str:
    """Folded title band: the STRONGER of the trigram and embedding
    bands (§3.2 rule 3 -- correlated witnesses counted once)."""
    a = _sim_band(trgm, _TRGM_BANDS)
    b = _sim_band(emb, _EMB_BANDS)
    if a == "missing" and b == "missing":
        return "missing"
    return _RANK_BAND[max(_BAND_RANK[a], _BAND_RANK[b])]



# Informative EM starting values for m (match) probabilities, per
# field, keyed by band. These are STARTING values only -- EM moves
# them freely; they encode the generic FS prior that matches usually
# agree on identifiers/titles/authors and sit close in year/pages.
M_INIT = [
    {"agree": 0.70, "disjoint": 0.05, "missing": 0.25},
    {"high": 0.60, "mid": 0.25, "low": 0.10, "none": 0.04,
     "missing": 0.01},
    {"agree": 0.55, "alias": 0.20, "partial": 0.12, "conflict": 0.08,
     "missing": 0.05},
    {"exact": 0.50, "near": 0.25, "far": 0.12, "distant": 0.05,
     "missing": 0.08},
    {"agree": 0.50, "disagree": 0.30, "missing": 0.20},
    {"same": 0.60, "overlap": 0.15, "disjoint": 0.10, "missing": 0.15},
    {"exact": 0.40, "near": 0.30, "far": 0.15, "missing": 0.15},
]

# ---------------------------------------------------------------------------
# Fellegi-Sunter EM (unsupervised)
# ---------------------------------------------------------------------------


def fit_em(pairs, u_probs, n_fields=None, max_iter=300, tol=1e-8,
           p_init=0.1, m_init=None, anchors=None):
    """Fit m-probabilities by EM over candidate-pair band tuples.

    ``pairs`` is a sequence of band tuples (one band string per
    field); ``u_probs`` is a list of per-field dicts band -> prob
    estimated from random pairs. Labels are never used. Returns
    m_probs, log2(m/u) weights, the fitted match prior, and the
    iteration count. Probabilities are floored and renormalised so
    unseen bands get small-but-finite weights.
    """
    fields = u_probs
    n_fields = n_fields or len(fields)
    levels = []
    for f in range(n_fields):
        lv = sorted(fields[f].keys())
        levels.append(lv)
    index = [{lvl: i for i, lvl in enumerate(lv)} for lv in levels]
    n = len(pairs)
    X = np.zeros((n, n_fields), dtype=np.int64)
    for f in range(n_fields):
        idx = index[f]
        X[:, f] = [idx.get(pair[f], idx.get("missing", 0))
                   for pair in pairs]
    U = np.zeros((n_fields, max(len(lv) for lv in levels)))
    M = np.zeros_like(U)
    for f in range(n_fields):
        lv = levels[f]
        u = np.array([max(fields[f].get(l, 0.0), 1e-5) for l in lv])
        U[f, : len(lv)] = u / u.sum()
        marginal = np.bincount(X[:, f], minlength=len(lv)) / max(n, 1)
        if m_init and m_init[f]:
            # Informative start (standard FS practice, cf. Splink):
            # on a BLOCKING-SELECTED pool the marginals are
            # agreement-heavy, so a marginal start collapses EM to
            # p_match = 1 with mush weights (reproduced data-free in
            # test_pathb.py). Starting m at plausible match behaviour
            # does NOT prevent that collapse: round 2 used this
            # informative start (m_init=M_INIT) and still collapsed
            # to p_match = 1.0, and the informative start collapses
            # identically on the test pool — see the diagnostic
            # appendix in PATHB.md and
            # test_em_collapses_on_blocking_selected_pool, which
            # covers both starts.
            init = np.array([max(m_init[f].get(l, 0.01), 1e-4)
                             for l in lv])
            m = init / init.sum()
        else:
            m = 0.5 * marginal + 0.5 * U[f, : len(lv)]
        M[f, : len(lv)] = m / m.sum()
    p = p_init
    prev_ll = None
    iterations = 0
    for iterations in range(1, max_iter + 1):
        log_m = np.zeros(n)
        log_u = np.zeros(n)
        for f in range(n_fields):
            k = len(levels[f])
            log_m += np.log(np.maximum(M[f, :k][X[:, f]], 1e-12))
            log_u += np.log(np.maximum(U[f, :k][X[:, f]], 1e-12))
        log_num = math.log(max(p, 1e-12)) + log_m
        log_den = np.logaddexp(log_num,
                               math.log(max(1 - p, 1e-12)) + log_u)
        g = np.exp(log_num - log_den)
        ll = float(log_den.sum())
        p = float(g.mean())
        for f in range(n_fields):
            if anchors and f in anchors:
                continue  # anchored: m stays at its seeded estimate
            k = len(levels[f])
            counts = np.bincount(X[:, f], weights=g,
                                 minlength=k) + 1e-4
            M[f, :k] = counts / counts.sum()
        if prev_ll is not None and abs(ll - prev_ll) < tol * max(1.0, abs(ll)):
            break
        prev_ll = ll
    m_probs, weights = [], []
    for f in range(n_fields):
        lv = levels[f]
        mp = {lvl: float(M[f, i]) for i, lvl in enumerate(lv)}
        up = {lvl: float(U[f, i]) for i, lvl in enumerate(lv)}
        m_probs.append(mp)
        weights.append({lvl: float(math.log2(max(mp[lvl], 1e-9)
                                             / max(up[lvl], 1e-9)))
                        for lvl in lv})
    return {"m_probs": m_probs, "u_probs":
            [{lvl: float(U[f, i]) for i, lvl in enumerate(levels[f])}
             for f in range(n_fields)],
            "weights": weights, "p_match": p,
            "iterations": iterations, "levels": levels}


# ---------------------------------------------------------------------------
# Threshold selection from measured precision
# ---------------------------------------------------------------------------


def choose_thresholds(calib, target_precision=0.99, min_links=30,
                      max_below_match_rate=0.01):
    """Pick (upper, lower) score thresholds from calibration pairs.

    ``calib`` is a list of (score, is_match). Upper: the LOWEST score
    whose at-or-above set has precision >= target with at least
    ``min_links`` pairs (maximises auto-links subject to precision);
    None when no score qualifies (the propose-only signal). Lower:
    the HIGHEST score whose at-or-below set has match rate <=
    ``max_below_match_rate`` with at least ``min_links`` pairs;
    falls back to the minimum score when nothing qualifies.
    """
    if not calib:
        return None, None
    ordered = sorted(calib, key=lambda t: -t[0])
    upper = None
    cum_n = 0
    cum_match = 0
    i = 0
    while i < len(ordered):
        j = i
        while j < len(ordered) and ordered[j][0] == ordered[i][0]:
            cum_n += 1
            cum_match += 1 if ordered[j][1] else 0
            j += 1
        if cum_n >= min_links and cum_match / cum_n >= target_precision:
            upper = ordered[i][0]
        i = j
    ascending = sorted(calib, key=lambda t: t[0])
    lower = None
    cum_n = 0
    cum_match = 0
    i = 0
    while i < len(ascending):
        j = i
        while j < len(ascending) and ascending[j][0] == ascending[i][0]:
            cum_n += 1
            cum_match += 1 if ascending[j][1] else 0
            j += 1
        if cum_n >= min_links and cum_match / cum_n <= max_below_match_rate:
            lower = ascending[i][0]
        i = j
    if lower is None:
        lower = ascending[0][0]
    if upper is not None and lower >= upper:
        lower = upper - 1e-9
    return upper, lower


# ---------------------------------------------------------------------------
# Data loading and record facets
# ---------------------------------------------------------------------------


def default_data_dir() -> Path:
    env = os.environ.get("DATA_DIR")
    if env:
        return Path(env).expanduser()
    return Path.home() / "workspace" / "review-scratch" / "smart-bookstore-p4-data"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log_progress(data_dir: Path, message: str) -> None:
    line = f"[{utc_now()}] pathb: {message}"
    print(line, flush=True)
    with open(data_dir / "progress.log", "a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def _read(path: Path):
    return pq.read_table(path).to_pylist()


class Catalogue:
    """Edition records with facets, for the slice and the full dump.

    The full catalogue parquets are far too large to load whole
    (15M authors / 42M works / 57M editions), so authors, works and
    editions are fetched by key through DuckDB, only for the keys a
    suite actually references. Slice-sized inputs are loaded whole.
    """

    def __init__(self, data_dir: Path):
        import duckdb
        self.data_dir = data_dir
        self.con = duckdb.connect()
        self.con.execute("SET threads=2")
        self.con.execute("SET memory_limit='3GB'")
        self.con.execute(f"SET temp_directory='{data_dir}'")
        self.author_names: dict = {}
        self.author_name_keys: dict = {}
        self.author_name_keys_base: dict = {}
        self.author_pinyin_keys: dict = {}
        self.work_authors: dict = {}
        self.work_titles: dict = {}
        # Wikidata alias harvest (PR 7, §3.7): the OL wikidata dump's
        # per-author labels/aliases across scripts, keyed by OL author
        # key. Merged into an author's name/pinyin keys whenever the
        # author is added (see add_authors), so cross-script forms --
        # including Wade-Giles forms carried as alias DATA -- take
        # part in author comparison. The dump is authors-only
        # (plan §1), so no work-title aliases come from it.
        self.wikidata_by_author: dict = {}
        wd_path = data_dir / "parquet" / "wikidata_authors.parquet"
        if wd_path.exists():
            for row in _read(wd_path):
                if row.get("ol_author_key"):
                    self.wikidata_by_author[row["ol_author_key"]] = row
        self.add_authors(_read(data_dir / "parquet" / "slice_authors.parquet"))
        for w in _read(data_dir / "parquet" / "slice_works.parquet"):
            self.work_authors[w["key"]] = list(w.get("author_keys") or [])
            self.work_titles[w["key"]] = w.get("title")

    def _fetch_by_keys(self, parquet_name: str, keys, table: str) -> list:
        keys = sorted({k for k in keys if k})
        if not keys:
            return []
        self.con.execute(f"CREATE OR REPLACE TEMP TABLE {table} (key VARCHAR)")
        self.con.executemany(f"INSERT INTO {table} VALUES (?)",
                             [(k,) for k in keys])
        path = self.data_dir / "parquet" / parquet_name
        rows = self.con.execute(
            f"SELECT t.* FROM read_parquet('{path}') t "
            f"JOIN {table} k ON k.key = t.key").fetchall()
        cols = [d[0] for d in self.con.description]
        return [dict(zip(cols, row)) for row in rows]

    def add_authors(self, authors: list) -> None:
        for a in authors:
            if a["key"] in self.author_names:
                continue
            names = [a.get("name"), a.get("personal_name")] \
                + list(a.get("alternate_names") or [])
            # The pre-PR-7 key set (OL author record only, no
            # wikidata merge, no pinyin): kept so the EN/ZH
            # evaluation can ablate each PR 7 witness's contribution
            # instead of asserting it (enzh_eval.py).
            base_keys = {facets.author_name_key(n) for n in names if n}
            base_keys.discard("")
            self.author_name_keys_base[a["key"]] = base_keys
            wd = self.wikidata_by_author.get(a["key"])
            if wd:
                names += [wd.get("label_en"), wd.get("label_zh")] \
                    + list(wd.get("aliases_en") or []) \
                    + list(wd.get("aliases_zh") or [])
            keys = {facets.author_name_key(n) for n in names if n}
            keys.discard("")
            # Pinyin keys (§3.7, PR 7): for every name form, the
            # pinyin forms of its CJK forms plus the compact form of
            # its Latin forms, so "曹雪芹" and "Cao Xueqin" meet on
            # "caoxueqin" inside author_verdict.
            pinyin: set = set()
            for n in names:
                if not n:
                    continue
                pinyin |= facets.pinyin_keys(n)
                if not facets._CJK_RE.search(str(n)):
                    compact = facets.compact_latin_key(n)
                    if compact:
                        pinyin.add(compact)
            self.author_names[a["key"]] = a.get("name") or a.get("personal_name")
            self.author_name_keys[a["key"]] = keys
            self.author_pinyin_keys[a["key"]] = pinyin

    def ensure_authors(self, author_keys) -> None:
        missing = [k for k in author_keys if k not in self.author_names]
        if missing:
            self.add_authors(self._fetch_by_keys(
                "authors.parquet", missing, "pathb_author_keys"))

    def ensure_works(self, work_keys) -> None:
        missing = [k for k in work_keys if k not in self.work_authors]
        if not missing:
            return
        for w in self._fetch_by_keys("works.parquet", missing,
                                     "pathb_work_keys"):
            self.work_authors[w["key"]] = list(w.get("author_keys") or [])
            self.work_titles[w["key"]] = w.get("title")

    def fetch_editions(self, edition_keys) -> dict:
        rows = self._fetch_by_keys("editions.parquet", edition_keys,
                                   "pathb_edition_keys")
        return {r["key"]: r for r in rows}

    def edition_record(self, e: dict) -> dict:
        title = e.get("title") or self.work_titles.get(e.get("work_key"))
        f = facets.parse_facets(title, e.get("subtitle"),
                                e.get("edition_name"),
                                e.get("languages"))
        author_keys = self.work_authors.get(e.get("work_key"), [])
        name_keys = set()
        base_name_keys = set()
        pinyin_keys = set()
        for k in author_keys:
            name_keys |= self.author_name_keys.get(k, set())
            base_name_keys |= self.author_name_keys_base.get(k, set())
            pinyin_keys |= self.author_pinyin_keys.get(k, set())
        ids = set()
        for v in (e.get("isbn_13") or []):
            ids.add("isbn:" + str(v).strip())
        for v in (e.get("lccn") or []):
            ids.add("lccn:" + str(v).strip().lower())
        for v in (e.get("oclc_numbers") or []):
            ids.add("oclc:" + str(v).strip())
        # Unified Book Number (§3.1/§3.2, PR 7): a witness identifier
        # when a source carries one. The OL editions dump carries no
        # UBN field (verified against the parsed schema), so this is
        # empty for dump-sourced records today; listing-side records
        # (B-shelf, merchant facets) are where the value exists.
        ubn_raw = e.get("unified_book_number")
        for v in ([ubn_raw] if isinstance(ubn_raw, str)
                  else list(ubn_raw or [])):
            ident = facets.ubn_identifier(v)
            if ident:
                ids.add(ident)
        publishers = e.get("publishers") or []
        return {
            "key": e["key"],
            "work_key": e.get("work_key"),
            "title": title,
            "facets": f,
            "trigrams": facets.trigram_set(
                " ".join(p for p in (title, e.get("subtitle")) if p)),
            "author_keys": author_keys,
            "author_name_keys": name_keys,
            "author_name_keys_base": base_name_keys,
            "author_pinyin_keys": pinyin_keys,
            "publish_year": e.get("publish_year"),
            "publisher_norm": (facets.normalize_text(publishers[0])
                               if publishers else None),
            "number_of_pages": e.get("number_of_pages"),
            "languages": list(e.get("languages") or []),
            "identifiers": ids,
        }

    def case_record(self, case: dict, suite: str) -> dict:
        f = facets.parse_facets(case.get("title"), case.get("subtitle"),
                                None, case.get("languages"))
        author_keys = list(case.get("author_keys") or [])
        name_keys = set()
        base_name_keys = set()
        pinyin_keys = set()
        for k in author_keys:
            name_keys |= self.author_name_keys.get(k, set())
            base_name_keys |= self.author_name_keys_base.get(k, set())
            pinyin_keys |= self.author_pinyin_keys.get(k, set())
        publishers = case.get("publishers") or []
        # Benchmark cases mask ISBNs by construction, but a case may
        # carry a Unified Book Number (B-shelf-style rows): it is a
        # witness identifier, not masked and never a join key.
        case_ids = set()
        ubn_raw = case.get("unified_book_number")
        for v in ([ubn_raw] if isinstance(ubn_raw, str)
                  else list(ubn_raw or [])):
            ident = facets.ubn_identifier(v)
            if ident:
                case_ids.add(ident)
        return {
            "key": f"{suite}:{case['case_id']}",
            "case_id": case["case_id"],
            "suite": suite,
            "work_key": case.get("true_work_key"),
            "true_edition_key": case.get("true_edition_key"),
            "title": case.get("title"),
            "facets": f,
            "trigrams": facets.trigram_set(
                " ".join(p for p in (case.get("title"),
                                     case.get("subtitle")) if p)),
            "author_keys": author_keys,
            "author_name_keys": name_keys,
            "author_name_keys_base": base_name_keys,
            "author_pinyin_keys": pinyin_keys,
            "publish_year": case.get("publish_year"),
            "publisher_norm": (facets.normalize_text(publishers[0])
                               if publishers else None),
            "number_of_pages": case.get("number_of_pages"),
            "languages": list(case.get("languages") or []),
            "identifiers": case_ids,
            "stratum": case.get("stratum"),
            # True = the book has an ISBN (withheld from the case),
            # False = it genuinely has none, None = not recorded.
            # Carried for per-stratum reporting (B-shelf's no-ISBN
            # stratum, WP-H2); no comparison or blocking reads it.
            "isbn_masked": case.get("isbn_masked"),
        }


def author_verdict(a: dict, b: dict) -> str:
    """agree | alias | partial | conflict | missing (alias-aware)."""
    ka, kb = set(a["author_keys"]), set(b["author_keys"])
    if ka and kb and ka & kb:
        return "agree"
    na, nb = a["author_name_keys"], b["author_name_keys"]
    if na and nb and na & nb:
        return "alias"
    # Pinyin evidence (§3.7, PR 7): a Chinese name and its pinyin
    # romanisation (e.g. a merchant-typed "Cao Xueqin" against the
    # reference's 曹雪芹) meet on the pinyin key set. This is alias
    # evidence, never 'agree': romanisation is many-to-one.
    pa, pb = a.get("author_pinyin_keys") or set(), \
        b.get("author_pinyin_keys") or set()
    if pa and pb and pa & pb:
        return "alias"
    if na and nb:
        tokens_a = set()
        tokens_b = set()
        for n in na:
            tokens_a |= set(n.split())
        for n in nb:
            tokens_b |= set(n.split())
        shared = {t for t in tokens_a & tokens_b if len(t) >= 3}
        if shared:
            return "partial"
    if (ka or na) and (kb or nb):
        return "conflict"
    return "missing"


def id_state(a: dict, b: dict) -> str:
    ia, ib = a["identifiers"], b["identifiers"]
    if ia and ib:
        return "agree" if ia & ib else "disjoint"
    if ia or ib:
        return "missing"
    return "missing"


def pair_features(a: dict, b: dict, emb_cos) -> dict:
    """Raw feature row consumed by pathb_compare.sql."""
    fa, fb = a["facets"], b["facets"]
    return {
        "id_state": id_state(a, b),
        "title_trgm": facets.trigram_similarity(a["trigrams"],
                                                b["trigrams"]),
        "title_emb": emb_cos,
        "author_verdict": author_verdict(a, b),
        "year_a": a["publish_year"], "year_b": b["publish_year"],
        "publisher_a": a["publisher_norm"],
        "publisher_b": b["publisher_norm"],
        "lang_relation": facets.language_relation(a["languages"],
                                                  b["languages"]),
        "pages_a": a["number_of_pages"], "pages_b": b["number_of_pages"],
        "part_a": fa["part_key"], "part_b": fb["part_key"],
        "companion_a": fa["is_companion"],
        "companion_b": fb["is_companion"],
        "abridged_a": fa["is_abridged"], "abridged_b": fb["is_abridged"],
        "stmt_a": fa["edition_statement"],
        "stmt_b": fb["edition_statement"],
        "shared_tokens": a["facets"]["tokens"] & b["facets"]["tokens"],
    }


# ---------------------------------------------------------------------------
# SQL banding (the one comparison implementation, applied in bulk)
# ---------------------------------------------------------------------------

PG_DSN = dict(host=os.environ.get("PATHB_PG_HOST", "127.0.0.1"),
              port=int(os.environ.get("PATHB_PG_PORT", "54331")),
              user=os.environ.get("PATHB_PG_USER", "postgres"),
              dbname=os.environ.get("PATHB_PG_DB", "postgres"))


def pg_connect():
    import psycopg
    return psycopg.connect(**PG_DSN)


def apply_sql_bands(conn, feature_rows: list) -> list:
    """Run pathb_bands() over feature rows set-wise; returns band
    dicts (incl. veto arrays) aligned with the input order."""
    sql_path = Path(__file__).with_name("pathb_compare.sql")
    conn.execute(sql_path.read_text(encoding="utf-8"))
    conn.execute("DROP TABLE IF EXISTS pathb_features")
    conn.execute("""
        CREATE TEMP TABLE pathb_features (
            ord integer, id_state text, title_trgm double precision,
            title_emb double precision, author_verdict text,
            year_a integer, year_b integer, publisher_a text,
            publisher_b text, lang_relation text, pages_a integer,
            pages_b integer, part_a text, part_b text,
            companion_a boolean, companion_b boolean,
            abridged_a boolean, abridged_b boolean,
            stmt_a text, stmt_b text)
    """)
    cols = ["id_state", "title_trgm", "title_emb", "author_verdict",
            "year_a", "year_b", "publisher_a", "publisher_b",
            "lang_relation", "pages_a", "pages_b", "part_a", "part_b",
            "companion_a", "companion_b", "abridged_a", "abridged_b",
            "stmt_a", "stmt_b"]
    with conn.cursor() as cur:
        with cur.copy("COPY pathb_features FROM STDIN") as copy:
            for i, row in enumerate(feature_rows):
                copy.write_row([i] + [row[c] for c in cols])
    out = [None] * len(feature_rows)
    with conn.cursor() as cur:
        cur.execute("""
            SELECT f.ord, b.identifier_band, b.title_band, b.author_band,
                   b.year_band, b.publisher_band, b.language_band,
                   b.pages_band, b.work_veto, b.edition_veto
            FROM pathb_features f
            CROSS JOIN LATERAL pathb_bands(
                f.id_state, f.title_trgm, f.title_emb, f.author_verdict,
                f.year_a, f.year_b, f.publisher_a, f.publisher_b,
                f.lang_relation, f.pages_a, f.pages_b, f.part_a, f.part_b,
                f.companion_a, f.companion_b, f.abridged_a, f.abridged_b,
                f.stmt_a, f.stmt_b) b
            ORDER BY f.ord
        """)
        for row in cur.fetchall():
            out[row[0]] = {
                "identifier": row[1], "title": row[2], "author": row[3],
                "year": row[4], "publisher": row[5], "language": row[6],
                "pages": row[7], "work_veto": list(row[8] or []),
                "edition_veto": list(row[9] or []),
            }
    conn.execute("DROP TABLE IF EXISTS pathb_features")
    return out


def pg_trgm_neighbours(conn, cases: list, editions: list,
                       threshold: float = 0.3, per_case: int = 30) -> dict:
    """Blocking neighbours from Postgres similarity() over NORMALISED
    titles. Returns {case_key: [(edition_key, sim), ...]}."""
    conn.execute("DROP TABLE IF EXISTS pathb_case_titles")
    conn.execute("DROP TABLE IF EXISTS pathb_ed_titles")
    conn.execute("CREATE TEMP TABLE pathb_case_titles "
                 "(key text, norm text)")
    conn.execute("CREATE TEMP TABLE pathb_ed_titles "
                 "(key text, norm text)")
    with conn.cursor() as cur:
        with cur.copy("COPY pathb_case_titles FROM STDIN") as copy:
            for c in cases:
                copy.write_row([c["key"],
                                facets.normalize_text(c["title"])])
        with cur.copy("COPY pathb_ed_titles FROM STDIN") as copy:
            for e in editions:
                copy.write_row([e["key"],
                                facets.normalize_text(e["title"])])
    conn.execute("CREATE INDEX ON pathb_ed_titles USING gist "
                 "(norm gist_trgm_ops)")
    out: dict = defaultdict(list)
    with conn.cursor() as cur:
        # The % operator + set_limit is what engages the GiST trigram
        # index; a bare similarity() > x predicate seq-scans per case.
        # <-> is the index-assisted KNN distance for ordering.
        cur.execute("SELECT set_limit(%s::real)", (threshold,))
        cur.execute("""
            SELECT c.key, e.key, similarity(c.norm, e.norm) AS sim
            FROM pathb_case_titles c
            CROSS JOIN LATERAL (
                SELECT key, norm FROM pathb_ed_titles e
                WHERE e.norm %% c.norm
                ORDER BY e.norm <-> c.norm, e.key
                LIMIT %s
            ) e
        """, (per_case,))
        for case_key, ed_key, sim in cur.fetchall():
            out[case_key].append((ed_key, float(sim)))
    conn.execute("DROP TABLE IF EXISTS pathb_case_titles")
    conn.execute("DROP TABLE IF EXISTS pathb_ed_titles")
    return out


# ---------------------------------------------------------------------------
# Blocking (candidate generation)
# ---------------------------------------------------------------------------


class Blocker:
    def __init__(self, editions: list):
        self.editions = {e["key"]: e for e in editions}
        self.by_author: dict = defaultdict(set)
        self.by_token: dict = defaultdict(set)
        self.by_work: dict = defaultdict(list)
        for e in editions:
            for k in e["author_keys"]:
                self.by_author[k].add(e["key"])
            for t in e["facets"]["tokens"]:
                self.by_token[t].add(e["key"])
            self.by_work[e["work_key"]].append(e["key"])

    def candidates(self, case: dict, extra_keys=(), cap: int = 150,
                   per_work: int = 10) -> list:
        scored: dict = {}
        for k in case["author_keys"]:
            for ek in self.by_author.get(k, ()):
                scored[ek] = scored.get(ek, 0.0) + 2.0
        overlap: Counter = Counter()
        for t in case["facets"]["tokens"]:
            for ek in self.by_token.get(t, ()):
                overlap[ek] += 1
        for ek, n in overlap.items():
            scored[ek] = scored.get(ek, 0.0) + float(n)
        for ek in extra_keys:
            if ek in self.editions:
                scored[ek] = scored.get(ek, 0.0) + 1.5
        ranked = sorted(scored.items(), key=lambda kv: (-kv[1], kv[0]))
        out, per_work_count = [], Counter()
        for ek, _s in ranked:
            wk = self.editions[ek]["work_key"]
            if per_work_count[wk] >= per_work:
                continue
            per_work_count[wk] += 1
            out.append(ek)
            if len(out) >= cap:
                break
        return out


# ---------------------------------------------------------------------------
# Term-frequency adjustment (§3.2 requirement 2)
# ---------------------------------------------------------------------------


class TermFreq:
    """Document frequencies of title tokens over the reference."""

    def __init__(self, editions: list):
        self.n = len(editions)
        df: Counter = Counter()
        for e in editions:
            for t in e["facets"]["tokens"]:
                df[t] += 1
        self.df = df

    def adjustment(self, shared_tokens: set, title_band: str) -> float:
        """Rare shared tokens count for more. Applies only when the
        title actually agrees (band high/mid): the adjustment is
        log2((N+1)/(df_min+1)) - 6, clamped to [-3, +3], where df_min
        is the document frequency of the RAREST shared token."""
        if title_band not in ("high", "mid") or not shared_tokens:
            return 0.0
        df_min = min(self.df.get(t, 0) for t in shared_tokens)
        raw = math.log2((self.n + 1) / (df_min + 1)) - 6.0
        return max(-3.0, min(3.0, raw))


# ---------------------------------------------------------------------------
# Embeddings (work vectors + case vectors via embed_works)
# ---------------------------------------------------------------------------


def load_work_embeddings(data_dir: Path):
    path = data_dir / "out" / "ref_work_embeddings.parquet"
    if not path.exists():
        return None
    table = pq.read_table(path)
    keys = table.column("work_key").to_pylist()
    vecs = np.array(table.column("embedding").to_pylist(),
                    dtype=np.float32)
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return keys, vecs / norms


def embed_case_texts(data_dir: Path, cases: list) -> dict:
    """Embed case recipe texts (title + author names), checkpointed
    per batch under out/case_embed_ckpt/. Returns {case_key: vector}
    or {} when the Workers AI call is unavailable."""
    ckpt_dir = data_dir / "out" / "case_embed_ckpt"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    out_path = data_dir / "out" / "case_embeddings.parquet"
    done = {}
    if out_path.exists():
        table = pq.read_table(out_path)
        for k, v in zip(table.column("case_key").to_pylist(),
                        table.column("embedding").to_pylist()):
            done[k] = np.array(v, dtype=np.float32)
    pending = [c for c in cases if c["key"] not in done]
    if pending:
        try:
            # Since WP-H2 embed_works imports everywhere (credentials
            # are attached per call, not at import). Off the VM with
            # no $CLOUDFLARE_API_TOKEN, verify_token() raises before
            # any request, which degrades to {} exactly like a failed
            # Workers AI call (the docstring's promise), not a crash
            # of run_fitting. Off the VM WITH $CLOUDFLARE_API_TOKEN
            # set, this run does call Workers AI (verify, F7 probe,
            # then the embed batches). The import stays inside the
            # try so any import-time failure degrades the same way.
            import embed_works

            embed_works.verify_token()
            embed_works.assert_model_identity()
        except Exception as err:  # noqa: BLE001 - ANN off, disclosed
            log_progress(data_dir,
                         f"case embeddings unavailable ({err}); "
                         "ANN blocking disabled")
            return {}
        batch_size = 32
        import pyarrow as pa
        for start in range(0, len(pending), batch_size):
            batch = pending[start:start + batch_size]
            texts = []
            for c in batch:
                texts.append(embed_works.build_recipe(
                    c["title"], list(c.get("author_names") or []), []))
            vectors, _usage = embed_works.embed_batch(texts)
            for c, v in zip(batch, vectors):
                done[c["key"]] = np.array(v, dtype=np.float32)
            keys = sorted(done)
            table = pa.table({
                "case_key": keys,
                "embedding": [done[k].tolist() for k in keys],
            })
            pq.write_table(table, out_path)
        log_progress(data_dir,
                     f"case embeddings: {len(done)} vectors cached")
    return done


# ---------------------------------------------------------------------------
# Scoring and evaluation
# ---------------------------------------------------------------------------


def band_tuple(bands: dict) -> tuple:
    return tuple(bands[name] for name in FIELD_NAMES)


def score_pair(bands: dict, weights: list, tf_adj: float) -> float:
    total = tf_adj
    for f, name in enumerate(FIELD_NAMES):
        total += weights[f].get(bands[name], 0.0)
    return total


def posterior(score: float, p_match: float) -> float:
    log_odds = score + math.log2(p_match / max(1e-9, 1 - p_match))
    if log_odds >= 0:
        return 1.0 / (1.0 + 2.0 ** (-log_odds))
    z = 2.0 ** log_odds
    return z / (1.0 + z)


def split_fit_eval(cases: list) -> tuple:
    """Deterministic split by sha256(case_id) parity (anti-leakage)."""
    fit, ev = [], []
    for c in cases:
        digest = hashlib.sha256(c["case_id"].encode()).hexdigest()
        (fit if int(digest, 16) % 2 == 0 else ev).append(c)
    return fit, ev


def evaluate_cases(case_results: list, upper, lower) -> dict:
    """Case-level metrics from per-case best-work outcomes.

    Each item: {true_work, best_work, best_score, recalled}."""
    n = len(case_results)
    recalled = sum(1 for r in case_results if r["recalled"])
    auto = [r for r in case_results
            if upper is not None and r["best_score"] is not None
            and r["best_score"] >= upper]
    auto_correct = sum(1 for r in auto if r["best_work"] == r["true_work"])
    band = [r for r in case_results
            if r["best_score"] is not None and lower is not None
            and lower <= r["best_score"]
            and (upper is None or r["best_score"] < upper)]
    return {
        "n_cases": n,
        "candidate_recall": (recalled / n) if n else 0.0,
        "n_auto_links": len(auto),
        "n_auto_correct": auto_correct,
        "auto_link_precision": (auto_correct / len(auto)) if auto else None,
        "band_share": (len(band) / n) if n else 0.0,
        "n_band": len(band),
    }


def calibration_bins(scored_pairs: list, p_match: float, n_bins: int = 10):
    """scored_pairs: [(score, is_match)]. Bins by posterior."""
    bins = []
    items = sorted(scored_pairs, key=lambda t: posterior(t[0], p_match))
    if not items:
        return bins
    per = max(1, len(items) // n_bins)
    for start in range(0, len(items), per):
        chunk = items[start:start + per]
        if not chunk:
            continue
        mean_pred = sum(posterior(s, p_match) for s, _m in chunk) / len(chunk)
        empirical = sum(1 for _s, m in chunk if m) / len(chunk)
        bins.append({"n": len(chunk), "mean_predicted": mean_pred,
                     "empirical_rate": empirical,
                     "score_min": chunk[0][0], "score_max": chunk[-1][0]})
    return bins


def render_calibration_svg(bins: list, path: Path) -> None:
    """Hand-generated SVG calibration plot (no matplotlib dependency):
    empirical match rate vs mean predicted probability, with the
    diagonal. Built only from the measured bins passed in."""
    W, H, PAD = 560, 420, 52
    def x(v):
        return PAD + v * (W - 2 * PAD)
    def y(v):
        return H - PAD - v * (H - 2 * PAD)
    pts = " ".join(f"{x(b['mean_predicted']):.1f},{y(b['empirical_rate']):.1f}"
                   for b in bins)
    circles = "\n".join(
        f'<circle cx="{x(b["mean_predicted"]):.1f}" '
        f'cy="{y(b["empirical_rate"]):.1f}" r="4.5" '
        f'fill="var(--hatch-widget-accent, #4c78a8)">'
        f"<title>bin n={b['n']} predicted={b['mean_predicted']:.3f} "
        f"empirical={b['empirical_rate']:.3f}</title></circle>"
        for b in bins)
    ticks = "\n".join(
        f'<text x="{x(v):.0f}" y="{H - PAD + 18}" font-size="10" '
        f'text-anchor="middle" fill="currentColor">{v:.2f}</text>'
        f'<text x="{PAD - 8}" y="{y(v) + 3:.0f}" font-size="10" '
        f'text-anchor="end" fill="currentColor">{v:.2f}</text>'
        f'<line x1="{x(v):.0f}" y1="{PAD}" x2="{x(v):.0f}" '
        f'y2="{H - PAD}" stroke="currentColor" opacity="0.12"/>'
        f'<line x1="{PAD}" y1="{y(v):.0f}" x2="{W - PAD}" '
        f'y2="{y(v):.0f}" stroke="currentColor" opacity="0.12"/>'
        for v in (0.0, 0.25, 0.5, 0.75, 1.0))
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-label="Path B calibration plot">
<rect x="0" y="0" width="{W}" height="{H}" fill="transparent"/>
<text x="{W // 2}" y="22" font-size="14" text-anchor="middle" fill="currentColor">Path B calibration — predicted vs empirical match rate</text>
<line x1="{x(0):.0f}" y1="{y(0):.0f}" x2="{x(1):.0f}" y2="{y(1):.0f}" stroke="currentColor" opacity="0.45" stroke-dasharray="5 4"/>
{ticks}
<polyline points="{pts}" fill="none" stroke="var(--hatch-widget-accent, #4c78a8)" stroke-width="2"/>
{circles}
<text x="{W // 2}" y="{H - 8}" font-size="11" text-anchor="middle" fill="currentColor">mean predicted probability (bin)</text>
<text x="14" y="{H // 2}" font-size="11" text-anchor="middle" fill="currentColor" transform="rotate(-90 14 {H // 2})">empirical match rate</text>
</svg>
"""
    path.write_text(svg, encoding="utf-8")


# ---------------------------------------------------------------------------
# Fitting pipeline
# ---------------------------------------------------------------------------


def band_pools(conn, pools: dict) -> dict:
    """Compute bands for every pool's feature rows (chunked SQL)."""
    out = {}
    for name, rows in pools.items():
        bands = []
        for start in range(0, len(rows), 50000):
            bands.extend(apply_sql_bands(conn, rows[start:start + 50000]))
        out[name] = bands
    return out


def best_per_case(case_keys: list, pair_rows: list) -> dict:
    """pair_rows: [{case_key, work_key, score, work_veto}] ->
    {case_key: (best_work, best_score)} over non-work-vetoed pairs."""
    best: dict = {}
    for r in pair_rows:
        if r["work_veto"]:
            continue
        cur = best.get(r["case_key"])
        if cur is None or r["score"] > cur[1]:
            best[r["case_key"]] = (r["work_key"], r["score"])
    return best


def load_reference_completion(cat: "Catalogue", data_dir: Path,
                              suites: dict, per_work_cap: int = 25) -> list:
    """Complete the reference so the masked suites' answers are present.

    B-mask / B-enzh were sampled from the full catalogue (PR 1:
    "slice membership irrelevant"), so only 232/5,000 B-mask true
    works sit in the Postgres slice -- a slice-only reference makes
    the §3.4 candidate-recall gate unreachable by construction and
    contradicts the suites' own contract (BASELINES.md §4.2: B-mask
    is the "answer present in the reference" suite). The fitted
    reference is therefore the slice PLUS every edition (capped per
    work, evenly spaced by year like slice.py) of each B-mask /
    B-enzh true work, minus any work on the B-open exclusion list
    (B-open's answers must stay absent). No labels are used: only
    suite membership, which is the suites' design, not information
    about any pair.
    """
    wanted = set()
    for suite in ("b_mask", "b_enzh"):
        for case in suites[suite]:
            if case.get("work_key"):
                wanted.add(case["work_key"])
    excluded_path = data_dir / "out" / "bopen_excluded_work_keys.txt"
    excluded = set()
    if excluded_path.exists():
        excluded = {line.strip() for line in
                    excluded_path.read_text(encoding="utf-8").splitlines()
                    if line.strip()}
    blocked = wanted & excluded
    wanted -= excluded
    log_progress(data_dir, f"reference completion: {len(wanted)} works "
                           f"({len(blocked)} B-open-excluded works kept out)")
    cat.ensure_works(wanted)
    cat.ensure_authors({k for wk in wanted
                        for k in cat.work_authors.get(wk, [])})
    con = cat.con
    con.execute("CREATE OR REPLACE TEMP TABLE completion_works (key VARCHAR)")
    rows = [(k,) for k in sorted(wanted)]
    if rows:
        con.executemany("INSERT INTO completion_works VALUES (?)", rows)
    path = data_dir / "parquet" / "editions.parquet"
    ed_rows = con.execute(
        f"SELECT e.* FROM read_parquet('{path}') e "
        "JOIN completion_works k ON k.key = e.work_key "
        "ORDER BY e.work_key, e.publish_year NULLS LAST, e.key").fetchall()
    cols = [d[0] for d in con.description]
    by_work: dict = defaultdict(list)
    for row in ed_rows:
        by_work[dict(zip(cols, row))["work_key"]].append(dict(zip(cols, row)))
    records = []
    for wk in sorted(by_work):
        eds = by_work[wk]
        if len(eds) > per_work_cap:
            step = len(eds) / per_work_cap
            eds = [eds[int(i * step)] for i in range(per_work_cap)]
        for e in eds:
            records.append(cat.edition_record(e))
    log_progress(data_dir, f"reference completion: {len(records)} editions "
                           f"from {len(by_work)} works")
    return records



def run_fitting(data_dir: Path, round_label: str = "round1",
                use_pg_trgm: bool = True, use_ann: bool = True,
                estimator: str = "em") -> dict:
    rng = random.Random(SEED)
    cat = Catalogue(data_dir)
    slice_editions_raw = _read(data_dir / "parquet" / "slice_editions.parquet")
    editions = [cat.edition_record(e) for e in slice_editions_raw]
    ed_by_key = {e["key"]: e for e in editions}
    log_progress(data_dir, f"slice records: {len(editions)} editions")

    suites = {}
    for suite, fname in (("b_mask", "b_mask"), ("b_open", "b_open"),
                         ("b_enzh", "b_enzh")):
        raw = _read(data_dir / "parquet" / "benchmarks" / f"{fname}.parquet")
        suites[suite] = [cat.case_record(c, suite) for c in raw]
    all_cases = suites["b_mask"] + suites["b_open"] + suites["b_enzh"]
    cat.ensure_authors({k for c in all_cases for k in c["author_keys"]})
    for c in all_cases:
        c["author_names"] = [cat.author_names.get(k) or ""
                             for k in c["author_keys"]]
    completion = load_reference_completion(cat, data_dir, suites)
    seen_keys = {e["key"] for e in editions}
    editions = editions + [e for e in completion
                           if e["key"] not in seen_keys]
    ed_by_key = {e["key"]: e for e in editions}
    log_progress(data_dir, f"reference completed: {len(editions)} editions")
    fit_cases, eval_cases = split_fit_eval(suites["b_mask"])
    log_progress(data_dir, f"B-mask split: fit={len(fit_cases)} "
                           f"eval={len(eval_cases)}")

    # --- embeddings (ANN blocking + embedding witness) ---
    work_emb = load_work_embeddings(data_dir) if use_ann else None
    ann_enabled = work_emb is not None
    work_row = {}
    case_vecs: dict = {}
    if ann_enabled:
        keys, mat = work_emb
        work_row = {k: i for i, k in enumerate(keys)}
        case_vecs = embed_case_texts(data_dir, all_cases)
        if not case_vecs:
            ann_enabled = False
    log_progress(data_dir, f"ANN enabled: {ann_enabled}")

    def emb_cos(case: dict, work_key) -> float | None:
        if not ann_enabled or work_key not in work_row:
            return None
        v = case_vecs.get(case["key"])
        if v is None:
            return None
        norm = float(np.linalg.norm(v))
        if norm == 0:
            return None
        return float(np.dot(v / norm, mat[work_row[work_key]]))

    def ann_edition_keys(case: dict, top_works: int = 20) -> list:
        if not ann_enabled or case["key"] not in case_vecs:
            return []
        v = case_vecs[case["key"]]
        norm = float(np.linalg.norm(v))
        if norm == 0:
            return []
        sims = mat @ (v / norm)
        top = np.argsort(-sims)[:top_works]
        keys_out = []
        blocker_works = blocker.by_work
        for i in top:
            for ek in blocker_works.get(keys[int(i)], [])[:4]:
                keys_out.append(ek)
        return keys_out

    # --- blocking ---
    blocker = Blocker(editions)
    conn = pg_connect()
    trgm_neighbours: dict = {}
    if use_pg_trgm:
        trgm_neighbours = pg_trgm_neighbours(conn, all_cases, editions)
        log_progress(data_dir, "pg_trgm neighbours computed for "
                               f"{len(trgm_neighbours)} cases")
    candidates: dict = {}
    for case in all_cases:
        extra = [ek for ek, _s in trgm_neighbours.get(case["key"], [])]
        extra += ann_edition_keys(case)
        candidates[case["key"]] = blocker.candidates(case, extra_keys=extra)

    def case_pairs(cases: list) -> list:
        rows = []
        for case in cases:
            for ek in candidates[case["key"]]:
                ed = ed_by_key[ek]
                rows.append({"case": case, "edition": ed,
                             "work_key": ed["work_key"]})
        return rows

    fit_pairs = case_pairs(fit_cases)
    eval_pairs = case_pairs(eval_cases)
    open_pairs = case_pairs(suites["b_open"])
    enzh_pairs = case_pairs(suites["b_enzh"])

    # --- B-pairs (edition-edition; embedding witness missing) ---
    pairs_raw = _read(data_dir / "parquet" / "benchmarks" / "b_pairs.parquet")
    needed = {p["edition_key_a"] for p in pairs_raw} \
        | {p["edition_key_b"] for p in pairs_raw}
    raw_editions = cat.fetch_editions(needed)
    cat.ensure_works({e.get("work_key") for e in raw_editions.values()})
    cat.ensure_authors({k for e in raw_editions.values()
                        for k in cat.work_authors.get(e.get("work_key"), [])})
    pair_editions = {k: cat.edition_record(e)
                     for k, e in raw_editions.items()}
    bpairs = []
    for p in pairs_raw:
        a = pair_editions.get(p["edition_key_a"])
        b = pair_editions.get(p["edition_key_b"])
        if a is None or b is None:
            continue
        bpairs.append({"a": a, "b": b, "label": int(p["label"]),
                       "stratum": p["stratum"], "case_id": p["case_id"]})
    log_progress(data_dir, f"B-pairs resolved: {len(bpairs)}")

    # --- random pairs for u-probabilities ---
    tf = TermFreq(editions)
    slice_keys = [e["key"] for e in editions]
    random_pairs = []
    while len(random_pairs) < 10000:
        a = ed_by_key[rng.choice(slice_keys)]
        b = ed_by_key[rng.choice(slice_keys)]
        if a["work_key"] != b["work_key"]:
            random_pairs.append({"a": a, "b": b, "emb": None})
    fit_case_list = fit_cases
    while len(random_pairs) < 20000:
        case = rng.choice(fit_case_list)
        ed = ed_by_key[rng.choice(slice_keys)]
        if ed["work_key"] != case["work_key"]:
            random_pairs.append({"a": case, "b": ed,
                                 "emb": emb_cos(case, ed["work_key"])})

    def features_for(pairs: list, kind: str) -> list:
        rows = []
        for p in pairs:
            if kind == "case":
                a, b = p["case"], p["edition"]
                emb = emb_cos(a, b["work_key"])
            elif kind == "pair":
                a, b = p["a"], p["b"]
                emb = None
            else:  # random
                a, b = p["a"], p["b"]
                emb = p.get("emb")
            f = pair_features(a, b, emb)
            df_min = min((tf.df.get(t, 0) for t in f["shared_tokens"]),
                         default=None)
            f["tf_rarity"] = (0.0 if df_min is None else
                              max(-3.0, min(3.0, math.log2(
                                  (tf.n + 1) / (df_min + 1)) - 6.0)))
            rows.append(f)
        return rows

    pools = {
        "fit": features_for(fit_pairs, "case"),
        "eval": features_for(eval_pairs, "case"),
        "open": features_for(open_pairs, "case"),
        "enzh": features_for(enzh_pairs, "case"),
        "bpairs": features_for(bpairs, "pair"),
        "random": features_for(random_pairs, "random"),
    }
    log_progress(data_dir, "features computed: "
                 + ", ".join(f"{k}={len(v)}" for k, v in pools.items()))
    bands = band_pools(conn, pools)
    conn.close()

    # Mirror cross-check: Python title band vs SQL title band.
    agree = total = 0
    for name in pools:
        for f, b in zip(pools[name][:1000], bands[name][:1000]):
            total += 1
            if title_band_from_sims(f["title_trgm"], f["title_emb"]) \
                    == b["title"]:
                agree += 1
    mirror_check = {"checked": total, "agree": agree}

    # --- u-probabilities from random pairs ---
    u_probs = []
    for f, name in enumerate(FIELD_NAMES):
        counts = Counter(b[name] for b in bands["random"])
        n = max(1, sum(counts.values()))
        u_probs.append({lvl: (counts.get(lvl, 0) + 0.5) / (n + 0.5 * len(
            FIELDS[f][1])) for lvl in FIELDS[f][1]})

    # --- EM over fit-half candidate pairs (ALL pairs; vetoes are decision-time only) ---
    # EM sees ALL candidate pairs: vetoes are decision-time
    # constraints, not an EM filter (round 1's veto-filtered pool was
    # a same-author residue on which EM collapsed to p_match = 1).
    em_pairs = [band_tuple(b) for b in bands["fit"]]
    if estimator == "anchored":
        # Diagnostic estimator (post-gate experiment, NOT a fitting
        # round): the fixed component is the candidate POOL's own
        # per-field marginals (independence baseline -- random-pair
        # u is misspecified on a blocking-conditioned pool, which is
        # what collapsed rounds 1-2), m for the strong fields is
        # seeded from deterministic high-precision pairs and
        # ANCHORED there, EM fits the remaining fields. Still
        # unsupervised: seeds are chosen by rule, never by labels.
        pool_u = []
        for f, (_name, levels) in enumerate(FIELDS):
            counts = Counter(t[f] for t in em_pairs)
            pool_u.append({lv: max(counts.get(lv, 0), 1) / len(em_pairs)
                           for lv in levels})
        seeds = [t for t in em_pairs
                 if t[0] == "agree"
                 or (t[1] == "high" and t[2] == "agree")]
        seed_init = []
        for f, (_name, levels) in enumerate(FIELDS):
            counts = Counter(t[f] for t in seeds)
            seed_init.append(
                {lv: (counts.get(lv, 0) + 5)
                 / (len(seeds) + 5 * len(levels)) for lv in levels})
        log_progress(data_dir, f"anchored estimator: {len(seeds)} "
                               f"seed pairs of {len(em_pairs)} pool "
                               f"pairs")
        em = fit_em(em_pairs, pool_u, n_fields=len(FIELDS),
                    p_init=max(0.005, len(seeds) / max(len(em_pairs), 1)),
                    m_init=seed_init, anchors={0, 1, 2})
        u_probs = pool_u
    else:
        em = fit_em(em_pairs, u_probs, n_fields=len(FIELDS), p_init=0.05,
                    m_init=M_INIT)
    weights = em["weights"]
    log_progress(data_dir, f"EM fitted: p_match={em['p_match']:.4f} "
                           f"iterations={em['iterations']} "
                           f"pairs={len(em_pairs)}")

    def score_all(pool_name: str, pool_pairs: list) -> list:
        scored = []
        for f, b, p in zip(pools[pool_name], bands[pool_name], pool_pairs):
            tf_adj = f["tf_rarity"] if b["title"] in ("high", "mid") else 0.0
            scored.append({**p, "bands": b,
                           "score": score_pair(b, weights, tf_adj),
                           "tf_adj": tf_adj})
        return scored

    scored_fit = score_all("fit", fit_pairs)
    scored_eval = score_all("eval", eval_pairs)
    scored_open = score_all("open", open_pairs)
    scored_enzh = score_all("enzh", enzh_pairs)
    scored_bpairs = []
    for f, b, p in zip(pools["bpairs"], bands["bpairs"], bpairs):
        tf_adj = f["tf_rarity"] if b["title"] in ("high", "mid") else 0.0
        scored_bpairs.append({**p, "bands": b,
                              "score": score_pair(b, weights, tf_adj),
                              "tf_adj": tf_adj})

    # --- thresholds from the calibration split ONLY ---
    calib = [(p["score"], p["label"] == 1)
             for p in scored_bpairs if not p["bands"]["work_veto"]]
    calib += [(p["score"], p["edition"]["work_key"] == p["case"]["work_key"])
              for p in scored_fit if not p["bands"]["work_veto"]]
    upper, lower = choose_thresholds(calib, target_precision=0.99)
    log_progress(data_dir, f"thresholds: upper={upper} lower={lower} "
                           f"(calibration pairs={len(calib)})")

    result = {
        "round": round_label,
        "estimator": estimator,
        # Reference completion is applied unconditionally above
        # (load_reference_completion); the report renderer conditions
        # its recall annotation on this flag.
        "reference_completion": True,
        "generated_at": utc_now(),
        "ann_enabled": ann_enabled,
        "mirror_check": mirror_check,
        "em": {"p_match": em["p_match"], "iterations": em["iterations"],
               "n_pairs": len(em_pairs)},
        "weights": {FIELD_NAMES[i]: weights[i] for i in range(len(FIELDS))},
        "m_probs": {FIELD_NAMES[i]: em["m_probs"][i]
                    for i in range(len(FIELDS))},
        "u_probs": {FIELD_NAMES[i]: u_probs[i]
                    for i in range(len(FIELDS))},
        "thresholds": {"upper": upper, "lower": lower,
                       "calibration_pairs": len(calib)},
        "_scored": {"fit": scored_fit, "eval": scored_eval,
                    "open": scored_open, "enzh": scored_enzh,
                    "bpairs": scored_bpairs},
        "_cases": {"fit": fit_cases, "eval": eval_cases,
                   "open": suites["b_open"], "enzh": suites["b_enzh"]},
        "_candidates": candidates,
    }
    return result


def evaluate_fitting(result: dict, data_dir: Path) -> dict:
    """Gate evaluation on held-out data (thresholds already frozen)."""
    scored = result["_scored"]
    cases = result["_cases"]
    candidates = result["_candidates"]
    upper = result["thresholds"]["upper"]
    lower = result["thresholds"]["lower"]

    # Candidate-work sets per case, rebuilt from the scored pools
    # (the pools enumerate exactly the candidate editions).
    cand_cache: dict = {}

    def cand_works(pool: str, case_key: str) -> set:
        if pool not in cand_cache:
            m: dict = defaultdict(set)
            for p in scored[pool]:
                m[p["case"]["key"]].add(p["work_key"])
            cand_cache[pool] = m
        return cand_cache[pool].get(case_key, set())

    def build(suite_cases: list, pool: str) -> list:
        by_case: dict = defaultdict(list)
        for p in scored[pool]:
            by_case[p["case"]["key"]].append(p)
        rows = []
        for case in suite_cases:
            ps = by_case.get(case["key"], [])
            best = None
            for p in ps:
                if p["bands"]["work_veto"]:
                    continue
                if best is None or p["score"] > best[1]:
                    best = (p["work_key"], p["score"])
            rows.append({
                "true_work": case["work_key"],
                "best_work": best[0] if best else None,
                "best_score": best[1] if best else None,
                "recalled": case["work_key"] in cand_works(pool,
                                                           case["key"]),
                "case": case,
            })
        return rows

    eval_rows = build(cases["eval"], "eval")
    fit_rows = build(cases["fit"], "fit")
    open_rows = build(cases["open"], "open")
    enzh_rows = build(cases["enzh"], "enzh")

    eval_metrics = evaluate_cases(eval_rows, upper, lower)
    full_mask_rows = fit_rows + eval_rows
    full_metrics = evaluate_cases(full_mask_rows, upper, lower)
    open_metrics = evaluate_cases(open_rows, upper, lower)
    open_metrics["false_link_rate"] = (
        open_metrics["n_auto_links"] / open_metrics["n_cases"]
        if open_metrics["n_cases"] else 0.0)
    enzh_metrics = evaluate_cases(enzh_rows, upper, lower)

    precision_gate_source = "eval_half"
    precision_value = eval_metrics["auto_link_precision"]
    precision_n = eval_metrics["n_auto_links"]
    if precision_n < 1000:
        precision_gate_source = "full_bmask_frozen_thresholds"
        precision_value = full_metrics["auto_link_precision"]
        precision_n = full_metrics["n_auto_links"]

    gates = {
        "candidate_recall": {
            "value": eval_metrics["candidate_recall"], "gate": 0.98,
            "pass": eval_metrics["candidate_recall"] >= 0.98,
            "source": "B-mask eval half"},
        "auto_link_precision": {
            "value": precision_value, "gate": 0.99,
            "n_links": precision_n,
            "pass": bool(precision_value is not None
                         and precision_value >= 0.99
                         and precision_n >= 1000),
            "source": precision_gate_source},
        "bopen_false_link": {
            "value": open_metrics["false_link_rate"], "gate": 0.01,
            "pass": open_metrics["false_link_rate"] <= 0.01,
            "source": "B-open full (never tuned)"},
        "band_share_tripwire": {
            "value": eval_metrics["band_share"], "gate": 0.10,
            "pass": eval_metrics["band_share"] <= 0.10,
            "source": "B-mask eval half (decision 6 tripwire)"},
    }
    gates["all_pass"] = all(g["pass"] for g in gates.values())

    # Per-stratum: B-pairs pair-level at the frozen thresholds.
    strata: dict = {}
    for p in scored["bpairs"]:
        s = strata.setdefault(p["stratum"],
                              {"n": 0, "auto": 0, "auto_correct": 0,
                               "band": 0})
        s["n"] += 1
        vetoed = bool(p["bands"]["work_veto"])
        if upper is not None and p["score"] >= upper and not vetoed:
            s["auto"] += 1
            if p["label"] == 1:
                s["auto_correct"] += 1
        elif lower is not None and p["score"] >= lower:
            s["band"] += 1
    for s in strata.values():
        s["precision"] = (s["auto_correct"] / s["auto"]) if s["auto"] else None

    # Per-stratum: eval-half cases by language / era / volume / companion.
    def case_strata(rows: list) -> dict:
        out: dict = {}
        for r in rows:
            c = r["case"]
            tags = []
            langs = set(c["languages"])
            tags.append("zh" if langs & {"chi", "zho"} else "non_zh")
            year = c["publish_year"]
            tags.append("pre1990" if year and year < 1990 else "modern")
            if c["facets"]["part_key"]:
                tags.append("multi_volume")
            if c["facets"]["is_companion"]:
                tags.append("companion_case")
            for t in tags:
                s = out.setdefault(t, {"n": 0, "recalled": 0, "auto": 0,
                                       "auto_correct": 0})
                s["n"] += 1
                s["recalled"] += 1 if r["recalled"] else 0
                if upper is not None and r["best_score"] is not None \
                        and r["best_score"] >= upper:
                    s["auto"] += 1
                    if r["best_work"] == r["true_work"]:
                        s["auto_correct"] += 1
        for s in out.values():
            s["recall"] = s["recalled"] / s["n"] if s["n"] else 0.0
            s["precision"] = (s["auto_correct"] / s["auto"]
                              if s["auto"] else None)
        return out

    bins = calibration_bins(
        [(p["score"], p["label"] == 1) for p in scored["bpairs"]],
        result["em"]["p_match"])

    # Band pairs for the second-opinion measurement (measurement only).
    band_pairs = []
    for pool in ("bpairs",):
        for p in scored[pool]:
            if lower is not None and p["score"] >= lower \
                    and (upper is None or p["score"] < upper):
                band_pairs.append({
                    "source": pool,
                    "case_id": p["case_id"],
                    "edition_key_a": p["a"]["key"],
                    "edition_key_b": p["b"]["key"],
                    "label": p["label"],
                    "stratum": p["stratum"],
                    "score": p["score"],
                    "work_veto": p["bands"]["work_veto"],
                    "edition_veto": p["bands"]["edition_veto"],
                })
    for pool, suite in (("eval", "b_mask_eval"), ("fit", "b_mask_fit")):
        for p in scored[pool]:
            if lower is not None and p["score"] >= lower \
                    and (upper is None or p["score"] < upper):
                band_pairs.append({
                    "source": suite,
                    "case_id": p["case"]["case_id"],
                    "edition_key_a": p["case"]["true_edition_key"],
                    "edition_key_b": p["edition"]["key"],
                    "label": 1 if p["work_key"] == p["case"]["work_key"]
                    else 0,
                    "stratum": "mask_candidate",
                    "score": p["score"],
                    "work_veto": p["bands"]["work_veto"],
                    "edition_veto": p["bands"]["edition_veto"],
                })

    evaluation = {
        "gates": gates,
        "eval_half": eval_metrics,
        "full_bmask": full_metrics,
        "b_open": open_metrics,
        "b_enzh": enzh_metrics,
        "bpairs_strata": strata,
        "eval_case_strata": case_strata(eval_rows),
        "calibration_bins": bins,
        "band_pairs_exported": len(band_pairs),
    }
    (data_dir / "out" / "pathb_band_pairs.json").write_text(
        json.dumps(band_pairs, indent=1, ensure_ascii=False) + "\n",
        encoding="utf-8")
    return evaluation



# ---------------------------------------------------------------------------
# Fitted report (PATHB.md) -- rendered from measured results only
# ---------------------------------------------------------------------------


def _fmt(v, digits=4):
    if v is None:
        return "—"
    if isinstance(v, float):
        return f"{v:.{digits}f}"
    return str(v)


def _second_opinion_lines(result: dict, data_dir: Path) -> list:
    """The second-opinion section, rendered from the measured
    ``out/second_opinion_results.json`` when it exists (the same
    reframed format second_opinion.py fills in: veto violations as
    the headline, sample provenance, band caveat when the upper
    threshold is None). PENDING only when no measurement exists."""
    pending = ["PENDING — filled in after second_opinion.py runs; the "
               "feature stays OFF regardless of the numbers."]
    so_path = data_dir / "out" / "second_opinion_results.json"
    if not so_path.exists():
        return pending
    try:
        so = json.loads(so_path.read_text(encoding="utf-8"))
        js = so["jev"]["summary"]
        ws = so["workers_ai"]["summary"]
        # Validate every field the section build below indexes
        # directly, inside the guard: a schema-mismatched file (valid
        # JSON, summaries present, count fields missing) must degrade
        # to PENDING, not raise KeyError mid-render (Lily round 2,
        # finding 10).
        band_available = so["band_pairs_available"]
        n_sampled = so["sampled"]
        n_sampled_vetoed = so["sampled_vetoed"]
        n_sampled_non_vetoed = so["sampled_non_vetoed"]
        for _summary in (js, ws):
            for _stratum in ("vetoed", "non_vetoed", "all"):
                _ = _summary[_stratum]["accuracy_decided"]
            _ = _summary["vetoed"]["veto_violations"]
            _ = _summary["vetoed"]["n"]
    except (ValueError, KeyError, TypeError):
        return pending

    def acc(summary, key):
        v = summary[key]["accuracy_decided"]
        return "—" if v is None else f"{v:.3f}"

    from collections import Counter
    prov_counts = Counter(r.get("source") for r in so.get("records", []))
    prov_labels = (("b_mask_fit", "pairs from the B-mask fit half"), ("b_mask_eval", "from the B-mask eval half"), ("bpairs", "from B-pairs"))
    prov = ", ".join(f"{prov_counts[k]} {label}"
                     for k, label in prov_labels if prov_counts.get(k))
    th = result["thresholds"]
    band_note = ""
    if th.get("upper") is None:
        band_note = (
            " Note what \"band\" means in the propose-only outcome: "
            "with the upper threshold None and the lower threshold at "
            f"the observed score floor ({_fmt(th.get('lower'), 3)}), "
            "the exported band holds effectively every scored pair "
            "— it is not a selective band, so this is a sample of "
            "scored pairs generally, not of a narrow review queue.")
    lines = [
        f"Band pairs available: {band_available}; "
        f"sampled {n_sampled} ({n_sampled_vetoed} vetoed / "
        f"{n_sampled_non_vetoed} non-vetoed), first-attempt, "
        "veto-bound (a judge 'link' on a vetoed pair counts as a "
        f"veto violation, never a link). Sample provenance: "
        f"{prov}.{band_note}",
        "",
    ]
    if so["jev"].get("available"):
        lines.append(
            f"- Jev ({so['jev'].get('model_echo')}): available, model "
            f"echo {so['jev'].get('model_echo')}. Headline: "
            f"**{js['vetoed']['veto_violations']} veto violations** "
            f"in {js['vetoed']['n']} vetoed pairs. Decided accuracy "
            f"— vetoed: {acc(js, 'vetoed')}, non-vetoed: "
            f"{acc(js, 'non_vetoed')}, all: {acc(js, 'all')}. Read "
            "the vetoed figure with its caveat: it is tautological "
            "post-veto — every vetoed pair in the sample is a true "
            "non-match and the veto already forbids the link, so "
            "vetoed accuracy is fixed by the veto rather than earned "
            "by the judge; the judge's real signal on vetoed pairs "
            "is the violation count.")
    else:
        lines.append(f"- Jev: UNAVAILABLE — {so['jev'].get('error')}")
    lines.append(
        f"- Workers AI ({so['workers_ai'].get('model')}): headline: "
        f"**{ws['vetoed']['veto_violations']} veto violations** in "
        f"{ws['vetoed']['n']} vetoed pairs. Decided accuracy — "
        f"vetoed: {acc(ws, 'vetoed')} (same post-veto caveat), "
        f"non-vetoed: {acc(ws, 'non_vetoed')}, all: "
        f"{acc(ws, 'all')}.")
    lines.append("")
    lines.append("The feature stays **OFF** (§12 decision 6): this "
                 "is the prescribed measurement for the owner's "
                 "decision, not a shipped behaviour. Full records: "
                 "`out/second_opinion_results.json` in the data dir.")
    return lines


# The post-gate diagnostic appendix is a static record of the
# experiment run after round 2 (it changes no gate number); it lives
# in the template so a regenerated report keeps it instead of
# silently dropping it, exactly like the other disclosures.
_DIAGNOSTIC_APPENDIX = """## Post-gate diagnostic experiment (NOT a fitting round)

The two gate rounds above stand as the §3.4 measurement. Under the
owner's latitude, one further **diagnostic experiment** was run to
identify why EM collapsed in both rounds; it changes no gate number.

**Diagnosis (reproduced data-free, now unit tests in
`test_pathb.py`).** Vanilla Fellegi–Sunter EM with u-probabilities
from *unconditional* random pairs is misspecified on a
blocking-selected candidate pool: blocking conditions the pool's
non-match distribution (a pair is present *because* it shares an
identifier, an author key, title tokens, trigram or embedding
neighbourhood), so the degenerate solution p_match = 1 — the free
m-component absorbing the whole pool — beats the truth in
likelihood. On a synthetic blocking-selected pool (2 fields, 2.3%
matches in-pool), marginal init, informative init and seed init all
collapse to p_match = 1.0 with identical mush weights; the same
code recovers the truth exactly on an unblocked pool.

**Anchored variant** (`pathb.py --estimator anchored`): fixed
component = the pool's own per-field marginals (independence
baseline); m for identifier/title/author seeded from deterministic
high-precision pairs (identifier agree, or title high + author
agree — rules, never labels) and anchored; EM free on the
remaining fields and the prior. On the synthetic pool it separates
(median match score 0.0 vs non-match −24.1). On the real fit pool:

- EM converged without collapse: **p_match = 0.0233**, 9 iterations,
  358,672 pairs.
- Calibration (B-pairs, same split discipline) is **near-monotone**:
  across the ten bins the empirical match rate rises 0.049 → 0.052 →
  0.088 → 0.183 → 0.296 → 0.714 → 0.849 → 0.918 → 0.928, then the
  final bin **dips to 0.923** — not strictly monotone. The top of
  the range **plateaus at ≈0.93**, below the 0.99 the auto-link
  gate needs, so the upper threshold is again None and the
  experiment's gate-shaped numbers match the rounds': recall 1.0,
  0 auto-links, B-open false-link 0.0.
- Known artefacts, disclosed: anchoring identifier from seeds gives
  identifier *disjoint* a positive weight (+5.80) — seed pairs
  admitted on title+author often carry disjoint ISBNs, and the
  pool-marginal u for disjoint is tiny. The anchor set should not
  have included identifier. A second artefact comes from the same
  anchor: title *missing* also carries a positive weight (+5.79) —
  seed pairs admitted on identifier or author evidence often have
  no comparable title on one side, while the pool-marginal rate of
  the missing band is smaller still, so the anchored m stands
  above it. Anchored fields' non-agree bands inherit the seed
  rules' blind spots.

**Conclusion.** The estimator was a real defect and is now
understood and reproduced in tests; but even with a sound
estimator, top-end pair precision plateaus ≈0.93 with this witness
set — the binding constraint is top-end ambiguity (near-identical
distinct works, Open Library label noise), not the fitting method.
Propose-only is therefore the correct PR 4 outcome on the merits,
not only on the fallback rule. A future round (owner's call) would
start from: anchored EM without the identifier anchor, plus
top-end features aimed at the 0.93 plateau."""


def render_pathb_md(result: dict, evaluation: dict, data_dir: Path,
                    embed_record: dict | None) -> str:
    g = evaluation["gates"]
    th = result["thresholds"]
    # Reference completion was introduced with round 2 and is now
    # applied unconditionally by run_fitting (which records the
    # flag); older result dicts fall back to the round label.
    completion_applied = bool(result.get(
        "reference_completion", result.get("round") != "round1"))
    lines = []
    lines.append("# PR 4 — Path B offline: fitted report")
    lines.append("")
    lines.append("Step 5 of `P4-BOOKS-FINAL-PLAN.md` (§3.2 Path B, §3.4 "
                 "benchmarks and gates, §3.7 normalisation, §6 "
                 "embeddings, §12 decision 6, §15 PR 4). Offline only: "
                 "no online behaviour changes, no live-DB writes.")
    lines.append("")
    lines.append(f"Generated: {result['generated_at']} · fitting round: "
                 f"{result['round']} · ANN blocking enabled: "
                 f"{result['ann_enabled']}")
    lines.append("")
    lines.append("## Protocol (anti-leakage)")
    lines.append("")
    lines.append("- EM weight fitting is **unsupervised**: it sees "
                 "candidate-pair comparison bands only, never labels. "
                 "u-probabilities come from 20,000 random pairs "
                 "(10,000 edition-edition from different works + "
                 "10,000 fit-case vs random-edition).")
    # The bullet's lead-in is shared by both rounds; only the
    # calibration-pool parenthetical differs (round 2 names itself).
    # Keeping the shared prefix outside the conditional matters: the
    # previous shape repeated only the tail in the else branch, so a
    # round-1 render emitted a line with no bullet marker and no
    # subject (Lily round 2, finding 9).
    calib_pool = ("the round-2 calibration pool is filtered to "
                  "non-vetoed pairs with true labels)."
                  if result.get("round") == "round2" else
                  "the calibration pool is filtered to non-vetoed "
                  "pairs with true labels).")
    lines.append("- Thresholds were chosen **only** on the calibration "
                 "split: B-pairs (40,000 labelled pairs) + the "
                 "deterministic fit half of B-mask (split by "
                 "sha256(case_id) parity), pooled at pair level. "
                 f"Calibration pairs used: {th['calibration_pairs']:,} "
                 f"— all non-vetoed ({calib_pool}")
    lines.append("- Gate metrics are reported on the **held-out eval "
                 "half** of B-mask and on **full B-open** (never "
                 "threshold-tuned). If eval-half auto-links < 1,000, "
                 "precision is reported on full B-mask with thresholds "
                 "frozen from the fit half — the gate table says which "
                 "source each number came from.")
    if result.get("round") != "round1":
        lines.append("- **Across-rounds disclosure**: the eval half "
                     "is held out *within* each round — no threshold "
                     "ever saw it — but it is **adaptive across "
                     "rounds**: round 1's eval-half results "
                     "(candidate recall 0.0457) were read and "
                     "motivated round 2's model changes, reference "
                     "completion above all. Round 2's eval-half "
                     "numbers are therefore not measured on a "
                     "pristine held-out set untouched by design "
                     "decisions; read them as the second measurement "
                     "of an iterated design, not as a final untouched "
                     "test.")
    lines.append("- No threshold was picked by looking at eval-half "
                 "results. A failed round changes the MODEL (bands / "
                 "weights / features), never the eval protocol. Max "
                 "two fitting rounds (§3.4 pre-written fallback).")
    lines.append("- **Reference construction**: B-mask / B-enzh were "
                 "sampled from the full catalogue (only 232 of "
                 "5,000 B-mask cases — 189 distinct true works — "
                 "have their true work in the Postgres slice), so a "
                 "slice-only reference makes the recall gate "
                 "unreachable by construction and contradicts the "
                 "suites' contract (BASELINES.md: B-mask = 'answer "
                 "present in the reference'). The fitted reference "
                 "is the slice PLUS every edition (cap 25/work) of "
                 "each B-mask / B-enzh true work, with B-open's "
                 "excluded works kept out (verified disjoint). "
                 "Read the recall gate as conditioned on the answer "
                 "being present, exactly as B-open conditions the "
                 "false-link gate on its absence. PR 1's trigram "
                 "'candidate recall 0.0464' measured slice membership "
                 "more than blocking; this report's blocking numbers "
                 "are not comparable to it.")
    lines.append("- Comparison bands for every scored pair were "
                 "assigned by the one SQL implementation "
                 "(`pathb_compare.sql`, loaded into scratch Postgres); "
                 "the Python mirror of `pathb_title_band` was "
                 f"cross-checked against it on "
                 f"{result['mirror_check']['checked']} pairs: "
                 f"{result['mirror_check']['agree']} agreed.")
    lines.append("- Embedding design decision: embeddings enter the "
                 "comparison as a **precomputed cosine input** to the "
                 "SQL banding (the fitting cluster has pg_trgm but no "
                 "pgvector; ANN neighbours are computed Python-side "
                 "with numpy over the 4,993 work vectors). Fit and "
                 "serve share the band logic in `pathb_compare.sql` "
                 "either way — a serving deployment with pgvector "
                 "computes the same cosine in SQL and feeds the same "
                 "input column. The embedding witness is work-level: "
                 "for edition-edition pairs (B-pairs) it is 'missing' "
                 "by construction, since both editions of a work "
                 "share one work vector.")
    lines.append("")
    lines.append("## Gate table (§3.4)")
    lines.append("")
    lines.append("| Measure | Gate | Measured | Source | Verdict |")
    lines.append("|---|---|---|---|---|")
    rows = [
        ("Candidate recall", "candidate_recall"),
        ("Auto-link precision", "auto_link_precision"),
        ("B-open false-link rate", "bopen_false_link"),
        ("Review-band share (decision-6 tripwire)", "band_share_tripwire"),
    ]
    for label, key in rows:
        item = g[key]
        extra = f" on {item['n_links']} links" if "n_links" in item else ""
        measured = f"{_fmt(item['value'])}{extra}"
        # Conditioning / vacuity annotations, emitted from the
        # values themselves: the recall PASS is conditioned on
        # reference completion, and a B-open PASS is vacuous when
        # no upper threshold exists (nothing can auto-link).
        if key == "candidate_recall" and completion_applied:
            measured += (" — **conditioned**: measured after "
                         "label-based reference completion, so each "
                         "case's answer is present in the reference "
                         "by construction (near-tautological as an "
                         "end-to-end recall figure; it certifies "
                         "blocking given presence)")
        if key == "bopen_false_link" and th.get("upper") is None:
            measured += (" — **vacuous**: the upper threshold is "
                         "None, so nothing can auto-link and the "
                         "false-link rate is 0 by construction")
        lines.append(f"| {label} | {_fmt(item['gate'], 2)} | "
                     f"{measured} | {item['source']} | "
                     f"{'PASS' if item['pass'] else 'FAIL'} |")
    lines.append("")
    verdict = ("ALL GATES PASS" if g["all_pass"] else
               "GATES NOT ALL MET — Path B ships PROPOSE-ONLY per the "
               "§3.4 pre-written fallback (it ranks; a person confirms "
               "every link), with the numbers above as the record.")
    lines.append(f"**Verdict: {verdict}**")
    lines.append("")
    if th.get("upper") is None:
        lines.append("How to read this table: the two PASSes carry "
                     "their conditions with them. The recall PASS is "
                     "conditioned on reference completion (Protocol, "
                     "above): it shows blocking finds the answer "
                     "*when the answer is in the reference*, not that "
                     "Path B recalls 100% against the raw slice. The "
                     "B-open PASS is vacuous in the propose-only "
                     "outcome: with no upper threshold there are no "
                     "auto-links at all, so a false-link rate of 0 "
                     "certifies nothing about discrimination — the "
                     "same fact appears from the other side as the "
                     "band-share FAIL (with the upper threshold None "
                     "and the lower threshold at the observed score "
                     "floor, effectively every scored pair waits in "
                     "the band; there is no operative auto-link "
                     "band). The binding results are the two FAILs: "
                     "no threshold reaches 0.99 precision, so nothing "
                     "may auto-link.")
        lines.append("")
    lines.append("## Fitted weights (Fellegi–Sunter, log2 m/u)")
    lines.append("")
    lines.append(f"EM: match prior p = {_fmt(result['em']['p_match'])}, "
                 f"{result['em']['iterations']} iterations, "
                 f"{result['em']['n_pairs']} candidate pairs "
                 "(fitted over ALL candidate pairs — vetoes apply at "
                 "decision time, not as an EM filter).")
    lines.append("")
    header = "| Witness | " + " | ".join(
        lvl for _n, lvls in FIELDS for lvl in []) + ""
    all_levels = []
    for _name, lvls in FIELDS:
        for lvl in lvls:
            if lvl not in all_levels:
                all_levels.append(lvl)
    lines.append("| Witness | " + " | ".join(all_levels) + " |")
    lines.append("|" + "---|" * (len(all_levels) + 1))
    for name, lvls in FIELDS:
        w = result["weights"][name]
        cells = [_fmt(w[lvl], 2) if lvl in lvls else "·"
                 for lvl in all_levels]
        lines.append(f"| {name} | " + " | ".join(cells) + " |")
    lines.append("")
    lines.append("Term-frequency adjustment (§3.2 rule 2): when the "
                 "title band is high/mid, the pair score gains "
                 "log2((N+1)/(df_min+1)) − 6 clamped to [−3, +3], "
                 "where df_min is the reference document frequency of "
                 "the rarest title token the pair shares — agreement "
                 "on a rare title counts for more than agreement on "
                 "“Complete Works”.")
    lines.append("")
    lines.append("## Thresholds")
    lines.append("")
    lines.append(f"- Upper (auto-link): **{_fmt(th['upper'], 3)}** — the "
                 "lowest score whose at-or-above calibration set keeps "
                 "precision ≥ 0.99 with ≥ 30 pairs.")
    lines.append(f"- Lower (auto-reject below): **{_fmt(th['lower'], 3)}** "
                 "— the highest score whose at-or-below calibration set "
                 "keeps match rate ≤ 0.01 with ≥ 30 pairs.")
    lines.append("- Between the thresholds a pair is **proposed** and "
                 "waits in the review band (singleton-by-default is "
                 "the resting state, §3.2).")
    lines.append("")
    lines.append("## Suite results")
    lines.append("")
    if completion_applied:
        lines.append("Recall figures below carry the gate table's "
                     "condition with them: all are measured after "
                     "reference completion (each case's answer "
                     "present in the reference by construction), and "
                     "the eval half is the adaptive-across-rounds "
                     "split disclosed in the Protocol.")
        lines.append("")
    for label, key in (("B-mask eval half", "eval_half"),
                       ("B-mask full (frozen thresholds)", "full_bmask"),
                       ("B-open (answer absent)", "b_open"),
                       ("B-enzh (cross-language stratum)", "b_enzh")):
        m = evaluation[key]
        lines.append(f"- **{label}**: {m['n_cases']} cases · candidate "
                     f"recall {_fmt(m['candidate_recall'])} · "
                     f"auto-links {m['n_auto_links']} · precision "
                     f"{_fmt(m['auto_link_precision'])} · band "
                     f"{m['n_band']} ({_fmt(m['band_share'])} share)")
    lines.append(f"- **B-open false-link rate**: "
                 f"{_fmt(evaluation['b_open']['false_link_rate'])} "
                 f"({evaluation['b_open']['n_auto_links']} false links "
                 f"of {evaluation['b_open']['n_cases']} cases)")
    lines.append("")
    lines.append("## Per-stratum results")
    lines.append("")
    lines.append("B-pairs (pair-level, frozen thresholds):")
    lines.append("")
    lines.append("| Stratum | Pairs | Auto-linked | Precision | In band |")
    lines.append("|---|---|---|---|---|")
    for name, s in sorted(evaluation["bpairs_strata"].items()):
        lines.append(f"| {name} | {s['n']} | {s['auto']} | "
                     f"{_fmt(s['precision'])} | {s['band']} |")
    lines.append("")
    lines.append("B-mask eval half, by case stratum:")
    lines.append("")
    lines.append("| Stratum | Cases | Recall | Auto-linked | Precision |")
    lines.append("|---|---|---|---|---|")
    for name, s in sorted(evaluation["eval_case_strata"].items()):
        lines.append(f"| {name} | {s['n']} | {_fmt(s['recall'])} | "
                     f"{s['auto']} | {_fmt(s['precision'])} |")
    lines.append("")
    lines.append("## Calibration")
    lines.append("")
    lines.append("Bins over B-pairs scored pairs (posterior from the "
                 "fitted prior + weights). Plot: "
                 "[pathb_calibration.svg](pathb_calibration.svg).")
    lines.append("")
    lines.append("| Bin n | Mean predicted | Empirical match rate | "
                 "Score range |")
    lines.append("|---|---|---|---|")
    for b in evaluation["calibration_bins"]:
        lines.append(f"| {b['n']} | {_fmt(b['mean_predicted'], 3)} | "
                     f"{_fmt(b['empirical_rate'], 3)} | "
                     f"{_fmt(b['score_min'], 2)} … "
                     f"{_fmt(b['score_max'], 2)} |")
    lines.append("")
    lines.append("## Embeddings run record (§6)")
    lines.append("")
    if embed_record:
        ia = embed_record.get("identity_assertion", {})
        lines.append(f"- Model: `{embed_record.get('model')}` "
                     f"(EMBEDDING_MODEL constant; asserted at job "
                     f"start — F7: probe returned dim "
                     f"{ia.get('returned_dim')}, response shape "
                     f"{ia.get('response_shape')}, pooling "
                     f"{ia.get('response_pooling')}).")
        lines.append(f"- Rows embedded: {embed_record.get('rows')} "
                     f"slice works · recipe "
                     f"`{embed_record.get('recipe')}` · artefact "
                     f"`{embed_record.get('artifact')}` (local data "
                     "dir only).")
        lines.append(f"- Cost: {embed_record.get('total_input_tokens')} "
                     f"input tokens, {embed_record.get('total_neurons')} "
                     f"neurons — {embed_record.get('cost_basis')}.")
        lines.append("- Live DB untouched: `ref_works.embedding` in "
                     "Supabase stays NULL; writing it is a later "
                     "owner-gated step.")
    else:
        lines.append("- PENDING — see pathb_results.json / progress log.")
    lines.append("")
    lines.append("## Second opinion (§12 decision 6 — measurement only)")
    lines.append("")
    lines.extend(_second_opinion_lines(result, data_dir))
    lines.append("")
    lines.append("## Fitting rounds")
    lines.append("")
    lines.append(f"- Rounds used: {result['round']} (max two; a second "
                 "round changes the model, never the protocol).")
    if result["round"] != "round1":
        lines.append("- **Round 1** (same protocol): eval-half "
                     "candidate recall 0.0457 against the slice-only "
                     "reference, EM collapsed to p_match = 1.0 on a "
                     "veto-filtered 18,356-pair residue (identifier "
                     "'agree' weight -12.16), no upper threshold "
                     "reached 0.99 calibration precision, band share "
                     "0.1427. **Round 2 model changes**: reference "
                     "completion (above); EM over ALL fit candidate "
                     "pairs (vetoes moved to decision time only); "
                     "calibration B-pairs filtered to non-vetoed "
                     "pairs with true labels; EM p_init 0.05.")
    lines.append("")
    lines.append("## Deviations")
    lines.append("")
    lines.append("- Scratch Postgres for fitting runs on "
                 "127.0.0.1:54331 from /tmp/pg-pr4 (the data-dir "
                 "filesystem denies the ownership change initdb "
                 "requires); the cluster is scratch either way.")
    lines.append("- The v3 分册 position is untouched: VOLUME_RE is "
                 "imported as-is and part extraction never widens it.")
    if result.get("round") == "round2":
        # Recorded observation from the round-2 run and its post-gate
        # diagnostic re-run; kept in the template so regeneration
        # does not silently drop it. (Item 7 of Lily's round 1 —
        # the missing KNN tie-break — is a plausible mechanism for
        # a future run; this recorded note is history and is not
        # rewritten.)
        lines.append("- Observed nondeterminism, recorded and not "
                     "chased: the round-2 run's calibration pool held "
                     "69,891 pairs; the post-gate diagnostic run over "
                     "the same inputs recorded 69,895 — a 4-pair "
                     "difference between runs with no identified "
                     "cause. No gate outcome depends on it (both runs "
                     "produced upper threshold None and identical "
                     "gate verdicts); it is documented here as an "
                     "observation for whoever runs the next round.")
    lines.append("")
    if result.get("round") == "round2":
        lines.extend(_DIAGNOSTIC_APPENDIX.splitlines())
        lines.append("")
    return "\n".join(lines)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument("--round", default="round1")
    parser.add_argument("--no-pg-trgm", action="store_true")
    parser.add_argument("--no-ann", action="store_true")
    parser.add_argument("--estimator", default="em",
                        choices=["em", "anchored"])
    args = parser.parse_args(argv)
    data_dir = (args.data_dir or default_data_dir()).expanduser()

    result = run_fitting(data_dir, round_label=args.round,
                         use_pg_trgm=not args.no_pg_trgm,
                         use_ann=not args.no_ann,
                         estimator=args.estimator)
    evaluation = evaluate_fitting(result, data_dir)

    embed_record = None
    embed_path = data_dir / "out" / "embed_run.json"
    if embed_path.exists():
        embed_record = json.loads(embed_path.read_text(encoding="utf-8"))

    public = {k: v for k, v in result.items() if not k.startswith("_")}
    public["evaluation"] = {
        k: v for k, v in evaluation.items()}
    out_path = data_dir / "out" / "pathb_results.json"
    out_path.write_text(json.dumps(public, indent=2, ensure_ascii=False,
                                   default=str) + "\n", encoding="utf-8")
    model = {"weights": result["weights"], "m_probs": result["m_probs"],
             "u_probs": result["u_probs"],
             "p_match": result["em"]["p_match"],
             "thresholds": result["thresholds"],
             "fields": {name: lvls for name, lvls in FIELDS},
             "round": result["round"],
             "generated_at": result["generated_at"]}
    (data_dir / "out" / "pathb_model.json").write_text(
        json.dumps(model, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8")
    svg_path = Path(__file__).with_name("pathb_calibration.svg")
    render_calibration_svg(evaluation["calibration_bins"], svg_path)
    md = render_pathb_md(result, evaluation, data_dir, embed_record)
    md_path = Path(__file__).with_name("PATHB.md")
    md_path.write_text(md, encoding="utf-8")
    log_progress(data_dir, f"results written: {out_path}; PATHB.md + "
                           f"calibration SVG rendered; gates: "
                           f"{evaluation['gates']}")
    print(json.dumps(evaluation["gates"], indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
