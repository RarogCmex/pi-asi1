# pi-asi1 — ASI:One (Fetch.ai) provider for pi

Registers `asi1` as a first-class provider in the pi coding agent
(pi 1.6.1 / pi-ai 1.6.1, verified by `npm run typecheck` + `npm test`):

- **Catalog:** `asi1`, `asi1-ultra`, `asi1-mini` — the exact ids `GET /v1/models`
  returns for every key (measured 2026-11-26, all 7 probe keys, byte-identical
  listing, sha256/12 `2c8de209dcb5`). Plus an additive, unknowns-only live
  overlay, so a future `asi1-*` id appears without a plugin release.
- **Auth:** `/login asi1` (zero-inference validation against `GET /v1/models`:
  200 = valid, 401 `invalid_api_key` = rejected, measured 2026-11-26), env
  fallback `ASI1_API_KEY` (alias `ASI_ONE_API_KEY`), base-URL override
  `ASI1_BASE_URL`.
- **Surface:** OpenAI Chat Completions (`/v1/chat/completions`) only — see
  § Surfaces for the measured deviation from the house "Responses first"
  priority.
- **Thinking:** top-level `reasoning_effort` (`minimal|low|medium|high|xhigh`),
  mapped per model; `asi1`/`asi1-ultra` are always-on reasoners (`off` hidden),
  `asi1-mini` is off by default and any effort turns it on (measured T2/T3).
- **Errors:** the per-key daily-quota 429 is rewritten to be non-retryable
  (pi otherwise retries it until midnight UTC — measured, pitfalls S29);
  overflow gets pi's `context_length_exceeded` compaction marker; 401/404/402
  get readable sentences that keep the original body.

## Models

Prices are USD per 1M tokens from the docs price table
(docs.asi1.ai/documentation/models, 2026-10-25); ASI:One bills in USD, so no
FX conversion. `contextWindow` is the docs **working window** (the advertised
combined input+output window is 262,144 / 409,600 / 1,048,576); the cap oracle
is dead on this gateway (probe G1, 2026-11-26: `max_tokens: 99999999` → generic
400 with no ceiling named), so the enforced window is not measurable for free
and the oversized-prompt probe was deliberately not run. `maxTokens` 32,768 is
the documented reasoning-retry headroom, published as a conservative clamp/UI
ceiling — on pi 1.6.1 the adapter sends `max_tokens` only when the caller sets
one, and measured live it is **not** a hard cap while reasoning is active
(T2: 8 requested → 136 emitted).

<!-- MODEL-TABLE:START -->
| id | contextWindow (docs working window) | maxTokens | input / cached / output $ per 1M | input | thinking |
|---|---|---|---|---|---|
| `asi1` | 300,000 | 32,768 | $0.5 / $0.05 / $1.9 | text, image | always on; `off` hidden (`reasoning_effort` depth) |
| `asi1-ultra` | 800,000 | 32,768 | $1.26 / $0.126 / $3.96 | text, image | always on; `off` hidden (`reasoning_effort` depth) |
| `asi1-mini` | 160,000 | 32,768 | $0.18 / $0.018 / $0.45 | text, image | off by default; any effort turns it on |
<!-- MODEL-TABLE:END -->

Regenerate this table with `node scripts/gen-readme.mjs` (the `--check` mode
runs in `npm run check`). Reasoning tokens bill at the output rate and are
inside `completion_tokens` (measured T3: completion 131 = reasoning 127 + 4).
Cached input is the documented 10% of input; prefix caching is implicit
(measured: `cached_tokens` stayed 0 on short prefixes — engagement unverified).
The API reports **tokens only** (no `cost` field, token-only `/v1/usage`), so
all spend figures are derived from this table, never provider-reported.
`promptCache` is deliberately undefined: no TTL is documented, and declaring it
would make pi send billed cache-warming requests.

## Surfaces — three states (dated, sourced)

