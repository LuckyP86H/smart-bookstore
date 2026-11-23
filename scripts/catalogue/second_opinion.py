"""Second-opinion measurement for the Path B review band (PR 4).

Plan §12 decision 6 + next-phase §6: the LLM second opinion inside
the uncertain band stays OFF. What this script runs is the prescribed
MEASUREMENT only: Jev text questions and a Workers AI judge are
benchmarked on pairs that landed in the fitted review band, scored
first-attempt, veto-bound — a judge saying "link" on a vetoed pair
counts as a veto violation, never as a link. The output is a number
for the owner's decision, not a shipped behaviour.

Pairs come from ``out/pathb_band_pairs.json`` (exported by pathb.py:
pairs whose fitted score sits between the frozen thresholds),
sampled to ~120, stratified vetoed / non-vetoed where the band
allows. Ground-truth labels come from the benchmark suites; judges
never see them.

Providers:
* Jev via the sanctioned helper
  ``~/workspace/custom-connectors/custom.typesafe/bin/jev_ask.py``
  (one probe call first; on billing/auth failure the exact error is
  recorded and the run proceeds Workers-AI-only — the owner's
  prepaid credit was reported expired 2026-11-21).
* Workers AI ``@cf/meta/llama-3.1-8b-instruct`` via the Cloudflare
  surrogate, with the POC's prompt shape (``poc/RESULTS.md``,
  rehearsal numbers only — this run is the Step-5 measurement).

Output: ``$DATA_DIR/out/second_opinion_results.json`` + the summary
section of PATHB.md is filled in place.
"""

from __future__ import annotations

import argparse
import json
import random
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import embed_works  # noqa: E402
import facets  # noqa: E402
import pathb  # noqa: E402

JEV_HELPER = Path.home() / "workspace" / "custom-connectors" \
    / "custom.typesafe" / "bin" / "jev_ask.py"
JEV_MODEL = "jev-1.14.0"
WORKERS_MODEL = "@cf/meta/llama-3.1-8b-instruct"
SEED = 20261122
CAP = 120

RULES = (
    "Editorial rules: translations of the same text are the SAME work; "
    "volumes of one multi-volume work are the SAME work; series members "
    "(book 1, book 2) are DIFFERENT works; a study guide, summary, "
    "workbook or companion about a work is NOT that work; an abridged "
    "text is NOT the same work as the full text."
)


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def fmt_record(title, subtitle, authors, year, publishers, languages,
               pages, edition_name) -> str:
    lines = [f"Title: {title or ''}"]
    if subtitle:
        lines.append(f"Subtitle: {subtitle}")
    lines.append(f"Authors: {', '.join(a for a in authors if a)}")
    lines.append(f"Year: {year if year is not None else ''}")
    lines.append(f"Publishers: {', '.join(publishers or [])}")
    lines.append(f"Languages: {', '.join(languages or [])}")
    lines.append(f"Pages: {pages if pages is not None else ''}")
    if edition_name:
        lines.append(f"Edition note: {edition_name}")
    return "\n".join(lines)


def sample_pairs(band_pairs: list, cap: int = CAP) -> list:
    rng = random.Random(SEED)
    vetoed = [p for p in band_pairs if p.get("work_veto")]
    clean = [p for p in band_pairs if not p.get("work_veto")]
    rng.shuffle(vetoed)
    rng.shuffle(clean)
    take_v = min(len(vetoed), cap // 2)
    take_c = min(len(clean), cap - take_v)
    take_v = min(len(vetoed), cap - take_c)
    return vetoed[:take_v] + clean[:take_c]


def jev_ask(state: str, payload_path: Path) -> dict:
    payload = {
        "model": JEV_MODEL,
        "state": state,
        "questions": {
            "same_work_q": {
                "type": "choice",
                "instructions": (
                    "Decide whether Record A and Record B are editions "
                    "of the same underlying work. " + RULES),
                "criteria": {
                    "same_work": "A and B are editions of the same work",
                    "different_work": "A and B are different works",
                    "uncertain": "The metadata is insufficient to decide",
                },
            }
        },
    }
    payload_path.write_text(json.dumps(payload, ensure_ascii=False),
                            encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, str(JEV_HELPER), str(payload_path)],
        capture_output=True, text=True, timeout=180)
    if proc.returncode != 0:
        raise RuntimeError(
            f"jev_ask failed rc={proc.returncode}: "
            f"{(proc.stdout or proc.stderr)[:500]}")
    return json.loads(proc.stdout)


