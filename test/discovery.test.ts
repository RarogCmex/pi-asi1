/**
 * Discovery overlay tests. The listing fixture is the recorded byte-identical
 * `GET /v1/models` body (2026-11-26). fetchImpl is injected everywhere, so no
 * test can dial out (the no-network preload guards the rest).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { CATALOG_BY_ID } from "../catalog.ts";
import {
  buildOverlay,
  EXCLUDED,
  fetchAsi1Models,
  isKnownId,
  parseModelIds,
  resolveListingKey,
} from "../discovery.ts";
import { DEFAULT_BASE_URL } from "../models.ts";

const here = dirname(fileURLToPath(import.meta.url));
const listing = JSON.parse(readFileSync(join(here, "fixtures", "get-models-listing.json"), "utf8"));

function ctx(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    ...overrides,
  } as RefreshModelsContext;
}

describe("parseModelIds", () => {
  test("extracts exactly the 3 recorded ids from the live listing body", () => {
    assert.deepEqual(parseModelIds(listing).sort(), ["asi1", "asi1-mini", "asi1-ultra"]);
  });

  test("non-chat pseudo-models are filtered by the exclusion regex", () => {
    const payload = {
      data: [
        { id: "asi1" },
        { id: "asi1-embed" },
        { id: "asi1-tts-v2" },
        { id: "  " },
        { id: 42 },
        null,
        { id: "asi1-mini" },
        { id: "asi1" }, // duplicate
      ],
    };
    assert.deepEqual(parseModelIds(payload).sort(), ["asi1", "asi1-mini"]);
    assert.match("asi1-embed", EXCLUDED);
  });

  test("garbage payloads yield no ids", () => {
    assert.deepEqual(parseModelIds(undefined), []);
    assert.deepEqual(parseModelIds({}), []);
    assert.deepEqual(parseModelIds({ data: "nope" }), []);
  });
});

describe("known = registered ∪ excluded (C28)", () => {
  test("catalog ids and regex-excluded ids are both 'known'", () => {
    for (const id of CATALOG_BY_ID.keys()) assert.equal(isKnownId(id), true);
    assert.equal(isKnownId("asi1-embed-v3"), true);
    assert.equal(isKnownId("asi1-future-9"), false);
  });

  test("the overlay is unknowns-only: a refresh can never re-add a decided id", () => {
    const overlay = buildOverlay(parseModelIds(listing), DEFAULT_BASE_URL);
    assert.deepEqual(overlay, [], "the recorded listing adds nothing over the curated baseline");
    const withNew = buildOverlay(
      ["asi1", "asi1-mini", "asi1-ultra", "asi1-future-9", "asi1-embed", "some-future-model"],
      DEFAULT_BASE_URL,
    );
    assert.deepEqual(withNew.map((m) => m.id).sort(), ["asi1-future-9", "some-future-model"]);
    // asi1 family id inherits the verified family; a foreign id gets zero
    // cost, a conservative window and no thinking control
    const family = withNew.find((m) => m.id === "asi1-future-9")!;
    assert.equal(family.contextWindow, 300_000);
    assert.equal(family.reasoning, true);
    const foreign = withNew.find((m) => m.id === "some-future-model")!;
    assert.deepEqual(foreign.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(foreign.contextWindow, 32_768);
    assert.equal(foreign.reasoning, false);
    assert.equal(foreign.thinkingLevelMap, undefined);
  });
});

describe("resolveListingKey", () => {
  test("prefers the pi credential, trims it, then falls back to env vars in order", () => {
    assert.equal(
      resolveListingKey({ credential: { type: "api_key", key: "  k_stored\n" } }, () => undefined),
      "k_stored",
    );
    assert.equal(
      resolveListingKey({}, (n) => (n === "ASI_ONE_API_KEY" ? " k_alias " : undefined)),
      "k_alias",
    );
    assert.equal(
      resolveListingKey({}, (n) => (n === "ASI1_API_KEY" ? "k_primary" : n === "ASI_ONE_API_KEY" ? "k_alias" : undefined)),
      "k_primary",
    );
    assert.equal(resolveListingKey({}, () => undefined), undefined);
    // a blank stored credential must not shadow a good env key
    assert.equal(
      resolveListingKey({ credential: { type: "api_key", key: "   " } }, (n) => (n === "ASI1_API_KEY" ? "k_env" : undefined)),
      "k_env",
    );
  });
});

describe("fetchAsi1Models never throws", () => {
  test("returns [] without network allowance or without a key", async () => {
    assert.deepEqual(await fetchAsi1Models(DEFAULT_BASE_URL, ctx({ allowNetwork: false })), []);
    assert.deepEqual(
      await fetchAsi1Models(DEFAULT_BASE_URL, ctx(), { env: () => undefined }),
      [],
    );
  });

  test("sends the Bearer key to /models and builds the overlay on 200", async () => {
    let seenUrl: string | undefined;
    let seenAuth: string | undefined;
    const fetchImpl = (async (url: any, init: any) => {
      seenUrl = String(url);
      seenAuth = init?.headers?.Authorization;
      return new Response(JSON.stringify({ ...listing, data: [...listing.data, { id: "asi1-future-9" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const overlay = await fetchAsi1Models(DEFAULT_BASE_URL, ctx(), {
      fetchImpl,
      env: () => "k_test",
    });
    assert.equal(seenUrl, "https://api.asi1.ai/v1/models");
    assert.equal(seenAuth, "Bearer k_test");
    assert.deepEqual(overlay.map((m) => m.id), ["asi1-future-9"]);
  });

  test("401 / non-OK / throwing fetch / aborted signal all degrade to []", async () => {
    const notAuth = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    assert.deepEqual(
      await fetchAsi1Models(DEFAULT_BASE_URL, ctx(), { fetchImpl: notAuth, env: () => "k" }),
      [],
    );
    const throwing = (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    assert.deepEqual(
      await fetchAsi1Models(DEFAULT_BASE_URL, ctx(), { fetchImpl: throwing, env: () => "k" }),
      [],
    );
    const aborted = new AbortController();
    aborted.abort();
    assert.deepEqual(
      await fetchAsi1Models(DEFAULT_BASE_URL, ctx({ signal: aborted.signal }), { env: () => "k" }),
      [],
    );
  });

  test("a custom base url is honoured and trailing slashes trimmed", async () => {
    let seenUrl: string | undefined;
    const fetchImpl = (async (url: any) => {
      seenUrl = String(url);
      return new Response(JSON.stringify(listing), { status: 200 });
    }) as unknown as typeof fetch;
    await fetchAsi1Models("https://proxy.example.com/asi1/v1///", ctx(), { fetchImpl, env: () => "k" });
    assert.equal(seenUrl, "https://proxy.example.com/asi1/v1/models");
  });
});
