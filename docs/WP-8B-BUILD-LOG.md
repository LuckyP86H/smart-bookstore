# WP-8B build log — photo capture pipeline, upload route, retention switch (P4 PR 8)

**Status: merged** into `feat/worker-native-route-b` as PR #87, merge `43d4b8e`, 2026-11-25.

Branch `feat/p4-wp-8b`, cut from `docs/p4-status-dispatch` @ `8f70953`
(= `feat/worker-native-route-b` @ `4cbbc31` + one docs commit). Built
2026-11-25. Opened as PR #87 (approved in review Round 2); no deploy, no
live writes, no secrets.

## Scope vs plan

The governing text is the §16.3 WP-8B row: *"Capture pipeline (§7.5):
client-side HEIC→JPEG, location metadata stripped, rotation baked into the
pixels, resize; a Worker upload route under the body cap; a storage
interface with a local/dev implementation; a retention switch
`PHOTO_RETENTION=store|delete_after_extract` (default `store`)."* Gate:
*"Unit tests: output has no GPS/EXIF tags and is upright; route rejects
oversize and non-image bodies; both retention modes covered. No live bucket
is touched."*

**Completion claim, worded exactly:** every item in the row is built and
unit-tested, with two limits. (1) HEIC is decoded only where the browser
decodes it natively (Safari). Elsewhere the user is told to convert to JPEG
first; no decoder was added (decision below). (2) The canvas half of the
pipeline (orientation baking, JPEG re-encode) runs only in a browser. It
is **not** unit-tested, because Node has no canvas. It was exercised once
in Chromium after review (see "Browser check" below); Safari and Firefox
remain unchecked. "Upright" is covered server-side: the route refuses
any JPEG whose EXIF orientation is not 1. No live bucket exists (O5), so the
deployed route answers 503 until WP-8E binds one.

## What shipped, mapped to the plan

| Plan item | Shipped |
|---|---|
| §7.5 HEIC→JPEG client-side | `frontend/src/components/photo/pipeline.ts`: sniffs the type from magic bytes (HEIF `ftyp` brands; `File.type` is not trusted), tries native decode, re-encodes as JPEG. If HEIC decode fails: `heic_unsupported`, "Convert the photo to JPEG first (…Most Compatible), or use Safari." `PhotoCapture.tsx` uses `accept="image/*"`, so iOS pickers hand over a JPEG |
| §7.5 location metadata stripped | Client: the canvas re-encode writes no EXIF/GPS/XMP (`canvas.ts`). Server, defensive: `worker/src/photo/jpeg.ts` `stripJpegMetadata` parses the marker structure byte by byte. It keeps a whitelist of coding segments (SOFn, DHT, DAC, DQT, DRI, DNL, SOS + entropy data, EOI, and the fixed 12-byte Adobe APP14). It drops every other APPn (Exif incl. its GPS IFD, XMP, ICC, MPF, IPTC, JFIF/JFXX thumbnails) and COM. Bytes after EOI are dropped too (MPF secondary images carry their own EXIF). Unknown or reserved markers are rejected. Scan data is copied byte-identical |
| §7.5 rotation baked into pixels (Jev ignores orientation tags) | Client: `createImageBitmap(blob, { imageOrientation: "from-image" })`, with an `<img>` fallback (EXIF orientation is applied by default), then a canvas draw. Server: `readExifOrientation` reads tag 0x0112 before the strip. An upload with orientation ≠ 1 is refused with 422 `orientation_not_baked`, because once the tag is stripped that image would be stored sideways |
| §7.5 resize before any model call | `targetSize` shrinks only: longest edge ≤ `maxEdge` (default **1,200 px**, the size the §1 Jev cost figure was measured at; configurable via `PhotoCapture maxEdge`), aspect kept, ≥1 px. A JPEG quality ladder 0.85 → 0.72 → 0.60 steps down until the output fits the upload cap |
| Worker upload route under the body cap | `worker/src/photo/route.ts`: `POST /api/photos`. Merchant-only Basic auth through the existing `parseBasicAuth` + `CredentialChecker` (production: `createStoreCredentialChecker`, the same wiring as `connect-app.ts`). Accepts `image/jpeg` only, checks magic bytes, caps size at **4 MiB** (both the declared length and a streamed read that stops at the cap). Status codes are listed below |
| Storage interface + in-memory store | `worker/src/photo/store.ts`: `PhotoStore` (put/get/delete), `MemoryPhotoStore` (tests/harnesses only; no dev wiring — `photoStoreFromEnv` returns null until O5), `photoStoreFromEnv` (returns null until O5), `newPhotoKey` (`photos/<storeId>/<uuid>.jpg`). Stored metadata: store id, content type, size, time, retention mode. No client file name and no EXIF |
| Retention switch | `worker/src/photo/retention.ts` + `PHOTO_RETENTION?` in `env.ts`. Semantics below |

