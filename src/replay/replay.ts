import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { gradeTrace, type GraderSpec, parseGraderSpec } from "../grade/index.js";
import {
  type CaseResult,
  canonicalJson,
  Cassette,
  DEFAULT_MAX_TURNS,
  DEFAULT_MODEL,
  DEFAULT_TRIALS,
  defaultTokenUsage,
  estimateCostUsd,
  type EvalCase,
  type EvalSuite,
  type GraderOutcome,
  type JsonObject,
  type JsonValue,
  type PriceTable,
  resolvePricing,
  type RunReport,
  type Span,
  type TokenUsage,
  type ToolCallInvocation,
  type Trace,
  canonicalHash,
} from "../trace/index.js";
import {
  asObject,
  assistantToolMessage,
  readToolCalls,
  toolRequest,
  ToolResults,
} from "./tools.js";
import { readText, requestUpstream, type UpstreamResponse } from "./upstream.js";

export type ReplayMode = "record" | "replay" | "hybrid";

export function parseReplayMode(mode: string): ReplayMode {
  switch (mode.toLowerCase()) {
    case "replay":
      return "replay";
    case "hybrid":
      return "hybrid";
    case "record":
      return "record";
    default:
      throw new Error(`unknown mode: ${mode} (expected record, replay or hybrid)`);
  }
}

export type ReplayErrorCode = "CACHE_MISS" | "HTTP" | "JSON" | "UPSTREAM_STATUS" | "RECORDED_ERROR";

export class ReplayError extends Error {
  public readonly code: ReplayErrorCode;
  public readonly namespace?: string;
  public readonly key?: string;
  public readonly cursor?: number;
  public readonly status?: number;
  public readonly body?: string;
  /** Wait the upstream asked for with a `Retry-After` header. */
  public readonly retryAfterMs?: number;

  constructor(
    code: ReplayErrorCode,
    message: string,
    meta?: {
      namespace?: string;
      key?: string;
      cursor?: number;
      status?: number;
      body?: string;
      retryAfterMs?: number;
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
    this.retryAfterMs = meta?.retryAfterMs;
  }
}

export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

export interface RunOptions {
  /** Sent as a bearer token to the upstream. Never written to cassettes or runs. */
  apiKey?: string;
  /** Time limit for one upstream attempt in milliseconds. */
  timeoutMs?: number;
  /** Extra attempts after a network error, timeout, HTTP 429 or HTTP 5xx. */
  retries?: number;
  /** Delay before the first retry; it doubles for each further one. */
  retryDelayMs?: number;
  /** Longest wait accepted from a `Retry-After` header. Default: 60000. */
  maxRetryAfterMs?: number;
  /** Trials run at the same time. Results and recordings keep suite order. Default: 1. */
  concurrency?: number;
  /** Custom model prices, which take precedence over the built-in ones. */
  prices?: PriceTable;
  /** Recorded results for the tools the model calls in a tool loop. Not used in replay mode. */
  toolResults?: ToolResults;
  /**
   * Let a tool loop run the handler in the `ToolRegistry` when a call has no recorded result.
   * Off by default, so that a model cannot start code by itself.
   */
  executeTools?: boolean;
  /** Called after every finished trial, for example to save the cassette. */
  onTrialDone?: () => void;
}

/** Shorter API keys are placeholders such as `none`, which also occur in normal text. */
export const MIN_SECRET_LENGTH = 8;

/**
 * Replace every occurrence of `secret` in the strings of a JSON-like value.
 * Values shorter than `MIN_SECRET_LENGTH` are not treated as secrets.
 */
export function redactSecret<T>(value: T, secret: string | undefined): T {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    return value;
  }
  const escaped = JSON.stringify(secret).slice(1, -1);
  return JSON.parse(JSON.stringify(value).replaceAll(escaped, "[redacted]")) as T;
}

function isRetryable(err: ReplayError): boolean {
  return (
    err.code === "HTTP" ||
    (err.code === "UPSTREAM_STATUS" && (err.status === 429 || (err.status ?? 0) >= 500))
  );
}