| Surface | State | Date / source |
|---|---|---|
| `POST /v1/chat/completions` | **registered** — streaming + usage verified live (F2), strict validator mapped (C-series), thinking controls measured (T2/T3/U1) | 2026-11-26, research/providers/asi1 |
| `POST /v1/responses` (+ GET/DELETE `/v1/responses/{id}`, `/cancel`, `/input_items`) | **exists but deliberately not added** — routes exist (S01–S04 "invalid response id", not a route miss) and it streams (F4), but: pi-ai's responses adapter always sends `reasoning.summary` next to `effort` and `prompt_cache_key` from the session id, neither was probed on `/v1/responses` and the validator 400s unknown top-level fields (C01/D01/D07 measured); `POST /v1/responses` is non-idempotent and pi never emits `previous_response_id`, so the statefulness buys nothing; measured route defects: top-level `reasoning_effort` and `max_completion_tokens` are 400 `unknown_parameter` (D01/D07). Deviation from the house "Responses first" priority, recorded per surfaces-and-routing.md | 2026-11-26, research/providers/asi1 |
| `/v1/messages`, `/v1/completions`, `/v1/key` | **checked and absent** — plain-text `404 page not found` (E01–E03) | 2026-11-26 |
| hosted `web_search` tool, `planner_mode`, `interaction_response` cards | **deliberately not investigated** — agent-platform features of the ASI:One console, not wire protocols a coding agent uses | docs 2026-10-25 |
| image input (≤10 images, ≤20 MB, base64 or https) | **exists per docs, not live-probed** (would need a billed generation) — advertised as `input: ["text","image"]` with this caveat | OpenAPI 3.1 + Errors page, 2026-10-25 |
| tool calling on chat | **not live-probed** in research; `live/check.ts` E2 proves the wire shape (tools without `strict`, parts-array turn) is accepted by the strict validator | 2026-11-26 |

## Request shape (compat flags, all pinned in models.ts `CHAT_COMPAT`)

`api.asi1.ai` matches none of pi-ai 1.6.1's `detectCompat` host heuristics, so
the vanilla defaults would apply; the pinned flags and their measured grounds:

- `maxTokensField: "max_tokens"` — documented chat field; `max_tokens` is
  range-validated on chat (G1: −1 → 400), `max_completion_tokens` is
  accepted-but-undocumented (C04) — accepted ≠ honored.