### Route path (why `/api/photos` needs no `wrangler.jsonc` change)

`/api/*` is already in `assets.run_worker_first`, so the Worker sees the
path. `index.ts` matches `PHOTO_UPLOAD_PATH` exactly, after the rate-limit
check and **before** the `/api/*` 501 branch. Every other `/api/` path
still answers 501 (tested: `/api/photos/other` → 501). The route is not
under `/bookstore.v1.*` because that namespace belongs to the Connect
router, and a raw image body is not a Connect message.

### Status codes, in check order

405 non-POST → 503 no store bound (answered before any credential work)
→ 500 unknown `PHOTO_RETENTION` → 401 missing/invalid credentials (no
`WWW-Authenticate`, so browsers show no native dialog) → 403 customer →
500 credential-checker error → 415 Content-Type not `image/jpeg` → 413 over
cap (declared or streamed) → 400 empty → 415 wrong magic bytes → 422
malformed JPEG or orientation ≠ 1 → 201 `{photoKey, bytes, retention,
strippedSegments}`.

### Size cap: 4 MiB, and why

The client output at 1,200 px is roughly 0.1–0.5 MB. 4 MiB sits just under
the *raw* size of a 1,200×1,200 RGB frame (4.32 MB), which a JPEG at sane
quality stays below. It also leaves room for a configured edge of about
2,000 px at normal quality. It is 25× under the 100 MB Workers body limit,
and peak memory is a few × 4 MiB against the 128 MB isolate limit. The cap
is mirrored client-side (`MAX_UPLOAD_BYTES`) and held equal by a parity test.

### Retention semantics (`PHOTO_RETENTION`)

- `store` (default; unset or blank means this): the photo is kept. WP-8E
  attaches it to the listing it creates (evidence receipt, §3.6).
  `release()` is a no-op returning `{released:false, reason:"retained"}`.
- `delete_after_extract`: the photo is still written at upload, because
  extraction needs the bytes. The caller that runs extraction **must** call
  `release(key)` when extraction finishes, whether it succeeded or failed.
  It deletes the photo and is idempotent (a second call returns
  `not_found`). If a release never runs (crash), the backstop is a bucket
  lifecycle rule on the real store (O5). The in-memory store has no TTL.
- Any other value **fails closed**: 500, nothing stored, body not read.
  Falling back to either mode would silently override the owner's choice.

## HEIC decoder decision (§16.5 comparison, written before adding anything)

The candidates below were weighed **from prior knowledge, without a network
check** (the WP rules forbid network use). Version, size and maintenance
figures are approximate and unverified.

| Option | Licence | Size (approx.) | Maintenance | Notes |
|---|---|---|---|---|
| Platform: native decode | — | 0 | browser vendor | Safari 17+ decodes HEIC in `<img>`/`createImageBitmap`. Chrome and Firefox do not (as far as known). iOS file inputs with `accept="image/*"` transcode HEIC to JPEG before the page sees it |
| `heic2any` | MIT wrapper; bundles libheif (LGPL-3.0) | ~1–3 MB JS/wasm | little activity for several years | Most widely used, but stale |
| `heic-to` | wraps libheif (LGPL-3.0) | ~1–3 MB | more recent releases | Newer libheif; small community |
| `libheif-js` | LGPL-3.0 | ~1.5 MB+ wasm | active | Low-level; needs glue |
| WebCodecs `ImageDecoder` | platform | 0 | — | Does not decode HEIC in Chrome/Firefox |

**Decision: no decoder added.** Native decode is tried first, and other
browsers get the "convert to JPEG first" message. Reasons:
(1) Every real decoder candidate ships libheif (LGPL-3.0) plus a software
HEVC decoder. LGPL bundling obligations and HEVC patent exposure are an
owner/legal call, not an agent's.
(2) The main HEIC source, iPhone capture, already arrives as JPEG or is
decoded natively by Safari.
(3) A 1–3 MB lazy chunk for a rare desktop case is a poor trade before the
benchmark (8D) shows the photo flows are kept at all.
**Exit / how to add one later:** the decode seam is `PhotoAdapters.decode`.
A lazily imported decoder (`await import(...)` only when `detectImageKind`
says `heic` and native decode failed) is a one-file change in `canvas.ts`,
plus a pinned exact version in `frontend/package.json`. `frontend/package.json`
is untouched in this WP.

## Deviations from the plan text / brief

1. **The frontend pipeline tests live in `worker/src/photo/client-pipeline.test.ts`**
   and import `frontend/src/components/photo/{pipeline,upload}.ts`. The
   frontend has no test runner. A `*.test.ts` under `frontend/src` would
   also be compiled by `tsc -b`, which cannot resolve `vitest` in
   `frontend/Dockerfile`'s standalone build. Both modules are DOM-free, so
   they pass the Worker typecheck (strict) as well as the frontend's.
