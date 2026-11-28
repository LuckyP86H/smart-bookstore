# Frontend

React + TypeScript + Vite client for the bookstore. In production the Cloudflare Worker serves the build from `frontend/dist`.

## Commands

```bash
npm install
npm run generate # regenerate src/gen from proto/ (needs protoc; fetched if missing)
npm run dev      # Vite dev server (default http://localhost:5173)
npm run build    # type check + production build (runs generate first if src/gen is missing)
npm run lint     # ESLint
```

For the deployed build, run `npm run build` from the repo root instead. It also regenerates the Worker's types and sets `VITE_API_URL=same-origin`.

## Generated client

`src/gen/` is generated from `proto/bookstore.proto` by `npm run generate` and is not committed. It uses protobuf-es v2, which puts messages and service descriptors in one `bookstore_pb.ts`.

## Configuration

`VITE_API_URL` (read at build time, see `src/api/baseUrl.ts`):

- `same-origin`: call the origin that served the page. The root build uses this for the Worker.
- a full URL: call that URL, for example a deployed Worker while running `npm run dev`.
- unset: `http://localhost:8082` (the old local Go backend's port; `.env.development` and `.env.production` still set it).

## Photo capture

`src/components/photo/` is the browser half of photo upload: it orients, resizes and re-encodes a photo as JPEG (dropping EXIF and GPS) before posting it to `POST /api/photos`. Its tests live in the root vitest suite, because the frontend has no test runner.
