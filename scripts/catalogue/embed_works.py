"""Produce bge-m3 embeddings for the slice reference works (PR 4).

Plan §6 + next-phase §6 carry-ins: ``ref_works.embedding`` is NULL
after the PR 3 seed; this job is its first producer and PR 4's
embedding-ANN blocking is its first consumer. Embeddings are LOCAL
data-dir artefacts only -- nothing here touches the live database.

Recipe (§6): work title + author names + subjects, from
``slice_works.parquet`` / ``slice_authors.parquet``. Subjects are
capped at 10 per work to hold the token budget near the plan's
~200 tokens/work estimate; the exact recipe string is versioned
(``RECIPE_ID``) and stored per row, with the sha256 of the recipe
text, so re-embedding on a recipe change is honest.

F7 (model-identity assertion): dimension checks cannot catch a
wrong-but-1024-dim model silently filling the table. At job start
this script calls the configured model with a fixed probe text,
asserts the returned dimensionality is exactly 1024, and records
whatever identity evidence the API returns (response shape/pooling
fields + the model id it was called with). Any mismatch aborts the
job loudly before a single batch is spent.

Access: Cloudflare Workers AI REST. Credentials are attached per call
(``_authorise``), never at import, so the module's constants and pure
helpers import anywhere (WP-H2):

* on the VM, the registered ``custom.cloudflare`` connection's
  surrogate helper (``dynamic_credentials``) -- the API key never
  appears in this process. This path is unchanged and wins whenever
  the helper is importable;
* off the VM (the helper is absent), an owner-supplied
  ``$CLOUDFLARE_API_TOKEN``, sent only as a Bearer header to
  ``api.cloudflare.com`` and never printed or logged;
* with neither, the call raises before any request is opened.

Cost is MEASURED: every response's
``result.meta`` carries input tokens and neurons, which are summed
into the run record (``out/embed_run.json``).

Checkpointing: one Parquet file per batch under
``$DATA_DIR/out/embed_ckpt/``; a re-run skips finished batches, so a
partial run resumes instead of restarting. Each batch's measured
usage is persisted in a sidecar (``batch_NNNNN.usage.json``) next
to its checkpoint and summed back in on resume, so a resumed run's
``embed_run.json`` reports the full cost, not only the cost of the
batches the resumed process ran itself. Checkpoints written before
the sidecar existed carry no usage record: a resume over one of
those marks the token total unmeasured rather than understating it
silently.

Usage:
    $DATA_DIR/venv/bin/python embed_works.py [--limit N] [--batch-size N]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import pyarrow as pa
import pyarrow.parquet as pq

# The credential helper and the HTTP client are imported inside the call
# path (``_authorise`` / ``cf_call``), not here: importing this module for
# its constants (WP-L1's live-apply kit) loads no network client and needs
# no VM-only path.
DYNAMIC_CREDENTIALS_DIR = "/opt/muse/skills/custom-connector-setup/bin"
TOKEN_ENV = "CLOUDFLARE_API_TOKEN"
API_HOST = "api.cloudflare.com"

EMBEDDING_MODEL = "@cf/baai/bge-m3"
EXPECTED_DIM = 1024
ACCOUNT_ID = "054a2aa930cbabae6faeb7c7a4ce4da3"
API_BASE = f"https://{API_HOST}/client/v4"
RECIPE_ID = "work-v1:title+author_names+subjects[:10]"
PROBE_TEXT = "pathb model identity probe — Path B fitting, PR 4"
USER_AGENT = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
              "smart-bookstore-p4-pr4/1.0")
MAX_SUBJECTS = 10


def default_data_dir() -> Path:
    env = os.environ.get("DATA_DIR")
    if env:
        return Path(env).expanduser()
    return Path.home() / "workspace" / "review-scratch" / "smart-bookstore-p4-data"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log_progress(data_dir: Path, message: str) -> None:
    line = f"[{utc_now()}] embed_works: {message}"
    print(line, flush=True)
    with open(data_dir / "progress.log", "a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def _load_surrogate():
    """The VM's surrogate helper, or None when it is not installed."""
    if DYNAMIC_CREDENTIALS_DIR not in sys.path:
        sys.path.insert(0, DYNAMIC_CREDENTIALS_DIR)
    try:
        from dynamic_credentials import add_surrogate_to_request  # noqa: PLC0415
    except ImportError:
        return None
    return add_surrogate_to_request