/** Read a `Retry-After` value, in seconds or as an HTTP date, as a delay in milliseconds. */
export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | undefined {
  const raw = value?.trim() ?? "";
  if (/^\d+$/.test(raw)) {
    return Number(raw) * 1000;
  }
  // Date.parse accepts far more than HTTP dates ("-5" is a year), so check the shape first.
  if (!/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,? /i.test(raw)) {
    return undefined;
  }
  const at = Date.parse(/ GMT$/i.test(raw) ? raw : `${raw} GMT`);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

export type ToolHandler = (args: JsonValue) => JsonValue;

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

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  invoke(name: string, args: JsonValue): JsonValue {
    const handler = this.handlers.get(name);
    if (handler) {
      return handler(args);
    }
    return { error: `unknown tool: ${name}`, args };
  }
}

function firstMessage(parsed: JsonValue): JsonObject | null {
  const choices = asObject(parsed)?.choices;
  return Array.isArray(choices) ? asObject(asObject(choices[0])?.message) : null;
}

export function extractChatContent(parsed: JsonValue): string {
  const content = firstMessage(parsed)?.content;
  return typeof content === "string" ? content : "";
}

/** Read the tool calls the model asked for. Arguments that are not valid JSON are kept as text. */
export function extractToolCalls(parsed: JsonValue): ToolCallInvocation[] {
  return readToolCalls(firstMessage(parsed)?.tool_calls);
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
  // OpenAI nests the cached count; ferrite-llm reports it as `prompt_tokens_cached`.
  const details = usage?.prompt_tokens_details ? asObject(usage.prompt_tokens_details) : null;
  const cached = usage?.prompt_tokens_cached ?? details?.cached_tokens;
  const cachedPromptTokens = typeof cached === "number" ? Math.max(0, Math.trunc(cached)) : 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cached_prompt_tokens: cachedPromptTokens,
  };
}

