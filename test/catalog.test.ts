/**
 * Catalog data invariants — tests the DATA, not just the readers.
 *
 * The listing fixture is the byte-identical recorded `GET /v1/models` body
 * (sha256/12 2c8de209dcb5, all 7 keys, 2026-11-26), so a catalog regression
 * against live reality fails offline.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe } from "node:test";
import {
  ASI1_ALWAYS_EFFORT,
  ASI1_MINI_EFFORT,
  CATALOG,
  CATALOG_BY_ID,
  type CatalogEntry,
} from "../catalog.ts";

const here = dirname(fileURLToPath(import.meta.url));
const listing = JSON.parse(readFileSync(join(here, "fixtures", "get-models-listing.json"), "utf8"));

/** Gateway reasoning_effort enum on chat (docs; minimal≡low, xhigh≡high). */
const GATEWAY_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

describe("catalog vs the recorded live listing", () => {
  test("the catalog ids are exactly the ids GET /v1/models returns", () => {
    const liveIds = listing.data.map((m: { id: string }) => m.id).sort();
    assert.deepEqual([...CATALOG_BY_ID.keys()].sort(), liveIds);
    assert.deepEqual(liveIds, ["asi1", "asi1-mini", "asi1-ultra"]);
  });

  test("the listing is content-free, so no field is sourced from it", () => {
    for (const row of listing.data) {
      assert.deepEqual(Object.keys(row).sort(), ["created", "id", "object", "owned_by"]);
      assert.equal(row.created, 0);
      assert.equal(row.owned_by, "asi1");
    }
  });
});

describe("catalog invariants", () => {
  test("ids are unique and match the gateway id shape", () => {
    const ids = CATALOG.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.match(id, /^asi1(-ultra|-mini)?$/);
  });

  test("contextWindow >= maxTokens on every entry", () => {
    for (const entry of CATALOG) {
      assert.ok(
        entry.contextWindow >= entry.maxTokens,
        `${entry.id}: ${entry.contextWindow} < ${entry.maxTokens}`,
      );
    }
  });

  test("prices are positive USD/1M and cacheRead is the documented 10% of input", () => {
    for (const entry of CATALOG) {
      assert.ok(entry.usd.input > 0 && entry.usd.output > 0, `${entry.id} price must not be zero`);
      assert.ok(entry.usd.cacheRead > 0 && entry.usd.cacheRead <= entry.usd.input);
      assert.ok(
        Math.abs(entry.usd.cacheRead - entry.usd.input * 0.1) < 1e-9,
        `${entry.id}: cached rate is documented as 10% of input`,
      );
      assert.ok(entry.usd.output >= entry.usd.input, `${entry.id}: output should not be cheaper than input`);
    }
  });

  test("documented price table matches (docs.asi1.ai models page, 2026-10-25)", () => {
    const expected: Record<string, [number, number, number]> = {
      "asi1": [0.5, 0.05, 1.9],
      "asi1-ultra": [1.26, 0.126, 3.96],
      "asi1-mini": [0.18, 0.018, 0.45],
    };
    for (const [id, [input, cacheRead, output]] of Object.entries(expected)) {
      const entry = CATALOG_BY_ID.get(id) as CatalogEntry;
      assert.deepEqual([entry.usd.input, entry.usd.cacheRead, entry.usd.output], [input, cacheRead, output]);
    }
  });

  test("working windows match the docs table (cap oracle dead 2026-11-26)", () => {
    const expected: Record<string, number> = { asi1: 300_000, "asi1-ultra": 800_000, "asi1-mini": 160_000 };
    for (const [id, window] of Object.entries(expected)) {
      assert.equal(CATALOG_BY_ID.get(id)?.contextWindow, window);
    }
  });

  test("every model accepts text; image input is docs-only (not live-probed)", () => {
    for (const entry of CATALOG) assert.ok(entry.input.includes("text"));
  });

  test("thinking maps are complete and only ever produce gateway-legal strings or null", () => {
    const maps = [ASI1_ALWAYS_EFFORT, ASI1_MINI_EFFORT];
    for (const map of maps) {
      assert.deepEqual(
        Object.keys(map).sort(),
        ["high", "low", "max", "medium", "minimal", "off", "xhigh"].filter((k) => k in map).sort(),
      );
      for (const value of Object.values(map)) {
        assert.ok(value === null || GATEWAY_EFFORTS.has(value), `illegal effort token: ${value}`);
      }
    }
    // pi-internal names must never be sent: minimal/xhigh/max are gateway enum
    // members or mapped down; the map is full so nothing falls back to pi's raw level.
    for (const map of maps) {
      for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
        const v = map[level];
        assert.notEqual(v, undefined, `level ${level} must be explicitly mapped`);
      }
    }
  });

  test("asi1/asi1-ultra hide `off` (always-on); asi1-mini keeps it selectable", () => {
    assert.equal(ASI1_ALWAYS_EFFORT.off, null);
    assert.equal("off" in ASI1_MINI_EFFORT, false);
    for (const entry of CATALOG) {
      if (entry.id === "asi1-mini") assert.equal(entry.thinking.kind, "effort");
      else assert.equal(entry.thinking.kind, "always");
    }
  });
});

describe("packaging manifest guard", () => {
  test("pi.extensions is exactly the entry file and no pi-internal deps crept in", () => {
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
    assert.deepEqual(pkg.pi.extensions, ["./index.ts"]);
    // Publication contract: the manifest must be publishable — no `private: true`
    // fence and a public access config. (Asi1 was private during the build.)
    assert.equal(pkg.private, undefined);
    assert.equal(pkg.publishConfig?.access, "public");
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    assert.ok(!("pi-tui" in deps) && !("typebox" in deps) && !("@earendil-works/pi-ai" in deps));
    assert.equal(pkg.scripts.test.includes("--import ./test/no-network.ts"), true);
  });

  test("secret.env is gitignored from the first commit", () => {
    const gitignore = readFileSync(join(here, "..", ".gitignore"), "utf8");
    assert.match(gitignore, /^secret\.env$/m);
    assert.match(gitignore, /^node_modules\/$/m);
  });
});
