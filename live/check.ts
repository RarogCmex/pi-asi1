/**
 * Live checks against the real ASI:One gateway — the items the offline suite
 * cannot cover. NOT part of `npm test`; run explicitly with `npm run live`.
 *
 * Cost discipline (build-phase envelope, $0 research budget):
 *   - class FREE: pre-inference rejections (401/400/404) and GET endpoints —
 *     a rejected request is not billed (research ledger 2026-11-26: 53 of 76
 *     calls were rejections, derived spend $0.00109511 total).
 *   - class BOUNDED-BILLED: exactly two generations on asi1-mini (the cheapest
 *     id, $0.18/$0.45 per 1M) with max_tokens <= 8 asked, tiny prompt. The
 *     provider may exceed max_tokens while reasoning (measured T2/T3:
 *     8 requested -> 136 emitted), so actual usage is ledgered, not assumed.
 *   - nothing measures a limit by generating: the cap oracle is dead on this
 *     gateway (G1) and the oversized-prompt probe is deliberately not run.
 *
 *  A. GET /v1/models: key accepted, ids match the catalog; no/fake key -> 401.
 *  B. GET /v1/usage: key accepted (token-only); fake key -> 401.
 *  C. POST chat/completions with an unknown field -> 400 unknown_parameter
 *     naming it (the strict validator; max_tokens 1 bounds an accident).
 *  D. POST chat/completions with an impossible id -> 404 model_not_found.
 *  E. BOUNDED: real adapter, asi1-mini, parts-array user turn (the shape
 *     pi's agent actually sends), thinking off, max_tokens 8 -> stream OK,
 *     usage fields present, wire body accepted by the strict validator.
 *  F. BOUNDED: real adapter, asi1-mini, reasoning "high" -> reasoning usage
 *     observed (the measured on-switch for mini).
 *  G. Error path through the real adapter with a fake key -> composed 401,
 *     rewritten readable, and non-retryable per pi's real classifier.
 *
 * Every call is ledgered to research/providers/asi1/raw/build-ledger.json with
 * the key only as sha256/12. Prints [PASS]/[FAIL] per check; exit 1 on failure.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import { CATALOG_BY_ID } from "../catalog.ts";
import { rewriteErrorMessage } from "../errors.ts";
import { DEFAULT_BASE_URL, entryToModel, PROVIDER_ID } from "../models.ts";
import { resolveBaseUrl } from "../provider.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(HERE, "..");

// --- key ---------------------------------------------------------------------

function loadSecretEnv(): Record<string, string> {
  const path = join(PLUGIN_ROOT, "secret.env");
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const secret = loadSecretEnv();
function pickKey(): string {
  const explicit = process.env.ASI1_API_KEY?.trim() || process.env.ASI_ONE_API_KEY?.trim();
  if (explicit) return explicit;
  const keys = [secret.KEY1, secret.KEY2, secret.KEY3, secret.KEY4, secret.KEY5, secret.KEY6, secret.KEY7]
    .filter((k): k is string => Boolean(k?.trim()));
  const idx = Number(process.env.ASI1_LIVE_KEY_INDEX ?? 1);
  const key = keys[idx - 1] ?? keys[0];
  if (!key) throw new Error("no ASI1 key: set ASI1_API_KEY or provide secret.env with KEY1..KEY7");
  return key.trim();
}

const KEY = pickKey();
const BASE = resolveBaseUrl();
const sha12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const KEY_ID = sha12(KEY);

// --- ledger ------------------------------------------------------------------

const LEDGER_PATH =
  process.env.ASI1_BUILD_LEDGER ??
  join(PLUGIN_ROOT, "..", "..", "..", "research", "providers", "asi1", "raw", "build-ledger.json");

interface LedgerRow {
  ts: string;
  harness: "pi-asi1 live/check.ts";
  check: string;
  class: "free_rejection" | "free_endpoint" | "bounded_billed";
  key_sha12: string;
  method: string;
  path: string;
  status: number;
  usage?: Record<string, number>;
  derivedCostUsd?: number;
  note?: string;
}

const ledger: LedgerRow[] = [];
function log(row: Omit<LedgerRow, "ts" | "harness" | "key_sha12">) {
  ledger.push({ ts: new Date().toISOString(), harness: "pi-asi1 live/check.ts", key_sha12: KEY_ID, ...row });
}

function flushLedger() {
  mkdirSync(dirname(LEDGER_PATH), { recursive: true });
  let existing: unknown[] = [];
  if (existsSync(LEDGER_PATH)) {
    try {
      existing = JSON.parse(readFileSync(LEDGER_PATH, "utf8"));
    } catch {
      existing = [];
    }
  }
  if (!Array.isArray(existing)) existing = [];
  writeFileSync(LEDGER_PATH, JSON.stringify([...existing, ...ledger], null, 2) + "\n");
  console.log(`\nledger: ${ledger.length} row(s) appended to ${LEDGER_PATH}`);
}

// --- reporting ---------------------------------------------------------------

let failures = 0;
function report(name: string, ok: boolean, detail: string): void {
  if (!ok) failures++;
  console.log(`\n[${ok ? "PASS" : "FAIL"}] ${name}\n${detail.replace(/^/gm, "  ")}`);
}

async function rawCall(
  check: string,
  cls: LedgerRow["class"],
  method: string,
  path: string,
  init: RequestInit & { key?: string | null } = {},
): Promise<{ status: number; body: string; retryAfter?: string }> {
  const { key = KEY, ...rest } = init;
  const headers: Record<string, string> = { "content-type": "application/json", ...(rest.headers as Record<string, string> | undefined) };
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(`${BASE}${path}`, { method, ...rest, headers });
  const body = await response.text();
  log({
    check,
    class: cls,
    method,
    path,
    status: response.status,
    note: response.status >= 400 ? body.slice(0, 300) : undefined,
  });
  return { status: response.status, body, retryAfter: response.headers.get("retry-after") ?? undefined };
}

/** USD derived from the docs price table × observed usage (the API reports tokens only). */
function derivedCostUsd(id: string, usage: { input: number; output: number; cacheRead: number }): number {
  const entry = CATALOG_BY_ID.get(id);
  if (!entry) return 0;
  return (
    ((usage.input - usage.cacheRead) * entry.usd.input +
      usage.cacheRead * entry.usd.cacheRead +
      usage.output * entry.usd.output) /
    1e6
  );
}