def _authorise(req) -> str:
    """Attach credentials to ``req``; return which path was used
    (``"surrogate"`` or ``"token_env"``), never the credential itself.

    The surrogate (VM) path wins whenever its helper is importable, so
    the VM behaves as it did before WP-H2. Otherwise
    ``$CLOUDFLARE_API_TOKEN`` is sent as a Bearer header, and only to
    ``api.cloudflare.com`` (the surrogate's own allowed host). With
    neither, this raises before any request is opened."""
    add_surrogate = _load_surrogate()
    if add_surrogate is not None:
        add_surrogate(req, "custom.cloudflare", allowed_hosts=[API_HOST])
        return "surrogate"
    token = os.environ.get(TOKEN_ENV, "").strip()
    if not token:
        raise RuntimeError(
            "no Cloudflare credentials: the custom.cloudflare surrogate "
            f"helper is not installed here and ${TOKEN_ENV} is not set")
    if any(ch.isspace() for ch in token) or not token.isprintable():
        raise RuntimeError(
            f"${TOKEN_ENV} is malformed (whitespace/control characters); "
            "refusing to send it")
    host = urlsplit(req.full_url).hostname
    if host != API_HOST:
        raise RuntimeError(
            f"refusing to send ${TOKEN_ENV} to {host!r} (only {API_HOST})")
    req.add_header("Authorization", f"Bearer {token}")
    return "token_env"


def cf_call(path: str, payload: dict | None, timeout: float = 120.0):
    """One Cloudflare API call, credentials from ``_authorise``. Returns
    (status, parsed_json_or_error_dict). Never prints credentials.
    Redirects are refused, so a credential never follows one."""
    import urllib.error  # noqa: PLC0415
    import urllib.request  # noqa: PLC0415

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            raise RuntimeError("redirect refused, verify the endpoint")

    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        f"{API_BASE}{path}",
        data=data,
        method="POST" if payload is not None else "GET",
        headers={"User-Agent": USER_AGENT,
                 "Content-Type": "application/json",
                 "Accept": "application/json"},
    )
    _authorise(req)
    opener = urllib.request.build_opener(_NoRedirect())
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", "replace")[:1000]
        return err.code, {"error_body": body}


def verify_token() -> dict:
    status, body = cf_call(f"/accounts/{ACCOUNT_ID}/tokens/verify", None)
    if status != 200 or not body.get("success"):
        raise RuntimeError(
            f"Cloudflare token verify failed: HTTP {status}: "
            f"{json.dumps(body)[:300]}")
    return body.get("result", {})


def embed_batch(texts: list, account_id: str | None = None,
                model: str | None = None) -> tuple[list, dict]:
    """Embed one batch; returns (vectors, measured usage dict).

    The one offline Workers AI REST client (WP-H1): this module's
    ``cf_call`` is the transport, ``reembed_books.py`` (PR 5) calls this
    function with its own account id. ``account_id`` / ``model`` default
    to ``ACCOUNT_ID`` / ``EMBEDDING_MODEL``, read at call time."""
    account_id = ACCOUNT_ID if account_id is None else account_id
    model = EMBEDDING_MODEL if model is None else model
    status, body = cf_call(
        f"/accounts/{account_id}/ai/run/{model}",
        {"text": texts})
    if status != 200:
        raise RuntimeError(
            f"Workers AI call failed: HTTP {status}: "
            f"{json.dumps(body)[:500]}")
    result = body.get("result", {})
    vectors = result.get("data") or []
    if len(vectors) != len(texts):
        raise RuntimeError(
            f"Workers AI returned {len(vectors)} vectors for "
            f"{len(texts)} texts")
    meta = result.get("meta", {}) or {}
    usage = {
        "input_tokens": meta.get("cost_metric_value_1")
        if meta.get("cost_metric_name_1") == "input_tokens" else None,
        "neurons": meta.get("neurons"),
        "meta": meta,
        "shape": result.get("shape"),
        "pooling": result.get("pooling"),
    }
    return vectors, usage


