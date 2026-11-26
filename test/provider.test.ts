/**
 * Provider assembly and auth tests — all I/O injected (env reader, fetchImpl),
 * so nothing dials out.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, afterEach } from "node:test";
import type { AuthContext, ProviderAuthInteraction, ProviderStreams } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { CATALOG_BY_ID } from "../catalog.ts";
import { DEFAULT_BASE_URL, PROVIDER_ID } from "../models.ts";
import {
  API_KEY_AUTH_NAME,
  API_KEY_ENV_VAR,
  API_KEY_ENV_VAR_ALIAS,
  API_KEYS_URL,
  BASE_URL_ENV_VAR,
  asi1ApiKeyAuth,
  buildAsi1Provider,
  resolveBaseUrl,
  validateApiKey,
} from "../provider.ts";

const unused: ProviderStreams = {
  stream: () => {
    throw new Error("not used");
  },
  streamSimple: () => {
    throw new Error("not used");
  },
};

function authContext(env: Record<string, string>): AuthContext {
  return {
    env: async (name: string) => env[name],
    fileExists: async () => false,
  };
}

function interaction(entered: string): ProviderAuthInteraction & {
  notifications: { message: string; links?: readonly { url: string; label?: string }[] }[];
} {
  const notifications: { message: string; links?: readonly { url: string; label?: string }[] }[] = [];
  return {
    signal: new AbortController().signal,
    notifications,
    notify: (event) => {
      if (event.type === "info") notifications.push({ message: event.message, links: event.links });
    },
    prompt: async () => entered,
  };
}

const fixture401 = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "fixtures", "401-invalid-api-key.json"),
  "utf8",
);
const okFetch = (async () => new Response('{"object":"list","data":[]}', { status: 200 })) as unknown as typeof fetch;
const unauthorizedFetch = (async () =>
  new Response(fixture401, { status: 401, headers: { "content-type": "application/json" } })
) as unknown as typeof fetch;

describe("resolveBaseUrl", () => {
  const realEnv = process.env[BASE_URL_ENV_VAR];
  afterEach(() => {
    if (realEnv === undefined) delete process.env[BASE_URL_ENV_VAR];
    else process.env[BASE_URL_ENV_VAR] = realEnv;
  });

  test("defaults to the ASI:One v1 endpoint", () => {
    assert.equal(resolveBaseUrl(() => undefined), DEFAULT_BASE_URL);
    assert.equal(DEFAULT_BASE_URL, "https://api.asi1.ai/v1");
  });

  test("honours an override, trimmed and without trailing slashes; ignores blank", () => {
    assert.equal(resolveBaseUrl(() => "  https://proxy.example.com/asi1/v1///  "), "https://proxy.example.com/asi1/v1");
    assert.equal(resolveBaseUrl(() => "   "), DEFAULT_BASE_URL);
    process.env[BASE_URL_ENV_VAR] = "https://mirror.example.com/v1";
    assert.equal(resolveBaseUrl(), "https://mirror.example.com/v1");
    delete process.env[BASE_URL_ENV_VAR];
    assert.equal(resolveBaseUrl(), DEFAULT_BASE_URL);
  });
});

describe("validateApiKey (zero-inference GET /v1/models oracle)", () => {
  test("200 means valid; 401 means rejected with the recorded body in the detail", async () => {
    assert.deepEqual(await validateApiKey("k", DEFAULT_BASE_URL, okFetch), { ok: true, status: 200 });
    const bad = await validateApiKey("k", DEFAULT_BASE_URL, unauthorizedFetch);
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 401);
    assert.match(bad.detail ?? "", /invalid_api_key/);
  });

  test("a network failure is not a verdict — the key is not rejected", async () => {
    const failing = (async () => {
      throw new Error("fetch failed");
    }) as unknown as typeof fetch;
    const verdict = await validateApiKey("k", DEFAULT_BASE_URL, failing);
    assert.equal(verdict.ok, true);
    assert.match(verdict.detail ?? "", /validation skipped/);
  });
});

describe("asi1 api key auth", () => {
  test("is named for the /login list and reads both env vars", () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, okFetch);
    assert.equal(auth.name, API_KEY_AUTH_NAME);
    assert.equal(API_KEY_ENV_VAR, "ASI1_API_KEY");
    assert.equal(API_KEY_ENV_VAR_ALIAS, "ASI_ONE_API_KEY");
  });

  test("login shows the console link, validates zero-inference, and saves the trimmed key", async () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, okFetch);
    const ui = interaction("  some-key\n");
    const credential = await auth.login!(ui);
    assert.deepEqual(credential, { type: "api_key", key: "some-key" });
    assert.equal(ui.notifications.length, 1);
    assert.deepEqual(ui.notifications[0].links, [{ url: API_KEYS_URL, label: "ASI:One console (asi1.ai)" }]);
  });

  test("login rejects a key the gateway 401s, naming the status and body", async () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, unauthorizedFetch);
    await assert.rejects(
      () => auth.login!(interaction("bad-key")),
      /HTTP 401.*invalid_api_key/s,
    );
  });

  test("login refuses an empty key", async () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, okFetch);
    await assert.rejects(() => auth.login!(interaction("   \n")), /No API key entered/);
  });

  test("resolve prefers the stored credential and trims it", async () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, okFetch);
    const result = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "k_env" }),
      credential: { type: "api_key", key: "  k_stored \n" },
      signal: new AbortController().signal,
    });
    assert.equal(result?.auth.apiKey, "k_stored");
  });

  test("resolve falls back to ASI1_API_KEY then the ASI_ONE_API_KEY alias", async () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, okFetch);
    const primary = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "k_env", [API_KEY_ENV_VAR_ALIAS]: "k_alias" }),
      signal: new AbortController().signal,
    });
    assert.equal(primary?.auth.apiKey, "k_env");
    const alias = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR_ALIAS]: "  k_alias\n" }),
      signal: new AbortController().signal,
    });
    assert.equal(alias?.auth.apiKey, "k_alias");
  });

  test("resolve reports unconfigured when neither source has a key, and a blank stored key does not shadow env", async () => {
    const auth = asi1ApiKeyAuth(DEFAULT_BASE_URL, okFetch);
    assert.equal(
      await auth.resolve({ ctx: authContext({}), signal: new AbortController().signal }),
      undefined,
    );
    const shadowed = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "k_env" }),
      credential: { type: "api_key", key: "   " },
      signal: new AbortController().signal,
    });
    // envApiKeyAuth merges credential.key ?? env — a blank string is not null,
    // so our trim guard is what turns it into "unconfigured".
    assert.equal(shadowed, undefined);
  });
});

describe("buildAsi1Provider", () => {
  test("registers under the expected identity with api-key auth", () => {
    const provider = buildAsi1Provider(unused);
    assert.equal(provider.id, PROVIDER_ID);
    assert.equal(provider.name, "ASI:One");
    assert.equal(provider.baseUrl, DEFAULT_BASE_URL);
    assert.ok(provider.auth.apiKey, "api-key auth must be present");
    assert.equal(provider.auth.oauth, undefined);
    assert.equal(typeof provider.auth.apiKey!.login, "function");
    assert.equal(typeof provider.auth.apiKey!.resolve, "function");
  });

  test("serves the curated catalog synchronously, all on the chat surface", () => {
    const provider = buildAsi1Provider(unused);
    const models = provider.getModels();
    assert.equal(models.length, 3);
    for (const model of models) {
      assert.equal(model.provider, PROVIDER_ID);
      assert.equal(model.api, "openai-completions");
      assert.equal(model.baseUrl, DEFAULT_BASE_URL);
      assert.ok(CATALOG_BY_ID.has(model.id));
    }
  });

  test("opts into dynamic refresh (the /v1/models overlay)", () => {
    assert.equal(typeof buildAsi1Provider(unused).refreshModels, "function");
  });

  test("propagates a custom base url to the provider and every model", () => {
    const provider = buildAsi1Provider(unused, "https://proxy.example.com/asi1/v1");
    assert.equal(provider.baseUrl, "https://proxy.example.com/asi1/v1");
    for (const model of provider.getModels()) {
      assert.equal(model.baseUrl, "https://proxy.example.com/asi1/v1");
    }
  });

  test("sends chat models through the injected completions adapter only", () => {
    let calls = 0;
    const counting: ProviderStreams = {
      stream: () => {
        calls++;
        throw new Error("completions");
      },
      streamSimple: unused.streamSimple,
    };
    const provider = buildAsi1Provider(counting);
    const model = provider.getModels()[0];
    assert.equal(model.api, "openai-completions");
    assert.throws(() => provider.stream(model, normalizeContext({ messages: [] })), /completions/);
    assert.equal(calls, 1);
  });
});