def workers_judge(state: str) -> str:
    prompt = (
        "You are judging whether two book records are editions of the "
        "same underlying work.\n" + RULES + "\n\n" + state + "\n\n"
        'Answer with one JSON object only: {"verdict": "yes"} if they '
        'are the same work, {"verdict": "no"} if different works, '
        '{"verdict": "uncertain"} if the metadata is insufficient.')
    status, body = embed_works.cf_call(
        f"/accounts/{embed_works.ACCOUNT_ID}/ai/run/{WORKERS_MODEL}",
        {"messages": [{"role": "user", "content": prompt}]})
    if status != 200:
        raise RuntimeError(f"Workers AI judge HTTP {status}: "
                           f"{json.dumps(body)[:300]}")
    resp = body.get("result", {}).get("response")
    if isinstance(resp, dict):
        return str(resp.get("verdict", "")).lower()
    text = str(resp or "")
    for verdict in ("yes", "no", "uncertain"):
        if f'"{verdict}"' in text:
            return verdict
    return "unparsed"


def summarise(records: list, judge_key: str) -> dict:
    """Accuracy/agreement per veto stratum for one judge.

    A judge 'link' verdict on a vetoed pair is a veto violation."""
    out = {}
    for stratum, subset in (
            ("vetoed", [r for r in records if r["vetoed"]]),
            ("non_vetoed", [r for r in records if not r["vetoed"]]),
            ("all", records)):
        judged = [r for r in subset if r.get(judge_key) is not None]
        decided = [r for r in judged
                   if r[judge_key] in ("link", "no_link")]
        correct = sum(1 for r in decided
                      if (r[judge_key] == "link") == (r["label"] == 1))
        violations = sum(1 for r in judged
                         if r["vetoed"] and r[judge_key] == "link")
        out[stratum] = {
            "n": len(subset),
            "judged": len(judged),
            "decided": len(decided),
            "accuracy_decided": (correct / len(decided)) if decided else None,
            "veto_violations": violations,
        }
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument("--cap", type=int, default=CAP)
    args = parser.parse_args(argv)
    data_dir = (args.data_dir or pathb.default_data_dir()).expanduser()

    band_pairs = json.loads(
        (data_dir / "out" / "pathb_band_pairs.json").read_text(
            encoding="utf-8"))
    sampled = sample_pairs(band_pairs, cap=args.cap)
    pathb.log_progress(data_dir, f"second opinion: {len(sampled)} band "
                                 f"pairs sampled from {len(band_pairs)}")

    # Resolve metadata for both sides of each sampled pair.
    cat = pathb.Catalogue(data_dir)
    ed_keys = set()
    for p in sampled:
        if p["source"] == "bpairs":
            ed_keys.add(p["edition_key_a"])
        ed_keys.add(p["edition_key_b"])
    raw_editions = cat.fetch_editions(ed_keys)
    cat.ensure_works({e.get("work_key") for e in raw_editions.values()})
    cat.ensure_authors({k for e in raw_editions.values()
                        for k in cat.work_authors.get(e.get("work_key"),
                                                      [])})
    mask_cases = {}
    for suite in ("b_mask",):
        for row in pathb._read(data_dir / "parquet" / "benchmarks"
                               / f"{suite}.parquet"):
            mask_cases[row["case_id"]] = row

    def edition_text(key: str) -> str:
        e = raw_editions[key]
        author_keys = cat.work_authors.get(e.get("work_key"), [])
        authors = [cat.author_names.get(k) or k for k in author_keys]
        return fmt_record(e.get("title"), e.get("subtitle"), authors,
                          e.get("publish_year"), e.get("publishers"),
                          e.get("languages"), e.get("number_of_pages"),
                          e.get("edition_name"))

    def case_text(case_id: str) -> str:
        row = mask_cases[case_id]
        authors = [cat.author_names.get(k) or k
                   for k in (row.get("author_keys") or [])]
        return fmt_record(row.get("title"), row.get("subtitle"), authors,
                          row.get("publish_year"), row.get("publishers"),
                          row.get("languages"), row.get("number_of_pages"),
                          None)

    records = []
    for p in sampled:
        if p["source"] == "bpairs":
            text_a = edition_text(p["edition_key_a"])
        else:
            text_a = case_text(p["case_id"])
        state = f"Record A:\n{text_a}\n\nRecord B:\n" \
                f"{edition_text(p['edition_key_b'])}"
        records.append({**p, "vetoed": bool(p.get("work_veto")),
                        "state": state})

    tmp_payload = data_dir / "out" / "jev_payload_tmp.json"

    # --- Jev: ONE probe call first. ---
    jev_status = {"attempted": True, "available": False, "error": None}
    jev_results: dict = {}
    if records:
        try:
            probe = jev_ask(records[0]["state"], tmp_payload)
            ans = probe["answers"]["same_work_q"]
            jev_status["available"] = True
            jev_status["model_echo"] = probe.get("model")
            jev_results[0] = ans
        except Exception as err:  # noqa: BLE001 - recorded, not fatal
            jev_status["error"] = str(err)[:500]
            pathb.log_progress(data_dir, f"Jev unavailable: "
                                         f"{jev_status['error']}")
    if jev_status["available"]:
        for i, rec in enumerate(records):
            if i in jev_results:
                ans = jev_results[i]
            else:
                try:
                    ans = jev_ask(rec["state"], tmp_payload)[
                        "answers"]["same_work_q"]
                except Exception as err:  # noqa: BLE001
                    rec["jev"] = None
                    rec["jev_error"] = str(err)[:300]
                    continue
            choice = ans.get("choice")
            rec["jev"] = {"same_work": "link",
                          "different_work": "no_link",
                          "uncertain": "uncertain"}.get(choice, "unparsed")
            rec["jev_probabilities"] = ans.get("probabilities")
            rec["jev_confidence"] = ans.get("confidence")
    for rec in records:
        rec.setdefault("jev", None)

    # --- Workers AI judge. ---
    workers_status = {"attempted": True, "available": True, "error": None}
    for rec in records:
        try:
            verdict = workers_judge(rec["state"])
            rec["workers"] = {"yes": "link", "no": "no_link",
                              "uncertain": "uncertain"}.get(verdict,
                                                            "unparsed")
        except Exception as err:  # noqa: BLE001
            rec["workers"] = None
            workers_status["available"] = False
            workers_status["error"] = str(err)[:500]

    out_records = [{k: v for k, v in r.items() if k != "state"}
                   for r in records]
    result = {
        "generated_at": utc_now(),
        "feature_state": "OFF — measurement only (§12 decision 6)",
        "band_pairs_available": len(band_pairs),
        "sampled": len(records),
        "sampled_vetoed": sum(1 for r in records if r["vetoed"]),
        "sampled_non_vetoed": sum(1 for r in records if not r["vetoed"]),
        "jev": {**jev_status, "summary": summarise(records, "jev")},
        "workers_ai": {**workers_status,
                       "model": WORKERS_MODEL,
                       "summary": summarise(records, "workers")},
        "records": out_records,
    }
    # Fill the PATHB.md second-opinion section in place.
    md_path = Path(__file__).with_name("PATHB.md")
    if md_path.exists():
        def acc(summary, key):
            v = summary[key]["accuracy_decided"]
            return "—" if v is None else f"{v:.3f}"
        js = result["jev"]["summary"]
        ws = result["workers_ai"]["summary"]
        # Reframed format (the format PATHB.md's renderer also
        # emits from second_opinion_results.json): veto violations
        # are the headline, the sample's provenance is stated, and
        # the band caveat appears when the upper threshold is None.
        from collections import Counter
        prov_counts = Counter(r.get("source") for r in records)
        prov_labels = (("b_mask_fit", "pairs from the B-mask fit half"), ("b_mask_eval", "from the B-mask eval half"), ("bpairs", "from B-pairs"))
        prov = ", ".join(f"{prov_counts[k]} {label}"
                         for k, label in prov_labels
                         if prov_counts.get(k))
        band_note = ""
        try:
            model_rec = json.loads(
                (data_dir / "out" / "pathb_model.json").read_text(
                    encoding="utf-8"))
            m_upper = model_rec["thresholds"]["upper"]
            m_lower = model_rec["thresholds"]["lower"]
        except Exception:  # noqa: BLE001 - caveat is conditional only
            m_upper, m_lower = "unknown", None
        if m_upper is None:
            # pathb._fmt is None-safe (renders "—"), matching the
            # renderer's version of this caveat: m_lower is None
            # when the calibration pool was empty, and a bare
            # ``{m_lower:.3f}`` would raise TypeError there (Lily
            # round 2, finding 10).
            band_note = (
                " Note what \"band\" means in the propose-only "
                "outcome: with the upper threshold None and the lower "
                f"threshold at the observed score floor "
                f"({pathb._fmt(m_lower, 3)}), the exported band holds "
                "effectively every scored pair — it is not a "
                "selective band, so this is a sample of scored pairs "
                "generally, not of a narrow review queue.")
        if result["jev"]["available"]:
            jev_bullet = (
                f"- Jev ({result['jev'].get('model_echo')}): "
                f"available, model echo "
                f"{result['jev'].get('model_echo')}. Headline: "
                f"**{js['vetoed']['veto_violations']} veto "
                f"violations** in {js['vetoed']['n']} vetoed pairs. "
                f"Decided accuracy — vetoed: {acc(js, 'vetoed')}, "
                f"non-vetoed: {acc(js, 'non_vetoed')}, all: "
                f"{acc(js, 'all')}. Read the vetoed figure with its "
                "caveat: it is tautological post-veto — every vetoed "
                "pair in the sample is a true non-match and the veto "
                "already forbids the link, so vetoed accuracy is "
                "fixed by the veto rather than earned by the judge; "
                "the judge's real signal on vetoed pairs is the "
                "violation count.\n")
        else:
            jev_bullet = (f"- Jev: UNAVAILABLE — "
                          f"{result['jev'].get('error')}\n")
        section = (
            f"Band pairs available: {result['band_pairs_available']}; "
            f"sampled {result['sampled']} "
            f"({result['sampled_vetoed']} vetoed / "
            f"{result['sampled_non_vetoed']} non-vetoed), first-attempt, "
            f"veto-bound (a judge 'link' on a vetoed pair counts as a "
            f"veto violation, never a link). Sample provenance: "
            f"{prov}.{band_note}\n\n"
            f"{jev_bullet}"
            f"- Workers AI ({WORKERS_MODEL}): headline: "
            f"**{ws['vetoed']['veto_violations']} veto violations** "
            f"in {ws['vetoed']['n']} vetoed pairs. Decided accuracy "
            f"— vetoed: {acc(ws, 'vetoed')} (same post-veto caveat), "
            f"non-vetoed: {acc(ws, 'non_vetoed')}, all: "
            f"{acc(ws, 'all')}.\n\n"
            "The feature stays **OFF** (§12 decision 6): this is the "
            "prescribed measurement for the owner's decision, not a "
            "shipped behaviour. Full records: "
            "`out/second_opinion_results.json` in the data dir.")
        text = md_path.read_text(encoding="utf-8")
        placeholder = ("PENDING — filled in after second_opinion.py "
                       "runs; the feature stays OFF regardless of the "
                       "numbers.")
        if placeholder in text:
            md_path.write_text(text.replace(placeholder, section),
                               encoding="utf-8")

    out_path = data_dir / "out" / "second_opinion_results.json"
    out_path.write_text(json.dumps(result, indent=2, ensure_ascii=False)
                        + "\n", encoding="utf-8")
    pathb.log_progress(data_dir, f"second opinion written: {out_path}; "
                                 f"jev available={jev_status['available']}")
    print(json.dumps({"jev": result["jev"], "workers_ai":
                      {k: v for k, v in result["workers_ai"].items()
                       if k != "summary"},
                      "jev_summary": result["jev"]["summary"],
                      "workers_summary": result["workers_ai"]["summary"]},
                     indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
