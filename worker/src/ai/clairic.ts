// Cloudflare Clairic client (WP-8D). Clairic reads typed values off an
// image ("the ISBN is …"), which Jev, Clef and the vision fallback's
// question format cannot do: they only choose among options given to them.
// Not wired into any service. WP-8D measures it beside the pre-registered
// pair (research/b-photo/PROTOCOL.md).
// Source: developers.cloudflare.com/workers-ai/models/clairic and the
// model's published schema (read 2027-01-02; the model is a preview).

import type { Db } from "../db/client";
import { imageInput } from "./clef";
import { finishRun, startRun } from "./runs";
import type { VisionAiBinding } from "./vision";

export const CLAIRIC_DEFAULT_MODEL = "@cf/cloudflare/clairic";

export interface FieldSpec {
  type: "text" | "number";
  instructions: string;
  integer?: boolean;
}

export class ClairicError extends Error {
  constructor(readonly code: "provider" | "malformed", message: string) {
    super(`clairic ${code}: ${message}`);
    this.name = "ClairicError";
  }
}

export interface PageReader {
  /** Field name -> the value as printed, or null when it is not there. A
   * field the model gave no valid value for is left out. */
  read(
    image: { bytes: Uint8Array; format: "jpg" | "png" },
    fields: Record<string, FieldSpec>,
    kind: string,
  ): Promise<Record<string, string | null>>;
}

export function createClairicReader(config: {
  ai: VisionAiBinding;
  db: Db;
  model?: string;
}): PageReader {
  const model = config.model ?? CLAIRIC_DEFAULT_MODEL;
  return {
    async read(image, fields, kind) {
      const runId = await startRun(config.db, {
        kind,
        provider: "workers-ai",
        model,
        input: { fields, image_bytes: image.bytes.length },
      });
      let inputTokens: number | null = null;
      try {
        let raw: unknown;
        try {
          raw = await config.ai.run(model, {
            model: model.slice(model.lastIndexOf("/") + 1),
            fields,
            images: [imageInput(image)],
          });
        } catch (err) {
          throw new ClairicError("provider", err instanceof Error ? err.message : String(err));
        }
        const body = (raw ?? {}) as {
          answers?: Record<string, { value?: unknown; valid?: unknown } | undefined>;
          usage?: { input_tokens?: unknown };
        };
        const used = body.usage?.input_tokens;
        inputTokens = typeof used === "number" && Number.isInteger(used) && used >= 0 ? used : null;
        if (body.answers === null || typeof body.answers !== "object" || Array.isArray(body.answers)) {
          throw new ClairicError("malformed", "response has no answers object");
        }
        const values: Record<string, string | null> = {};
        for (const name of Object.keys(fields)) {
          const a = body.answers[name];
          if (a === undefined || a === null || a.valid === false) continue;
          if (a.valid !== undefined && typeof a.valid !== "boolean") continue;
          if (a.value === null) values[name] = null;
          else if (typeof a.value === "string" && a.value.trim() !== "") values[name] = a.value;
          else if (typeof a.value === "number" && Number.isFinite(a.value)) values[name] = String(a.value);
        }
        await finishRun(config.db, runId, { output: { values }, inputTokens });
        return values;
      } catch (err) {
        await finishRun(config.db, runId, {
          inputTokens,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  };
}
