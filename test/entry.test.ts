/**
 * Fake-pi entry test: import the real extension default export with a stubbed
 * `ExtensionAPI` and assert the wiring, then drive the hooks with the message
 * shapes pi passes them. The no-network preload aliases "@earendil-works/pi-ai"
 * to the compat entrypoint so `index.ts` imports.
 *
 * Also the tripwire for the asserted absence of `before_provider_request`:
 * every payload shape pi 1.6.1 emits was captured offline (wire-format.test.ts)
 * and the default extra fields were all accepted live (C02–C05, 2026-11-26),
 * so no payload hook is registered — this test fails if one is added.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import asi1Extension from "../index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, "fixtures", name), "utf8");
const F401 = `401: ${fixture("401-invalid-api-key.json")}`;
const F429 = `429: ${fixture("429-quota-total-tokens.json")}`;

type Handler = (event: any, context?: any) => any;

function fakePi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]>; providers: any[] } {
  const handlers = new Map<string, Handler[]>();
  const providers: any[] = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerProvider: (provider: any) => {
      providers.push(provider);
    },
    registerCommand: () => {},
  } as unknown as ExtensionAPI;
  return { pi, handlers, providers };
}

function run(handlers: Map<string, Handler[]>, event: string, payload: any, context?: any): any {
  const list = handlers.get(event) ?? [];
  let result: any;
  for (const handler of list) result = handler(payload, context);
  return result;
}

function errorMessage(provider: string, errorMessage: string) {
  return { role: "assistant", stopReason: "error", provider, errorMessage };
}

describe("extension wiring", () => {
  test("registers the asi1 provider and exactly the message_end + turn_end hooks", () => {
    const { pi, handlers, providers } = fakePi();
    asi1Extension(pi);
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, "asi1");
    assert.equal(providers[0].name, "ASI:One");
    assert.deepEqual([...handlers.keys()].sort(), ["message_end", "turn_end"]);
  });

  test("TRIPWIRE: no before_provider_request handler is registered", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    assert.equal(handlers.has("before_provider_request"), false);
  });

  test("the registered provider serves the 3-id catalog on the chat surface", () => {
    const { pi, providers } = fakePi();
    asi1Extension(pi);
    const models = providers[0].getModels();
    assert.deepEqual(models.map((m: any) => m.id).sort(), ["asi1", "asi1-mini", "asi1-ultra"]);
    for (const m of models) assert.equal(m.api, "openai-completions");
  });
});

describe("message_end rewrites", () => {
  test("the measured 429 quota becomes non-retryable text with the reset hint", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    const result = run(handlers, "message_end", { message: errorMessage("asi1", F429) });
    assert.match(result.message.errorMessage, /quota exceeded/);
    assert.match(result.message.errorMessage, /resets at 2026-11-27T00:00:00Z/);
    assert.match(result.message.errorMessage, /429: \{/); // original preserved
  });

  test("the measured 401 gets a readable sentence and keeps the vendor code", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    const result = run(handlers, "message_end", { message: errorMessage("asi1", F401) });
    assert.match(result.message.errorMessage, /authentication failed/);
    assert.match(result.message.errorMessage, /invalid_api_key/);
    assert.match(result.message.errorMessage, /\/login asi1/);
  });

  test("an overflow-looking body gets the compaction marker", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    const text = '400: {"error":{"message":"combined prompt+output budget of 160000 tokens exceeded by request (200001)","code":"invalid_request","status":400}}';
    const result = run(handlers, "message_end", { message: errorMessage("asi1", text) });
    assert.match(result.message.errorMessage, /^context_length_exceeded: /);
  });

  test("other providers and non-error messages are untouched", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    assert.equal(run(handlers, "message_end", { message: errorMessage("openai", F401) }), undefined);
    assert.equal(
      run(handlers, "message_end", {
        message: { role: "assistant", stopReason: "stop", provider: "asi1", errorMessage: F401 },
      }),
      undefined,
    );
    assert.equal(
      run(handlers, "message_end", { message: { role: "user", content: "hi" } }),
      undefined,
    );
    // an unrecognized error passes through unchanged
    assert.equal(
      run(handlers, "message_end", { message: errorMessage("asi1", "500: internal") }),
      undefined,
    );
  });
});

describe("turn_end persistent help", () => {
  test("appends a deduped help entry in the TUI for quota and auth", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    const quota = run(handlers, "turn_end", { outcome: "error", message: errorMessage("asi1", F429), entries: [] }, { hasUI: true });
    assert.equal(quota.entries.length, 1);
    assert.equal(quota.entries[0].customType, "asi1-error-help");
    assert.match(quota.entries[0].content, /daily token quota/);

    const deduped = run(
      handlers,
      "turn_end",
      { outcome: "error", message: errorMessage("asi1", F429), entries: [{ customType: "asi1-error-help" }] },
      { hasUI: true },
    );
    assert.equal(deduped, undefined);

    const auth = run(handlers, "turn_end", { outcome: "error", message: errorMessage("asi1", F401), entries: [] }, { hasUI: true });
    assert.match(auth.entries[0].content, /\/login asi1/);
  });

  test("stays silent in print mode (hasUI false) so `pi -p` still prints the error", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    const result = run(
      handlers,
      "turn_end",
      { outcome: "error", message: errorMessage("asi1", F401), entries: [] },
      { hasUI: false },
    );
    assert.equal(result, undefined);
  });

  test("no entry for successful turns or other providers", () => {
    const { pi, handlers } = fakePi();
    asi1Extension(pi);
    assert.equal(
      run(handlers, "turn_end", { outcome: "success", message: errorMessage("asi1", F401), entries: [] }, { hasUI: true }),
      undefined,
    );
    assert.equal(
      run(handlers, "turn_end", { outcome: "error", message: errorMessage("openai", F401), entries: [] }, { hasUI: true }),
      undefined,
    );
  });
});