def assert_model_identity() -> dict:
    """F7: probe the configured model and assert its identity evidence."""
    vectors, usage = embed_batch([PROBE_TEXT])
    if len(vectors) != 1:
        raise RuntimeError(f"F7 probe returned {len(vectors)} vectors")
    dim = len(vectors[0])
    if dim != EXPECTED_DIM:
        raise RuntimeError(
            f"F7 ABORT: configured model {EMBEDDING_MODEL} returned "
            f"dimension {dim}, expected {EXPECTED_DIM}. Refusing to "
            "fill the embedding table with incomparable vectors.")
    evidence = {
        "configured_model": EMBEDDING_MODEL,
        "probe_text": PROBE_TEXT,
        "returned_dim": dim,
        "response_shape": usage.get("shape"),
        "response_pooling": usage.get("pooling"),
        "asserted_at": utc_now(),
    }
    return evidence


def build_recipe(title, author_names: list, subjects: list) -> str:
    authors = ", ".join(n for n in author_names if n)
    subs = "; ".join(s for s in (subjects or [])[:MAX_SUBJECTS] if s)
    parts = [p for p in (title or "", authors, subs) if p]
    return " | ".join(parts)


def load_work_recipes(data_dir: Path) -> list:
    works = pq.read_table(data_dir / "parquet" / "slice_works.parquet")
    authors = pq.read_table(data_dir / "parquet" / "slice_authors.parquet")
    name_by_key = {}
    for key, name, personal in zip(authors.column("key").to_pylist(),
                                   authors.column("name").to_pylist(),
                                   authors.column("personal_name").to_pylist()):
        name_by_key[key] = name or personal or key
    rows = []
    for key, title, subjects, author_keys in zip(
            works.column("key").to_pylist(),
            works.column("title").to_pylist(),
            works.column("subjects").to_pylist(),
            works.column("author_keys").to_pylist()):
        names = [name_by_key.get(k, k) for k in (author_keys or [])]
        text = build_recipe(title, names, subjects)
        rows.append({
            "work_key": key,
            "text": text,
            "text_hash": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        })
    rows.sort(key=lambda r: r["work_key"])
    return rows


def usage_sidecar_path(ckpt_dir: Path, batch_idx: int) -> Path:
    return ckpt_dir / f"batch_{batch_idx:05d}.usage.json"


def record_batch_usage(ckpt_dir: Path, batch_idx: int,
                       usage: dict) -> None:
    """Persist one batch's measured usage next to its checkpoint."""
    usage_sidecar_path(ckpt_dir, batch_idx).write_text(
        json.dumps({"input_tokens": usage.get("input_tokens"),
                    "neurons": usage.get("neurons")},
                   indent=2) + "\n", encoding="utf-8")


def load_batch_usage(ckpt_dir: Path, batch_idx: int) -> dict | None:
    """Read a checkpointed batch's usage sidecar, or None when the
    checkpoint predates usage sidecars (usage unknown, not zero)."""
    path = usage_sidecar_path(ckpt_dir, batch_idx)
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def accumulate_usage(usage: dict | None, total_tokens: int,
                     total_neurons: float, tokens_measured: bool):
    """Fold one batch's usage into the run totals. A missing record
    (legacy checkpoint) or a missing token count marks the token
    total unmeasured instead of silently understating it."""
    if usage is None:
        return total_tokens, total_neurons, False
    if usage.get("input_tokens") is None:
        tokens_measured = False
    else:
        total_tokens += int(usage["input_tokens"])
    if usage.get("neurons") is not None:
        total_neurons += float(usage["neurons"])
    return total_tokens, total_neurons, tokens_measured


