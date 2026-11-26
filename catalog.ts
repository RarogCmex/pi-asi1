/**
 * Curated ASI:One catalog (Fetch.ai, https://api.asi1.ai/v1).
 *
 * Provenance — every number is dated and sourced; nothing is guessed:
 *
 *   ids            GET /v1/models, live 2026-11-26, all 7 probe keys answer the
 *                  same 3 ids, byte-identical body (sha256/12 2c8de209dcb5 in
 *                  research/providers/asi1/raw/): asi1, asi1-ultra, asi1-mini.
 *                  The listing is content-free (created:0, owned_by:"asi1"),
 *                  so windows/prices come from the docs, not the listing.
 *   prices         docs.asi1.ai/documentation/models price table, USD per 1M
 *                  tokens, read 2026-10-25: mini 0.18 / cached 0.018 / out 0.45;
 *                  asi1 0.50 / 0.05 / 1.90; ultra 1.26 / 0.126 / 3.96. Cached
 *                  input = 10% of input; reasoning tokens bill at the output
 *                  rate (measured live: completion_tokens includes
 *                  reasoning_tokens, e.g. T3: completion 131 = reasoning 127).
 *                  The API itself reports tokens only — no cost field anywhere
 *                  (no `cost` in responses, token-only /v1/usage), so spend is
 *                  always derived from this table, never provider-reported.
 *   contextWindow  docs "working window" (advertised combined input+output
 *                  window minus reply room): 160000 / 300000 / 800000
 *                  (docs.asi1.ai/documentation/models, 2026-10-25). The cap
 *                  oracle is DEAD on this gateway (probe G1 2026-11-26:
 *                  max_tokens:99999999 → generic 400 with no ceiling named),
 *                  so the enforced window is NOT measurable for free and the
 *                  oversized-prompt probe was deliberately not run. The
 *                  working window is published so pi's silent-overflow guard
 *                  (usage.input + cacheRead > contextWindow) has headroom and
 *                  compaction fires before the combined budget is hit.
 *   maxTokens      no enforced output cap is measurable (same dead oracle). 32768
 *                  is the documented reasoning-retry headroom (docs: a response
 *                  that spends its whole max_tokens on reasoning is retried
 *                  with up to +32768 extra tokens, billed). Published as a
 *                  conservative clamp/UI ceiling — on pi 1.6.1 the adapter
 *                  sends max_tokens only when the caller sets it
 *                  (model-runtime.js:500, openai-completions.js:588), so this
 *                  is not a wire bound. Measured: max_tokens is NOT a hard cap
 *                  while reasoning is active (T2: 8 requested → 136 emitted).
 *   thinking       chat surface, measured 2026-11-26: top-level
 *                  `reasoning_effort` enum minimal|low|medium|high|xhigh
 *                  (docs; "bogus" is accepted-but-unvalidated, C07). asi1 and
 *                  asi1-ultra reason by default and cannot be switched off on
 *                  chat (`enable_thinking` only toggles asi1-mini); asi1-mini
 *                  is OFF by default (no depth param → reasoning_tokens:0,
 *                  F1) and turns ON with any reasoning_effort (T2: minimal →
 *                  136 reasoning tokens) or enable_thinking:true (T3: 127).
 *   input          docs OpenAPI 3.1 + Errors page: ≤10 images per request,
 *                  ≤20 MB decoded, data: base64 or fetchable https URL
 *                  (2026-10-25, direct evidence). NOT live-probed (cost) —
 *                  README three-state table records it as docs-only.
 *
 * What is deliberately NOT in the catalog:
 *   - The /v1/responses surface exists and streams (F4, 2026-11-26) but is
 *     not registered: see models.ts DEFAULT surface comment and README.
 *   - Non-chat surfaces the OpenAPI spec lists (hosted web_search tool,
 *     planner_mode, interaction_response cards) are agent-platform features,
 *     not wire protocols a coding agent uses; deliberately not investigated.
 */

import type { ThinkingLevelMap } from "@earendil-works/pi-ai";

/** ASI1 speaks the OpenAI chat-completions shape on /v1/chat/completions. */
export type GatewayApi = "openai-completions";

