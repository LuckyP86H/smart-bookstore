-- pathb_compare.sql -- the ONE comparison implementation for Path B
-- (P4-BOOKS-FINAL-PLAN.md §3.2 requirement 4: fit and serve with the
-- same comparisons). The fitting harness (pathb.py) loads this file
-- into the scratch Postgres and computes every band through
-- pathb_bands(); any future serving path in Supabase loads the same
-- file, so fitted weights mean the same thing online.
--
-- Inputs are per-pair raw features computed by the caller:
--   id_state        'agree' | 'disjoint' | 'missing'
--                   (canonical ISBN / LCCN / OCLC / unified-book-
--                   number (统一书号) sets compared by the caller,
--                   which owns the sets; UBN collection landed in
--                   Step 8 / PR 7 — facets.ubn_identifier in the
--                   Python caller, normalizeUbn in the TS caller.
--                   A UBN is a witness identifier only, never a
--                   join key, per §3.1/§3.2)
--   title_trgm      pg_trgm-style Dice similarity of the NORMALISED
--                   titles (NFKC + OpenCC first, §3.7), or NULL
--   title_emb       cosine similarity of the bge-m3 title+author
--                   embeddings, or NULL when no vector exists
--   author_verdict  'agree' | 'alias' | 'partial' | 'conflict' |
--                   'missing' (alias-aware, computed by the caller
--                   from author keys + alias table + name keys)
--   year_a/year_b   publication years, or NULL
--   publisher_a/b   normalised first publisher, or NULL
--   lang_relation   'same' | 'overlap' | 'disjoint' | 'missing'
--   pages_a/b       page counts, or NULL
--   part_a/b        facet part keys (facets.extract_part), or NULL
--   companion_a/b   companion-marker flags (facets.parse_facets)
--   abridged_a/b    abridgement flags
--   stmt_a/b        edition statements (facets), or NULL
--
-- DESIGN DECISION (embeddings): the embedding witness enters as a
-- PRECOMPUTED cosine input, not as a SQL-side vector operation,
-- because the fitting cluster has pg_trgm but no pgvector. The band
-- logic -- thresholds and the correlated-witness fold below -- lives
-- HERE and nowhere else, so fit and serve share it exactly; a serving
-- deployment with pgvector computes the same cosine in SQL and feeds
-- the same input column.
--
-- Correlated witnesses (§3.2 rule 3): trigram similarity and
-- embedding similarity of the same title are folded into ONE title
-- comparison taking the stronger band; they are never scored as two
-- independent witnesses.
--
-- Vetoes (§3.2 hard vetoes + §3.3 editorial policy) are returned as
-- text arrays in the same row: work_veto blocks a same-WORK claim,
-- edition_veto blocks only a same-EDITION claim (a translation or a
-- different volume is still the same work).

CREATE OR REPLACE FUNCTION pathb_title_band(trgm double precision,
                                            emb double precision)
RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN trgm IS NULL AND emb IS NULL THEN 'missing'
        ELSE (ARRAY['none', 'low', 'mid', 'high'])[
            GREATEST(
                CASE WHEN trgm IS NULL THEN 0
                     WHEN trgm >= 0.85 THEN 4
                     WHEN trgm >= 0.65 THEN 3
                     WHEN trgm >= 0.40 THEN 2
                     ELSE 1 END,
                CASE WHEN emb IS NULL THEN 0
                     WHEN emb >= 0.88 THEN 4
                     WHEN emb >= 0.78 THEN 3
                     WHEN emb >= 0.65 THEN 2
                     ELSE 1 END
            )]
    END
$$;

CREATE OR REPLACE FUNCTION pathb_bands(
    id_state text,
    title_trgm double precision,
    title_emb double precision,
    author_verdict text,
    year_a integer,
    year_b integer,
    publisher_a text,
    publisher_b text,
    lang_relation text,
    pages_a integer,
    pages_b integer,
    part_a text,
    part_b text,
    companion_a boolean,
    companion_b boolean,
    abridged_a boolean,
    abridged_b boolean,
    stmt_a text,
    stmt_b text
)
RETURNS TABLE (
    identifier_band text,
    title_band text,
    author_band text,
    year_band text,
    publisher_band text,
    language_band text,
    pages_band text,
    work_veto text[],
    edition_veto text[]
)
LANGUAGE sql IMMUTABLE AS $$
    SELECT
        COALESCE(id_state, 'missing'),
        pathb_title_band(title_trgm, title_emb),
        COALESCE(author_verdict, 'missing'),
        CASE
            WHEN year_a IS NULL OR year_b IS NULL THEN 'missing'
            WHEN abs(year_a - year_b) <= 1 THEN 'exact'
            WHEN abs(year_a - year_b) <= 3 THEN 'near'
            WHEN abs(year_a - year_b) <= 10 THEN 'far'
            ELSE 'distant'
        END,
        CASE
            WHEN publisher_a IS NULL OR publisher_b IS NULL
                 OR publisher_a = '' OR publisher_b = '' THEN 'missing'
            WHEN publisher_a = publisher_b THEN 'agree'
            ELSE 'disagree'
        END,
        COALESCE(lang_relation, 'missing'),
        CASE
            WHEN pages_a IS NULL OR pages_b IS NULL
                 OR pages_a <= 0 OR pages_b <= 0 THEN 'missing'
            WHEN LEAST(pages_a, pages_b)::float
                 / GREATEST(pages_a, pages_b) >= 0.9 THEN 'exact'
            WHEN LEAST(pages_a, pages_b)::float
                 / GREATEST(pages_a, pages_b) >= 0.75 THEN 'near'
            ELSE 'far'
        END,
        ARRAY_REMOVE(ARRAY[
            CASE WHEN companion_a IS DISTINCT FROM companion_b
                 THEN 'companion_vs_parent' END,
            CASE WHEN abridged_a IS DISTINCT FROM abridged_b
                 THEN 'abridgement_mismatch' END,
            CASE WHEN author_verdict = 'conflict'
                 THEN 'author_conflict' END
        ], NULL),
        ARRAY_REMOVE(ARRAY[
            CASE WHEN part_a IS NOT NULL AND part_b IS NOT NULL
                 AND part_a <> 'marker' AND part_b <> 'marker'
                 AND part_a <> part_b
                 THEN 'part_conflict' END,
            CASE WHEN lang_relation = 'disjoint'
                 THEN 'language_disjoint' END,
            CASE WHEN stmt_a IS NOT NULL AND stmt_b IS NOT NULL
                 AND stmt_a <> stmt_b
                 THEN 'edition_statement_conflict' END
        ], NULL)
$$;
