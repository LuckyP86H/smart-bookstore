"""B-enzh evaluation for the EN/ZH stratum (PR 7, plan §3.4/§3.7/§9
Step 8).

Executes the B-enzh suite (built in PR 1: 1,000 masked Chinese-
edition cases from works holding both English and Chinese editions)
against the stratum machinery, with the PR 4 fitted model FROZEN
(``out/pathb_model.json``, round 2 — no refit happens here, so the
§11 two-round budget is untouched: this is measurement of new
witnesses under a frozen model, reported as such).

Per §3.4, B-enzh is a small suite: it reports with confidence
intervals (Wilson score intervals, 95%), separately, never averaged
into the English headline, and the 0.99-on-1,000 precision gate does
NOT apply to it. With the frozen model's upper threshold NULL, the
stratum outcome is propose-only by construction; what this script
measures is whether each PR 7 witness moves the ranking:

Ablation ladder (Rule 6 — no witness is added until a benchmark can
say whether it helped). Every variant shares the same candidates,
the same frozen weights, and the same SQL banding
(``pathb_compare.sql`` via scratch Postgres, as in pathb.py); only
the named witness changes:

    base       pre-PR-7 author evidence (OL name keys only, no
               wikidata merge, no pinyin), embedding witness OFF
    +emb       base + the bge-m3 embedding witness folded into the
               title band (§3.2 rule 3: trigram and embedding are
               correlated — one folded comparison, never two)
    +wikidata  author name keys merged with the wikidata harvest
    +pinyin    base + pinyin author keys
    full       wikidata + pinyin + embedding (the PR 7 stratum)

Metrics per variant: candidate recall, top-1 accuracy (the best
non-work-vetoed candidate work is the case's true work), review-band
share at the frozen thresholds, each with a Wilson 95% interval;
plus witness coverage (how many cases/pairs the embedding witness
could actually see — the PR 4 work vectors cover the 4,993 slice
works only) and the author-band movement between variants.

B-shelf: if ``parquet/benchmarks/b_shelf.parquet`` exists in the
data dir it is evaluated with the identical code path; if it does
not exist (it is owner-provided data, §10 item 6), the result
records ``b_shelf: PENDING OWNER DATA`` and nothing is fabricated.
B-shelf alone also reports per stratum (``strata``: zh / non_zh /
pre1987_zh / no_isbn / with_isbn, see ``SHELF_STRATA``; WP-H2), from
the same candidates and scores; B-enzh's output has no such block.

Absent-answer accounting (WP-S1): a case with a null true work (the
decided answer "no reference work", e.g. a pre-1987 local work) is
scored B-open-style -- false-link rate and proposal rate with Wilson
intervals under ``absent_answer`` -- and excluded from the recall /
top-1 / band-share denominators, which then count present-answer
cases only. Suites with no such case (B-enzh) produce output
identical to the pre-WP-S1 code (see ``account_variant``).
B-shelf author keys are printed-name keys, registered through
``register_listing_authors`` before case records are built.

Usage:
    PATHB_PG_USER=nobody $DATA_DIR/venv/bin/python enzh_eval.py \
        [--data-dir DIR]
Writes ``out/enzh_results.json`` in the data dir.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent))

import facets  # noqa: E402
import pathb  # noqa: E402


def wilson(k: int, n: int, z: float = 1.96) -> list:
    """Wilson score interval for a binomial proportion."""
    if n == 0:
        return [None, None]
    p = k / n
    denom = 1.0 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = (z / denom) * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return [round(max(0.0, centre - half), 4), round(min(1.0, centre + half), 4)]


def prop(k: int, n: int) -> dict:
    return {"k": k, "n": n,
            "value": round(k / n, 4) if n else None,
            "wilson95": wilson(k, n)}


def verdict_with(author_keys, name_keys, pinyin_keys,
                 other_keys, other_name_keys, other_pinyin_keys) -> str:
    """pathb.author_verdict over explicit key sets (ablation)."""
    a = {"author_keys": set(author_keys), "author_name_keys": set(name_keys),
         "author_pinyin_keys": set(pinyin_keys)}
    b = {"author_keys": set(other_keys),
         "author_name_keys": set(other_name_keys),
         "author_pinyin_keys": set(other_pinyin_keys)}
    return pathb.author_verdict(a, b)


VARIANTS = ("base", "+emb", "+wikidata", "+pinyin", "full")


def is_present_answer(case: dict) -> bool:
    """True when the case names a reference work as its answer.

    A null/empty ``work_key`` (from ``true_work_key``) is the decided
    answer "no reference work" (B-shelf's local works, §9 Step 8):
    an absent-answer case, scored B-open-style, never as a miss."""
    return bool(case.get("work_key"))


ABSENT_VACUOUS_NOTE = (
    "vacuous: the upper threshold is None, so nothing can auto-link "
    "and the false-link rate is 0 by construction (same reading as "
    "pathb.py's B-open row); proposal_rate is the informative figure")


def account_variant(case_records: list, candidates: dict, by_case: dict,
                    ed_by_key: dict, thresholds: dict) -> dict:
    """Case-level accounting for one variant (pure; no I/O).

    Present-answer cases (a true work named) give candidate recall,
    top-1 accuracy and band share, exactly as before WP-S1.
    Absent-answer cases (null true work) are EXCLUDED from those
    denominators and scored the way pathb.py scores B-open
    (``evaluate_cases`` + ``false_link_rate``): the correct outcome
    is that nothing is auto-linked. Per case, the best
    non-work-vetoed candidate decides:

    * false link -- best score >= upper (an automatic link to some
      work where the decided answer is "none");
    * proposal   -- lower <= best score < upper (a person would be
      shown a proposal; not an error under propose-only, but the
      owner's reading cost, so it is reported);
    * declined   -- no candidate, or best score below lower.

    With no absent-answer case the returned dict is identical to the
    pre-WP-S1 code path (no extra keys), which is what keeps B-enzh's
    numbers unchanged (``scripts/enzh/test_absent_answer.py``).
    """
    upper = thresholds.get("upper")
    lower = thresholds.get("lower")

    def best_of(case: dict):
        best = None
        for p in by_case.get(case["key"], []):
            if p["work_veto"]:
                continue
            if best is None or p["score"] > best["score"]:
                best = p
        return best

    def in_band(best) -> bool:
        return (best is not None and lower is not None
                and best["score"] >= lower
                and (upper is None or best["score"] < upper))

    present = [c for c in case_records if is_present_answer(c)]
    absent = [c for c in case_records if not is_present_answer(c)]

    n_recalled = n_top1 = n_band = 0
    for case in present:
        cand_works = {ed_by_key[ek]["work_key"]
                      for ek in candidates[case["key"]]}
        if case["work_key"] in cand_works:
            n_recalled += 1
        best = best_of(case)
        if best is not None and best["work_key"] == case["work_key"]:
            n_top1 += 1
        if in_band(best):
            n_band += 1
    n = len(present)
    result = {
        "candidate_recall": prop(n_recalled, n),
        "top1_accuracy": prop(n_top1, n),
        "band_share": prop(n_band, n),
        "n_auto_links": 0 if upper is None else None,
    }
    if not absent:
        return result

    n_false = n_prop = 0
    for case in absent:
        best = best_of(case)
        if best is None:
            continue
        if upper is not None and best["score"] >= upper:
            n_false += 1
        elif in_band(best):
            n_prop += 1
    m = len(absent)
    result["absent_answer"] = {
        "n_cases": m,
        "false_link_rate": prop(n_false, m),
        "proposal_rate": prop(n_prop, m),
        "declined": prop(m - n_false - n_prop, m),
        "n_auto_links": n_false,
        "vacuous": upper is None,
        "note": (ABSENT_VACUOUS_NOTE if upper is None else
                 "false link = best non-vetoed score >= upper"),
    }
    # The §3.4 "share left for a person" over every item in the suite
    # (present-answer band + absent-answer proposals).
    result["band_share_all_cases"] = prop(n_band + n_prop, n + m)
    return result


# B-shelf strata (plan §3.4, §4.3; WP-H2). Overlapping tags, so a case
# can sit in several: language (zh / non_zh, via facets.language_tags),
# pre-1987 Chinese (mainland books before 1987 carry a 统一书号 instead
# of an ISBN, §3.1), and ISBN presence from the case's ``isbn_masked``
# (True = the book has one, withheld; False = it genuinely has none;
# None = not recorded, in neither ISBN stratum).
SHELF_STRATA = ("zh", "non_zh", "pre1987_zh", "no_isbn", "with_isbn")
PRE_ISBN_ZH_YEAR = 1987


def shelf_strata(case: dict) -> list:
    """The SHELF_STRATA tags one case record belongs to (pure)."""
    zh = "zho" in facets.language_tags(case.get("languages"))
    tags = ["zh" if zh else "non_zh"]
    year = case.get("publish_year")
    if zh and year is not None and year < PRE_ISBN_ZH_YEAR:
        tags.append("pre1987_zh")
    if case.get("isbn_masked") is False:
        tags.append("no_isbn")
    elif case.get("isbn_masked") is True:
        tags.append("with_isbn")
    return tags


def stratum_members(case_records: list) -> dict:
    """{stratum: [case records]} over SHELF_STRATA, every stratum
    present (possibly empty), case order kept."""
    members: dict = {s: [] for s in SHELF_STRATA}
    for case in case_records:
        for tag in shelf_strata(case):
            members[tag].append(case)
    return members


def register_listing_authors(cat, case_rows: list) -> int:
    """Register B-shelf author keys that are not OL author keys.

    The capture converter (``scripts/enzh/capture_to_cases.py``)
    writes ``author_keys`` as ``facets.author_name_key`` of the names
    AS PRINTED -- the shelf has no OL author keys, exactly like a
    merchant listing. ``Catalogue.case_record`` resolves name and
    pinyin keys by author key, so an unregistered name key would
    resolve to nothing and ``author_verdict`` would return
    'conflict' (a hard work veto, ``author_conflict``) against every
    candidate. Each such key is registered as an author record whose
    name is the key itself (``author_name_key`` is idempotent),
    giving it its name key and pinyin keys through the ONE
    ``Catalogue.add_authors`` path. OL keys (``/authors/...``) are
    left to ``ensure_authors``. Returns the number of keys passed.
    """
    keys = sorted({k for c in case_rows for k in (c.get("author_keys") or [])
                   if k and not str(k).startswith("/authors/")})
    cat.add_authors([{"key": k, "name": k} for k in keys])
    return len(keys)


def variant_author(case: dict, ed: dict, variant: str) -> str:
    """Author verdict for one pair under one ablation variant."""
    if variant in ("base", "+emb"):
        return verdict_with(
            case["author_keys"], case["author_name_keys_base"], set(),
            ed["author_keys"], ed["author_name_keys_base"], set())
    if variant == "+wikidata":
        return verdict_with(
            case["author_keys"], case["author_name_keys"], set(),
            ed["author_keys"], ed["author_name_keys"], set())
    if variant == "+pinyin":
        return verdict_with(
            case["author_keys"], case["author_name_keys_base"],
            case["author_pinyin_keys"],
            ed["author_keys"], ed["author_name_keys_base"],
            ed["author_pinyin_keys"])
    return verdict_with(
        case["author_keys"], case["author_name_keys"],
        case["author_pinyin_keys"],
        ed["author_keys"], ed["author_name_keys"],
        ed["author_pinyin_keys"])


def evaluate_suite(cat, data_dir: Path, suite_name: str,
                   case_records: list, editions: list, ed_by_key: dict,
                   weights, thresholds, conn, work_emb, case_vecs,
                   tf, by_stratum: bool = False) -> dict:
    """Score one suite under every ablation variant.

    ``by_stratum`` (B-shelf only, WP-H2) adds a ``strata`` block: the
    same ``account_variant`` over each SHELF_STRATA subset, reusing the
    suite's candidates and scores (nothing is re-blocked or re-scored).
    Off by default, so B-enzh's output is unchanged."""
    work_row = {}
    mat = None
    if work_emb is not None:
        keys, mat = work_emb
        work_row = {k: i for i, k in enumerate(keys)}

    def emb_cos(case: dict, work_key):
        if mat is None or work_key not in work_row:
            return None
        v = case_vecs.get(case["key"])
        if v is None:
            return None
        norm = float(np.linalg.norm(v))
        if norm == 0:
            return None
        return float(np.dot(v / norm, mat[work_row[work_key]]))

    blocker = pathb.Blocker(editions)
    trgm = pathb.pg_trgm_neighbours(conn, case_records, editions)

    def ann_keys(case: dict, top_works: int = 20) -> list:
        if mat is None or case["key"] not in case_vecs:
            return []
        v = case_vecs[case["key"]]
        norm = float(np.linalg.norm(v))
        if norm == 0:
            return []
        sims = mat @ (v / norm)
        top = np.argsort(-sims)[:top_works]
        keys_list, _ = work_emb
        out = []
        for i in top:
            for ek in blocker.by_work.get(keys_list[int(i)], [])[:4]:
                out.append(ek)
        return out

    candidates: dict = {}
    for case in case_records:
        extra = [ek for ek, _s in trgm.get(case["key"], [])]
        extra += ann_keys(case)
        candidates[case["key"]] = blocker.candidates(case, extra_keys=extra)

    # Coverage of the embedding witness (before any scoring). A case
    # whose decided answer is "no reference work" has no true work to
    # carry a vector, so the true-work coverage denominator is the
    # present-answer cases (identical to len(case_records) when no
    # case is absent-answer, i.e. on B-enzh).
    n_cases_with_emb = 0
    n_true_with_emb = 0
    for case in case_records:
        cands = candidates[case["key"]]
        if any(emb_cos(case, ed_by_key[ek]["work_key"]) is not None
               for ek in cands):
            n_cases_with_emb += 1
        if is_present_answer(case) \
                and emb_cos(case, case["work_key"]) is not None:
            n_true_with_emb += 1
    n_present = sum(1 for c in case_records if is_present_answer(c))
    n_absent = len(case_records) - n_present

    results: dict = {}
    members = stratum_members(case_records) if by_stratum else {}
    strata_results: dict = {s: {} for s in members}
    author_band_by_variant: dict = {}
    for variant in VARIANTS:
        use_emb = variant in ("+emb", "full")
        feature_rows = []
        pair_index = []  # (case, edition)
        for case in case_records:
            for ek in candidates[case["key"]]:
                ed = ed_by_key[ek]
                f = pathb.pair_features(case, ed,
                                        emb_cos(case, ed["work_key"])
                                        if use_emb else None)
                # pair_features computed the author verdict from the
                # records' FULL key sets; substitute the variant's
                # ablated verdict — the SQL band function takes the
                # verdict as an input, so this is the only change.
                f["author_verdict"] = variant_author(case, ed, variant)
                df_min = min((tf.df.get(t, 0) for t in f["shared_tokens"]),
                             default=None)
                f["tf_rarity"] = (0.0 if df_min is None else
                                  max(-3.0, min(3.0, math.log2(
                                      (tf.n + 1) / (df_min + 1)) - 6.0)))
                feature_rows.append(f)
                pair_index.append((case, ed))
        bands = []
        for start in range(0, len(feature_rows), 50000):
            bands.extend(pathb.apply_sql_bands(
                conn, feature_rows[start:start + 50000]))
        author_band_by_variant[variant] = bands
        by_case: dict = defaultdict(list)
        for f, b, (case, ed) in zip(feature_rows, bands, pair_index):
            tf_adj = f["tf_rarity"] if b["title"] in ("high", "mid") else 0.0
            by_case[case["key"]].append({
                "work_key": ed["work_key"],
                "score": pathb.score_pair(b, weights, tf_adj),
                "work_veto": b["work_veto"],
                "author_band": b["author"],
                "title_band": b["title"],
            })
        results[variant] = account_variant(
            case_records, candidates, by_case, ed_by_key, thresholds)
        for stratum, subset in members.items():
            strata_results[stratum][variant] = account_variant(
                subset, candidates, by_case, ed_by_key, thresholds)
    # Author-band movement: pairs whose author band is 'alias' in a
    # variant but not in base (the witnesses' visible effect).
    base_bands = author_band_by_variant["base"]
    movement = {}
    for variant in ("+wikidata", "+pinyin", "full"):
        moved = sum(1 for b0, b1 in zip(base_bands,
                                        author_band_by_variant[variant])
                    if b0["author"] != b1["author"])
        alias_gained = sum(1 for b0, b1 in zip(
            base_bands, author_band_by_variant[variant])
            if b1["author"] == "alias" and b0["author"] != "alias")
        movement[variant] = {"pairs_author_band_changed": moved,
                             "pairs_alias_gained": alias_gained}
    out = {
        "suite": suite_name,
        "n_cases": len(case_records),
        "embedding_coverage": {
            "cases_with_any_candidate_vector": prop(
                n_cases_with_emb, len(case_records)),
            "cases_whose_true_work_has_vector": prop(
                n_true_with_emb, n_present),
            "note": ("PR 4 work vectors cover the 4,993 slice works "
                     "only; B-enzh true works are mostly completion "
                     "works without vectors, so the embedding "
                     "witness can only fire where a candidate work "
                     "is a slice work."),
        },
        "variants": results,
        "author_band_movement_vs_base": movement,
    }
    if n_absent:
        # Only when the suite holds absent-answer cases (B-shelf's
        # "no reference work" rows): B-enzh output keeps its shape.
        out["n_cases_present_answer"] = n_present
        out["n_cases_absent_answer"] = n_absent
    if by_stratum:
        out["strata"] = {
            "note": ("overlapping tags: language via facets.language_tags; "
                     f"pre1987_zh = zh and publish_year < {PRE_ISBN_ZH_YEAR}; "
                     "no_isbn / with_isbn from isbn_masked (False / True; "
                     "unrecorded is in neither). Small strata: read the "
                     "Wilson intervals, not the point values."),
            **{s: {"n_cases": len(subset),
                   "n_cases_present_answer": sum(
                       1 for c in subset if is_present_answer(c)),
                   "variants": strata_results[s]}
               for s, subset in members.items()},
        }
    return out


def author_cross_script_probe(cat, slice_authors: list) -> dict:
    """Per-witness author-verdict probe on REAL cross-script names.

    B-enzh cases share their author keys with the candidate editions
    (both come from the same OL work), so the case-level author band
    is 'agree' there regardless of witnesses — it cannot show what
    pinyin/wikidata add. This probe can: for every slice author whose
    wikidata row carries BOTH an English and a Chinese label, it
    builds the serving-shaped pair — a listing whose author was
    typed as the English label, against a candidate whose author is
    the author's Chinese canonical form — and reports the verdict
    distribution under each ablation variant. The reverse direction
    (typed Chinese, candidate English) is reported too.
    """
    from collections import Counter

    def typed_record(typed: str) -> dict:
        base = {facets.author_name_key(typed)} - {""}
        pinyin = facets.pinyin_keys(typed)
        if not facets._CJK_RE.search(typed):
            compact = facets.compact_latin_key(typed)
            if compact:
                pinyin = set(pinyin) | {compact}
        return {"author_keys": set(), "base": base, "pinyin": pinyin}

    def candidate_record(author_key: str, canonical: str,
                         wd: dict | None) -> dict:
        base = {facets.author_name_key(canonical)} - {""}
        full = set(base)
        pinyin = set()
        forms = [canonical]
        if wd:
            forms += [wd.get("label_en"), wd.get("label_zh")] \
                + list(wd.get("aliases_en") or []) \
                + list(wd.get("aliases_zh") or [])
        for form in forms:
            if not form:
                continue
            full.add(facets.author_name_key(form))
            pinyin |= facets.pinyin_keys(form)
            if not facets._CJK_RE.search(str(form)):
                compact = facets.compact_latin_key(form)
                if compact:
                    pinyin.add(compact)
        full.discard("")
        return {"author_keys": set(), "base": base, "full": full,
                "pinyin": pinyin}

    def verdict(typed: dict, cand: dict, variant: str) -> str:
        if variant == "base":
            return verdict_with([], typed["base"], set(),
                                [], cand["base"], set())
        if variant == "+wikidata":
            return verdict_with([], typed["base"], set(),
                                [], cand["full"], set())
        if variant == "+pinyin":
            return verdict_with([], typed["base"], typed["pinyin"],
                                [], cand["base"], cand["pinyin"])
        return verdict_with([], typed["base"], typed["pinyin"],
                            [], cand["full"], cand["pinyin"])

    directions = {"en_typed_vs_zh_candidate": Counter(),
                  "zh_typed_vs_en_candidate": Counter()}
    n_pairs = {"en_typed_vs_zh_candidate": 0,
               "zh_typed_vs_en_candidate": 0}
    per_variant = {v: {d: Counter() for d in directions}
                   for v in ("base", "+wikidata", "+pinyin", "full")}
    for a in slice_authors:
        wd = cat.wikidata_by_author.get(a["key"])
        if not wd or not wd.get("label_en") or not wd.get("label_zh"):
            continue
        canonical = (a.get("name") or a.get("personal_name") or "").strip()
        if not canonical:
            continue
        cand = candidate_record(a["key"], canonical, wd)
        # Direction 1: typed English label, candidate = the Chinese
        # form (label_zh as the candidate's canonical form).
        cand_zh = {"author_keys": set(),
                   "base": {facets.author_name_key(wd["label_zh"])},
                   "full": cand["full"], "pinyin": cand["pinyin"]}
        typed_en = typed_record(wd["label_en"])
        n_pairs["en_typed_vs_zh_candidate"] += 1
        for v in per_variant:
            per_variant[v]["en_typed_vs_zh_candidate"][
                verdict(typed_en, cand_zh, v)] += 1
        # Direction 2: typed Chinese label, candidate = English form.
        cand_en = {"author_keys": set(),
                   "base": {facets.author_name_key(wd["label_en"])},
                   "full": cand["full"], "pinyin": cand["pinyin"]}
        typed_zh = typed_record(wd["label_zh"])
        n_pairs["zh_typed_vs_en_candidate"] += 1
        for v in per_variant:
            per_variant[v]["zh_typed_vs_en_candidate"][
                verdict(typed_zh, cand_en, v)] += 1
    out = {"n_authors_probed": n_pairs,
           "verdicts": {}}
    for v, dirs in per_variant.items():
        out["verdicts"][v] = {
            d: {band: dirs[d][band]
                for band in ("agree", "alias", "partial", "conflict",
                             "missing") if dirs[d][band]}
            for d in directions}
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", type=Path, default=None)
    args = parser.parse_args(argv)
    data_dir = (args.data_dir or pathb.default_data_dir()).expanduser()

    model = json.loads((data_dir / "out" / "pathb_model.json").read_text())
    # pathb_model.json stores weights as {field_name: {band: weight}};
    # pathb.score_pair takes the list form indexed by field position.
    weights = [model["weights"][name] for name in pathb.FIELD_NAMES]
    thresholds = model["thresholds"]

    cat = pathb.Catalogue(data_dir)
    slice_raw = pathb._read(data_dir / "parquet" / "slice_editions.parquet")
    editions = [cat.edition_record(e) for e in slice_raw]

    enzh_raw = pathb._read(
        data_dir / "parquet" / "benchmarks" / "b_enzh.parquet")
    enzh_cases = [cat.case_record(c, "b_enzh") for c in enzh_raw]
    cat.ensure_authors({k for c in enzh_cases for k in c["author_keys"]})
    # case_record froze the author key sets before ensure_authors ran
    # for non-slice authors; rebuild them now that all authors exist.
    enzh_cases = [cat.case_record(c, "b_enzh") for c in enzh_raw]

    completion = pathb.load_reference_completion(
        cat, data_dir, {"b_mask": [], "b_enzh": enzh_cases})
    seen = {e["key"] for e in editions}
    editions = editions + [e for e in completion if e["key"] not in seen]
    ed_by_key = {e["key"]: e for e in editions}
    tf = pathb.TermFreq(editions)

    work_emb = pathb.load_work_embeddings(data_dir)
    case_vecs: dict = {}
    cv_path = data_dir / "out" / "case_embeddings.parquet"
    if cv_path.exists():
        table = pq.read_table(cv_path)
        for k, v in zip(table.column("case_key").to_pylist(),
                        table.column("embedding").to_pylist()):
            case_vecs[k] = np.array(v, dtype=np.float32)

    slice_author_rows = pathb._read(
        data_dir / "parquet" / "slice_authors.parquet")
    probe = author_cross_script_probe(cat, slice_author_rows)

    conn = pathb.pg_connect()
    out: dict = {
        "generated_at": datetime.now(timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"),
        "model": {"round": model.get("round"),
                  "thresholds": thresholds,
                  "note": "Frozen PR 4 model; no refit in PR 7."},
        "reference_editions": len(editions),
        "author_cross_script_probe": probe,
    }
    out["b_enzh"] = evaluate_suite(
        cat, data_dir, "b_enzh", enzh_cases, editions, ed_by_key,
        weights, thresholds, conn, work_emb, case_vecs, tf)

    shelf_path = data_dir / "parquet" / "benchmarks" / "b_shelf.parquet"
    if shelf_path.exists():
        shelf_raw = pathb._read(shelf_path)
        register_listing_authors(cat, shelf_raw)
        shelf_cases = [cat.case_record(c, "b_shelf") for c in shelf_raw]
        cat.ensure_authors({k for c in shelf_cases
                            for k in c["author_keys"]})
        shelf_cases = [cat.case_record(c, "b_shelf") for c in shelf_raw]
        completion2 = pathb.load_reference_completion(
            cat, data_dir, {"b_mask": [], "b_enzh": shelf_cases})
        seen2 = {e["key"] for e in editions}
        editions2 = editions + [e for e in completion2
                                if e["key"] not in seen2]
        out["b_shelf"] = evaluate_suite(
            cat, data_dir, "b_shelf", shelf_cases, editions2,
            {e["key"]: e for e in editions2},
            weights, thresholds, conn, work_emb, case_vecs,
            pathb.TermFreq(editions2), by_stratum=True)
    else:
        out["b_shelf"] = "PENDING OWNER DATA"
    conn.close()

    out_path = data_dir / "out" / "enzh_results.json"
    out_path.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n",
                        encoding="utf-8")
    print(json.dumps(out["b_enzh"], indent=2, ensure_ascii=False))
    print("author_cross_script_probe:")
    print(json.dumps(probe, indent=2, ensure_ascii=False))
    # B-shelf is reported on its own, never folded into B-enzh (§3.4).
    if isinstance(out["b_shelf"], str):
        print(f"b_shelf: {out['b_shelf']}")
    else:
        print("b_shelf (reported separately from b_enzh):")
        print(json.dumps(out["b_shelf"], indent=2, ensure_ascii=False))
    print(f"written: {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
