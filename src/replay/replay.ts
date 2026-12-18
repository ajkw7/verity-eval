import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { gradeTrace, parseGraderSpec } from "../grade/index.js";
import {
  type CaseResult,
  type Cassette,
  DEFAULT_MODEL,
  DEFAULT_TRIALS,
  defaultTokenUsage,
  estimateCostUsd,
  type EvalCase,
  type EvalSuite,
  type GraderOutcome,
  type JsonObject,
  type JsonValue,
  pricingForModel,
  type RunReport,
  type Span,
  type TokenUsage,
  type Trace,
  canonicalHash,
} from "../trace/index.js";

export type ReplayMode = "record" | "replay" | "hybrid";

export function parseReplayMode(mode: string): ReplayMode {
  switch (mode.toLowerCase()) {
    case "replay":
      return "replay";
    case "hybrid":
      return "hybrid";
    default:
      return "record";
  }
}

export type ReplayErrorCode = "CACHE_MISS" | "HTTP" | "JSON" | "UPSTREAM_STATUS";

export class ReplayError extends Error {
  public readonly code: ReplayErrorCode;
  public readonly namespace?: string;
  public readonly key?: string;
  public readonly cursor?: number;
  public readonly status?: number;
  public readonly body?: string;

  constructor(
    code: ReplayErrorCode,
    message: string,
    meta?: {
      namespace?: string;
      key?: string;
      cursor?: number;
      status?: number;
      body?: string;
      cause?: unknown;
    },
  ) {
    super(message, meta?.cause !== undefined ? { cause: meta.cause } : undefined);
    this.name = "ReplayError";
    this.code = code;
    this.namespace = meta?.namespace;
    this.key = meta?.key;
    this.cursor = meta?.cursor;
    this.status = meta?.status;
    this.body = meta?.body;
  }
}

export type ToolHandler = (args: JsonValue) => JsonValue;

function asObject(value: JsonValue): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

const calculatorTool: ToolHandler = (args) => {
  const obj = asObject(args);
  const op = typeof obj?.op === "string" ? obj.op : "add";
  const a = typeof obj?.a === "number" ? obj.a : 0.0;
  const b = typeof obj?.b === "number" ? obj.b : 0.0;
  let result: number | null;
  switch (op) {
    case "add":
      result = a + b;
      break;
    case "sub":
      result = a - b;
      break;
    case "mul":
      result = a * b;
      break;
    case "div":
      result = b !== 0.0 ? a / b : null;
      break;
    default:
      result = null;
      break;
  }
  return { result };
};

const kvLookupTool: ToolHandler = (args) => {
  const obj = asObject(args);
  const key = typeof obj?.key === "string" ? obj.key : "";
  let value: string;
  switch (key) {
    case "service.owner":
      value = "systems-team";
      break;
    case "service.region":
      value = "us-east-1";
      break;
    case "slo.ttft_ms":
      value = "50";
      break;
    default:
      value = "not_found";
      break;
  }
  return { key, value };
};

const weatherTool: ToolHandler = (args) => {
  const obj = asObject(args);
  const city = typeof obj?.city === "string" ? obj.city : "unknown";
  return { city, temp_c: 21, condition: "clear" };
};

/**
 * Registry of deterministic demo/agent tools for testing agent record/replay workflows.
 */
export class ToolRegistry {
  private readonly handlers = new Map<string, ToolHandler>();

  constructor() {
    this.register("calculator", calculatorTool);
    this.register("kv_lookup", kvLookupTool);
    this.register("weather_stub", weatherTool);
  }

  register(name: string, handler: ToolHandler): void {
    this.handlers.set(name, handler);
  }

  invoke(name: string, args: JsonValue): JsonValue {
    const handler = this.handlers.get(name);
    if (handler) {
      return handler(args);
    }
    return { error: `unknown tool: ${name}`, args };
  }
}

export function extractChatContent(parsed: JsonValue): string {
  const obj = asObject(parsed);
  const choices = obj?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return "";
  }
  const first = asObject(choices[0]!);
  const message = first?.message ? asObject(first.message) : null;
  return typeof message?.content === "string" ? message.content : "";
}

