/**
 * ASI:One (Fetch.ai) provider for pi.
 *
 * Registers `asi1` as a first-class pi-ai provider: the curated 3-id catalog
 * (asi1 / asi1-ultra / asi1-mini, docs working windows + USD price table, both
 * dated 2026-10-25/26 in catalog.ts), the chat-completions surface with pinned
 * compat flags, `reasoning_effort` thinking control (always-on for asi1 /
 * asi1-ultra, off-by-default toggle for asi1-mini — both measured 2026-11-26),
 * `/login` with a zero-inference key check, an additive live /v1/models
 * overlay, and a narrow error layer: the measured per-key daily-quota 429 gets
 * a non-retryable rewrite (S29), overflow gets pi's compaction marker, and
 * 401/404/402 get readable sentences that keep the original body.
 *
 * There is deliberately NO `before_provider_request` hook: every payload
 * shape pi 1.6.1 emits on the chat surface was captured offline
 * (test/wire-format.test.ts) and the extra fields pi sends by default
 * (stream_options, store, prompt_cache_key, max_completion_tokens) were all
 * accepted by the gateway live (C02–C05, 2026-11-26; the validator only 400s
 * UNKNOWN top-level fields, C01). The compat flags still suppress the
 * undocumented ones. test/entry.test.ts asserts the absence, so adding a hook
 * later is a deliberate act.
 *
 * pi 1.6.1 boundaries (verified against the installed dist): message_end
 * rewrites the error bubble in place; turn_end appends a persistent
 * custom_message gated on ctx.hasUI (appending after the errored assistant
 * message makes `pi -p` print nothing).
 */

// NOTE on this import: pi's extension loader aliases the bare
// "@earendil-works/pi-ai" specifier to pi-ai's compat entrypoint, a strict
// superset of the core one that re-exports `openAICompletionsApi`. Subpaths
// other than /compat, /oauth and /providers/all are NOT aliased. tsconfig.json
// mirrors the loader's alias so `npm run typecheck` sees what pi sees. This is
// the only pi-runtime-only import in the package; everything else lives in
// modules plain Node can load, which is what makes them testable.
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rewriteErrorMessage, shouldClarify } from "./errors.ts";
import { API_KEYS_URL, PROVIDER_ID } from "./models.ts";
import { buildAsi1Provider } from "./provider.ts";

interface ErrorStopMessage {
  role: string;
  stopReason?: string;
  provider?: string;
  errorMessage?: string;
}

export { rewriteErrorMessage } from "./errors.ts";

export default function (pi: ExtensionAPI) {
  // Transient rewrite in message_end, guarded on the MESSAGE's own provider
  // (ctx.model can be stale). All rewrites prefix + keep the original, and are
  // asserted non-retryable/non-overflow in both directions in test/errors.test.ts.
  pi.on("message_end", (event) => {
    const message = event.message as unknown as ErrorStopMessage;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") return;
    if (message.provider !== PROVIDER_ID) return;
    const rewritten = rewriteErrorMessage(message.errorMessage ?? "");
    if (!rewritten) return;
    return { message: { ...event.message, errorMessage: rewritten } };
  });

  // Persistent help in the TUI only (ctx.hasUI gate is load-bearing for pi -p),
  // deduped via a customType sentinel so re-emitted turns cannot stack entries.
  pi.on("turn_end", (event, ctx) => {
    if (!ctx.hasUI) return;
    if (event.outcome !== "error") return;
    const message = event.message as unknown as ErrorStopMessage;
    if (!shouldClarify(message)) return;
    const customType = "asi1-error-help";
    if (event.entries.some((e) => (e as { customType?: string }).customType === customType)) return;
    const isQuota = /"axis"\s*:\s*"total_tokens"|"resets_at"/.test(message.errorMessage ?? "");
    const isAuth = /invalid_api_key|failed to authenticate user/i.test(message.errorMessage ?? "");
    const content = isQuota
      ? `${PROVIDER_ID}: this key's daily token quota is exhausted (HTTP 429 rate_limit_exceeded, ` +
        "resets at midnight UTC). Retrying will not help until the reset — use another key " +
        "(ASI1_API_KEY / ASI_ONE_API_KEY) or wait for the reset."
      : isAuth
        ? `${PROVIDER_ID}: the API key is missing, invalid or revoked (HTTP 401 invalid_api_key). ` +
          `Create or verify it at ${API_KEYS_URL}, then run \`/login ${PROVIDER_ID}\` or update ASI1_API_KEY.`
        : `${PROVIDER_ID}: see the error above for the gateway's own message and request id.`;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType, content, display: true },
      ],
    };
  });

  pi.registerProvider(buildAsi1Provider(openAICompletionsApi()));
}