// --- checks ------------------------------------------------------------------

async function main() {
  console.log(`asi1 live harness — base ${BASE}, key ${KEY_ID} (sha256/12)`);
  console.log("classes: free_rejection / free_endpoint are not billed; bounded_billed asks max_tokens <= 8 on asi1-mini only.");

  // A. listing + key oracle (free)
  const models = await rawCall("A", "free_endpoint", "GET", "/models");
  let ids: string[] = [];
  try {
    ids = (JSON.parse(models.body).data ?? []).map((m: { id: string }) => m.id).sort();
  } catch { /* reported below */ }
  report(
    "A. GET /v1/models accepts the key and lists the catalog ids",
    models.status === 200 && JSON.stringify(ids) === JSON.stringify([...CATALOG_BY_ID.keys()].sort()),
    `status ${models.status}, ids ${JSON.stringify(ids)}`,
  );
  const noKey = await rawCall("A-noauth", "free_rejection", "GET", "/models", { key: null });
  const fakeKey = await rawCall("A-fakekey", "free_rejection", "GET", "/models", { key: "asi1_definitely_not_a_real_key" });
  report(
    "A2. no/fake credential -> 401 invalid_api_key (zero-inference oracle)",
    noKey.status === 401 && fakeKey.status === 401 && noKey.body.includes("invalid_api_key"),
    `none: ${noKey.status}, fake: ${fakeKey.status} ${fakeKey.body.slice(0, 120)}`,
  );

  // B. usage endpoint (free)
  const usage = await rawCall("B", "free_endpoint", "GET", "/usage");
  const usageFake = await rawCall("B-fakekey", "free_rejection", "GET", "/usage", { key: "asi1_definitely_not_a_real_key" });
  report(
    "B. GET /v1/usage: 200 with the key (token-only), 401 with a fake one",
    usage.status === 200 && usageFake.status === 401,
    `status ${usage.status} (${usage.body.slice(0, 100)}…), fake ${usageFake.status}`,
  );

  // C. strict validator (free rejection)
  const unknown = await rawCall("C", "free_rejection", "POST", "/chat/completions", {
    body: JSON.stringify({
      model: "asi1-mini",
      messages: [{ role: "user", content: "Say OK" }],
      max_tokens: 1,
      nonsense_field: true,
    }),
  });
  report(
    "C. unknown top-level field -> 400 unknown_parameter naming it",
    unknown.status === 400 && unknown.body.includes("unknown_parameter") && unknown.body.includes("nonsense_field"),
    `status ${unknown.status} ${unknown.body.slice(0, 160)}`,
  );

  // D. impossible model id (free rejection)
  const impossible = await rawCall("D", "free_rejection", "POST", "/chat/completions", {
    body: JSON.stringify({
      model: "__no_such_model__",
      messages: [{ role: "user", content: "Say OK" }],
      max_tokens: 1,
    }),
  });
  report(
    "D. impossible id -> 404 model_not_found",
    impossible.status === 404 && impossible.body.includes("model_not_found"),
    `status ${impossible.status} ${impossible.body.slice(0, 140)}`,
  );

  // E/F. bounded generations through the REAL adapter (pi's transcript vocabulary)
  const api = openAICompletionsApi();
  const mini = entryToModel(CATALOG_BY_ID.get("asi1-mini")!, BASE);

  async function boundedGeneration(check: string, reasoning: "off" | "high") {
    let payload: Record<string, any> | undefined;
    let status = 0;
    const teeFetch = (async (url: any, init: any) => {
      const response = await fetch(url, init);
      status = response.status;
      return response;
    }) as unknown as typeof fetch;
    const stream = api.streamSimple(
      mini,
      normalizeContext({
        systemPrompt: "You are a terse assistant.",
        // the parts-array shape pi's agent actually sends for user turns
        messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: OK" }], timestamp: Date.now() }],
      }),
      {
        apiKey: KEY,
        reasoning: reasoning === "off" ? undefined : "high",
        maxTokens: 8,
        onPayload: (body) => {
          payload = JSON.parse(JSON.stringify(body));
        },
        fetch: teeFetch,
      },
    );
    let text = "";
    let usage: Usage | undefined;
    let errorMessage: string | undefined;
    for await (const ev of stream) {
      if (ev.type === "text_delta") text += ev.delta;
      if (ev.type === "done") usage = ev.message.usage;
      if (ev.type === "error") errorMessage = ev.error.errorMessage;
    }
    const cost = usage ? derivedCostUsd("asi1-mini", usage) : undefined;
    log({
      check,
      class: "bounded_billed",
      method: "POST",
      path: "/chat/completions",
      status,
      usage: usage ? { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, reasoning: (usage as any).reasoning ?? 0 } : undefined,
      derivedCostUsd: cost,
      note: errorMessage ?? `wire: ${payload ? Object.keys(payload).join(",") : "?"}`,
    });
    return { status, text, usage, errorMessage, payload, derivedCostUsd: cost };
  }

  const e = await boundedGeneration("E", "off");
  report(
    "E. bounded generation (max_tokens 8, parts-array turn, thinking off) on asi1-mini",
    e.status === 200 && !!e.usage && e.usage.totalTokens > 0 && !e.errorMessage,
    `status ${e.status}, usage ${JSON.stringify(e.usage ? { input: e.usage.input, output: e.usage.output, total: e.usage.totalTokens, reasoning: (e.usage as any).reasoning } : null)}, ` +
      `text ${JSON.stringify(e.text.slice(0, 40))}, wire keys ${e.payload ? Object.keys(e.payload).join(",") : "?"}, derived $${e.derivedCostUsd?.toFixed(8) ?? "?"}`,
  );
  report(
    "E2. the strict validator accepted pi's wire body (no unknown_parameter)",
    e.status === 200 && !e.errorMessage?.includes("unknown_parameter"),
    `status ${e.status}`,
  );

  const f = await boundedGeneration("F", "high");
  const reasoningTokens = f.usage ? ((f.usage as any).reasoning ?? 0) : 0;
  report(
    "F. bounded generation with reasoning high on asi1-mini turns reasoning on (measured switch)",
    f.status === 200 && reasoningTokens > 0,
    `status ${f.status}, reasoning_tokens ${reasoningTokens}, output ${f.usage?.output}, derived $${f.derivedCostUsd?.toFixed(8) ?? "?"}`,
  );

  // G. error path through the real adapter with a fake key (free)
  const fakeStream = api.streamSimple(
    mini,
    normalizeContext({ messages: [{ role: "user", content: "Say OK", timestamp: Date.now() }] }),
    {
      apiKey: "asi1_definitely_not_a_real_key",
      maxTokens: 1,
      fetch: (async () =>
        new Response(readFileSync(join(PLUGIN_ROOT, "test", "fixtures", "401-invalid-api-key.json"), "utf8"), {
          status: 401,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    },
  );
  let composed = "";
  for await (const ev of fakeStream) {
    if (ev.type === "error") composed = ev.error.errorMessage ?? "";
  }
  const rewritten = rewriteErrorMessage(composed);
  const msg = {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: PROVIDER_ID,
    model: "asi1-mini",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage: rewritten ?? composed,
    timestamp: Date.now(),
  } as AssistantMessage;
  report(
    "G. 401 through the real adapter -> readable rewrite, non-retryable per pi's classifier",
    composed.includes("invalid_api_key") && !!rewritten && rewritten.includes("authentication failed") && !isRetryableAssistantError(msg),
    `composed ${composed.slice(0, 80)}… → ${rewritten?.slice(0, 120)}…`,
  );

  const total = ledger.filter((r) => r.class === "bounded_billed").reduce((s, r) => s + (r.derivedCostUsd ?? 0), 0);
  console.log(`\nbounded spend this run: $${total.toFixed(8)} across ${ledger.filter((r) => r.class === "bounded_billed").length} accepted call(s)`);
  flushLedger();
  if (failures > 0) {
    console.log(`\n${failures} check(s) FAILED`);
    process.exitCode = 1;
  } else {
    console.log("\nall checks passed");
  }
}

await main();
