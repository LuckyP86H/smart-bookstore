import { describe, expect, it } from "vitest";

import worker, { type Env } from "./index";

// The P0 Hyperdrive proof route was unauthenticated and ran an HNSW
// query per request; it is removed. Its path now falls through to the
// /api/* 501 without touching Hyperdrive.
describe("routing", () => {
  it("no longer serves /api/dev/hyperdrive-proof", async () => {
    const env = {
      get HYPERDRIVE(): never {
        throw new Error("HYPERDRIVE must not be touched");
      },
    } as unknown as Env;
    const res = await worker.fetch(
      new Request("https://example.test/api/dev/hyperdrive-proof"),
      env,
      {} as ExecutionContext,
    );
    expect(res.status).toBe(501);
  });
});
