"""Re-embed book listings at 1024 dimensions (PR 5, F2 follow-through).

After migration 20261111130700 switches books.embedding from
vector(384) to vector(1024) — nulling the old MiniLM vectors, which
live in a different model's space and cannot be converted — this job
refills the column with bge-m3 vectors (plan §6) and stamps the
provenance columns the same migration adds (embedding_model,
embedding_recipe, embedding_text_hash, embedded_at).

Recipe (§6, listings): title + author + genre + categories +
description. The recipe id is versioned and the sha256 of the exact
recipe text is stored per row, so a later run re-embeds only rows
whose recipe text changed or whose model differs — re-embed-on-write
honesty, as a batch job.

F7 (model-identity assertion, carried from PR 4): under --apply, the
configured model is probed with a fixed text before the database is
opened; the returned dimension must be exactly 1024 or the job aborts
before any write or batch spend.

OWNER GATE: this job writes to whatever DATABASE_URL names. Running
it against the LIVE database is a parked, owner-run step (after the
owner applies the F2 migration in the dashboard). Without --apply
the job is a dry run: it counts the rows it would embed and exits.
The dry run is network-free (WP-H2): it makes no Workers AI call (the
F7 probe runs only under --apply), needs no Cloudflare credential or
account id, and only reads the database.

Access: Cloudflare Workers AI REST via the shared client in
scripts/catalogue/embed_works.py (WP-H1), which picks the credential
per call (WP-H2): on the VM, the registered custom.cloudflare
connection's surrogate helper; off the VM, an owner-supplied
CLOUDFLARE_API_TOKEN (sent only to api.cloudflare.com, never printed).
The account id comes from CLOUDFLARE_ACCOUNT_ID. Cost is measured
from each response's result.meta (as normalised by embed_works: input
tokens from cost_metric_value_1, plus neurons) and totalled into the
run's ai_runs row.

Usage:
    DATABASE_URL=... python reembed_books.py [--limit N]      # dry run
    DATABASE_URL=... CLOUDFLARE_ACCOUNT_ID=... \
      [CLOUDFLARE_API_TOKEN=...  # off the VM only] \
      python reembed_books.py --apply [--limit N] [--batch-size N]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

# The one offline Workers AI REST client (WP-H1) lives in
# scripts/catalogue/embed_works.py; it carries the custom.cloudflare
# surrogate credential path (dynamic_credentials, allowed host
# api.cloudflare.com) this script used before, plus the off-VM
# CLOUDFLARE_API_TOKEN path (WP-H2). It imports neither the credential
# helper nor an HTTP client at load, so this module imports anywhere.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "catalogue"))
import embed_works  # noqa: E402

EMBEDDING_MODEL = "@cf/baai/bge-m3"
EXPECTED_DIM = 1024
RECIPE_ID = "listing-v1:title+author+genre+categories+description"
PROBE_TEXT = "reembed model identity probe — F2, PR 5"


def recipe_text(row) -> str:
    categories = " ".join(row["categories"] or [])
    parts = [row["title"] or "", row["author"] or "", row["genre"] or "",
             categories, row["description"] or ""]
    return "\n".join(p for p in parts if p)


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def embed_batch(account_id: str, texts: list[str]) -> tuple[list[list[float]], dict]:
    """Embed one batch through the shared client; returns (vectors, the
    shared client's measured usage: ``input_tokens``, ``neurons``,
    ``meta``). Workers AI reports tokens as cost_metric_value_1, not as
    meta["input_tokens"], so reading raw meta recorded 0 tokens."""
    vectors, usage = embed_works.embed_batch(
        texts, account_id=account_id, model=EMBEDDING_MODEL)
    return vectors, usage


def f7_probe(account_id: str) -> bool:
    """F7: embed the fixed probe text; True when the dimension is
    exactly EXPECTED_DIM. One Workers AI call, so --apply only."""
    probe_vectors, _ = embed_batch(account_id, [PROBE_TEXT])
    dim = len(probe_vectors[0])
    if dim != EXPECTED_DIM:
        print(f"F7 ABORT: probe returned dim {dim}, expected {EXPECTED_DIM} "
              f"for {EMBEDDING_MODEL}")
        return False
    print(f"F7 probe OK: {EMBEDDING_MODEL} returned dim {dim}")
    return True


def connect(database_url: str):
    """psycopg connection with dict rows (imported here, not at load)."""
    import psycopg
    from psycopg.rows import dict_row

    return psycopg.connect(database_url, row_factory=dict_row)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true",
                        help="actually write (default: dry-run count only)")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--batch-size", type=int, default=32)
    args = parser.parse_args(argv)

    database_url = os.environ.get("DATABASE_URL")
    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not database_url:
        print("DATABASE_URL is required (owner-supplied, never committed)")
        return 2
    if args.apply and not account_id:
        print("CLOUDFLARE_ACCOUNT_ID is required with --apply")
        return 2

    if args.apply:
        # F7 probe first: before the database is opened, so before any
        # write or batch spend.
        if not f7_probe(account_id):
            return 1
    else:
        print("F7 probe: not run (dry run, network-free; "
              "it runs first under --apply)")

    with connect(database_url) as conn:
        rows = conn.execute(
            """
            SELECT id, title, author, genre, categories, description,
                   embedding_text_hash, embedding_model
            FROM public.books
            WHERE embedding IS NULL
               OR embedding_model IS DISTINCT FROM %s
            ORDER BY id
            """,
            (EMBEDDING_MODEL,),
        ).fetchall()
        todo = []
        for row in rows:
            text = recipe_text(row)
            if (row["embedding_model"] == EMBEDDING_MODEL
                    and row["embedding_text_hash"] == text_hash(text)):
                continue
            todo.append((row, text))
        if args.limit:
            todo = todo[: args.limit]
        print(f"rows needing (re-)embedding: {len(todo)}")
        if not args.apply:
            print("dry run — pass --apply to write (owner gate for live data)")
            return 0

        run_id = conn.execute(
            """
            INSERT INTO public.ai_runs (kind, provider, model, input)
            VALUES ('reembed_books', 'workers-ai', %s, %s)
            RETURNING id
            """,
            (EMBEDDING_MODEL, json.dumps({"recipe": RECIPE_ID, "rows": len(todo)})),
        ).fetchone()["id"]
        conn.commit()

        total_tokens = 0
        total_neurons = 0.0
        tokens_measured = True
        done = 0
        for start in range(0, len(todo), args.batch_size):
            batch = todo[start:start + args.batch_size]
            vectors, usage = embed_batch(account_id, [t for _, t in batch])
            # Same totalling as embed_works: a batch whose response
            # carried no token count marks the total unmeasured
            # (recorded NULL below) instead of silently adding 0.
            total_tokens, total_neurons, tokens_measured = \
                embed_works.accumulate_usage(
                    usage, total_tokens, total_neurons, tokens_measured)
            for (row, text), vector in zip(batch, vectors):
                if len(vector) != EXPECTED_DIM:
                    raise RuntimeError(
                        f"row {row['id']}: vector dim {len(vector)} != {EXPECTED_DIM}")
                conn.execute(
                    """
                    UPDATE public.books
                    SET embedding = %s::extensions.vector,
                        embedding_model = %s,
                        embedding_recipe = %s,
                        embedding_text_hash = %s,
                        embedded_at = now()
                    WHERE id = %s
                    """,
                    (str(vector), EMBEDDING_MODEL, RECIPE_ID,
                     text_hash(text), row["id"]),
                )
            conn.commit()
            done += len(batch)
            print(f"embedded {done}/{len(todo)}")
        conn.execute(
            """
            UPDATE public.ai_runs
            SET output = %s, input_tokens = %s, neurons = %s,
                status = 'ok', finished_at = now()
            WHERE id = %s
            """,
            (json.dumps({"embedded": done}),
             total_tokens if tokens_measured else None,
             total_neurons, run_id),
        )
        conn.commit()
        tokens_label = (f"{total_tokens} input tokens" if tokens_measured
                        else "input tokens unmeasured")
        print(f"done: {done} rows, {tokens_label}, "
              f"{total_neurons:.3f} neurons (measured), ai_run {run_id}, "
              f"at {datetime.now(timezone.utc).isoformat()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
