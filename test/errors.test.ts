/**
 * Error-layer tests. Two halves:
 *
 *  1. Pure tests of the rewrite functions over the RECORDED gateway bodies
 *     (test/fixtures, byte-identical to research/providers/asi1/raw/body,
 *     2026-11-26) in the exact string shape pi composes.
 *  2. The full chain: pi-ai 1.6.1's REAL openai-completions adapter is driven
 *     with a stub fetch returning each recorded body, the composed
 *     `errorMessage` is captured, and pi's REAL classifiers
 *     (isRetryableAssistantError / isContextOverflow / getOverflowPatterns)
 *     are asserted on the raw AND the rewritten text — in both directions
 *     (S33), because a rewrite can flip pi's classification either way.
 *
 * The load-bearing case is the 429 daily-quota body (T1): composed as-is pi
 * classifies it RETRYABLE (measured true — pi's deny-list has "quota
 * exceeded" with a space, the gateway says rate_limit_exceeded), and the
 * rewrite must make it non-retryable while keeping it non-overflow.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  getOverflowPatterns,
  isContextOverflow,
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  clarifyAuthError,
  clarifyBillingError,
  clarifyModelNotFoundError,
  clarifyQuotaError,
  normalizeOverflowError,
  OVERFLOW_MARKER,
  rewriteErrorMessage,
} from "../errors.ts";
import { CATALOG_BY_ID } from "../catalog.ts";
import { DEFAULT_BASE_URL, entryToModel, PROVIDER_ID } from "../models.ts";

const here = dirname(fileURLToPath(import.meta.url));
function fixture(name: string): string {
  return readFileSync(join(here, "fixtures", name), "utf8");
}

/** The exact composed shape pi-ai 1.6.1 produced for these bodies (verified in the chain test below). */
const composed = (status: number, bodyFile: string) => `${status}: ${fixture(bodyFile)}`;

const F401 = composed(401, "401-invalid-api-key.json");
const F429 = composed(429, "429-quota-total-tokens.json");
const F400_UNKNOWN = composed(400, "400-unknown-parameter.json");
const F400_GENERIC = composed(400, "400-generic-invalid-request.json");
const F400_GO = composed(400, "400-go-unmarshal.json");
const F404 = composed(404, "404-model-not-found.json");
const F404_MODEL = composed(404, "404-model-does-not-exist.json");

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: PROVIDER_ID,
    model: "asi1-mini",
    usage: ZERO_USAGE,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

const noOverflow = (text: string) => {
  for (const pattern of getOverflowPatterns()) assert.equal(pattern.test(text), false, `overflow pattern matched: ${pattern}\n${text}`);
};

describe("quota 429 (the S29 rewrite — behaviour-changing)", () => {
  test("pi classifies the raw composed 429 as retryable (measured trap)", () => {
    assert.equal(isRetryableAssistantError(assistantMessage(F429)), true);
  });

  test("the rewrite adds pi's deny-list phrase and makes it non-retryable, non-overflow", () => {
    const rewritten = clarifyQuotaError(F429);
    assert.ok(rewritten, "quota rewrite must fire");
    assert.match(rewritten!, /quota exceeded/);
    assert.match(rewritten!, /rate_limit_exceeded/); // original kept
    assert.match(rewritten!, /resets at 2026-11-27T00:00:00Z/);
    assert.match(rewritten!, /total_tokens/);
    assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
    noOverflow(rewritten!);
  });

  test("idempotent and inert on non-quota text", () => {
    assert.equal(clarifyQuotaError(clarifyQuotaError(F429)!), undefined);
    assert.equal(clarifyQuotaError(F401), undefined);
    assert.equal(clarifyQuotaError(F400_GENERIC), undefined);
    // a transient throttle (no quota data block) must NOT get the deny-list phrase
    assert.equal(clarifyQuotaError('429: {"message":"rate limit exceeded","code":"rate_limit_exceeded"}'), undefined);
  });
});

describe("auth 401 (readability-only: pi already classifies it correctly)", () => {
  test("raw is non-retryable and non-overflow; rewrite keeps both and names the console", () => {
    assert.equal(isRetryableAssistantError(assistantMessage(F401)), false);
    noOverflow(F401);
    const rewritten = clarifyAuthError(F401);
    assert.ok(rewritten);
    assert.match(rewritten!, /invalid_api_key/); // original kept → classifier token survives
    assert.match(rewritten!, /asi1\.ai/);
    assert.match(rewritten!, /\/login asi1/);
    assert.match(rewritten!, /ASI1_API_KEY/);
    assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
    noOverflow(rewritten!);
  });

  test("inert on other errors; idempotent", () => {
    assert.equal(clarifyAuthError(F429), undefined);
    assert.equal(clarifyAuthError(clarifyAuthError(F401)!), undefined);
  });
});

