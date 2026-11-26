/**
 * Wire-format tests — the highest-value layer. These drive pi-ai's REAL
 * `openai-completions` adapter (the same `openAICompletionsApi()` index.ts
 * registers) with a stub fetch and `onPayload` capture, and assert the exact
 * outgoing bytes across the whole catalog × every thinking level.
 *
 * ASI1's validator 400s UNKNOWN top-level fields (measured C01/D01/D07,
 * 2026-11-26), so the assertions that matter are the ABSENCES plus the exact
 * field names: max_tokens (not max_completion_tokens), no store /
 * prompt_cache_key / prompt_cache_retention, top-level reasoning_effort only,
 * system role, tools without strict.
 *
 * Nothing touches the network: the stub fetch records the URL and throws.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { describe, afterEach } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type {
  AssistantMessage,
  Context,
  Model,
  ThinkingLevel,
  Tool,
  ToolResultMessage,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels, normalizeContext } from "@earendil-works/pi-ai";
// pi 1.5.0+: pi-ai no longer re-exports TypeBox; the builder comes from the
// host's bundled `typebox` (linked by scripts/link-pi.mjs).
import { Type } from "typebox";
import { CATALOG_BY_ID } from "../catalog.ts";
import { DEFAULT_BASE_URL, entryToModel } from "../models.ts";

const here = dirname(fileURLToPath(import.meta.url));

const api = openAICompletionsApi();

const weatherTool: Tool = {
  name: "get_weather",
  description: "Look up the weather for a city.",
  parameters: Type.Object({ city: Type.String({ description: "City name" }) }),
};

function model(id: string): Model<"openai-completions"> {
  const entry = CATALOG_BY_ID.get(id);
  assert.ok(entry, `${id} missing from catalog`);
  return entryToModel(entry, DEFAULT_BASE_URL) as Model<"openai-completions">;
}

function context(overrides: Partial<Context> = {}): TranscriptContext {
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    messages: [{ role: "user", content: "Say hi.", timestamp: Date.now() }],
    ...overrides,
  });
}

let requestedUrl: string | undefined;

afterEach(() => {
  requestedUrl = undefined;
});

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function toolTranscript(toolResultText: string, tools: Tool[]): TranscriptContext {
  const assistant: AssistantMessage = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "call_1", name: "get_weather", arguments: { city: "Paris" } },
    ],
    api: "openai-completions",
    provider: "asi1",
    model: "asi1",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  const toolResult: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "get_weather",
    content: [{ type: "text", text: toolResultText }],
    isError: false,
    timestamp: Date.now(),
  };
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    tools,
    messages: [
      { role: "user", content: "Weather in Paris?", timestamp: Date.now() },
      assistant,
      toolResult,
      { role: "user", content: "Continue.", timestamp: Date.now() },
    ],
  });
}

/**
 * Run a stream to its (expected) failure and return the body pi would have
 * sent. The body is JSON round-tripped on purpose: pi assigns several fields
 * the literal value `undefined`, so a `key in body` check would lie about the
 * wire bytes.
 */
async function capture(
  target: Model<"openai-completions">,
  options: {
    reasoning?: ThinkingLevel;
    maxTokens?: number;
    tools?: Tool[];
    userContent?: unknown;
    toolResultText?: string;
  } = {},
): Promise<Record<string, any>> {
  let payload: Record<string, any> | undefined;
  const blocked = new Error("network blocked by test");

  const transcript =
    options.toolResultText !== undefined
      ? toolTranscript(options.toolResultText, options.tools ?? [weatherTool])
      : options.userContent !== undefined
        ? normalizeContext({
            systemPrompt: "You are pi, a coding agent.",
            messages: [{ role: "user", content: options.userContent as any, timestamp: Date.now() }],
            tools: options.tools,
          })
        : context({ tools: options.tools });

  const stream = api.streamSimple(target, transcript, {
    apiKey: "k_test",
    reasoning: options.reasoning,
    maxTokens: options.maxTokens ?? 2048,
    onPayload: (body) => {
      payload = body as Record<string, any>;
    },
    fetch: ((url: any) => {
      requestedUrl = String(url);
      throw blocked;
    }) as unknown as typeof fetch,
  });

  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") break;
  }

  assert.ok(payload, "adapter never built a request payload");
  return JSON.parse(JSON.stringify(payload));
}

const GATEWAY_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