/** USD per 1M tokens — ASI:One bills in USD, so no FX conversion is needed. */
export interface UsdPrice {
  input: number;
  output: number;
  /** Documented cached-input rate (10% of input); prefix cache is implicit. */
  cacheRead: number;
}

/**
 * How the model exposes reasoning on the chat surface: a top-level
 * `reasoning_effort` string (pi-ai's default "openai" thinkingFormat), with a
 * per-model level map. Two shapes:
 *
 *  - "always": asi1 / asi1-ultra reason by default and have no off switch on
 *    chat, so `off: null` HIDES the level from pi's picker (getSupportedThinkingLevels
 *    filters null) and clamps an off request up to `minimal` — the illegal
 *    request becomes unrepresentable instead of a silent bill.
 *  - "mini": asi1-mini is off by default and turns on with any effort value
 *    (measured T2), so `off` is left OMITTED (undefined): the level stays
 *    selectable and, when chosen, pi sends no reasoning field at all
 *    (map.off is not a string → the adapter emits nothing), which is exactly
 *    the gateway's off state (measured F1: no depth param → reasoning_tokens 0).
 */
export type ThinkingControl =
  | { kind: "none" } // unmeasured id: no thinking control at all
  | { kind: "always"; levels: ThinkingLevelMap }
  | { kind: "effort"; levels: ThinkingLevelMap };

export interface CatalogEntry {
  /** Exact ASI:One model id — case-sensitive; an unknown id 404s (C15). */
  id: string;
  name: string;
  /**
   * Docs "working window" — the combined input+output budget is the advertised
   * window (262144 / 409600 / 1048576); this smaller figure leaves reply room.
   * Cap oracle dead 2026-11-26, oversized-prompt probe deliberately not run.
   */
  contextWindow: number;
  /** Conservative clamp/UI ceiling; see header. Not a wire bound on this host. */
  maxTokens: number;
  input: ("text" | "image")[];
  thinking: ThinkingControl;
  usd: UsdPrice;
  /** Free-text caveat surfaced in the README; pi's Model has no notes field. */
  priceNote?: string;
}

/**
 * asi1 / asi1-ultra: reasoning always on, depth via reasoning_effort.
 * `off: null` hides off from the picker (upward clamp to minimal); every other
 * level is explicitly mapped so no pi-internal name ("max") ever leaks to the
 * wire — the gateway enum is minimal|low|medium|high|xhigh (xhigh≡high per docs).
 */
export const ASI1_ALWAYS_EFFORT: ThinkingLevelMap = {
  off: null,
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

/**
 * asi1-mini: off by default; any effort value switches reasoning on (measured
 * T2 2026-11-26). `off` is deliberately omitted (undefined), not null: the
 * level stays selectable and sends nothing, which is the gateway's off state.
 */
export const ASI1_MINI_EFFORT: ThinkingLevelMap = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "asi1",
    name: "ASI:One (asi1)",
    contextWindow: 300_000,
    maxTokens: 32_768,
    input: ["text", "image"],
    thinking: { kind: "always", levels: ASI1_ALWAYS_EFFORT },
    usd: { input: 0.5, output: 1.9, cacheRead: 0.05 },
    priceNote:
      "reasoning always on, bills at the output rate; max_tokens is not a hard cap while reasoning is active (T2: 8 requested → 136 emitted)",
  },
  {
    id: "asi1-ultra",
    name: "ASI:One Ultra",
    contextWindow: 800_000,
    maxTokens: 32_768,
    input: ["text", "image"],
    thinking: { kind: "always", levels: ASI1_ALWAYS_EFFORT },
    usd: { input: 1.26, output: 3.96, cacheRead: 0.126 },
    priceNote:
      "never called live in research (2026-11-26); specs from docs table only. reasoning always on, bills at the output rate",
  },
  {
    id: "asi1-mini",
    name: "ASI:One Mini",
    contextWindow: 160_000,
    maxTokens: 32_768,
    input: ["text", "image"],
    thinking: { kind: "effort", levels: ASI1_MINI_EFFORT },
    usd: { input: 0.18, output: 0.45, cacheRead: 0.018 },
    priceNote:
      "reasoning off by default; any reasoning_effort turns it on (T2). max_tokens not a hard cap while reasoning (T3: 8 → 131)",
  },
];

export const CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  CATALOG.map((entry) => [entry.id, entry]),
);
