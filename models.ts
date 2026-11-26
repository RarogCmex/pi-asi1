/**
 * Catalog → pi `Model` conversion.
 *
 * What pi cannot infer for ASI:One:
 *
 *  1. Surface. Only OpenAI Chat Completions (`/v1/chat/completions`) is
 *     registered. The gateway also serves `/v1/responses` (route exists —
 *     sub-routes answer "invalid response id", S01–S04 — and it streams,
 *     F4, both measured 2026-11-26), but it is deliberately NOT added:
 *       - pi-ai's responses adapter always sends `reasoning.summary` next to
 *         `effort` (openai-responses.js:248-257; no compat flag suppresses it)
 *         and `prompt_cache_key` from the session id; ASI1's validator 400s
 *         unknown top-level fields (C01, D01, D07 measured) and neither field
 *         was probed on /v1/responses — an unproven collision with a strict
 *         validator;
 *       - `POST /v1/responses` is non-idempotent and pi never emits
 *         `previous_response_id`, so the statefulness buys nothing here;
 *       - measured defects of the responses route vs chat: top-level
 *         `reasoning_effort` and `max_completion_tokens` are 400
 *         unknown_parameter (D01, D07).
 *     Deviation from the house "Responses first" priority, recorded per
 *     surfaces-and-routing.md: the five-point checklist was run and the
 *     surface buys nothing measurable on this gateway. Recorded as state 2
 *     ("exists, deliberately not added") in the README three-state table.
 *
 *  2. Request shape. `api.asi1.ai` matches none of pi-ai 1.6.1's detectCompat
 *     host heuristics, so the vanilla-OpenAI defaults apply and each flag
 *     below is pinned deliberately (see CHAT_COMPAT). Measured live
 *     2026-11-26: the gateway's validator rejects UNKNOWN top-level fields
 *     with 400 unknown_parameter (C01/D01/D07) but ACCEPTS the known fields
 *     pi emits (stream_options C02, store C03, max_completion_tokens C04,
 *     prompt_cache_key C05 — all 200), so pi's default extra fields do not
 *     trip it; the flags below still send only documented chat fields.
 */

