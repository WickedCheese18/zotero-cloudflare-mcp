import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Parse JSONC: drop // and /* *\/ comments outside strings. */
function readJsonc(name: string): Record<string, unknown> {
  const src = readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url).href), "utf8");
  let out = "";
  for (let i = 0, inStr = false; i < src.length; i++) {
    const c = src[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += src[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

const without = (cfg: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(Object.entries(cfg).filter(([k]) => !keys.includes(k)));

describe("alternative wrangler configs", () => {
  const main = readJsonc("wrangler.jsonc");

  it("main config binds both R2 buckets, the CPU limit and the hourly job", () => {
    expect(main).toHaveProperty("r2_buckets");
    expect(main).toHaveProperty("limits");
    expect(main).toHaveProperty("triggers");
  });

  it("no-R2 config is the main config without the R2 buckets", () => {
    expect(readJsonc("wrangler.no-r2.jsonc")).toEqual(without(main, "r2_buckets"));
  });

  it("Free-plan config is the main config without R2, the CPU limit and the hourly job", () => {
    expect(readJsonc("wrangler.free.jsonc")).toEqual(without(main, "r2_buckets", "limits", "triggers"));
  });
});
