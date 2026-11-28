// Photo storage seam (P4 WP-8B, plan §7.5).
//
// The real store — a private R2 bucket or Supabase Storage bucket bound
// to the Worker — is owner input O5 and is NOT provisioned. Until it is,
// photoStoreFromEnv returns null and the upload route answers 503 before
// doing any credential or body work. The in-memory implementation below
// backs the tests and any local harness that calls servePhotoUpload
// directly; it is per-isolate and must never be wired as production
// storage (an isolate can be evicted at any moment, losing its photos).

import type { Env } from "../env";
import type { PhotoRetentionMode } from "./retention";

/** What the store keeps next to the bytes. No EXIF, no client file name. */
export interface PhotoMeta {
  /** Owning store (merchant) id, as a decimal string. */
  storeId: string;
  /** Always image/jpeg: the route accepts nothing else. */
  contentType: "image/jpeg";
  /** Size of the stored (stripped) bytes. */
  bytes: number;
  /** ISO-8601 upload time. */
  uploadedAt: string;
  /** The retention mode in force when the photo was written. */
  retention: PhotoRetentionMode;
}

export interface StoredPhoto {
  body: Uint8Array;
  meta: PhotoMeta;
}

export interface PhotoStore {
  put(key: string, body: Uint8Array, meta: PhotoMeta): Promise<void>;
  get(key: string): Promise<StoredPhoto | null>;
  /** Deletes the object; resolves true when something was deleted. */
  delete(key: string): Promise<boolean>;
}

/** Per-isolate, in-memory store for tests and local harnesses only. */
export class MemoryPhotoStore implements PhotoStore {
  private readonly objects = new Map<string, StoredPhoto>();

  async put(key: string, body: Uint8Array, meta: PhotoMeta): Promise<void> {
    // Copy so a caller mutating its buffer cannot change stored evidence.
    this.objects.set(key, { body: body.slice(), meta: { ...meta } });
  }

  async get(key: string): Promise<StoredPhoto | null> {
    const found = this.objects.get(key);
    return found === undefined
      ? null
      : { body: found.body.slice(), meta: { ...found.meta } };
  }

  async delete(key: string): Promise<boolean> {
    return this.objects.delete(key);
  }

  /** Test helper: the keys currently held. */
  keys(): string[] {
    return [...this.objects.keys()];
  }
}

/**
 * The production store for this environment, or null when none is bound.
 * Always null today: the bucket is owner input O5, and its binding plus
 * an R2/Supabase PhotoStore implementation land with WP-8E's live step.
 */
export function photoStoreFromEnv(env: Env): PhotoStore | null {
  void env;
  return null;
}

/** Object key for a new photo: scoped by store, unguessable (UUID v4). */
export function newPhotoKey(storeId: bigint): string {
  return `photos/${storeId.toString()}/${crypto.randomUUID()}.jpg`;
}
