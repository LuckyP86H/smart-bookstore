import { describe, expect, it } from "vitest";

import { normalizeUbn, ubnIdentifier } from "./ubn";

// Expectations mirror scripts/catalogue/facets.py's normalize_ubn /
// ubn_identifier, verified against the Python functions (PR 7).
describe("normalizeUbn — Python facets.normalize_ubn parity", () => {
  it.each([
    ["10047·123", "10047.123"],
    ["10047.123", "10047.123"],
    ["11001 - 25", "11001.25"],
    ["10047", null], // no separator: not a UBN
    ["9780306406157", null], // an ISBN is not a UBN
    ["", null],
    [null, null],
  ])("normalizeUbn(%j) = %j", (raw, expected) => {
    expect(normalizeUbn(raw as string | null)).toBe(expected);
  });

  it("ubnIdentifier prefixes the canonical form", () => {
    expect(ubnIdentifier("10047·123")).toBe("ubn:10047.123");
    expect(ubnIdentifier("10047")).toBeNull();
  });
});