describe("overflow normalization", () => {
  test("an unmeasured-overflow wording pi does NOT match gets the compaction marker", () => {
    // synthetic (the gateway's real overflow wording was deliberately not probed):
    const text = '400: {"error":{"message":"combined prompt+output budget of 262144 tokens exceeded by request (300001)","code":"invalid_request","status":400}}';
    assert.equal(isContextOverflow(assistantMessage(text), 160_000), false, "control: pi alone does not compact this");
    const rewritten = normalizeOverflowError(text);
    assert.ok(rewritten?.startsWith(OVERFLOW_MARKER));
    assert.equal(isContextOverflow(assistantMessage(rewritten!), 160_000), true, "after the rewrite pi compacts");
  });

  test("all recorded non-overflow bodies are NOT overflow and never rewritten", () => {
    for (const text of [F401, F429, F400_UNKNOWN, F400_GENERIC, F400_GO, F404, F404_MODEL]) {
      assert.equal(normalizeOverflowError(text), null, text.slice(0, 80));
      noOverflow(text);
    }
  });

  test("rate-limit veto runs first: a 429 can never become a compaction", () => {
    assert.equal(normalizeOverflowError(F429), null);
    assert.equal(normalizeOverflowError("429 too many tokens requested, rate limit exceeded"), null);
  });

  test("idempotent", () => {
    const once = normalizeOverflowError('400: {"error":{"message":"input exceeds the context window of 262144 tokens"}}')!;
    assert.equal(normalizeOverflowError(once), null);
    assert.ok(once.startsWith(OVERFLOW_MARKER));
  });
});

describe("404 and 402 readability", () => {
  test("model_not_found gets a readable sentence, stays non-retryable", () => {
    const rewritten = clarifyModelNotFoundError(F404);
    assert.ok(rewritten?.match(/unknown model id/));
    assert.match(rewritten!, /asi1, asi1-ultra and asi1-mini/);
    assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
    noOverflow(rewritten!);
    const other = clarifyModelNotFoundError(F404_MODEL);
    assert.ok(other?.match(/unknown model id/));
    assert.equal(isRetryableAssistantError(assistantMessage(other!)), false);
  });

  test("402 billing (documented, not live-measured) stays non-retryable", () => {
    const text = "402 status code (no body)";
    assert.equal(isRetryableAssistantError(assistantMessage(text)), false);
    const rewritten = clarifyBillingError(text);
    assert.ok(rewritten?.match(/billing/i));
    assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
    noOverflow(rewritten!);
    assert.equal(clarifyBillingError(F401), undefined);
  });
});

describe("full chain through pi-ai's real adapter with recorded bodies", () => {
  const api = openAICompletionsApi();
  const model = entryToModel(CATALOG_BY_ID.get("asi1-mini")!, DEFAULT_BASE_URL);

  async function composeError(status: number, body: string): Promise<string> {
    const stream = api.stream(
      model,
      normalizeContext({ messages: [{ role: "user", content: "Say OK", timestamp: Date.now() }] }),
      {
        apiKey: "k",
        fetch: (async () =>
          new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
      },
    );
    for await (const ev of stream) {
      if (ev.type === "error") return ev.error.errorMessage ?? "";
    }
    throw new Error("adapter produced no error event");
  }

  const cases: [string, number, string][] = [
    ["401-invalid-api-key.json", 401, F401],
    ["429-quota-total-tokens.json", 429, F429],
    ["400-unknown-parameter.json", 400, F400_UNKNOWN],
    ["400-generic-invalid-request.json", 400, F400_GENERIC],
    ["400-go-unmarshal.json", 400, F400_GO],
    ["404-model-not-found.json", 404, F404],
    ["404-model-does-not-exist.json", 404, F404_MODEL],
  ];

  for (const [file, status, expectedPrefix] of cases) {
    test(`${file}: composed shape is "<status>: <body>" and the chain classifies correctly`, async () => {
      const composedText = await composeError(status, fixture(file));
      assert.ok(
        composedText.startsWith(expectedPrefix.split(":")[0] + ":"),
        `unexpected composition: ${composedText.slice(0, 80)}`,
      );
      assert.ok(composedText.includes(JSON.parse(fixture(file)).error.code), "vendor code survives flattening");

      const rewritten = rewriteErrorMessage(composedText);
      if (status === 429) {
        // S29: raw retryable → rewritten non-retryable
        assert.equal(isRetryableAssistantError(assistantMessage(composedText)), true);
        assert.ok(rewritten);
        assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
      } else if (status === 401) {
        assert.ok(rewritten?.includes("authentication failed"));
        assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
      } else if (status === 404) {
        assert.ok(rewritten?.includes("unknown model id"));
        assert.equal(isRetryableAssistantError(assistantMessage(rewritten!)), false);
      } else {
        // 400s: pi already gets them right; no rewrite may fire, and none may
        // accidentally become retryable or overflow
        assert.equal(rewriteErrorMessage(composedText), undefined, "recorded 400s need no rewrite");
      }
      if (rewritten) {
        noOverflow(rewritten);
        assert.ok(rewritten.includes(composedText) || composedText.includes(rewritten), "original text preserved");
      }
      noOverflow(composedText);
    });
  }

  test("rewriteErrorMessage ordering: the rate-limit veto keeps a 429 out of the overflow path, quota still fires", () => {
    const mixed =
      '429: {"error":{"message":"rate limit exceeded ... prompt exceeds the context window of 160000 tokens",' +
      '"code":"rate_limit_exceeded","data":{"axis":"total_tokens","resets_at":"2026-11-27T00:00:00Z"}}}';
    assert.equal(normalizeOverflowError(mixed), null, "veto first: never compact a 429");
    assert.ok(clarifyQuotaError(mixed)?.includes("quota exceeded"));
    const viaChain = rewriteErrorMessage(mixed);
    assert.ok(viaChain?.includes("quota exceeded"));
    assert.equal(viaChain?.startsWith(OVERFLOW_MARKER), false);
  });
});
