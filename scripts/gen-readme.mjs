#!/usr/bin/env node
/**
 * Regenerate the README model table from catalog.ts (single source of truth).
 *
 *   node scripts/gen-readme.mjs          rewrite the marker region in README.md
 *   node scripts/gen-readme.mjs --check  exit 1 if the table is stale (run in `npm run check`)
 *
 * Hand-maintained counts/tables rot within days; this generator is what keeps
 * the README honest. Run it before committing any catalog change.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG } from "../catalog.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const README = join(ROOT, "README.md");
const START = "<!-- MODEL-TABLE:START -->";
const END = "<!-- MODEL-TABLE:END -->";

function table() {
  const rows = CATALOG.map((e) => {
    const thinking =
      e.thinking.kind === "always"
        ? "always on; `off` hidden (`reasoning_effort` depth)"
        : e.thinking.kind === "effort"
          ? "off by default; any effort turns it on"
          : "none (unmeasured)";
    return (
      `| \`${e.id}\` | ${e.contextWindow.toLocaleString("en-US")} | ${e.maxTokens.toLocaleString("en-US")} | ` +
      `$${e.usd.input} / $${e.usd.cacheRead} / $${e.usd.output} | ${e.input.join(", ")} | ${thinking} |`
    );
  });
  return [
    "| id | contextWindow (docs working window) | maxTokens | input / cached / output $ per 1M | input | thinking |",
    "|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

const readme = readFileSync(README, "utf8");
const start = readme.indexOf(START);
const end = readme.indexOf(END);
if (start === -1 || end === -1 || end < start) {
  console.error("gen-readme: marker region not found in README.md");
  process.exit(1);
}
const next = readme.slice(0, start + START.length) + "\n" + table() + "\n" + readme.slice(end);
if (process.argv.includes("--check")) {
  if (next === readme) {
    console.log("gen-readme: README model table is up to date");
  } else {
    console.error("gen-readme: README model table is STALE — run `node scripts/gen-readme.mjs` and commit");
    process.exit(1);
  }
} else {
  writeFileSync(README, next);
  console.log("gen-readme: README model table regenerated from catalog.ts");
}
