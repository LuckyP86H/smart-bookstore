// Pitfall check (plan §16.5 "Pitfalls become checks"): feature flags set
// only in the dashboard vanished from production on 2026-11-30, because a
// deploy keeps the vars of the newest uploaded version and preview uploads
// are built from wrangler.jsonc alone (#125). Every flag production relies
// on must therefore ship in wrangler.jsonc itself.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** JSONC -> JSON: drop comments outside strings and trailing commas. The
 * repo has no JSONC parser, and TypeScript 7 (the pinned compiler) has no
 * JavaScript API to borrow one from. */
export function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += c;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

const config = JSON.parse(
  stripJsonc(readFileSync(join(__dirname, "..", "wrangler.jsonc"), "utf8")),
);

describe("wrangler.jsonc", () => {
  it("strips comments but keeps // inside strings", () => {
    expect(JSON.parse(stripJsonc('{"u": "https://x", /* c */ "a": [1,], // t\n}'))).toEqual({
      u: "https://x",
      a: [1],
    });
  });

  it("ships the production feature flags in its vars", () => {
    expect(config.vars).toMatchObject({
      PATHB_ONLINE_ENABLED: "true",
      WORK_DEMO_ENABLED: "true",
      ASSISTANT_MODEL: expect.stringMatching(/^@cf\//),
      JEV_ENABLED: expect.stringMatching(/^(true|false)$/),
      JEV_MODEL: expect.stringMatching(/^jev-\d+\.\d+\.\d+$/),
    });
  });
});