function makeSimpleId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll("-", "")}`;
}

/** What one trial has done with tools so far. */
class TrialTools {
  /** Results of the scripted calls, which also answer the same call made by the model. */
  readonly scripted = new ToolResults();
  private readonly counts = new Map<string, number>();

  /** How many times the model made this call before in the trial. */
  countCall(key: string): number {
    const count = this.counts.get(key) ?? 0;
    this.counts.set(key, count + 1);
    return count;
  }
}

interface ModelToolOutcome {
  output: JsonValue;
  replayed: boolean;
  latencyMs: number;
  /** Set when the call has no result, which ends the trial. */
  error: string | null;
}

/**
 * Deterministic record/replay executor wrapping a `ToolRegistry` and `Cassette`.
 */
export class ReplayExecutor {
  public readonly mode: ReplayMode;
  public readonly cassette: Cassette;
  public readonly registry: ToolRegistry;
  private readonly options: RunOptions;
  private readonly cursors = new Map<string, number>();
  /** Tool results of an existing cassette, for the live model of hybrid mode. */
  private readonly cassetteResults = new ToolResults();

  constructor(
    mode: ReplayMode,
    cassette: Cassette,
    registry: ToolRegistry,
    options: RunOptions = {},
  ) {
    this.options = options;
    this.mode = mode;
    this.cassette = cassette;
    this.registry = registry;
    if (mode === "hybrid") {
      this.cassetteResults.addCassette(cassette);
    }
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

  /**
   * Answer a tool call the model made. It has its own cassette namespace, so that it never takes
   * an entry of a scripted call. A call without a result is recorded too and replays the same way.
   */
  answerToolCall(call: ToolCallInvocation, trial: TrialTools): ModelToolOutcome {
    const request = toolRequest(call.name, call.arguments);
    const key = canonicalHash("model_tool", request);
    const argsText = canonicalJson(call.arguments);
    const shownArgs = argsText.length > 200 ? `${argsText.slice(0, 200)}...` : argsText;
    const missing = `no recorded result for tool '${call.name}' with arguments ${shownArgs}`;

    if (this.mode === "replay") {
      const cursor = this.cursors.get(key) ?? 0;
      this.cursors.set(key, cursor + 1);
      const entry = this.cassette.get(key, cursor);
      return {
        output: entry?.response ?? null,
        replayed: true,
        latencyMs: entry?.latency_ms ?? 0,
        error: entry ? (entry.error ?? null) : `${missing} in the cassette`,
      };
    }

    const nth = trial.countCall(key);
    const recorded = [this.options.toolResults, this.cassetteResults, trial.scripted]
      .map((results) => results?.get(call.name, call.arguments, nth))
      .find((result) => result !== undefined);
    let outcome: ModelToolOutcome;
    if (recorded) {
      const { output, latencyMs } = recorded;
      outcome = { output, replayed: true, latencyMs, error: null };
    } else if (this.options.executeTools && this.registry.has(call.name)) {
      const t0 = performance.now();
      let output: JsonValue = null;
      let error: string | null = null;
      try {
        output = this.registry.invoke(call.name, call.arguments);
      } catch (err) {
        error = `tool '${call.name}' failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      outcome = { output, replayed: false, latencyMs: performance.now() - t0, error };
    } else {
      outcome = { output: null, replayed: false, latencyMs: 0, error: missing };
    }
    // Before the result is sent on, so that a replay builds the same next request.
    outcome = redactSecret(outcome, this.options.apiKey);

    if (this.mode === "record") {
      this.cassette.push({
        key,
        namespace: "model_tool",
        request: redactSecret(request, this.options.apiKey),
        response: outcome.output,
        latency_ms: outcome.latencyMs,
        usage: null,
        ...(outcome.error === null ? {} : { error: outcome.error }),
      });
    }
    return outcome;
  }

  async callLlm(
    upstreamUrl: string,
    model: string,
    messages: JsonValue,
    evalCase: EvalCase,
  ): Promise<{
    content: string;
    toolCalls: ToolCallInvocation[];
    /** The reply message as the upstream sent it. */
    message: JsonObject;
    usage: TokenUsage;
    replayed: boolean;
    latencyMs: number;
  }> {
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
    if (evalCase.tools !== undefined && evalCase.tools !== null) {
      reqBody.tools = evalCase.tools;
    }
    if (evalCase.tool_choice !== undefined && evalCase.tool_choice !== null) {
      reqBody.tool_choice = evalCase.tool_choice;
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
      this.cursors.set(key, cursor + 1);
      if (entry.error !== undefined) {
        throw new ReplayError("RECORDED_ERROR", entry.error, { namespace: "llm", key, cursor });
      }
      const content = extractChatContent(entry.response);
      const toolCalls = extractToolCalls(entry.response);
      const message = firstMessage(entry.response) ?? {};
      const usage = entry.usage ? { ...entry.usage } : defaultTokenUsage();
      return { content, toolCalls, message, usage, replayed: true, latencyMs: entry.latency_ms };
    }

    let parsed: JsonValue;
    let latencyMs: number;
    try {
      ({ parsed, latencyMs } = await this.fetchWithRetries(upstreamUrl, reqBody));
    } catch (err) {
      if (this.mode === "record") {
        // Record the failure too, so that a replay gives this trial the same result.
        this.cassette.push({
          key,
          namespace: "llm",
          request: redactSecret(reqBody, this.options.apiKey),
          response: null,
          latency_ms: 0,
          usage: null,
          error: err instanceof Error ? err.message : String(err),
        });
        this.cursors.set(key, cursor + 1);
      }
      throw err;
    }

    const content = extractChatContent(parsed);
    const toolCalls = extractToolCalls(parsed);
    const message = firstMessage(parsed) ?? {};
    const usage = extractTokenUsage(parsed);

    if (this.mode === "record") {
      this.cassette.push({
        key,
        namespace: "llm",
        request: redactSecret(reqBody, this.options.apiKey),
        response: parsed,
        latency_ms: latencyMs,
        usage: { ...usage },
      });
    }

    this.cursors.set(key, cursor + 1);
    return { content, toolCalls, message, usage, replayed: false, latencyMs };
  }

  private async fetchWithRetries(
    upstreamUrl: string,
    reqBody: JsonObject,
  ): Promise<{ parsed: JsonValue; latencyMs: number }> {
    const retries = this.options.retries ?? 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.fetchOnce(upstreamUrl, reqBody);
      } catch (err) {
        if (attempt >= retries || !(err instanceof ReplayError) || !isRetryable(err)) {
          throw err;
        }
        const backoffMs = (this.options.retryDelayMs ?? 500) * 2 ** attempt;
        const maxRetryAfterMs = this.options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
        const delayMs = Math.max(backoffMs, Math.min(err.retryAfterMs ?? 0, maxRetryAfterMs));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  private async fetchOnce(
    upstreamUrl: string,
    reqBody: JsonObject,
  ): Promise<{ parsed: JsonValue; latencyMs: number }> {
    const { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS } = this.options;
    const url = `${upstreamUrl.replace(/\/+$/, "")}/v1/chat/completions`;
    const t0 = performance.now();
    const signal = AbortSignal.timeout(timeoutMs);
    let resp: UpstreamResponse;
    let rawText: string;
    try {
      resp = await requestUpstream(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(reqBody),
        signal,
      });
      // Upstreams may echo the key, for example in an authentication error.
      rawText = redactSecret(await readText(resp, signal), apiKey);
    } catch (err) {
      const reason =
        err instanceof Error && err.name === "TimeoutError"
          ? `no response within ${timeoutMs}ms`
          : redactSecret(err instanceof Error ? err.message : String(err), apiKey);
      throw new ReplayError("HTTP", `HTTP error: ${reason}`, { cause: err });
    }
    const latencyMs = performance.now() - t0;

    if (!resp.ok) {
      throw new ReplayError(
        "UPSTREAM_STATUS",
        `upstream returned status ${resp.status}: ${rawText}`,
        {
          status: resp.status,
          body: rawText,
          retryAfterMs: parseRetryAfter(resp.headers["retry-after"] ?? null),
        },
      );
    }

    try {
      return { parsed: JSON.parse(rawText) as JsonValue, latencyMs };
    } catch (err) {
      throw new ReplayError(
        "JSON",
        `JSON error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
}

function validateToolLoop(value: unknown, where: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid suite: 'tool_loop' of ${where} must be an object`);
  }
  // A misspelled limit must not be skipped, because it protects against cost.
  for (const [field, limit] of Object.entries(value)) {
    const valid =
      field === "max_turns"
        ? Number.isInteger(limit) && limit >= 1
        : field === "max_cost_usd" && Number.isFinite(limit) && limit > 0;
    if (!valid) {
      throw new Error(
        `invalid suite: unknown or invalid '${field}' in 'tool_loop' of ${where}: ${JSON.stringify(limit)}`,
      );
    }
  }
}

