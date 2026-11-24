-- 20261111130800_p4_pr6_work_pages.sql
-- P4 Step 7 (PR 6): work pages completed + born-identified creations.
-- Implements P4-BOOKS-FINAL-PLAN.md §3.8 (born-identified creations),
-- §8 (born-identified surfaces) and §3.6 (the identity_events log every
-- membership change appends to).
--
-- What this migration does NOT do: GetWork's completion is read-side
-- SQL in the Worker (membership filter, verified-purchase computation,
-- edition receipts) and needs no schema change. The reversibility demo
-- rewrites listing_links (derived state) only. The ONLY new storage
-- Step 7 needs is for creations, which §3.8 defines and no earlier
-- migration created.
--
-- A creation (shelf / bundle / reading list / derived entry) is born
-- identified: the creation row records its derivation — the exact
-- listing/edition/work ids it was made from (creation_members carries
-- the per-member snapshot; creations.derivation carries the whole
-- statement as JSON), by whom, when. Membership changes only by
-- explicit edit; the Worker appends an identity_events receipt for the
-- create and for every edit. Creations never enter Path B: nothing
-- here enqueues a task, writes evidence, or touches listing_links.

create table public.creations (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('shelf', 'bundle', 'reading_list', 'derived_entry')),
  title text not null,
  -- The creator: a stores row (customers and merchants are both
  -- stores). created_by snapshots the username at birth, so the
  -- derivation header stays readable even if the account is renamed.
  created_by_store_id bigint not null references public.stores(id),
  created_by text not null,
  -- The derivation statement recorded at birth (§3.8): the member
  -- listing ids and, per listing, the edition/work ids the listing
  -- resolved to at creation time, plus kind/title/creator — the
  -- identity statement the page header renders from.
  derivation jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- One row per member, carrying the member's identity AT THE TIME it
-- joined the creation (birth or a later explicit edit). The page reads
-- the member's CURRENT edition/work through listing_links as well;
-- this snapshot is what the derivation statement rests on.
create table public.creation_members (
  creation_id bigint not null references public.creations(id) on delete cascade,
  listing_id bigint not null references public.books(id) on delete cascade,
  edition_ref_id bigint references public.ref_editions(id),
  work_ref_id bigint references public.ref_works(id),
  local_work_id bigint references public.local_works(id),
  added_at timestamptz not null default now(),
  primary key (creation_id, listing_id)
);

-- Creations join the §3.6 receipt log: identity_events gains the
-- creation it describes (nullable — every pre-existing row is a
-- listing event) and two event types for the create / explicit-edit
-- lifecycle. Listing events keep their exact prior vocabulary.
alter table public.identity_events
  add column creation_id bigint references public.creations(id) on delete set null;

alter table public.identity_events
  drop constraint if exists identity_events_event_type_check;
alter table public.identity_events
  add constraint identity_events_event_type_check
  check (event_type in ('link', 'unlink', 'relink', 'group_merge', 'group_split',
                        'creation_create', 'creation_edit'));

-- updated_at trigger (D-R11): the shared set_updated_at() function is
-- defined in 20261111130100_p4_listing_facets.sql.
create trigger trg_creations_set_updated_at
  before update on public.creations
  for each row execute function public.set_updated_at();

create index idx_creation_members_listing on public.creation_members(listing_id);
create index idx_identity_events_creation on public.identity_events(creation_id);

-- The backend and AI service connect as the table owner, which bypasses RLS.
-- With RLS on and no policies, the public API keys can read and write nothing.
alter table public.creations enable row level security;
alter table public.creation_members enable row level security;
