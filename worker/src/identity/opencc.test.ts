import { describe, expect, it, vi } from "vitest";

// Expected outputs were produced by opencc-js with the unchanged
// configuration ({ from: "t", to: "cn" }) before the converter was made
// lazy, so these pin "outputs did not change" (§16.6 item 10).
const PROBES: [string, string][] = [
  ["紅樓夢", "红楼梦"],
  ["修訂版", "修订版"],
  ["增訂版", "增订版"],
  ["錢鍾書", "钱锺书"],
  ["小說（修訂版）", "小说（修订版）"],
  ["紅樓夢導讀", "红楼梦导读"],
  ["Plain ASCII 123", "Plain ASCII 123"],
  ["红楼梦", "红楼梦"],
];

describe("opencc converter (§16.6 item 10: built on first call)", () => {
  it("is not built at import, is built once on first use, and is reused", async () => {
    vi.resetModules();
    const mod = await import("./opencc");
    expect(mod.converterBuildCount()).toBe(0);
    expect(mod.toSimplified("紅樓夢")).toBe("红楼梦");
    expect(mod.converterBuildCount()).toBe(1);
    mod.toSimplified("修訂版");
    mod.normalizeScript("增訂版");
    expect(mod.converterBuildCount()).toBe(1);
  });

  it("keeps the pre-lazy outputs", async () => {
    const { toSimplified, normalizeScript } = await import("./opencc");
    for (const [input, expected] of PROBES) {
      expect(toSimplified(input)).toBe(expected);
    }
    // NFKC first: a full-width digit folds before conversion.
    expect(normalizeScript("紅樓夢１")).toBe("红楼梦1");
  });
});