describe("request shape common to every ASI1 model", () => {
  test("posts to the /v1 chat completions endpoint", async () => {
    await capture(model("asi1"));
    assert.equal(requestedUrl, "https://api.asi1.ai/v1/chat/completions");
  });

  test("uses max_tokens, never max_completion_tokens (chat field per docs; D07 shows responses rejects the latter)", async () => {
    const body = await capture(model("asi1"), { maxTokens: 4096 });
    assert.equal(body.max_tokens, 4096);
    assert.equal("max_completion_tokens" in body, false);
  });

  test("never sends undocumented top-level fields — the strict validator 400s unknown ones (C01)", async () => {
    const body = await capture(model("asi1"), { tools: [weatherTool] });
    for (const field of ["store", "prompt_cache_key", "prompt_cache_retention", "priority", "background", "metadata", "reasoning", "thinking"]) {
      assert.equal(field in body, false, `${field} must not be sent`);
    }
  });

  test("streams with usage so token accounting works (measured F2: final chunk carries usage, then [DONE])", async () => {
    const body = await capture(model("asi1"));
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
  });

  test("uses the system role, not developer", async () => {
    const body = await capture(model("asi1"));
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages.some((m: any) => m.role === "developer"), false);
  });

  test("sends plain function tools without the strict flag", async () => {
    const body = await capture(model("asi1"), { tools: [weatherTool] });
    assert.equal(body.tools.length, 1);
    const fn = body.tools[0].function;
    assert.equal(fn.name, "get_weather");
    assert.deepEqual(fn.parameters.properties.city, { type: "string", description: "City name" });
    assert.equal("strict" in fn, false);
  });

  test("pi's agent-shape user turn (parts array) is sent as-is — acceptance verified in live/check.ts", async () => {
    const body = await capture(model("asi1"), {
      userContent: [{ type: "text", text: "Say hi." }],
    });
    const user = body.messages.find((m: any) => m.role === "user");
    assert.deepEqual(user.content, [{ type: "text", text: "Say hi." }]);
  });

  test("blank tool results are placeholdered by the host itself on pi 1.6.1; real output passes through", async () => {
    const blank = await capture(model("asi1"), { toolResultText: "\n" });
    assert.equal(blank.messages.find((m: any) => m.role === "tool").content, "(no tool output)");
    const real = await capture(model("asi1"), { toolResultText: "Paris: 12°C, rain\n" });
    assert.equal(real.messages.find((m: any) => m.role === "tool").content, "Paris: 12°C, rain\n");
  });
});

describe("thinking levels across the whole catalog (the silent-billing audit)", () => {
  const levels: (ThinkingLevel | undefined)[] = [undefined, "minimal", "low", "medium", "high", "xhigh", "max"];

  test("every level produces a gateway-legal top-level reasoning_effort; no pi-internal name leaks", async () => {
    for (const id of CATALOG_BY_ID.keys()) {
      const m = model(id);
      for (const level of levels) {
        const body = await capture(m, { reasoning: level });
        if (level === undefined) {
          assert.equal("reasoning_effort" in body, false, `${id}: off sends nothing`);
        } else {
          const effort = body.reasoning_effort;
          assert.ok(GATEWAY_EFFORTS.has(effort), `${id} @ ${level} sent ${JSON.stringify(effort)}`);
        }
      }
    }
  });

  test("the map is total: clampThinkingLevel never falls back to a raw pi level name", () => {
    for (const id of CATALOG_BY_ID.keys()) {
      const m = model(id);
      for (const level of ["minimal", "low", "medium", "high", "xhigh", "max", "off"] as const) {
        const clamped = clampThinkingLevel(m, level);
        const sent = m.thinkingLevelMap?.[clamped];
        // off may be omitted (undefined ⇒ the adapter sends nothing); every
        // other level must map to a gateway-legal string or an explicit null.
        if (clamped === "off") assert.ok(sent === undefined || sent === null, `${id}: off→${sent}`);
        else assert.ok(sent === null || (typeof sent === "string" && GATEWAY_EFFORTS.has(sent)), `${id}: ${level}→${clamped}→${sent}`);
      }
    }
  });

  test("asi1 / asi1-ultra hide `off` (always-on); asi1-mini keeps it", () => {
    for (const id of ["asi1", "asi1-ultra"]) {
      const levels = getSupportedThinkingLevels(model(id));
      assert.equal(levels.includes("off"), false, id);
      assert.equal(clampThinkingLevel(model(id), "off"), "minimal");
    }
    const miniLevels = getSupportedThinkingLevels(model("asi1-mini"));
    assert.equal(miniLevels.includes("off"), true);
    assert.equal(clampThinkingLevel(model("asi1-mini"), "off"), "off");
  });

  test("max maps down to xhigh (gateway enum tops at xhigh; docs: xhigh≡high)", async () => {
    for (const id of CATALOG_BY_ID.keys()) {
      const body = await capture(model(id), { reasoning: "max" });
      assert.equal(body.reasoning_effort, "xhigh");
    }
  });

  test("reasoning_effort is the ONLY thinking field (no thinking_budget, no enable_thinking)", async () => {
    for (const id of CATALOG_BY_ID.keys()) {
      for (const level of levels) {
        const body = await capture(model(id), { reasoning: level });
        assert.equal("thinking_budget" in body, false);
        assert.equal("enable_thinking" in body, false);
      }
    }
  });
});

describe("byte-stability of the thinking sweep", () => {
  test("apart from reasoning_effort, every level produces a byte-identical body", async () => {
    for (const id of CATALOG_BY_ID.keys()) {
      const bodies = [] as Record<string, any>[];
      for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as ThinkingLevel[]) {
        const body = await capture(model(id), { reasoning: level });
        const { reasoning_effort, ...rest } = body;
        bodies.push(rest);
      }
      for (let i = 1; i < bodies.length; i++) {
        assert.deepEqual(bodies[i], bodies[0], `${id}: level ${i} changed more than reasoning_effort`);
      }
    }
  });
});
