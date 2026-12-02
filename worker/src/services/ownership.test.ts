import { describe, expect, it } from "vitest";

import { createTestDoubleCredentialChecker } from "../auth/test-double";
import { serveConnectRequest } from "../connect-app";
import type { QueryRow, QueryRunner, TransactionRunner } from "../db/client";
import type { Env } from "../env";

// Ownership checks on the creation and demo RPCs (plan §16.4 item 11,
// PR 6 finding 5): only the creator's store edits a creation, and only
// merchants run the reversibility demo. Driven through the router with the
// test-double accounts (merchant1 = store 1, merchant2 = 2, customer = 3).

const ENV = { GOOGLE_BOOKS_API_KEY: undefined } as unknown as Env;
const MERCHANT1 = ["merchant1", "password1"] as const;
const MERCHANT2 = ["merchant2", "password2"] as const;
const CUSTOMER = ["customer", "password"] as const;

function rpc(method: string, body: unknown, auth: readonly [string, string]): Request {
  return new Request(`https://worker.test/bookstore.v1.CustomerService/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${btoa(`${auth[0]}:${auth[1]}`)}`,
    },
    body: JSON.stringify(body),
  });
}

/** Creation 41 belongs to store 1 (merchant1); records every statement. */
function world() {
  const calls: string[] = [];
  const run: QueryRunner = async (text) => {
    calls.push(text);
    if (text.includes("SELECT id, created_by_store_id FROM public.creations")) {
      return [{ id: 41n, created_by_store_id: 1n }] as QueryRow[];
    }
    return [];
  };
  const begin: TransactionRunner = async (fn) => fn(run);
  return { run, begin, calls };
}

async function call(
  method: string,
  body: unknown,
  auth: readonly [string, string],
  w = world(),
  demoEnabled = false,
) {
  const res = await serveConnectRequest(rpc(method, body, auth), ENV, w.run, {
    checker: createTestDoubleCredentialChecker(),
    begin: w.begin,
    demoEnabled,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, w };
}

const writes = (calls: string[]) => calls.filter((t) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(t));

describe("UpdateCreationMembers ownership", () => {
  for (const [who, auth] of [["another merchant", MERCHANT2], ["a customer", CUSTOMER]] as const) {
    it(`refuses ${who} with permission_denied and writes nothing`, async () => {
      const { status, body, w } = await call(
        "UpdateCreationMembers",
        { creationId: "41", addListingIds: ["57"] },
        auth,
      );
      expect(status).toBe(403);
      expect(body.code).toBe("permission_denied");
      expect(writes(w.calls)).toEqual([]);
    });
  }

  it("lets the creator's store through to the edit", async () => {
    // The stub world has no members or listings, so the edit is a no-op:
    // getting past the ownership check is the point.
    const { body } = await call(
      "UpdateCreationMembers",
      { creationId: "41", removeListingIds: ["999"] },
      MERCHANT1,
    );
    expect(body.code).not.toBe("permission_denied");
  });
});

describe("Reversibility demo is merchants only", () => {
  for (const method of ["DemoSplitWork", "DemoRejoinWork"]) {
    it(`${method}: a customer gets permission_denied, even with the gate on`, async () => {
      const { status, body, w } = await call(method, { workId: "7", listingIds: ["1"] }, CUSTOMER, world(), true);
      expect(status).toBe(403);
      expect(body.code).toBe("permission_denied");
      expect(w.calls).toEqual([]);
    });

    it(`${method}: a merchant still gets enabled=false while the gate is off`, async () => {
      const { status, body } = await call(method, { workId: "7", listingIds: ["1"] }, MERCHANT1);
      expect(status).toBe(200);
      expect(body.enabled ?? false).toBe(false);
    });
  }
});
