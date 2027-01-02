"""RESULTS.md for the B-photo benchmark (WP-8D). All scores and verdicts
come from score.py; this file only lays them out.

The verdicts are scored on the two pre-registered systems alone, so the
extra systems cannot change which cases flow (b) is judged on (PR-8).
"""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

import run_benchmark as rb
import score as scorer
import synthetic

RESULTS = rb.REPO / "research" / "b-photo" / "RESULTS.md"
NAMES = {"jev": "Jev", "workers_ai_vision": "Llama 3.2 vision", "clef": "Clef 2", "clef_flash": "Clef Flash",
         "clairic": "Clairic", rb.BASELINE: "No photo"}
FLOWS = {"a": "page to edition", "b": "one question at a time", "c": "Chinese page to work"}
PRIMARY = scorer.DecisionParams().primary_field


def table(head: list, rows: list) -> list:
    return ["| " + " | ".join(head) + " |", "|" + "---|" * len(head),
            *("| " + " | ".join(str(c) for c in r) + " |" for r in rows), ""]


def share(cell: dict | None) -> str:
    if not cell or not cell["n"]:
        return "–"
    lo, hi = cell["wilson95"]
    return f"{cell['k']}/{cell['n']} = {cell['value']:.0%} ({lo:.0%}–{hi:.0%})"


def rank(values: list, q: float):
    return scorer._nearest_rank(values, q)


def missing(cap, lists: dict, manifest: dict, runs: list) -> dict:
    """Cases the official pair has not been asked, per flow."""
    done = {r["key"] for r in runs}
    gaps: dict = defaultdict(int)
    for s, f, c in rb.work_list(cap, lists, list(rb.OFFICIAL), "abc"):
        gaps[f] += rb.key_of(s, f, c, 1) not in done
    return dict(gaps)


