// Photo retention switch (P4 WP-8B; plan §7.5, §12 item 9, owner input O4).
//
// PHOTO_RETENTION selects one of two modes. The code never waits on the
// owner's decision: both modes are built and tested behind this switch.
//
//   store (default — unset means this)
//     The stripped photo is kept after upload, keyed by its photo key.
//     WP-8E attaches it to the listing it creates as part of that
//     listing's evidence receipt (§3.6); it is B-photo gold and makes the
//     extraction re-runnable. release() is a no-op that reports
//     "retained".
//
//   delete_after_extract
//     The photo is still WRITTEN at upload — the extraction call needs the
//     bytes — but it is transient: the caller that runs extraction MUST
//     call release(key) once extraction finishes, whether it succeeded or
//     failed. release() deletes the object and is idempotent. Cost: the
//     extraction cannot be re-run and the listing carries no photo
//     evidence. Backstop for a release that never happens (a crashed
//     isolate): a bucket lifecycle rule on the real store, set up with O5
//     — the in-memory store has no TTL.
//
// Any other value is a configuration error and FAILS CLOSED: the route
// answers 500 and stores nothing. Falling back to either mode would
// silently override the owner's decision in one direction or the other.

import type { PhotoStore } from "./store";

export type PhotoRetentionMode = "store" | "delete_after_extract";

export const DEFAULT_PHOTO_RETENTION: PhotoRetentionMode = "store";

export class PhotoRetentionConfigError extends Error {
  constructor(value: string) {
    super(
      `PHOTO_RETENTION must be "store" or "delete_after_extract", got ${JSON.stringify(value)}`,
    );
    this.name = "PhotoRetentionConfigError";
  }
}

/** Parses PHOTO_RETENTION. Unset/blank → "store"; anything unknown throws. */
export function resolvePhotoRetention(
  raw: string | undefined,
): PhotoRetentionMode {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PHOTO_RETENTION;
  const value = raw.trim();
  if (value === "store" || value === "delete_after_extract") return value;
  throw new PhotoRetentionConfigError(raw);
}

export type ReleaseOutcome =
  | { released: false; reason: "retained" }
  | { released: true }
  | { released: false; reason: "not_found" };

export interface PhotoRetention {
  readonly mode: PhotoRetentionMode;
  /** Call once extraction for `key` is finished (success or failure). */
  release(key: string): Promise<ReleaseOutcome>;
}

export function createPhotoRetention(
  mode: PhotoRetentionMode,
  store: PhotoStore,
): PhotoRetention {
  if (mode === "store") {
    return {
      mode,
      async release() {
        return { released: false, reason: "retained" };
      },
    };
  }
  return {
    mode,
    async release(key) {
      return (await store.delete(key))
        ? { released: true }
        : { released: false, reason: "not_found" };
    },
  };
}
