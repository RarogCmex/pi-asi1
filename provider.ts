/**
 * Provider assembly.
 *
 * Split out from `index.ts` so it loads under plain Node (and `node --test`):
 * everything here resolves through pi-ai's core entrypoint. The one symbol
 * that does not — `openAICompletionsApi`, which pi's loader serves from the
 * compat entrypoint — is injected by `index.ts` instead of imported here.
 */

import {
  createProvider,
  envApiKeyAuth,
  type ApiKeyAuth,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { API_KEY_ENV_VARS, fetchAsi1Models } from "./discovery.ts";
import {
  API_KEYS_URL,
  buildModels,
  DEFAULT_BASE_URL,
  PROVIDER_ID,
  type GatewayApi,
} from "./models.ts";

// Re-exported so existing importers (`index.ts`, tests) keep resolving it here.
export { API_KEYS_URL };
export const API_KEY_AUTH_NAME = "ASI:One API key";
export const API_KEY_ENV_VAR = "ASI1_API_KEY";
/** Legacy alias, accepted as a fallback env var. */
export const API_KEY_ENV_VAR_ALIAS = "ASI_ONE_API_KEY";
export const BASE_URL_ENV_VAR = "ASI1_BASE_URL";

type EnvReader = (name: string) => string | undefined;

const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

/** Endpoint override for a proxy or a mirror. */
export function resolveBaseUrl(env: EnvReader = processEnv): string {
  const trimmed = env(BASE_URL_ENV_VAR)?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : DEFAULT_BASE_URL;
}

type FetchImpl = typeof fetch;

/**
 * Zero-inference key validation for /login. `GET /v1/models` answers 200 for a
 * valid key and 401 `invalid_api_key` for a missing/fake one (measured
 * A_K1..A_K7 vs A_MODELS_NONE/A_MODELS_FAKE, 2026-11-26) — a free oracle, no
 * inference is ever run. Rejecting a bad key here means a saved key can never
 * produce a confusing opaque 401 much later.
 */
export async function validateApiKey(
  key: string,
  baseUrl: string,
  fetchImpl: FetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
): Promise<{ ok: boolean; status?: number; detail?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (response.ok) return { ok: true, status: response.status };
    let detail: string | undefined;
    try {
      detail = (await response.text()).slice(0, 400);
    } catch {
      /* body unreadable — status is enough */
    }
    return { ok: false, status: response.status, detail };
  } catch (error) {
    // A network failure is not a verdict on the key — do not reject a good
    // key because the gateway was unreachable during /login.
    return { ok: true, detail: `validation skipped (${(error as Error).message})` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Standard stored-key-then-env resolution with two ASI:One touches: the
 * console link plus a zero-inference validation during `/login`, and
 * whitespace trimming on both paths (a key pasted with a trailing newline is
 * rejected with the same 401 as a revoked key).
 */
export function asi1ApiKeyAuth(
  baseUrl: string = resolveBaseUrl(),
  fetchImpl?: FetchImpl,
): ApiKeyAuth {
  const base = envApiKeyAuth(API_KEY_AUTH_NAME, [API_KEY_ENV_VAR, API_KEY_ENV_VAR_ALIAS]);
  return {
    ...base,

    async login(interaction) {
      interaction.signal.throwIfAborted();
      interaction.notify({
        type: "info",
        message: "Create an ASI:One API key in the Fetch.ai console:",
        links: [{ url: API_KEYS_URL, label: "ASI:One console (asi1.ai)" }],
      });
      const entered = await interaction.prompt({
        type: "secret",
        message: API_KEY_AUTH_NAME,
        placeholder: "ASI:One API key",
      });
      interaction.signal.throwIfAborted();
      const key = entered.trim();
      if (!key) throw new Error("No API key entered.");
      const verdict = await validateApiKey(key, baseUrl, fetchImpl);
      if (!verdict.ok) {
        throw new Error(
          `ASI:One rejected this key (HTTP ${verdict.status ?? "?"}` +
            `${verdict.detail ? `: ${verdict.detail}` : ""}). ` +
            `Create or verify the key at ${API_KEYS_URL} and try again.`,
        );
      }
      return { type: "api_key", key };
    },

    async resolve(input) {
      const resolved = await base.resolve(input);
      const key = resolved?.auth.apiKey?.trim();
      // A blank stored credential must not shadow a good env key into "".
      if (!resolved || !key) return undefined;
      return { ...resolved, auth: { ...resolved.auth, apiKey: key } };
    },
  };
}

/**
 * Build the `asi1` provider.
 *
 * `models` is the curated baseline, always present and never network-dependent.
 * `fetchModels` layers live discovery on top (additive, unknowns-only — see
 * discovery.ts). Only the `openai-completions` surface is registered; a model
 * pinned to any other api fails closed instead of silently using the wrong
 * surface. The `/v1/responses` route exists but is deliberately not added —
 * the measured reasons are in models.ts's header and the README.
 */
export function buildAsi1Provider(
  api: ProviderStreams,
  baseUrl: string = resolveBaseUrl(),
): Provider<GatewayApi> {
  return createProvider<GatewayApi>({
    id: PROVIDER_ID,
    name: "ASI:One",
    baseUrl,
    auth: { apiKey: asi1ApiKeyAuth(baseUrl) },
    models: buildModels(baseUrl),
    fetchModels: (context) => fetchAsi1Models(baseUrl, context),
    api: { "openai-completions": api },
  });
}
