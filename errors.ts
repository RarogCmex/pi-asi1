/**
 * Error-message rewrites for the ASI:One gateway.
 *
 * Step 0 was done first: pi-ai 1.6.1's real openai-completions adapter was
 * driven against the RECORDED gateway bodies (research/providers/asi1/raw,
 * 2026-11-26) and the composed `errorMessage` was read. On this gateway the
 * OpenAI envelope survives the SDK, so pi composes `"<status>: {<full body>}"`
 * and its own classifiers already get 400/401/404 right (measured:
 * isRetryableAssistantError=false, isContextOverflow=false for all of them).
 * Exactly ONE measured body needs a behaviour-changing rewrite:
 *
 *  - the 429 daily-quota rejection (T1/T4/T5: code rate_limit_exceeded, data
 *    {axis:"total_tokens", window:"day", model, limit, current, resets_at} +
 *    Retry-After) is classified RETRYABLE by pi (measured true) because pi's
 *    non-retryable list has "quota exceeded" with a space while the gateway
 *    says "rate_limit_exceeded" — pitfalls S29. Until it resets (midnight
 *    UTC), retrying just hammers the cap, so the rewrite adds the phrase
 *    "quota exceeded" (deny-list is checked first, so keeping "429" and the
 *    original body is harmless) plus the resets_at hint.
 *
 * The rest are readability-only: they prefix an explanation, keep the original
 * text, and are asserted in tests to stay non-retryable and non-overflow in
 * BOTH directions (raw and rewritten) against pi's real classifiers (S33).
 *
 * Overflow: ASI1 rejects over-length requests (docs) but its exact wording
 * was never measured — the cap oracle is dead (G1: generic 400, no ceiling)
 * and the oversized-prompt probe was deliberately not run (it can be billed
 * if accepted). normalizeOverflowError therefore matches the generic
 * overflow family in a 400/413-flattened body and prefixes pi's
 * `context_length_exceeded` marker; a rate-limit veto runs FIRST so a 429 can
 * never be laundered into a compaction.
 */

import { API_KEYS_URL, PROVIDER_ID } from "./models.ts";

/** pi-ai's generic overflow marker (utils/overflow.js /context[_ ]length[_ ]exceeded/i). */
export const OVERFLOW_MARKER = "context_length_exceeded: ";

/** Never treat a throttle/quota as an overflow. Checked FIRST. */
const RATE_LIMIT_VETO_RE =
  /rate.?limit|too many requests|\b429\b|quota|\bRPM\b|\bTPM\b|\bRPD\b|\bTPD\b/i;

/**
 * Overflow-looking wording in a flattened ASI1 error. Deliberately broad
 * across the English overflow family (the gateway's own wording is
 * unmeasured) but narrow enough that the measured non-overflow 400s do NOT
 * match: the generic `invalid_request` sentence (G1/C10/C13) and the Go
 * unmarshal errors (C09/C11) contain none of these phrases — pinned by tests.
 */
const OVERFLOW_RE =
  /(?:exceeds|exceeded|exceeding)[^.]{0,120}(?:context|window|token|length|budget)|(?:context|window|prompt|input|request)[^.]{0,80}(?:too long|too many|exceeded|exceeds|over the limit)|too many tokens|token limit exceeded|length exceeded/i;

/** ASI1's 401: code invalid_api_key, message "failed to authenticate user" (S07/S08). */
const AUTH_RE = /invalid_api_key|failed to authenticate user/i;

const API_KEY_ENV_VARS_TEXT = "ASI1_API_KEY / ASI_ONE_API_KEY";

/**
 * The 429 quota body (T1): code rate_limit_exceeded WITH a data block naming
 * axis "total_tokens" + resets_at. Distinguished from a transient throttle
 * by the data block, not by message text (documented as changeable, S29): a
 * plain 429 without resets_at stays retryable, which is correct for a
 * short-window throttle.
 */
const QUOTA_RE = /"axis"\s*:\s*"total_tokens"|"resets_at"\s*:/i;

/** 404 model_not_found (C15/D12/B_missing). */
const MODEL_NOT_FOUND_RE = /model_not_found|model not found|does not exist/i;

/** 402 / credit exhaustion. Docs describe a non-standard top-level body; not live-measured. */
const BILLING_RE = /\b402\b|credit_limit|insufficient.{0,20}(credit|balance)|out of (credits|balance)/i;

/**
 * Map overflow-looking ASI1 phrasing onto pi's `context_length_exceeded` marker
 * so auto-compaction runs. Returns the rewritten text, or null when the error
 * is not a genuine overflow (or already rewritten — idempotent).
 */
export function normalizeOverflowError(errorMessage: string): string | null {
  if (!errorMessage) return null;
  if (errorMessage.startsWith(OVERFLOW_MARKER)) return null;
  if (RATE_LIMIT_VETO_RE.test(errorMessage)) return null;
  if (!OVERFLOW_RE.test(errorMessage)) return null;
  return `${OVERFLOW_MARKER}${errorMessage}`;
}