- `thinkingFormat: "openai"` + `supportsReasoningEffort: true` — top-level
  `reasoning_effort` is ASI1's chat depth control (U1: `high` → 28 reasoning
  tokens). Never `thinking_budget` (tier selector, superseded by effort) and
  never `enable_thinking` from pi (mini's toggle is reachable via effort, T2).
- `supportsStore: false`, `supportsLongCacheRetention: false`,
  `promptCacheKeyMode: "disabled"` — `store`/`prompt_cache_retention` are
  responses-side; chat accepts `store:false`/`prompt_cache_key` (C03/C05) but
  they are not chat parameters and their effect was never read back.
- `supportsUsageInStreaming: true`, `supportsFinishReason: true` — measured on
  chat (F2: final chunk carries usage, then `[DONE]`).
- `supportsDeveloperRole: false` — system role (auto-detect already false off
  api.openai.com; pinned so a proxy baseUrl cannot flip it).

There is deliberately **no `before_provider_request` hook**: every payload shape
pi 1.6.1 emits was captured offline (`test/wire-format.test.ts`) and the default
extra fields were all accepted live (C02–C05) — the validator only rejects
*unknown* top-level fields (C01). `test/entry.test.ts` asserts the hook's
absence, so adding one later is a deliberate act.

## Error paths

Composed strings were produced by driving pi-ai 1.6.1's real adapter against
the **recorded** gateway bodies (fixtures in `test/fixtures/`, byte-identical
to `research/providers/asi1/raw/body/`); pi keeps the whole envelope as
`⟨status⟩: {…body…}`, and its own classifiers already handle 400/401/404
correctly (asserted both directions in `test/errors.test.ts`).

| Gateway behaviour (measured) | pi classifies raw | Plugin rewrite |
|---|---|---|
| 429 `rate_limit_exceeded` with `data:{axis:"total_tokens", window:"day", model, limit, current, resets_at}` + `Retry-After` — a **per-key, per-model daily token quota** (T1/T4/T5; KEY1's `asi1` budget was exhausted while KEY2 served instantly) | **retryable** (pi's deny-list says "quota exceeded", the gateway says `rate_limit_exceeded` — S29) | `clarifyQuotaError` prefixes "quota exceeded" + resets_at → non-retryable (asserted) |
| 401 `invalid_api_key` "failed to authenticate user" (S07/S08) | non-retryable | readable sentence naming console + `/login asi1` + `ASI1_API_KEY`, original kept |
| 400 `unknown_parameter` (C01) / generic `invalid_request` (G1/C10/C13) / Go unmarshal errors (C09/C11) | non-retryable | none needed (asserted) |
| 404 `model_not_found` (C15/D12/B_missing) | non-retryable | readable "unknown model id — the gateway lists only asi1, asi1-ultra, asi1-mini" |
| over-length prompt | **unknown wording** — cap oracle dead (G1), oversized probe deliberately not run | `normalizeOverflowError` prefixes `context_length_exceeded:` for overflow-family wording, rate-limit veto first; silent-overflow guard armed via the working-window `contextWindow` |
| 402 (documented non-standard top-level body; **not live-measured**) | non-retryable (402 ∉ retryable statuses) | readability-only billing sentence |

## Keys and quotas

Seven keys were probed (2026-11-26): all list the same 3 ids, but each has its
own usage scope (`GET /v1/usage` differs per key; `?model=` is ignored) and its
own **per-model daily `total_tokens` quota** (KEY1 exhausted `asi1` at
100,081,015 / 100,000,000 tokens, resets 2026-11-27T00:00:00Z, `Retry-After`
present; no `x-ratelimit-*` headers anywhere). Rotation across keys is therefore
meaningful. The canonical plugin ships single-key auth (`ASI1_API_KEY`); a
multi-key pool with rotation at the transport seam is a deliberate later
increment, not part of this set.

## Install / use

```bash
node scripts/link-pi.mjs        # once: symlink the installed pi's packages (gitignored)
npm run check                   # typecheck + README-table drift check + offline suite (89 tests)
pi install git:github.com/RarogCmex/pi-asi1@main     # or: pi -e ./index.ts
pi --list-models                # asi1/asi1-mini, asi1-ultra after auth
ASI1_API_KEY=... pi -p "hi"     # or /login asi1 in the TUI
npm run live                    # explicit live harness (see below)
```

`secret.env` (live keys) is gitignored from commit #1 and never committed.

## Verification log

- 2026-11-26 — research probes: 76 ledgered calls (37×200, 23×400, 6×401,
  7×404, 3×429), derived spend $0.00109511 — `research/providers/asi1/raw/`.
- 2026-11-27 — build: `npm run typecheck` exit 0 against pi-ai 1.6.1;
  `npm test` **89/89 pass** (wire-format via pi's real adapter, catalog
  invariants vs the recorded listing, no-network guard, fake-pi entry wiring,
  error chain vs pi's real classifiers with recorded bodies).
- 2026-11-27 — `npm run live` (build-phase envelope): **8/8 PASS** — free
  checks A (listing = catalog ids), A2 (no/fake key → 401), B (`/v1/usage`),
  C (unknown field → 400 `unknown_parameter`), D (impossible id → 404), G
  (401 through the real adapter → readable, non-retryable rewrite), plus two
  bounded generations on asi1-mini with max_tokens ≤ 8: E (parts-array turn,
  thinking off → 200, usage input 284 / output 2 / reasoning 0, wire keys
  `model,messages,stream,stream_options,max_tokens` — the strict validator
  accepted pi's body, $0.00005202 derived) and F (reasoning high → 200,
  reasoning_tokens 136, $0.00011196 derived). Bounded spend of the run:
  **$0.00016398 across 2 accepted calls**; per-call ledger appended to
  `research/providers/asi1/raw/build-ledger.json` (keys as sha256/12).
- 2026-11-27 — real-pi pass (free half + one bounded smoke, isolated HOME):
  `pi -e index.ts --list-models` shows `asi1` 300K/32.8K, `asi1-mini` 160K,
  `asi1-ultra` 800K (thinking yes, images yes); `pi -p` with a dead key prints
  the **rewritten** readable 401 on stdout (print-mode path intact — no
  turn_end entry in print mode); `pi -p --thinking off --model asi1/asi1-mini`
  with KEY1 answered `OK` (ledgered as check H, usage not captured in print
  mode, none invented).

## What is NOT verified (do not read as verified)

- Enforced context/output ceilings for all three models (cap oracle dead, G1;
  oversized-prompt probe deliberately not run — it can be billed if accepted).
- `asi1-ultra` has never generated live (docs-only row).
- Image consumption (acceptance would need a billed modality probe), tool-call
  round-trip quality, prompt-cache engagement beyond "0 on short prefixes",
  the 402 body shape, stored-response TTL (~3 days, aggregator claim only).
- Whether accepted-but-undocumented fields (`store`, `prompt_cache_key`,
  `max_completion_tokens` on chat) are honored or silent no-ops.

Re-verify any of these with `npm run live` when a funded key is available; the
harness is written to stay inside the free/bounded classes.