def write(cap, out: Path, results: Path = RESULTS) -> str:
    lists = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))
    manifest = rb.check_frozen(cap, out)
    runs, calls = rb.read_jsonl(out / "runs.jsonl"), rb.read_jsonl(out / "calls.jsonl")
    rehearsal = manifest.get("rehearsal", (cap.path.parent / synthetic.MARKER).exists())
    if not rehearsal and not manifest.get("rules_approved"):
        raise rb.Stop("this run was never approved by the owner; refusing to write real results")
    rows = rb.answers(out)
    with (out / "answers.jsonl").open("w", encoding="utf-8") as f:
        f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    official = scorer.score(cap.cases, [r for r in rows if r["system"] in rb.OFFICIAL], date_proof=cap.proof,
                            examples_skipped=cap.examples)
    everyone = scorer.score(cap.cases, rows, date_proof=cap.proof, examples_skipped=cap.examples)
    rb.write_json(out / "results.json", {"official": official, "all_systems": everyone, "manifest": manifest})
    gaps = missing(cap, lists, manifest, runs)
    systems = [s for s in NAMES if s in everyone["cells"]]

    md = ["# B-photo benchmark results (WP-8D)", ""]
    if rehearsal:
        md += ["**REHEARSAL on generated pages. Nothing below is a result.**", ""]
    md += [f"Run started {manifest['started_at']}. Rules: `PREREGISTRATION.md`; how the run works: `PROTOCOL.md`.",
           f"Owner approved the proposed numbers on: {manifest['rules_approved'] or 'not approved (rehearsal)'}.", ""]

    md += ["## Verdict per flow", ""]
    verdicts = []
    for f, label in FLOWS.items():
        d = official["decisions"].get(f)
        if gaps.get(f):
            verdicts.append([f"({f}) {label}", "–", "–", f"**No verdict yet**: {gaps[f]} questions not asked", ""])
            continue
        if d is None:
            verdicts.append([f"({f}) {label}", "–", "–", "**No verdict**: no cases", ""])
            continue
        cells = [official["cells"].get(s, {}).get(f, {}).get(d["field"], {}).get("all") for s in rb.OFFICIAL]
        verdicts.append([f"({f}) {label}", *map(share, cells),
                         f"**{'Keep Jev' if d['verdict'] == 'keep' else 'Use the Workers AI fallback'}**",
                         ", ".join(d["reasons"]) or "none"])
    md += table(["Flow", "Jev exact (95% interval)", "Llama 3.2 vision exact", "Verdict", "Failed checks"], verdicts)
    early = cap.proof["earliest"]
    if manifest["rules_approved"] and early and manifest["rules_approved"] > str(early):
        md += [f"The owner approved the numbers on {manifest['rules_approved']}, after the first photo ({early}). "
               "That date is as recorded at the start of the run.", ""]

    md += ["## Best possible score", "",
           "A model can only name an edition or work on the shortlist it is given. A low figure here is the "
           "catalogue's or the blocking's limit, not the model's.", "", "```", *rb.ceiling_text(rb.ceiling(cap, lists)),
           "```", ""]

    md += ["## Every system, primary field, first attempt", "",
           "Only Jev and Llama 3.2 vision decide anything. The others are extra, and \"No photo\" is the top of the "
           "shortlist taken without looking at the page.", ""]
    for f, label in FLOWS.items():
        field = PRIMARY[f]
        cells = {s: everyone["cells"][s].get(f, {}).get(field) for s in systems}
        body = [[NAMES[s], *(share(c[st]) for st in ("all", *scorer.PLAN_STRATA))] for s, c in cells.items()
                if c and any(r["system"] == s and r["flow"] == f for r in rows)]
        if body:
            md += [f"**({f}) {label}**, `{field}`", "", *table(["System", "all", *scorer.PLAN_STRATA], body)]

    fields = [x for x in scorer.SCORED_FIELDS if x not in ("edition_key", "work_key")]
    body = [[NAMES[s], *(share(everyone["cells"][s]["a"].get(x, {}).get("all")) for x in fields)]
            for s in systems if s != rb.BASELINE and any(r["system"] == s and r["flow"] == "a" for r in rows)]
    if body:
        md += ["## What flow (a) reported for each field", "",
           "Reported, never decisive. For Jev, Llama and Clef these are the identified "
           "edition's catalogue values, gated on the field being printed; Clairic reads "
           "the values itself and may match an ISBN anywhere in the catalogue, not only "
           "on the shortlist, so its rows are not like-for-like.", "",
               *table(["System", *fields], body)]
    body = [[NAMES[s], f, c["read"], c["valid"], c["valid_correct"], c["valid_wrong"], c["invalid_caught"]]
            for s, flows in everyone["isbn_self_grade"].items() for f, c in flows.items()]
    if body:
        md += ["ISBNs against their own check digit (valid is not the same as right):", "",
               *table(["System", "Flow", "Read", "Valid", "Valid and right", "Valid but wrong", "Caught"], body)]
    body = [[f"({f})", p["both"], p["candidate_only"], p["fallback_only"], p["neither"]]
            for f, p in official["paired_primary"].items()]
    if body:
        md += ["## Jev and Llama on the same cases", "",
               *table(["Flow", "Both right", "Jev only", "Llama only", "Neither"], body)]

    md += ["## Cases and dates", ""]
    photographed = cap.photographed
    md += table(["Stratum", "Cases", "Distinct books", "Minimum"],
                [[st, sum(st in c.strata for c in photographed),
                  len({c.base_case_id for c in photographed if st in c.strata}), n]
                 for st, n in {"all": scorer.DecisionParams().min_total_n["a"],
                               **scorer.DecisionParams().min_stratum_n}.items()])
    p = cap.proof
    md += [f"`date_proof`: {p['photos_dated_ok']} photos dated on or after {p['not_before']}, from {p['earliest']} to "
           f"{p['latest']}; {len(p['excluded'])} excluded.",
           *(f"- {c}: {why}" for c, why in p["excluded"].items()),
           f"Photo hashes: {manifest.get('hashes', 'not checked')}.", ""]

    md += ["## Cost, speed and failures", ""]
    body = []
    for s in rb.SYSTEMS:
        mine = [c for c in calls if c["ev"] == "reply" and c["key"].startswith(f"{s}/")]
        if not mine:
            continue
        usd, ms = sum(c["usd"] for c in mine), [c["ms"] for c in mine if c["ok"]]
        first = [r for r in runs if r["system"] == s and r["attempt"] == 1]
        body.append([NAMES[s], manifest["models"][s], len(mine), f"${usd:.4f}",
                     f"{usd / rb.NEURON_USD:.0f}" if rb.SYSTEMS[s]["api"] == "workers_ai" else "–",
                     f"{rank(ms, .5) / 1000:.1f} / {rank(ms, .9) / 1000:.1f} s" if ms else "–",
                     f"{sum(not r['ok'] for r in first)} of {len(first)}",
                     sum(r["system"] == s and r["attempt"] > 1 for r in runs)])
    md += table(["System", "Model", "Calls", "Cost at list price", "Neurons", "Median / p90 per call",
                 "First attempts failed", "Re-asks (not scored)"], body)
    unmeasured = sum(c["ok"] and None in c["tokens"] for c in calls if c["ev"] == "reply")
    if unmeasured:
        md += [f"{unmeasured} replies gave no full token count; their cost is an estimate.", ""]
    errors = defaultdict(int)
    for r in runs:
        if not r["ok"]:
            errors[(NAMES[r["system"]], str(r["error"])[:120].replace("|", "/").replace("\n", " "))] += 1
    md += [*(f"- {s}, {n} times: {e}" for (s, e), n in sorted(errors.items())), ""] if errors else []

    md += ["## Shortlist size and Worker requests (PR-9)", ""]
    body = []
    for s, flows in everyone["candidate_counts"].items():
        for f, m in flows.items():
            r, t, q = (m.get(k, {}) for k in ("candidates_raw", "candidates_sent", "subrequests"))
            body.append([NAMES[s], f, *(f"{x.get('median', '–')} / {x.get('p99', '–')} / {x.get('max', '–')}"
                                       for x in (r, t, q)), "yes" if q.get("move_client_side") else "no"])
    md += table(["System", "Flow", "Found", "Sent", "Requests", "Move to the browser?"], body)
    queries = [e["db_queries"] for e in lists["cases"].values()]
    md += ["Median / p99 / max. \"Found\" is before Path B keeps the 20 closest titles and drops the ones it rejects. "
           f"Requests are model calls + {rb.OTHER_SUBREQUESTS} (the stored photo and the database connection); "
           f"ranking also ran {rank(queries, .5)} database queries at the median and {max(queries, default=0)} at most, "
           "which do not count against the 50.", "",
           "## Reproduce", "",
           f"Code bundle `{manifest['code_sha256'][:16]}`, capture file `{manifest['capture_sha256'][:16]}`, "
           f"shortlists `{manifest['shortlists_sha256'][:16]}`. `run_benchmark.py verify` rebuilds every answer from "
           "the recorded replies.", ""]
    target = out / "RESULTS.md" if rehearsal else results
    target.write_text("\n".join(md), encoding="utf-8")
    lines = [x for x in scorer.render(official).splitlines()
             if not (x.startswith("DECISION flow") and gaps.get(x.split()[2]))]
    return "\n".join([*lines, *(f"flow {f}: no verdict yet, {n} questions not asked" for f, n in gaps.items() if n),
                      f"wrote {target}"])
