/**
 * Catalog → pi Model conversion tests, including pi's REAL thinking-level
 * machinery (getSupportedThinkingLevels / clampThinkingLevel from pi-ai) —
 * the tristate decision proven end to end, not by reading our own map.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { clampThinkingLevel, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { CATALOG_BY_ID } from "../catalog.ts";
import {
  buildModels,
  CHAT_COMPAT,
  DEFAULT_BASE_URL,
  entryToModel,
  guessContext,
  guessMaxTokens,
  guessThinking,
  PROVIDER_ID,
  unknownModelToModel,
} from "../models.ts";

const BASE = DEFAULT_BASE_URL;

describe("entryToModel", () => {
  test("every catalog entry converts with provider id, chat api and pinned compat", () => {
    for (const entry of Object.values(CATALOG_BY_ID)) {
      const model = entryToModel(entry, BASE);
      assert.equal(model.provider, PROVIDER_ID);
      assert.equal(model.api, "openai-completions");
      assert.equal(model.baseUrl, BASE);
      assert.equal(model.id, entry.id);
      assert.deepEqual(model.compat, CHAT_COMPAT);
      assert.equal(model.reasoning, true);
      assert.deepEqual(model.thinkingLevelMap, entry.thinking.levels);
      // USD passthrough — ASI:One bills in USD, no FX conversion.
      assert.deepEqual(model.cost, {
        input: entry.usd.input,
        output: entry.usd.output,
        cacheRead: entry.usd.cacheRead,
        cacheWrite: 0,
      });
      assert.equal(model.contextWindow, entry.contextWindow);
      assert.equal(model.maxTokens, entry.maxTokens);
      assert.equal(model.promptCache, undefined, "no promptCache: implicit cache, no TTL, no billed warming");
    }
  });

  test("buildModels returns exactly the 3 catalog ids", () => {
    const models = buildModels(BASE);
    assert.deepEqual(models.map((m) => m.id).sort(), ["asi1", "asi1-mini", "asi1-ultra"]);
  });
});

describe("thinking tristate against pi's real machinery", () => {
  const asi1 = entryToModel(CATALOG_BY_ID.get("asi1")!, BASE);
  const ultra = entryToModel(CATALOG_BY_ID.get("asi1-ultra")!, BASE);
  const mini = entryToModel(CATALOG_BY_ID.get("asi1-mini")!, BASE);

  test("asi1 / asi1-ultra: off is hidden and clamps UP to minimal (always-on reasoner)", () => {
    for (const m of [asi1, ultra]) {
      const levels = getSupportedThinkingLevels(m);
      assert.equal(levels.includes("off"), false);
      assert.deepEqual(levels, ["minimal", "low", "medium", "high", "xhigh", "max"]);
      assert.equal(clampThinkingLevel(m, "off"), "minimal");
      assert.equal(clampThinkingLevel(m, "max"), "max");
    }
  });

  test("asi1-mini: off stays selectable and clamps to off (off-by-default model)", () => {
    const levels = getSupportedThinkingLevels(mini);
    assert.equal(levels.includes("off"), true);
    assert.equal(clampThinkingLevel(mini, "off"), "off");
  });

  test("level maps only produce gateway enum strings through the clamp", () => {
    const legal = new Set(["minimal", "low", "medium", "high", "xhigh"]);
    for (const m of [asi1, ultra, mini]) {
      for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
        const clamped = clampThinkingLevel(m as Model<"openai-completions">, level);
        const sent = m.thinkingLevelMap![clamped as keyof typeof m.thinkingLevelMap];
        assert.ok(sent === null || legal.has(sent as string), `${m.id} ${level} → ${sent}`);
      }
    }
  });
});

describe("unknown-id family guesses", () => {
  test("asi1 family ids inherit the nearest verified family", () => {
    assert.equal(guessContext("asi1"), 300_000);
    assert.equal(guessContext("asi1-ultra-2"), 800_000);
    assert.equal(guessContext("asi1-mini-x"), 160_000);
    assert.equal(guessMaxTokens("asi1-pro"), 32_768);
    assert.equal(guessThinking("asi1-mini-2").kind, "effort");
    assert.equal(guessThinking("asi1-pro").kind, "always");
  });

  test("a truly unknown id gets conservative defaults, zero cost and NO thinking control", () => {
    assert.equal(guessContext("some-future-model"), 32_768);
    assert.equal(guessMaxTokens("some-future-model"), 4_096);
    assert.equal(guessThinking("some-future-model").kind, "none");
    const model = unknownModelToModel("some-future-model", BASE);
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(model.reasoning, false);
    assert.equal(model.thinkingLevelMap, undefined);
    assert.equal(getSupportedThinkingLevels(model).length, 1);
    assert.equal(getSupportedThinkingLevels(model)[0], "off");
  });
});
