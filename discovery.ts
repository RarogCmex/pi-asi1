/**
 * Live model discovery — the dynamic half of the catalog.
 *
 * `GET /v1/models` requires a key (401 invalid_api_key without one, measured
 * A_MODELS_NONE/FAKE 2026-11-26) and answers all 7 probe keys with the same 3
 * content-free ids. This module implements `createProvider`'s `fetchModels`:
 * pi merges the returned overlay over the curated baseline by id and never
 * deletes, so a future asi1-* release shows up without a plugin edit while a
 * failed listing degrades to the baseline.
 *
 * The overlay is additive and unknowns-only: known ids keep their curated
 * prices/windows (the listing carries none), and "known" means *decided* —
 * registered ∪ deliberately excluded (the EXCLUDED regex) — so a refresh can
 * neither re-add an id the catalog decided against nor slip a filtered id
 * back in.
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { CATALOG_BY_ID } from "./catalog.ts";
import { unknownModelToModel, type Asi1Model } from "./models.ts";

/** Env vars consulted for the listing call when pi's context has no credential. */
export const API_KEY_ENV_VARS = ["ASI1_API_KEY", "ASI_ONE_API_KEY"] as const;

/** `GET /v1/models` body: {"object":"list","data":[{"id":"asi1",...}]}. */
interface ModelsResponse {
  object?: string;
  data?: { id?: unknown }[];
}

/**
 * Non-chat pseudo-models that must never reach a coding agent's picker if the
 * listing ever grows them (same layer as the siblings).
 */
export const EXCLUDED = /(embed|rerank|bge|vector|whisper|stt|tts|asr|speech|audio|video|ocr|translate|transliter|diariz|doc|guard|moderation)/i;

/** Ids the catalog has decided about: registered ∪ regex-excluded. */
export function isKnownId(id: string, known: ReadonlySet<string> = new Set(CATALOG_BY_ID.keys())): boolean {
  return known.has(id) || EXCLUDED.test(id);
}

/** Pull model ids out of a `/v1/models` body. Pure so it is testable offline. */
export function parseModelIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) return [];
  const data = (payload as ModelsResponse).data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string" || !id.trim()) continue;
    const trimmed = id.trim();
    if (EXCLUDED.test(trimmed)) continue;
    ids.push(trimmed);
  }
  return [...new Set(ids)];
}

/**
 * Overlay for discovered ids the catalog does not know. Known ids are skipped
 * so curated prices/caps win without waiting for a refresh.
 */
export function buildOverlay(
  ids: readonly string[],
  baseUrl: string,
  known: ReadonlySet<string> = new Set(CATALOG_BY_ID.keys()),
): Asi1Model[] {
  return ids.filter((id) => !isKnownId(id, known)).map((id) => unknownModelToModel(id, baseUrl));
}

type FetchImpl = typeof fetch;
type EnvReader = (name: string) => string | undefined;

const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

/**
 * The effective key for the listing: pi's refresh credential first (it is the
 * stored /login key), then the env vars. Both trimmed — a blank stored
 * credential must not shadow a good env key.
 */
export function resolveListingKey(
  context: Pick<RefreshModelsContext, "credential">,
  env: EnvReader = processEnv,
): string | undefined {
  const fromCredential =
    context.credential?.type === "api_key" ? context.credential.key?.trim() : undefined;
  if (fromCredential) return fromCredential;
  for (const name of API_KEY_ENV_VARS) {
    const value = env(name)?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * `fetchModels` implementation. Never throws: no key, offline, non-OK status,
 * any exception ⇒ return [], which leaves the curated baseline (and any
 * previously persisted overlay) untouched — an offline start degrades to
 * "static catalog", never "broken provider".
 */
export async function fetchAsi1Models(
  baseUrl: string,
  context: RefreshModelsContext,
  options: { fetchImpl?: FetchImpl; env?: EnvReader; timeoutMs?: number } = {},
): Promise<Asi1Model[]> {
  if (!context.allowNetwork || context.signal.aborted) return [];
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const env = options.env ?? processEnv;
  const key = resolveListingKey(context, env);
  if (!key) return [];

  const timeoutMs = options.timeoutMs ?? 8_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const ids = parseModelIds(await response.json());
    return buildOverlay(ids, baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
}