2. **Deliberate mirrors** (the §16.5 exception, parity-tested in
   `client-pipeline.test.ts`): `MAX_UPLOAD_BYTES` ↔ `PHOTO_MAX_BYTES`, and
   the client `PHOTO_UPLOAD_PATH` ↔ the Worker's. They are needed because
   the SPA and the Worker are separate builds that share no module.
3. **The Basic header one-liner is repeated** in `upload.ts`
   (`` `Basic ${btoa(...)}` ``, as in `api/client.ts`'s transport).
   `api/client.ts` is outside this WP's paths and its helper is not
   exported (see Needs).
4. **No optional storage-binding type was added to `env.ts`.** A typed
   `PHOTO_BUCKET?: R2Bucket` with no implementation reading it would be
   dead config, and the bucket kind (R2 vs Supabase) is O5.
5. **Two one-line hooks sit outside the §16.3 Owns paths** —
   `worker/src/env.ts` (`PHOTO_RETENTION?`) and `worker/src/index.ts`
   (route dispatch). A route must be mounted and configured; the §16.3
   8B row should name them.
6. **Metadata kept beyond the coding segments:** only the fixed-form Adobe
   APP14 (no free text; decoders need its colour-transform byte for
   CMYK/YCCK). ICC profiles are dropped, which can shift colour slightly
   (e.g. Display P3). That is immaterial for reading copyright pages.
7. **`/api/photos` added to the login rate limiter here** (post-approval
   follow-up). `worker/src/auth/rate-limit.ts` is outside the §16.3 Owns
   paths and was a "Needs" item. It was done in this WP because it is a
   one-line change plus one test, no open sibling PR (#82–#86, #88)
   touches `worker/src/auth/` or `worker/src/index.ts`, and it removes the
   risk of the gap being forgotten when 8E binds a store. The route shares
   the existing per-IP login budget (60 per 60 s) with the Connect RPCs and
   `/api/ai/chat`; while no store is bound it throttles 503s, which is
   harmless.
8. **`preparePhoto` types its encode/resize errors** (Round 1 follow-up).
   A non-`PhotoPipelineError` thrown by `encodeJpeg` or `targetSize`
   becomes `PhotoPipelineError("prepare_failed")`, "The photo could not be
   prepared. Try taking it again."

## CPU note (risk ①)

The strip jumps between 0xFF bytes with native `Uint8Array.indexOf`, so its
cost scales with the number of 0xFF bytes in the scan, not the file size.
Node timing (not workerd CPU), worst case: a 4 MiB scan of pseudo-random
bytes (≈16k 0xFF hits) gave **median 6.3 ms, max 7.4 ms** over 20 runs. A
typical 0.1–0.5 MB upload scales to ≈0.2–0.8 ms. At the 4 MiB extreme
the strip plus the PBKDF2 login could exceed the 10 ms Free budget. As with
P2's PBKDF2 numbers, that has not been measured on workerd. Measure it on the
first staging run with a real store.

## Test tallies (this head)

| Suite | Baseline (`8f70953`) | WP-8B head |
|---|---|---|
| `npm ci` | — | exit 0 |
| `npm test` (vitest, incl. the iteration-literal scan) | 293/293 (25 files) | **358/358 (28 files)**: +65. Post-approval follow-ups added 2 of these: `prepare_failed` wrapping (client-pipeline) and `/api/photos` throttling (`rate-limit.test.ts`). At approval it was 356/356, +63. `jpeg.test.ts` 18 (strip removes Exif/GPS/XMP/ICC/JFIF/COM; scan bytes identical; trailer dropped; Adobe kept/dropped; clean passthrough; idempotent; orientation read; 7 malformed rejections; 4 MiB scan timing guard; magic; orientation parser). `route.test.ts` 23 (201 + stripped store; clean JPEG; 401 ×3 forms; 403; 500 checker error; 415 ×4 content types; 415 wrong magic; 400 empty; 422 malformed; 422 orientation 6; 413 declared; 413 streamed; 405; 503 before auth; both retention modes; fail-closed config; `index.ts` dispatch → 503 not 501; other `/api/` → 501). `client-pipeline.test.ts` 23 (constant parity; resize math; type sniffing incl. HEIC brands; quality ladder; PNG-fallback refusal; encode/resize failure → `prepare_failed`; HEIC native vs "convert to JPEG" message; memory guard; upload request shape; status → message mapping; network failure). `rate-limit.test.ts` +1 (`/api/photos` → 429) |
| Worker typecheck (`npm run typecheck`) | clean | **clean** (exit 0) |
| Root build (`npm run build`, `VITE_API_URL=same-origin`) | green | **green** (exit 0; frontend `tsc -b` compiles the new photo modules) |
| `localhost` strings in `frontend/dist` | 0 | **0** files |
| Frontend eslint on `src/components/photo` | — | **clean** |
| `test_pathb.py`, `test_benchmarks.py`, `test_reembed_books.py`, catalogue selftest, PR 5/6/7 Postgres gates | — | **not run**: no Python or SQL was touched in this WP, and the scratch-PG data dir is not available in this worktree |
| Browser check of `canvas.ts` (orientation, metadata) | — | **pass** in Chrome 156 (macOS), both decode paths (see "Browser check"). Safari/Firefox and HEIC-on-Safari **not run**; `PhotoCapture.tsx` is not mounted anywhere yet (WP-8E) |

Toolchain: Node (repo `npm ci`) · vitest 3.2.x · protoc 33.2 (Homebrew)
for the build's codegen step.

## Visual

PR-8B ships a capture component that **no page mounts yet**. WP-8E wires it
into `AddBookForm` behind `PHOTO_FLOWS_ENABLED`. With no user-visible
surface, no visual is staged. That is the PR 7 precedent, and this
paragraph is the disclosure. 8E's visual should show the capture flow.

## Browser check (Round 1 review)

Run 2026-11-25 in the Claude desktop app's browser pane (Chrome 156,
macOS), through a throwaway Vite page (not committed) that called
`preparePhoto(blob, browserPhotoAdapters)`.

- **Fixture:** a 400×200 JPEG made with Pillow, stored landscape, with
  a red 80×80 block at the stored top left, EXIF orientation 6 and a GPS
  IFD (N 45°30′, W 73°35′).
- **Expected:** orientation 6 means "rotate 90° clockwise", so the
  upright output is 200×400 with the red block at the top **right**, and
  it has no APP1 (EXIF/XMP) segment.
- **Result:** for both paths, `createImageBitmap(..., { imageOrientation:
  "from-image" })` and the `<img>` fallback (with `createImageBitmap`
  removed), the output was 200×400, the top-right pixel was red, the
  top-left pixel was white, and the output had no APP1 segment. Rotation
  is baked into the pixels and the GPS data is gone.

**Residual risk:** Safari (the main iPhone camera path) and Firefox were
not run. A browser that ignored the orientation would produce sideways
pixels with no tag, which the server cannot detect. **Precondition for
WP-8E's gate:** repeat this check on iOS Safari before `PhotoCapture` is
mounted.

## Needs from other WPs

1. ~~**Rate limiting**: add `/api/photos` to `isLoginBearingPath`.~~
   Done in this WP after approval (Deviation 7). The owner of
   `worker/src/auth/rate-limit.ts` should know it changed.
2. **WP-8E**: bind the private bucket (O5). Implement an R2 or Supabase
   `PhotoStore` behind `photoStoreFromEnv` (one function in
   `worker/src/photo/store.ts`, or move it to 8E's files by agreement). Set
   a lifecycle rule as the backstop for `delete_after_extract`. Call
   `createPhotoRetention(...).release(key)` after every extraction. Mount
   `PhotoCapture` with `API_BASE_URL` and the merchant's credentials.
3. **Frontend API owner (optional)**: export a `basicAuthHeader(username,
   password)` from `frontend/src/api/client.ts`, so `upload.ts` stops
   repeating the one-liner.
4. **WP-8E (gate precondition)**: run the orientation-6 browser check
   above on iOS Safari (and Firefox) before mounting `PhotoCapture`.
5. **WP-8E (decide when mounting)**: (a) idempotency. Each upload mints a
   fresh key, so a user who re-picks after a network failure stores a
   second copy (≤4 MiB orphan) while only the latest key is attached.
   Decide whether an idempotency key belongs in the mount. (b) OPTIONS/CORS.
   `/api/photos` answers OPTIONS with 405. That is fine on the deployed
   same-origin topology (`frontend/src/api/baseUrl.ts`), but a cross-origin
   dev setup would fail the preflight.
6. **§16 docs pass**: 8B → done (pending review) on the board/table, and
   widen the §16.3 8B row's Owns to name the `env.ts`/`index.ts` hooks
   (Deviation 5) and the `rate-limit.ts` line (Deviation 7).

## Parked owner items (not done, by design)

1. **O4**: the retention choice. Both modes are built; set `PHOTO_RETENTION`
   to choose (default `store`).
2. **O5**: the bucket and its binding. Until then the route answers 503.
3. **HEIC on Chrome/Firefox**: needs an owner nod on an LGPL/HEVC decoder,
   or acceptance of the "convert to JPEG first" message. Comparison above.