export function extractTokenUsage(parsed: JsonValue): TokenUsage {
  const obj = asObject(parsed);
  const usage = obj?.usage ? asObject(obj.usage) : null;
  const promptTokens =
    typeof usage?.prompt_tokens === "number" ? Math.max(0, Math.trunc(usage.prompt_tokens)) : 0;
  const completionTokens =
    typeof usage?.completion_tokens === "number"
      ? Math.max(0, Math.trunc(usage.completion_tokens))
      : 0;
  const cachedPromptTokens =
    typeof usage?.prompt_tokens_cached === "number"
      ? Math.max(0, Math.trunc(usage.prompt_tokens_cached))
      : 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cached_prompt_tokens: cachedPromptTokens,
  };
}

function makeSimpleId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll("-", "")}`;
}

/**
 * Deterministic record/replay executor wrapping a `ToolRegistry` and `Cassette`.
 */
export class ReplayExecutor {
  public readonly mode: ReplayMode;
  public readonly cassette: Cassette;
  public readonly registry: ToolRegistry;
  private readonly cursors = new Map<string, number>();

  constructor(mode: ReplayMode, cassette: Cassette, registry: ToolRegistry) {
    this.mode = mode;
    this.cassette = cassette;
    this.registry = registry;
  }

  invokeTool(
    toolName: string,
    args: JsonValue,
  ): { output: JsonValue; replayed: boolean; latencyMs: number } {
    const reqPayload: JsonValue = { tool: toolName, arguments: args };
    const key = canonicalHash("tool", reqPayload);
    const cursor = this.cursors.get(key) ?? 0;

    if (this.mode === "record") {
      const t0 = performance.now();
      const output = this.registry.invoke(toolName, args);
      const latencyMs = performance.now() - t0;
      this.cassette.push({
        key,
        namespace: "tool",
        request: reqPayload,
        response: output,
        latency_ms: latencyMs,
        usage: null,
      });
      this.cursors.set(key, cursor + 1);
      return { output, replayed: false, latencyMs };
    }

    const entry = this.cassette.get(key, cursor);
    if (!entry) {
      throw new ReplayError(
        "CACHE_MISS",
        `cassette cache miss for namespace='tool' key='${key}' cursor=${cursor}`,
        { namespace: "tool", key, cursor },
      );
    }
    this.cursors.set(key, cursor + 1);
    return { output: entry.response, replayed: true, latencyMs: entry.latency_ms };
  }

  async callLlm(
    upstreamUrl: string,
    model: string,
    messages: JsonValue,
    evalCase: EvalCase,
  ): Promise<{ content: string; usage: TokenUsage; replayed: boolean; latencyMs: number }> {
    const reqBody: JsonObject = {
      model,
      messages,
      max_tokens: evalCase.max_tokens ?? 64,
      temperature: evalCase.temperature ?? 0.0,
      stream: false,
    };
    if (evalCase.response_format !== undefined && evalCase.response_format !== null) {
      reqBody.response_format = evalCase.response_format;
    }

    const key = canonicalHash("llm", reqBody);
    const cursor = this.cursors.get(key) ?? 0;

    if (this.mode === "replay") {
      const entry = this.cassette.get(key, cursor);
      if (!entry) {
        throw new ReplayError(
          "CACHE_MISS",
          `cassette cache miss for namespace='llm' key='${key}' cursor=${cursor}`,
          { namespace: "llm", key, cursor },
        );
      }
      const content = extractChatContent(entry.response);
      const usage = entry.usage ? { ...entry.usage } : defaultTokenUsage();
      this.cursors.set(key, cursor + 1);
      return { content, usage, replayed: true, latencyMs: entry.latency_ms };
    }

    const url = `${upstreamUrl.replace(/\/+$/, "")}/v1/chat/completions`;
    const t0 = performance.now();
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reqBody),
      });
    } catch (err) {
      throw new ReplayError(
        "HTTP",
        `HTTP error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    let rawText: string;
    try {
      rawText = await resp.text();
    } catch (err) {
      throw new ReplayError(
        "HTTP",
        `HTTP error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    const latencyMs = performance.now() - t0;

    if (!resp.ok) {
      throw new ReplayError(
        "UPSTREAM_STATUS",
        `upstream returned status ${resp.status}: ${rawText}`,
        { status: resp.status, body: rawText },
      );
    }

    let parsed: JsonValue;
    try {
      parsed = JSON.parse(rawText) as JsonValue;
    } catch (err) {
      throw new ReplayError(
        "JSON",
        `JSON error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    const content = extractChatContent(parsed);
    const usage = extractTokenUsage(parsed);

    if (this.mode === "record") {
      this.cassette.push({
        key,
        namespace: "llm",
        request: reqBody,
        response: parsed,
        latency_ms: latencyMs,
        usage: { ...usage },
      });
    }

    this.cursors.set(key, cursor + 1);
    return { content, usage, replayed: false, latencyMs };
  }
}

