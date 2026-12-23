import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const STYLES = path.resolve("apps/desktop/src/styles");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = strip(fs.readFileSync(path.join(STYLES, "tokens.css"), "utf-8")).split("@media")[0]!;

function themeVars(theme: "dark" | "light"): Map<string, string> {
  const vars = new Map<string, string>();
  for (const [, selector, body] of tokens.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const other = theme === "dark" ? "light" : "dark";
    const applies = selector!.split(",").some((s) => s.trim() === ":root" || s.trim() === "[data-theme]" || s.includes(`"${theme}"`));
    if (!applies || selector!.trim() === `[data-theme="${other}"]`) continue;
    for (const [, name, value] of body!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars.set(name!, value!.trim());
  }
  return vars;
}

function resolve(vars: Map<string, string>, name: string): string {
  const value = vars.get(name);
  if (value === undefined) throw new Error(`Undefined token ${name}`);
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  return alias ? resolve(vars, alias[1]!) : value;
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const SURFACES = ["--color-bg", "--color-surface", "--color-raised"];
const TEXT = ["--color-text", "--color-muted", "--color-accent", "--color-warm", "--color-ok", "--color-warn", "--color-danger"];
const PAIRS: Array<[string, string]> = [
  ["--button-fg", "--button-bg-hover"],
  ["--button-primary-fg", "--button-primary-bg"],
  ["--button-primary-fg", "--button-primary-bg-hover"],
  ["--button-primary-fg", "--button-primary-bg-active"],
  ["--button-danger-fg", "--button-danger-bg"],
  ["--button-danger-fg", "--button-danger-bg-hover"],
  ["--input-placeholder", "--input-bg"],
];

describe.each(["dark", "light"] as const)("design tokens, %s theme", (theme) => {
  const vars = themeVars(theme);

  it("resolves every alias", () => {
    for (const [, value] of vars) for (const [, ref] of value.matchAll(/var\((--[\w-]+)\)/g)) expect(vars.has(ref!), ref).toBe(true);
  });

  it("keeps text at 4.5:1 or more on every surface", () => {
    for (const fg of TEXT) for (const bg of SURFACES) expect(contrast(resolve(vars, fg), resolve(vars, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    for (const [fg, bg] of PAIRS) expect(contrast(resolve(vars, fg), resolve(vars, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps control borders at 3:1 or more", () => {
    for (const bg of SURFACES) expect(contrast(resolve(vars, "--color-control"), resolve(vars, bg)), bg).toBeGreaterThanOrEqual(3);
  });
});

describe("stylesheets", () => {
  const files = fs.readdirSync(STYLES).filter((f) => f.endsWith(".css") && f !== "tokens.css");

  it("use tokens instead of loose colours", () => {
    for (const file of files) expect(strip(fs.readFileSync(path.join(STYLES, file), "utf-8")).match(/:[^;{}]*(?:#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\()[^;{}]*/gi) ?? [], file).toEqual([]);
  });

  it("only reference tokens that exist", () => {
    const known = new Set(themeVars("dark").keys());
    const all = files.map((file) => [file, strip(fs.readFileSync(path.join(STYLES, file), "utf-8"))] as const);
    for (const [, css] of all) for (const [, name] of css.matchAll(/(--[\w-]+)\s*:/g)) known.add(name!);
    for (const [file, css] of all) for (const [, name] of css.matchAll(/var\((--[\w-]+)\)/g)) expect(known.has(name!), `${file}: ${name}`).toBe(true);
  });
});