import type { Model, ModelCost, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import {
  ASI1_ALWAYS_EFFORT,
  ASI1_MINI_EFFORT,
  CATALOG,
  type CatalogEntry,
  type GatewayApi,
  type UsdPrice,
} from "./catalog.ts";

export type { GatewayApi } from "./catalog.ts";

export const PROVIDER_ID = "asi1";
export const DEFAULT_BASE_URL = "https://api.asi1.ai/v1";

/**
 * Where a key is created and usage is visible. One constant on purpose: the
 * login prompt, the auth error rewrite and the README share it. (docs.asi1.ai
 * is the documentation; the account/console lives on asi1.ai.)
 */
export const API_KEYS_URL = "https://asi1.ai";

/**
 * Compatibility flags for the ASI:One /v1 chat-completions gateway, all pinned
 * (auto-detect classifies api.asi1.ai as vanilla OpenAI and gets several wrong):
 *
 *  - maxTokensField "max_tokens" — the documented chat field (docs:
 *    max_tokens ↔ max_output_tokens chat↔responses). Live: max_tokens is
 *    range-validated on chat (G1: -1/99999999 → 400) while max_completion_tokens
 *    is accepted-but-undocumented (C04) — accepted ≠ honored, so the
 *    documented field wins.
 *  - thinkingFormat "openai" + supportsReasoningEffort — a top-level
 *    reasoning_effort string is exactly ASI1's depth control on chat
 *    (measured U1: asi1 + reasoning_effort:"high" → reasoning_tokens 28).
 *  - supportsStore false — `store` is a responses-only field per docs
 *    (finding 8); chat accepts it (C03) but it is not a chat parameter.
 *  - promptCacheKeyMode "disabled" — defensive: prompt_cache_key is accepted
 *    on chat (C05) but its effect was never read back, and auto mode would not
 *    send it anyway (only api.openai.com / long retention). The cache is
 *    implicit prefix caching; `promptCache` stays undefined on the models, so
 *    pi never schedules billed cache-warming requests.
 *  - supportsLongCacheRetention false — prompt_cache_retention is responses-side.
 *  - supportsDeveloperRole false — auto-detect already false off api.openai.com;
 *    pinned so a proxy baseUrl cannot flip it (system role, verified in wire tests).
 *  - supportsUsageInStreaming / supportsFinishReason true — both measured on
 *    chat (F2: final chunk carries usage, then [DONE]); disabling would break
 *    token accounting and stop reasons.
 */
export const CHAT_COMPAT: OpenAICompletionsCompat = {
  maxTokensField: "max_tokens",
  thinkingFormat: "openai",
  supportsReasoningEffort: true,
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsLongCacheRetention: false,
  promptCacheKeyMode: "disabled",
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  supportsStrictMode: false,
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresThinkingAsText: false,
  supportsOpenAIGrammarTools: false,
};

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export type Asi1Model = Model<GatewayApi>;

function toCost(usd: UsdPrice): ModelCost {
  // ASI:One bills in USD — the catalog numbers go straight into ModelCost.
  // No cache-write price is published (created_cache_tokens exists chat-only);
  // reasoning tokens bill at the output rate and are inside completion_tokens.
  return { input: usd.input, output: usd.output, cacheRead: usd.cacheRead, cacheWrite: 0 };
}

export function entryToModel(entry: CatalogEntry, baseUrl: string): Asi1Model {
  const levels = entry.thinking.kind === "none" ? undefined : entry.thinking.levels;
  const model: Model<"openai-completions"> = {
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    // reasoning:false + no map for unmeasured ids; a map next to
    // reasoning:false would be a self-contradicting claim.
    reasoning: levels !== undefined,
    ...(levels ? { thinkingLevelMap: levels } : {}),
    input: entry.input,
    cost: toCost(entry.usd),
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat: { ...CHAT_COMPAT },
  };
  return model;
}

export function buildModels(baseUrl: string): Asi1Model[] {
  return CATALOG.map((entry) => entryToModel(entry, baseUrl));
}

/**
 * Conservative shape for a model id this build has never seen (a future id
 * surfaced by GET /v1/models). Cost stays zero so pi reports $0.00 rather than
 * an invented number; the window is small enough that compaction fires early.
 * Ids in the asi1 family inherit the nearest verified family's limits.
 */
export const UNKNOWN_MODEL_DEFAULTS = {
  contextWindow: 32_768,
  maxTokens: 4_096,
} as const;

export function guessContext(id: string): number {
  if (/^asi1-ultra($|-)/i.test(id)) return 800_000;
  if (/^asi1-mini($|-)/i.test(id)) return 160_000;
  if (/^asi1($|-)/i.test(id)) return 300_000;
  return UNKNOWN_MODEL_DEFAULTS.contextWindow;
}

export function guessMaxTokens(id: string): number {
  if (/^asi1($|-)/i.test(id)) return 32_768;
  return UNKNOWN_MODEL_DEFAULTS.maxTokens;
}

export function guessThinking(id: string): CatalogEntry["thinking"] {
  if (/^asi1-mini($|-)/i.test(id)) return { kind: "effort", levels: ASI1_MINI_EFFORT };
  if (/^asi1($|-)/i.test(id)) return { kind: "always", levels: ASI1_ALWAYS_EFFORT };
  // Unmeasured id: no thinking control at all (reasoning:false, no map) —
  // an unprobed capability is never gated on.
  return { kind: "none" };
}

export function unknownModelToModel(id: string, baseUrl: string): Asi1Model {
  const entry: CatalogEntry = {
    id,
    name: id,
    contextWindow: guessContext(id),
    maxTokens: guessMaxTokens(id),
    input: ["text"],
    thinking: guessThinking(id),
    usd: { input: 0, output: 0, cacheRead: 0 },
  };
  const model = entryToModel(entry, baseUrl);
  // Unknown ids must not invent a price: pin the object so tests can
  // identity-compare against ZERO_COST.
  model.cost = { ...ZERO_COST };
  return model;
}
