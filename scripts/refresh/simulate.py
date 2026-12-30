"""Write a SIMULATED newer slice from a real one (WP-9B rehearsal).

    python scripts/refresh/simulate.py --data-dir <slice dir> --out <new dir>

A stand-in until a newer Open Library dump is available (O7). The edits
are invented: they exercise each kind of change a refresh must handle,
and their rates say nothing about how much Open Library really changes.
Deterministic: which rows change depends only on their keys.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

GENERATED_AT = "2099-01-01T00:00:00Z"  # never mistaken for a real dump


def pick(key: str, what: str, per_mille: int) -> bool:
    return int(hashlib.sha256(f"{what}|{key}".encode()).hexdigest(), 16) % 1000 < per_mille


def mutate(works: list[dict], editions: list[dict], authors: list[dict]) -> tuple[list[dict], list[dict], dict]:
    n = {"works_dropped": 0, "works_retitled": 0, "editions_dropped": 0, "editions_moved": 0,
         "isbns_removed": 0, "isbns_reassigned": 0, "works_added": 0}
    kept_works = []
    for w in works:
        if pick(w["key"], "drop-work", 10):
            n["works_dropped"] += 1
            continue
        if pick(w["key"], "retitle", 10):
            w = {**w, "title": f"{w['title']} (revised)"}
            n["works_retitled"] += 1
        kept_works.append(w)
    keys = [w["key"] for w in kept_works]
    alive = set(keys)
    out = []
    for e in editions:
        if e["work_key"] not in alive:
            n["editions_dropped"] += 1
        elif pick(e["key"], "drop-edition", 30):
            n["editions_dropped"] += 1
        elif (e["isbn_13"] or e["isbn_10"]) and pick(e["key"], "reassign", 10):
            # The record was replaced: same book and ISBN, new key.
            out.append({**e, "key": e["key"] + "-SIM"})
            n["isbns_reassigned"] += 1
        elif pick(e["key"], "move", 10):
            out.append({**e, "work_key": keys[int(hashlib.sha256(e["key"].encode()).hexdigest(), 16) % len(keys)]})
            n["editions_moved"] += 1
        elif (e["isbn_13"] or e["isbn_10"]) and pick(e["key"], "strip", 10):
            out.append({**e, "isbn_13": [], "isbn_10": []})
            n["isbns_removed"] += 1
        else:
            out.append(e)
    for i in range(20):
        kept_works.append({**works[0], "key": f"/works/SIM{i}W", "title": f"Simulated new work {i}",
                           "author_keys": [authors[i % len(authors)]["key"]]})
        out.append({**editions[0], "key": f"/books/SIM{i}M", "work_key": f"/works/SIM{i}W",
                    "title": f"Simulated new work {i}", "isbn_13": [], "isbn_10": []})
        n["works_added"] += 1
    return kept_works, out, n


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--data-dir", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    src, dst = args.data_dir / "parquet", args.out / "parquet"
    if dst.exists():
        ap.error(f"{dst} already exists")
    dst.mkdir(parents=True)
    (args.out / "out").mkdir(exist_ok=True)
    tables = {t: pq.read_table(src / f"slice_{t}.parquet") for t in ("works", "editions", "authors")}
    works, editions, counts = mutate(*(tables[t].to_pylist() for t in ("works", "editions", "authors")))
    for name, rows in (("works", works), ("editions", editions)):
        pq.write_table(pa.Table.from_pylist(rows, schema=tables[name].schema), dst / f"slice_{name}.parquet")
    pq.write_table(tables["authors"], dst / "slice_authors.parquet")
    if (src / "wikidata_authors.parquet").exists():
        pq.write_table(pq.read_table(src / "wikidata_authors.parquet"), dst / "wikidata_authors.parquet")
    (args.out / "out" / "slice_manifest.json").write_text(json.dumps({
        "generated_at": GENERATED_AT, "simulated": True, "simulated_edits": counts,
        "total_works": len(works), "total_editions": len(editions), "total_authors": len(tables["authors"])}, indent=2))
    print(json.dumps(counts))


if __name__ == "__main__":
    main()
