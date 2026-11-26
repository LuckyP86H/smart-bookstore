# Frontend

React + TypeScript + Vite client for the bookstore. In production the Cloudflare Worker serves the build from `frontend/dist`. The directory layout is in the "Repository layout" tree in the [root README](../README.md).

## Commands

```bash
npm install
npm run generate # regenerate src/gen from backend/proto (needs protoc; fetched if missing)
npm run dev      # Vite dev server (default http://localhost:5173)
npm run build    # type check + production build (runs generate first if src/gen is missing)
npm run lint     # ESLint
```

For the deployed build, run `npm run build` from the repo root instead. It also regenerates the Worker's types and sets `VITE_API_URL=same-origin`.

## Generated client

`src/gen/` is generated from `backend/proto/bookstore.proto` by `npm run generate` and is not committed. It uses protobuf-es v2, which puts messages and service descriptors in one `bookstore_pb.ts`.

## Configuration

`VITE_API_URL` (read at build time, see `src/api/baseUrl.ts`):

- `same-origin`: call the origin that served the page. The root build uses this for the Worker.
- a full URL: call that URL. `.env.development` and `.env.production` set `http://localhost:8082`, the local Go backend.
- unset: `http://localhost:8082`.

## Photo capture

`src/components/photo/` is the browser half of photo upload (WP-8B). `pipeline.ts` decodes the photo with its orientation applied, resizes it to a 1,200 px longest edge, re-encodes it as JPEG (which drops EXIF and GPS data) and checks it against the Worker's size cap. `canvas.ts` holds the browser adapters so the pipeline stays DOM-free, `upload.ts` posts to `POST /api/photos` with Basic auth, and `PhotoCapture.tsx` is the component. HEIC is decoded where the browser supports it; elsewhere the user is asked to convert to JPEG first.

The frontend has no test runner: the pipeline and upload tests live in the root vitest suite (`worker/src/photo/client-pipeline.test.ts`). For the component's status and the server side, see "P4 work in progress" in the [root README](../README.md).