/** `tool_choice` after the first turn: a forced call would otherwise be forced again every turn. */
function followUpToolChoice(choice: JsonValue | null | undefined): JsonValue | null | undefined {
  const forced = asObject(choice);
  return choice === "required" || (forced && forced.type !== "allowed_tools") ? "auto" : choice;
}

/**
 * Check a parsed suite file and return the graders of each case, in suite order.
 * Throws on anything that would otherwise be skipped or overwritten during the run.
 */
export function validateSuite(suite: EvalSuite): GraderSpec[][] {
  const root: unknown = suite;
  if (root === null || typeof root !== "object" || typeof suite.name !== "string") {
    throw new Error("invalid suite: expected an object with a 'name'");
  }
  if (!Array.isArray(suite.cases)) {
    throw new Error("invalid suite: 'cases' must be an array");
  }
  validateToolLoop(suite.tool_loop, "the suite");
  const seen = new Set<string>();
  return suite.cases.map((evalCase, idx) => {
    if (typeof evalCase?.id !== "string" || typeof evalCase.prompt !== "string") {
      throw new Error(`invalid suite: case at index ${idx} needs a string 'id' and 'prompt'`);
    }
    if (seen.has(evalCase.id)) {
      throw new Error(`invalid suite: duplicate case id '${evalCase.id}'`);
    }
    seen.add(evalCase.id);
    validateToolLoop(evalCase.tool_loop, `case '${evalCase.id}'`);
    const graders: unknown = evalCase.graders ?? [];
    if (!Array.isArray(graders)) {
      throw new Error(`invalid suite: 'graders' of case '${evalCase.id}' must be an array`);
    }
    return graders.map((gval) => {
      const spec = parseGraderSpec(gval);
      if (!spec) {
        throw new Error(
          `invalid suite: unknown or invalid grader in case '${evalCase.id}': ${JSON.stringify(gval)}`,
        );
      }
      return spec;
    });
  });
}

