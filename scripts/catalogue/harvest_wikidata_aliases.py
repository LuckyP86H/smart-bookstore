"""Wikidata alias harvest for the EN/ZH stratum (PR 7, plan §3.7/§4.2).

The plan's §3.7: "Wikidata earns its place here — author names and
famous-work titles across scripts (the new OL wikidata dump,
~700 MB, authors, is the harvest path)." The dump is authors-only
(plan §1: "Wikidata records relevant to OL, currently authors
only"), so this harvest covers AUTHOR names across scripts; it
reports the work-title count as zero with that reason rather than
inventing a source.

Inputs (under ``$DATA_DIR``):
    * ``dumps/ol_dump_wikidata_latest.txt.gz`` + its ``.manifest.json``
      (source file, sha256, fetched_at = the snapshot record, §4.2).
    * ``parquet/wikidata_authors.parquet`` — PR 1's parsed form of
      that dump (parse_wikidata.py; P648-bearing entities only).
    * ``parquet/slice_authors.parquet`` — the slice scope: aliases
      are harvested for slice authors, matching the seed loader's
      scope (scripts/seed/load_slice.py).

Outputs:
    * ``out/enzh_author_aliases.parquet`` — one row per harvested
      alias: author_key, alias, alias_key (OpenCC-normalised via
      facets.author_name_key), script ('en' | 'zh-hans' | 'zh-hant'),
      source ('wikidata'), pinyin_key (the author's Chinese-name
      pinyin key when derivable, else null). The author's own
      canonical name is never its own alias (the loader's rule).
    * ``out/enzh_alias_harvest.json`` — the §4.2 manifest entry:
      source file + snapshot id + sha256, row counts by script,
      cross-script author counts, pinyin coverage.

Consumers: scripts/catalogue/pathb.py's Catalogue merges the same
wikidata rows into author comparison directly; the seed loader
reads this harvest's pinyin keys (when the file exists) to fill
ref_authors.pinyin_key. Re-running with the same inputs reproduces
the same outputs (rows sorted by (author_key, alias_key, script)).

Usage:
    $DATA_DIR/venv/bin/python harvest_wikidata_aliases.py [--data-dir DIR]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent))

import facets  # noqa: E402

ALIASES_SCHEMA = pa.schema([
    ("author_key", pa.string()),
    ("alias", pa.string()),
    ("alias_key", pa.string()),
    ("script", pa.string()),
    ("source", pa.string()),
    ("pinyin_key", pa.string()),
])


def default_data_dir() -> Path:
    import os

    env = os.environ.get("DATA_DIR")
    return Path(env).expanduser() if env else Path.home() / \
        "workspace" / "review-scratch" / "smart-bookstore-p4-data"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _has_traditional(alias: str) -> bool:
    """True when OpenCC t2s changes the alias (traditional chars)."""
    import unicodedata

    nfkc = unicodedata.normalize("NFKC", alias)
    return facets._T2S.convert(nfkc) != nfkc


def harvest(data_dir: Path) -> dict:
    parquet_dir = data_dir / "parquet"
    wd_path = parquet_dir / "wikidata_authors.parquet"
    if not wd_path.exists():
        raise SystemExit(
            f"wikidata parquet missing: {wd_path} — the OL wikidata "
            "dump is the harvest source (§3.7); no substitute source "
            "is acceptable, stopping.")
    dump_manifest_path = data_dir / "dumps" / \
        "ol_dump_wikidata_latest.txt.gz.manifest.json"
    dump_manifest = (json.loads(dump_manifest_path.read_text())
                     if dump_manifest_path.exists() else {})

    wikidata = pq.read_table(wd_path).to_pylist()
    slice_authors = pq.read_table(
        parquet_dir / "slice_authors.parquet").to_pylist()
    slice_keys = {a["key"] for a in slice_authors}
    canonical_name = {}
    for a in slice_authors:
        name = (a.get("name") or a.get("personal_name") or "").strip()
        if name:
            canonical_name[a["key"]] = name

    rows: list[dict] = []
    seen: set = set()
    authors_with_wd = 0
    cross_script_authors = 0
    pinyin_authors = 0
    for wd in wikidata:
        author_key = wd.get("ol_author_key")
        if author_key not in slice_keys:
            continue
        authors_with_wd += 1
        forms: list[tuple[str, str]] = []
        if wd.get("label_en"):
            forms.append((wd["label_en"], "en"))
        for alias in wd.get("aliases_en") or []:
            forms.append((alias, "en"))
        if wd.get("label_zh"):
            forms.append((wd["label_zh"], "zh"))
        for alias in wd.get("aliases_zh") or []:
            forms.append((alias, "zh"))
        scripts_present = set()
        # Pinyin key from the author's Chinese name forms (the
        # wikidata zh label first, then the OL canonical name).
        pinyin = facets.pinyin_key(wd.get("label_zh") or "") or \
            facets.pinyin_key(canonical_name.get(author_key, ""))
        if pinyin:
            pinyin_authors += 1
        canon_key = facets.author_name_key(
            canonical_name.get(author_key, ""))
        for alias, group in forms:
            alias = (alias or "").strip()
            if not alias:
                continue
            alias_key = facets.author_name_key(alias)
            if not alias_key or alias_key == canon_key:
                continue
            script = "en" if group == "en" else (
                "zh-hant" if _has_traditional(alias) else "zh-hans")
            scripts_present.add("en" if group == "en" else "zh")
            dedupe = (author_key, alias_key, "wikidata")
            if dedupe in seen:
                continue
            seen.add(dedupe)
            rows.append({
                "author_key": author_key,
                "alias": alias,
                "alias_key": alias_key,
                "script": script,
                "source": "wikidata",
                "pinyin_key": pinyin or None,
            })
        if scripts_present == {"en", "zh"}:
            cross_script_authors += 1

    rows.sort(key=lambda r: (r["author_key"], r["alias_key"], r["script"]))
    out_dir = data_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    aliases_path = out_dir / "enzh_author_aliases.parquet"
    table = pa.table(
        {field.name: pa.array([r[field.name] for r in rows],
                              type=field.type)
         for field in ALIASES_SCHEMA},
        schema=ALIASES_SCHEMA)
    pq.write_table(table, aliases_path)

    by_script: dict = {}
    for r in rows:
        by_script[r["script"]] = by_script.get(r["script"], 0) + 1
    manifest = {
        "generated_at": utc_now(),
        "source": {
            "file": "dumps/ol_dump_wikidata_latest.txt.gz",
            "url": dump_manifest.get("url"),
            "sha256": dump_manifest.get("sha256"),
            "fetched_at": dump_manifest.get("fetched_at"),
            "parsed_parquet": "parquet/wikidata_authors.parquet",
            "parsed_rows": len(wikidata),
        },
        "snapshot_id": (dump_manifest.get("fetched_at") or "")[:10],
        "scope": "slice authors (parquet/slice_authors.parquet)",
        "counts": {
            "slice_authors": len(slice_keys),
            "slice_authors_with_wikidata": authors_with_wd,
            "alias_rows": len(rows),
            "alias_rows_by_script": by_script,
            "cross_script_authors": cross_script_authors,
            "authors_with_pinyin_key": pinyin_authors,
            "work_title_alias_rows": 0,
        },
        "work_title_note": (
            "The OL wikidata dump is authors-only (plan §1; "
            "parse_wikidata.py keeps P648 author entities only), so "
            "no work-title aliases are harvested from it. Cross-"
            "language work identity rests on the reference holding "
            "both-language editions under one work (§3.7)."),
        "outputs": {
            "aliases_parquet": "out/enzh_author_aliases.parquet",
            "aliases_sha256": hashlib.sha256(
                aliases_path.read_bytes()).hexdigest(),
        },
    }
    manifest_path = out_dir / "enzh_alias_harvest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8")
    return manifest


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", type=Path, default=None)
    args = parser.parse_args(argv)
    import os

    data_dir = (args.data_dir or (Path(os.environ["DATA_DIR"])
                                  if "DATA_DIR" in os.environ
                                  else default_data_dir())).expanduser()
    manifest = harvest(data_dir)
    print(json.dumps(manifest["counts"], indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