/**
 * Run an entire evaluation suite under the specified replay mode and return a structured `RunReport`.
 */
export async function runEvalSuite(
  suite: EvalSuite,
  mode: ReplayMode,
  upstreamUrl: string,
  runId: string,
  cassette: Cassette,
  registry: ToolRegistry = new ToolRegistry(),
): Promise<RunReport> {
  const model = suite.model ?? DEFAULT_MODEL;
  const pricing = pricingForModel(model);
  const exec = new ReplayExecutor(mode, cassette, registry);
  const results: CaseResult[] = [];
  const trials = Math.max(1, suite.trials ?? DEFAULT_TRIALS);

  for (const evalCase of suite.cases) {
    for (let trialIndex = 0; trialIndex < trials; trialIndex += 1) {
      const spans: Span[] = [];
      let totalLatencyMs = 0.0;
      let totalCostUsd = 0.0;
      const totalUsage = defaultTokenUsage();

      const messages: JsonValue[] = [];
      if (typeof evalCase.system_prompt === "string") {
        messages.push({ role: "system", content: evalCase.system_prompt });
      }
      messages.push({ role: "user", content: evalCase.prompt });

      for (const tc of evalCase.scripted_tool_calls ?? []) {
        const { output, replayed, latencyMs } = exec.invokeTool(tc.name, tc.arguments);
        totalLatencyMs += latencyMs;
        spans.push({
          span_id: makeSimpleId("sp"),
          latency_ms: latencyMs,
          started_at: new Date().toISOString(),
          kind: "tool_call",
          tool_name: tc.name,
          arguments: tc.arguments,
          output,
          replayed,
          error: null,
        });
        messages.push({
          role: "user",
          content: `tool ${tc.name} returned ${JSON.stringify(output)}`,
        });
      }

      const {
        content: finalOutput,
        usage,
        replayed,
        latencyMs,
      } = await exec.callLlm(upstreamUrl, model, messages, evalCase);
      const costUsd = estimateCostUsd(pricing, usage);
      totalLatencyMs += latencyMs;
      totalCostUsd += costUsd;
      totalUsage.prompt_tokens += usage.prompt_tokens;
      totalUsage.completion_tokens += usage.completion_tokens;
      totalUsage.cached_prompt_tokens += usage.cached_prompt_tokens;

      spans.push({
        span_id: makeSimpleId("sp"),
        latency_ms: latencyMs,
        started_at: new Date().toISOString(),
        kind: "llm_call",
        model,
        messages,
        response_text: finalOutput,
        tool_calls: [],
        usage,
        ttft_ms: null,
        cost_usd: costUsd,
        replayed,
      });

      const trace: Trace = {
        trace_id: makeSimpleId("tr"),
        case_id: evalCase.id,
        trial_index: trialIndex,
        final_output: finalOutput,
        total_latency_ms: totalLatencyMs,
        total_cost_usd: totalCostUsd,
        usage: totalUsage,
        spans,
        created_at: new Date().toISOString(),
      };

      const graderOutcomes: GraderOutcome[] = [];
      for (const gval of evalCase.graders ?? []) {
        const spec = parseGraderSpec(gval);
        if (spec) {
          graderOutcomes.push(gradeTrace(spec, trace));
        }
      }
      const passed = graderOutcomes.every((g) => g.passed);
      const score =
        graderOutcomes.length === 0
          ? 1.0
          : graderOutcomes.reduce((acc, g) => acc + g.score, 0.0) / graderOutcomes.length;

      results.push({
        case_id: evalCase.id,
        trial_index: trialIndex,
        passed,
        score,
        grader_outcomes: graderOutcomes,
        trace,
      });
    }
  }

  return {
    run_id: runId,
    suite_name: suite.name,
    model,
    mode,
    created_at: new Date().toISOString(),
    results,
  };
}
