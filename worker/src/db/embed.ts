// Keeps listing vectors current, so a book added or edited in the app can be
// found by meaning and not only by its words (plan §6, "on write, for
// listings"). The cron sweep calls this; until then a new listing is still
// found by title, author and genre.
//
// The text, its order and its hash are scripts/pathb-online/reembed_books.py's
// recipe, so the two agree on which rows are current.

import { embedTexts } from "../ai/embeddings";
import { finishRun, startRun } from "../ai/runs";
import type { Env } from "../env";
import type { Db } from "./client";

export const LISTING_RECIPE = "listing-v1:title+author+genre+categories+description";
const BATCH = 20;

const STALE_SQL = `
  SELECT id, body FROM (
    SELECT b.id, b.embedding IS NULL AS missing, b.embedding_model AS model,
           b.embedding_recipe AS recipe, b.embedding_text_hash AS hash,
           concat_ws(E'\\n', nullif(b.title, ''), nullif(b.author, ''), nullif(b.genre, ''),
                     nullif(array_to_string(b.categories, ' '), ''),
                     nullif(b.description, '')) AS body
    FROM public.books b) t
  WHERE missing OR model IS DISTINCT FROM $1 OR recipe IS DISTINCT FROM $2
     OR hash IS DISTINCT FROM encode(sha256(convert_to(body, 'UTF8')), 'hex')
  ORDER BY id
  LIMIT ${BATCH}`;

/** Embeds up to one batch of new or changed listings; returns how many. */
export async function embedStaleListings(db: Db, env: Env): Promise<number> {
  const model = env.EMBEDDING_MODEL?.trim();
  if (!model) return 0;
  const rows = await db.run(STALE_SQL, [model, LISTING_RECIPE]);
  if (rows.length === 0) return 0;

  const runId = await startRun(db, {
    kind: "reembed_books",
    provider: "workers-ai",
    model,
    input: { recipe: LISTING_RECIPE, rows: rows.length, via: "sweep" },
  });
  try {
    const bodies = rows.map((row) => String(row.body));
    const { vectors } = await embedTexts(env, bodies);
    for (const [i, row] of rows.entries()) {
      // The hash is of the text that was embedded: if the listing changed
      // meanwhile, the next sweep sees the difference.
      await db.run(
        `UPDATE public.books
         SET embedding = $2::extensions.vector, embedding_model = $3, embedding_recipe = $4,
             embedding_text_hash = encode(sha256(convert_to($5, 'UTF8')), 'hex'),
             embedded_at = now()
         WHERE id = $1`,
        [BigInt(String(row.id)), `[${vectors[i].join(",")}]`, model, LISTING_RECIPE, bodies[i]],
      );
    }
    await finishRun(db, runId, { output: { rows: rows.length } });
    return rows.length;
  } catch (err) {
    await finishRun(db, runId, { error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}
