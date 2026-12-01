// Pitfall check (plan §16.5 "Pitfalls become checks"): feature flags set
// only in the dashboard vanished from production on 2026-11-30, because a
// deploy keeps the vars of the newest uploaded version and preview uploads
// are built from wrangler.jsonc alone (#125). Every flag production relies
// on must therefore ship in wrangler.jsonc itself.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const path = join(__dirname, "..", "wrangler.jsonc");
const { config, error } = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));

describe("wrangler.jsonc", () => {
  it("parses", () => {
    expect(error).toBeUndefined();
  });

  it("ships the production feature flags in its vars", () => {
    expect(config.vars).toMatchObject({
      PATHB_ONLINE_ENABLED: "true",
      WORK_DEMO_ENABLED: "true",
    });
  });
});