/**
 * Run an entire evaluation suite under the specified replay mode and return a structured `RunReport`.
 * A trial that fails (upstream error, cache miss) is reported as a failed result with `error` set,
 * and the run continues. A tool loop that stops early (no recorded tool result, turn or cost limit)
 * is graded as usual, plus a failed `tool_loop` outcome. An invalid suite throws before any call is made.
 */
export async function runEvalSuite(
  suite: EvalSuite,
  mode: ReplayMode,
  upstreamUrl: string,
  runId: string,
  cassette: Cassette,
  registry: ToolRegistry = new ToolRegistry(),
  options: RunOptions = {},
): Promise<RunReport> {
  const caseGraders = validateSuite(suite);
  const model = suite.model ?? DEFAULT_MODEL;
  const { pricing } = resolvePricing(model, options.prices);
  const sharedExec = new ReplayExecutor(mode, cassette, registry, options);
  const trials = Math.ceil(Math.max(1, suite.trials ?? DEFAULT_TRIALS));
  // A replay does not wait for anything, and its repeated requests must be assigned in order.
  const concurrency = mode === "replay" ? 1 : Math.max(1, Math.trunc(options.concurrency ?? 1));

  const runTrial = async (
    evalCase: EvalCase,
    graders: GraderSpec[],
    trialIndex: number,
    exec: ReplayExecutor,
  ): Promise<CaseResult> => {
    const spans: Span[] = [];
    let totalLatencyMs = 0.0;
    let totalCostUsd = 0.0;
    const totalUsage = defaultTokenUsage();

    const loop = evalCase.tool_loop === undefined ? suite.tool_loop : evalCase.tool_loop;
    const maxTurns = loop ? (loop.max_turns ?? DEFAULT_MAX_TURNS) : 1;
    const maxCostUsd = loop?.max_cost_usd ?? Infinity;
    const trialTools = new TrialTools();

    let messages: JsonValue[] = [];
    if (typeof evalCase.system_prompt === "string") {
      messages.push({ role: "system", content: evalCase.system_prompt });
    }
    messages.push({ role: "user", content: evalCase.prompt });

    let finalOutput = "";
    let error: string | undefined;
    /** Why the tool loop ended before the model gave its answer. */
    let stopped: string | undefined;
    try {
      for (const tc of evalCase.scripted_tool_calls ?? []) {
        const { output, replayed, latencyMs } = exec.invokeTool(tc.name, tc.arguments);
        totalLatencyMs += latencyMs;
        trialTools.scripted.add([{ name: tc.name, arguments: tc.arguments, output, latencyMs }]);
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

      for (let turn = 1; ; turn += 1) {
        const { content, toolCalls, message, usage, replayed, latencyMs } = await exec.callLlm(
          upstreamUrl,
          model,
          messages,
          turn === 1
            ? evalCase
            : { ...evalCase, tool_choice: followUpToolChoice(evalCase.tool_choice) },
        );
        finalOutput = content;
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
          response_text: content,
          tool_calls: toolCalls,
          usage,
          ttft_ms: null,
          cost_usd: costUsd,
          replayed,
        });

        if (!loop || toolCalls.length === 0) {
          break;
        }
        if (turn >= maxTurns) {
          stopped = `the model still called tools at the limit of ${maxTurns} turn(s)`;
          break;
        }
        if (totalCostUsd >= maxCostUsd) {
          stopped = `cost $${totalCostUsd.toFixed(6)} reached the limit of $${maxCostUsd.toFixed(6)} after ${turn} turn(s)`;
          break;
        }

        const reply = assistantToolMessage(message, turn);
        const toolMessages: JsonValue[] = [];
        const failures: string[] = [];
        for (const call of reply.calls) {
          const outcome = exec.answerToolCall(call, trialTools);
          totalLatencyMs += outcome.latencyMs;
          spans.push({
            span_id: makeSimpleId("sp"),
            latency_ms: outcome.latencyMs,
            started_at: new Date().toISOString(),
            kind: "tool_call",
            tool_name: call.name,
            arguments: call.arguments,
            output: outcome.output,
            replayed: outcome.replayed,
            error: outcome.error,
          });
          if (outcome.error !== null) {
            failures.push(outcome.error);
          }
          toolMessages.push({
            role: "tool",
            tool_call_id: call.id,
            content:
              typeof outcome.output === "string" ? outcome.output : JSON.stringify(outcome.output),
          });
        }
        if (failures.length > 0) {
          stopped = failures.join("; ");
          break;
        }
        // A new list, because the spans and the cassette keep the one that was sent.
        messages = [...messages, reply.message, ...toolMessages];
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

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

    const graderOutcomes: GraderOutcome[] =
      error === undefined
        ? graders.map((spec) => gradeTrace(spec, trace))
        : [{ name: "error", passed: false, score: 0.0, reason: error }];
    if (stopped !== undefined) {
      graderOutcomes.push({ name: "tool_loop", passed: false, score: 0.0, reason: stopped });
    }
    const passed = graderOutcomes.every((g) => g.passed);
    const score =
      graderOutcomes.length === 0
        ? 1.0
        : graderOutcomes.reduce((acc, g) => acc + g.score, 0.0) / graderOutcomes.length;

    return {
      case_id: evalCase.id,
      trial_index: trialIndex,
      passed,
      score,
      grader_outcomes: graderOutcomes,
      trace,
      ...(error === undefined ? {} : { error }),
    };
  };

  const jobs = suite.cases.flatMap((evalCase, caseIndex) =>
    Array.from({ length: trials }, (_, trialIndex) => ({
      evalCase,
      graders: caseGraders[caseIndex]!,
      trialIndex,
    })),
  );
  const results: CaseResult[] = [];
  // Finished trials that wait for an earlier one, by job index.
  const finished = new Map<number, { result: CaseResult; recorded?: Cassette }>();
  let nextJob = 0;
  let stopped = false;

  // Trials start in suite order, and a trial makes its scripted tool calls before its first await,
  // so hybrid mode assigns repeated ones in order. Recordings are kept apart until all earlier
  // trials are done, which gives the same cassette order as a sequential run.
  const worker = async (): Promise<void> => {
    while (!stopped && nextJob < jobs.length) {
      const index = nextJob;
      nextJob += 1;
      const { evalCase, graders, trialIndex } = jobs[index]!;
      const recorded = mode === "record" ? new Cassette() : undefined;
      const exec = recorded ? new ReplayExecutor(mode, recorded, registry, options) : sharedExec;
      try {
        const result = await runTrial(evalCase, graders, trialIndex, exec);
        finished.set(index, { result, recorded });
        for (let done = finished.get(results.length); done; done = finished.get(results.length)) {
          finished.delete(results.length);
          for (const interaction of [...(done.recorded?.entries.values() ?? [])].flat()) {
            cassette.push(interaction);
          }
          results.push(done.result);
          options.onTrialDone?.();
        }
      } catch (err) {
        stopped = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));

  return {
    run_id: runId,
    suite_name: suite.name,
    model,
    mode,
    created_at: new Date().toISOString(),
    results,
  };
}