EMBED_SCHEMA = pa.schema([
    ("work_key", pa.string()),
    ("embedding", pa.list_(pa.float32())),
    ("embedding_model", pa.string()),
    ("embedding_recipe", pa.string()),
    ("embedding_text_hash", pa.string()),
    ("embedded_at", pa.string()),
])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--out-name", default="ref_work_embeddings.parquet")
    parser.add_argument("--ckpt-dir-name", default="embed_ckpt")
    args = parser.parse_args(argv)
    data_dir = (args.data_dir or default_data_dir()).expanduser()
    ckpt_dir = data_dir / "out" / args.ckpt_dir_name
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    token_info = verify_token()
    log_progress(data_dir, f"token verified: status={token_info.get('status')}")
    identity = assert_model_identity()
    log_progress(data_dir, f"F7 model identity asserted: {identity}")

    rows = load_work_recipes(data_dir)
    if args.limit:
        rows = rows[: args.limit]
    log_progress(data_dir, f"{len(rows)} work recipes built ({RECIPE_ID})")

    total_tokens = 0
    total_neurons = 0.0
    tokens_measured = True
    n_batches = (len(rows) + args.batch_size - 1) // args.batch_size
    for batch_idx in range(n_batches):
        ckpt_path = ckpt_dir / f"batch_{batch_idx:05d}.parquet"
        if ckpt_path.exists():
            # Resume: the batch's vectors are already checkpointed;
            # fold its persisted usage back into the run totals so
            # the resumed run's record is the full cost.
            total_tokens, total_neurons, tokens_measured = \
                accumulate_usage(load_batch_usage(ckpt_dir, batch_idx),
                                 total_tokens, total_neurons,
                                 tokens_measured)
            continue
        batch = rows[batch_idx * args.batch_size:
                     (batch_idx + 1) * args.batch_size]
        texts = [r["text"] for r in batch]
        vectors = None
        last_err = None
        for attempt in range(3):
            try:
                vectors, usage = embed_batch(texts)
                break
            except RuntimeError as err:
                last_err = err
                if "429" in str(err) or "500" in str(err) or "503" in str(err):
                    time.sleep(20 * (attempt + 1))
                    continue
                raise
        if vectors is None:
            raise RuntimeError(f"batch {batch_idx} failed: {last_err}")
        total_tokens, total_neurons, tokens_measured = \
            accumulate_usage(usage, total_tokens, total_neurons,
                             tokens_measured)
        record_batch_usage(ckpt_dir, batch_idx, usage)
        stamp = utc_now()
        table = pa.table({
            "work_key": [r["work_key"] for r in batch],
            "embedding": [[float(x) for x in v] for v in vectors],
            "embedding_model": [EMBEDDING_MODEL] * len(batch),
            "embedding_recipe": [RECIPE_ID] * len(batch),
            "embedding_text_hash": [r["text_hash"] for r in batch],
            "embedded_at": [stamp] * len(batch),
        }, schema=EMBED_SCHEMA)
        pq.write_table(table, ckpt_path)
        if batch_idx % 10 == 0 or batch_idx == n_batches - 1:
            log_progress(
                data_dir,
                f"batch {batch_idx + 1}/{n_batches} done "
                f"(tokens so far {total_tokens}, neurons {total_neurons:.1f})")

    tables = [pq.read_table(ckpt_dir / f"batch_{i:05d}.parquet")
              for i in range(n_batches)]
    full = pa.concat_tables(tables) if tables else pa.table(
        {f.name: [] for f in EMBED_SCHEMA}, schema=EMBED_SCHEMA)
    out_path = data_dir / "out" / args.out_name
    pq.write_table(full, out_path)
    run_record = {
        "generated_at": utc_now(),
        "model": EMBEDDING_MODEL,
        "recipe": RECIPE_ID,
        "rows": full.num_rows,
        "dim": EXPECTED_DIM,
        "identity_assertion": identity,
        "token_verify": {"status": token_info.get("status")},
        "total_input_tokens": total_tokens if tokens_measured else None,
        "total_neurons": round(total_neurons, 3),
        "cost_basis": ("measured from result.meta per call"
                       if tokens_measured else
                       "ESTIMATE — API did not return token counts"),
        "artifact": str(out_path),
        "live_db_touched": False,
    }
    (data_dir / "out" / "embed_run.json").write_text(
        json.dumps(run_record, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8")
    log_progress(data_dir, f"embeddings written: {out_path} "
                           f"rows={full.num_rows} tokens={total_tokens} "
                           f"neurons={total_neurons:.1f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
