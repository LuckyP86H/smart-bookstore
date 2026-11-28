// Upload of a prepared photo to the Worker (P4 WP-8B). DOM-free: fetch and
// btoa exist in browsers and in Node, so this is unit-tested with a stub
// fetch. The caller passes the API base URL (api/baseUrl.ts) so this module
// does not read import.meta.env.

/** Mirrored from worker/src/photo/route.ts (parity-tested). */
export const PHOTO_UPLOAD_PATH = "/api/photos";

export type PhotoRetentionMode = "store" | "delete_after_extract";

export interface PhotoUploadResult {
  photoKey: string;
  bytes: number;
  retention: PhotoRetentionMode;
  strippedSegments: number;
}

export interface UploadOptions {
  baseUrl: string;
  username: string;
  password: string;
  fetchFn?: typeof fetch;
}

export class PhotoUploadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PhotoUploadError";
    this.status = status;
  }
}

/** A user-facing message for an upload failure status. */
export function uploadErrorMessage(status: number): string {
  switch (status) {
    case 401:
      return "Sign in as a merchant to upload photos.";
    case 403:
      return "Only merchant accounts can upload photos.";
    case 413:
      return "The photo is too large to upload.";
    case 415:
    case 422:
      return "The server could not accept this photo. Take it again in the app.";
    case 429:
      return "Too many attempts. Wait a minute and try again.";
    case 503:
      return "Photo uploads are not available on this deployment yet.";
    default:
      return `The upload failed (HTTP ${status}).`;
  }
}

export async function uploadPhoto(
  blob: Blob,
  options: UploadOptions,
): Promise<PhotoUploadResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = options.baseUrl.replace(/\/+$/, "") + PHOTO_UPLOAD_PATH;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        // Same Basic scheme as api/client.ts's Connect transport.
        Authorization: `Basic ${btoa(`${options.username}:${options.password}`)}`,
        "Content-Type": "image/jpeg",
      },
      body: blob,
    });
  } catch {
    throw new PhotoUploadError(0, "The upload could not reach the server.");
  }
  if (response.status !== 201) {
    throw new PhotoUploadError(response.status, uploadErrorMessage(response.status));
  }
  return (await response.json()) as PhotoUploadResult;
}
