import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// frontend/src/gen is generated and not committed, so it is missing where only
// the root package is installed (CI's Worker job). worker/src/gen is the same
// client, generated from the same proto, and is committed.
const client = fileURLToPath(new URL('./worker/src/gen/bookstore_pb.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^(?:\.{1,2}\/)+gen\/bookstore_pb$/, replacement: client }],
  },
});
