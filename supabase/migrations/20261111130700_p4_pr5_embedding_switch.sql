-- 20261111130700_p4_pr5_embedding_switch.sql
-- P4 Step 6 (PR 5): F2 — the deferred 384 -> 1024 embedding-dimension
-- switch for books.embedding, with the four provenance columns.
-- Deferred out of PR 2 (migration 20261111130400 header) because the
-- live Python ai-service produced/queried 384-dim MiniLM vectors;
-- this is the P5 change that moves the whole contract to bge-m3
-- 1024-dim (plan §6, D3). The container declarations that carried the
-- Python ai-service come out of wrangler.jsonc in the same PR.
--
-- DATA STEP — OPEN DECISION (re-embed timing, owner), READ BEFORE
-- APPLYING ANYWHERE LIVE. (Label corrected in the PR 5 fix round:
-- this decision is NOT plan §0 D2 — D2 is the already-decided Queues
-- decision. The re-embed-timing decision is unnumbered in the plan.)
-- Existing 384-dim vectors CANNOT be converted to 1024-dim: they are
-- a different model's space (all-MiniLM-L6-v2), not a truncation of
-- bge-m3. As authored, this migration therefore NULLs every existing
-- vector in the same change (the USING NULL below), and the re-embed
-- job (scripts/pathb-online/reembed_books.py) refills the column with
-- bge-m3 vectors afterwards. The alternative on record (re-embed in
-- the migration window, before applying) remains the owner's call —
-- the re-embed-timing decision is flagged in the PR 5 body as an
-- owner decision, and applying this migration to the LIVE database
-- is a parked, owner-gated step (dashboard SQL editor). This file
-- was rehearsed only on a scratch copy in PR 5 (see
-- docs/PR5-BUILD-LOG.md).

-- The HNSW index is dimension-bound; drop it before the type change
-- and recreate it after.
drop index if exists public.idx_books_embedding;

alter table public.books
  alter column embedding type extensions.vector(1024) using null;

create index idx_books_embedding on public.books
  using hnsw (embedding extensions.vector_cosine_ops);

-- Provenance (plan §6): the hash is what makes re-embed-on-write
-- honest (re-embed only when the recipe text changed) and turns
-- embedding drift into a queryable report.
alter table public.books add column embedding_model text;
alter table public.books add column embedding_recipe text;
alter table public.books add column embedding_text_hash text;
alter table public.books add column embedded_at timestamptz;