/**
 * The load-bearing rewrite (S29): a per-key daily total_tokens quota 429 is
 * retryable for pi as composed ("rate limit exceeded" matches the retryable
 * catalog; "quota exceeded" with a space does not appear). Prefix the sentence
 * with the deny-list phrase so pi stops retrying until resets_at, and name
 * the axis/model/reset that the measured body carries. The original composed
 * text is kept verbatim at the end.
 */
export function clarifyQuotaError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (!QUOTA_RE.test(trimmed)) return undefined;
  if (trimmed.includes("quota exceeded")) return undefined; // idempotent
  const resetsAt = /"resets_at"\s*:\s*"([^"]+)"/.exec(trimmed)?.[1];
  const model = /"model"\s*:\s*"([^"]+)"/.exec(trimmed)?.[1];
  const axis = /"axis"\s*:\s*"([^"]+)"/.exec(trimmed)?.[1];
  return (
    `${PROVIDER_ID}: quota exceeded — this key's ${axis ?? "token"} budget for ` +
    `${model ?? "the model"} is exhausted (HTTP 429 rate_limit_exceeded` +
    `${resetsAt ? `, resets at ${resetsAt} UTC` : ""}). This is a per-key daily limit, not a ` +
    "transient throttle, so retrying will not help until the reset; use another key " +
    `(${API_KEY_ENV_VARS_TEXT}) or wait. Original message: ${trimmed}`
  );
}

/**
 * Readable auth failure. pi already classifies the composed 401 as
 * non-retryable (measured), so this is readability only: it names the cause,
 * the console, the /login command and the env var, and keeps the original.
 */
export function clarifyAuthError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (!AUTH_RE.test(trimmed)) return undefined;
  if (trimmed.startsWith(`${PROVIDER_ID}: authentication failed`)) return undefined;
  // Wording note (S33): the added sentence must contain no token from pi's
  // retryable catalog — no status codes, no "rate limit" — or the rewrite
  // would make a permanent auth failure retryable.
  return (
    `${PROVIDER_ID}: authentication failed (HTTP 401 invalid_api_key) — the API key is missing, ` +
    `invalid or revoked. (An exhausted daily token quota is a different error, handled separately; ` +
    `this one is a credential problem.) Create or verify the key at ${API_KEYS_URL}, then run ` +
    `\`/login ${PROVIDER_ID}\` or update ASI1_API_KEY. Original message: ${trimmed}`
  );
}

/** Readable 404: the id is not in the gateway's catalog (measured C15/D12). */
export function clarifyModelNotFoundError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (!MODEL_NOT_FOUND_RE.test(trimmed)) return undefined;
  if (trimmed.startsWith(`${PROVIDER_ID}: unknown model`)) return undefined;
  return (
    `${PROVIDER_ID}: unknown model id (HTTP 404 model_not_found) — the gateway lists only ` +
    `asi1, asi1-ultra and asi1-mini (GET /v1/models, 2026-11-26). Pick one of those. ` +
    `Original message: ${trimmed}`
  );
}

/**
 * Billing exhaustion (402). DOCUMENTED but NOT live-measured: the docs give
 * 402 a non-standard top-level body {message, code:int, data:{reason}}, which
 * the SDK likely drops to "402 status code (no body)". 402 is already
 * non-retryable in pi's catalog, so this is readability only.
 */
export function clarifyBillingError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (!BILLING_RE.test(trimmed)) return undefined;
  if (trimmed.startsWith(`${PROVIDER_ID}: billing`)) return undefined;
  return (
    `${PROVIDER_ID}: billing/credit limit reached (HTTP 402) — the key itself was accepted, so ` +
    `rotating it will not help. Top up or check the plan at ${API_KEYS_URL}. ` +
    `Original message: ${trimmed}`
  );
}

/**
 * The ordered rewrite chain used by the message_end hook. Overflow runs FIRST
 * so it always wins compaction; quota before auth (the more specific claim);
 * every rewrite prefixes and keeps the original text.
 */
export function rewriteErrorMessage(errorMessage: string): string | undefined {
  const overflow = normalizeOverflowError(errorMessage);
  if (overflow) return overflow;
  const quota = clarifyQuotaError(errorMessage);
  if (quota) return quota;
  const auth = clarifyAuthError(errorMessage);
  if (auth) return auth;
  const notFound = clarifyModelNotFoundError(errorMessage);
  if (notFound) return notFound;
  const billing = clarifyBillingError(errorMessage);
  if (billing) return billing;
  return undefined;
}

/** True when an assistant message is one of this provider's rewritable errors. */
export function shouldClarify(message: {
  role: string;
  stopReason?: string;
  provider?: string;
  errorMessage?: string;
}): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason === "error" &&
    message.provider === PROVIDER_ID &&
    typeof message.errorMessage === "string" &&
    (AUTH_RE.test(message.errorMessage) ||
      QUOTA_RE.test(message.errorMessage) ||
      MODEL_NOT_FOUND_RE.test(message.errorMessage) ||
      BILLING_RE.test(message.errorMessage) ||
      OVERFLOW_RE.test(message.errorMessage))
  );
}
