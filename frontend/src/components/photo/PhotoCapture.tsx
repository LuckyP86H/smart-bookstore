import { useEffect, useState } from 'react';
import { browserPhotoAdapters } from './canvas';
import { DEFAULT_MAX_EDGE, PhotoPipelineError, preparePhoto } from './pipeline';
import { PhotoUploadError, uploadPhoto, type PhotoUploadResult } from './upload';

// Photo capture (P4 WP-8B, plan §7.5): pick or take a photo, prepare it
// in the browser (orientation baked, resized, re-encoded as JPEG with no
// EXIF/GPS), then upload it to POST /api/photos. Standalone on purpose:
// WP-8E wires it into AddBookForm behind PHOTO_FLOWS_ENABLED.
//
// accept="image/*" (not a list naming HEIC) lets iOS hand the page a
// JPEG conversion of HEIC camera photos. No `capture` attribute, so
// phones offer both the camera and the photo library.

interface PhotoCaptureProps {
  /** API origin, normally API_BASE_URL from ../../api/baseUrl. */
  baseUrl: string;
  username: string;
  password: string;
  /** Longest edge after resize; defaults to 1,200 px. */
  maxEdge?: number;
  onUploaded?: (result: PhotoUploadResult) => void;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'working'; step: 'preparing' | 'uploading' }
  | { kind: 'done'; result: PhotoUploadResult }
  | { kind: 'error'; message: string };

function PhotoCapture({ baseUrl, username, password, maxEdge = DEFAULT_MAX_EDGE, onUploaded }: PhotoCaptureProps) {
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleFile = async (file: File | undefined) => {
    if (file === undefined) return;
    setPreviewUrl(null);
    setStatus({ kind: 'working', step: 'preparing' });
    try {
      const prepared = await preparePhoto(file, browserPhotoAdapters, { maxEdge });
      setPreviewUrl(URL.createObjectURL(prepared.blob));
      setStatus({ kind: 'working', step: 'uploading' });
      const result = await uploadPhoto(prepared.blob, { baseUrl, username, password });
      setStatus({ kind: 'done', result });
      onUploaded?.(result);
    } catch (err) {
      const message =
        err instanceof PhotoPipelineError || err instanceof PhotoUploadError
          ? err.message
          : 'Something went wrong while handling the photo.';
      setStatus({ kind: 'error', message });
    }
  };

  const busy = status.kind === 'working';
  return (
    <div className="photo-capture">
      <label>
        Photo of the copyright page
        <input
          type="file"
          accept="image/*"
          disabled={busy}
          onChange={(event) => {
            void handleFile(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </label>
      {previewUrl !== null && (
        <img src={previewUrl} alt="Prepared photo preview" style={{ maxWidth: '100%', maxHeight: 320 }} />
      )}
      <p role="status" aria-live="polite">
        {status.kind === 'working' && (status.step === 'preparing' ? 'Preparing photo…' : 'Uploading…')}
        {status.kind === 'done' && 'Photo uploaded.'}
      </p>
      {status.kind === 'error' && <p role="alert">{status.message}</p>}
    </div>
  );
}

export default PhotoCapture;
