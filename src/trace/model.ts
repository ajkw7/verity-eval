import type { JsonValue } from "./canonical.js";

export const DEFAULT_MODEL = "ferrite-synthetic-tiny";
export const DEFAULT_TRIALS = 1;

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_prompt_tokens: number;
}

export function defaultTokenUsage(): TokenUsage {
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    cached_prompt_tokens: 0,
  };
}

export function totalTokens(usage: TokenUsage): number {
  return usage.prompt_tokens + usage.completion_tokens;
}

/**
 * Per-model token pricing in USD per 1M tokens.
 */
export interface ModelPricing {
  input_per_million_usd: number;
  output_per_million_usd: number;
  /** Price of prompt tokens served from the provider's cache. Without it they are free. */
  cached_input_per_million_usd?: number;
}

export function defaultModelPricing(): ModelPricing {
  return {
    input_per_million_usd: 0.15,
    output_per_million_usd: 0.60,
  };
}

/** Custom prices by lower-case model name. */
export type PriceTable = ReadonlyMap<string, ModelPricing>;

/**
 * Check a parsed price file: an object from model name to prices in USD per 1M tokens.
 * Cached input costs the same as other input unless the file gives it a price.
 */
export function parsePriceTable(value: unknown): PriceTable {
  if (!isObject(value)) {
    throw new Error("invalid price file: expected an object from model name to prices");
  }
  const table = new Map<string, ModelPricing>();
  for (const [model, entry] of Object.entries(value)) {
    const where = `invalid price file: model '${model}'`;
    if (!isObject(entry)) {
      throw new Error(`${where} needs an object with prices`);
    }
    const allowed = [
      "input_per_million_usd",
      "output_per_million_usd",
      "cached_input_per_million_usd",
    ];
    const unknown = Object.keys(entry).find((k) => !allowed.includes(k));
    if (unknown !== undefined) {
      throw new Error(`${where} has an unknown field '${unknown}'`);
    }
    const price = (field: string, fallback?: number): number => {
      const n = entry[field] ?? fallback;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
        throw new Error(`${where} needs a non-negative number '${field}'`);
      }
      return n;
    };
    const key = model.toLowerCase();
    if (table.has(key)) {
      throw new Error(`${where} is listed twice`);
    }
    const input = price("input_per_million_usd");
    table.set(key, {
      input_per_million_usd: input,
      output_per_million_usd: price("output_per_million_usd"),
      cached_input_per_million_usd: price("cached_input_per_million_usd", input),
    });
  }
  return table;
}

export interface ResolvedPricing {
  pricing: ModelPricing;
  /** False when no price is known and the default rates are used instead. */
  known: boolean;
}

/** Find the prices of a model: an exact match in `custom` first, then the built-in prices. */
export function resolvePricing(model: string, custom?: PriceTable): ResolvedPricing {
  const lower = model.toLowerCase();
  const own = custom?.get(lower);
  if (own) {
    return { pricing: own, known: true };
  }
  const known = (input: number, output: number, cachedInput: number): ResolvedPricing => ({
    pricing: {
      input_per_million_usd: input,
      output_per_million_usd: output,
      cached_input_per_million_usd: cachedInput,
    },
    known: true,
  });
  if (lower.includes("ferrite-synthetic") || lower.includes("local")) {
    return known(0.0, 0.0, 0.0);
  }
  if (lower.includes("gpt-4o-mini")) {
    return known(0.15, 0.60, 0.075);
  }
  if (lower.includes("gpt-4o")) {
    return known(2.50, 10.0, 1.25);
  }
  if (lower.includes("claude")) {
    return known(3.00, 15.0, 0.30);
  }
  return { pricing: defaultModelPricing(), known: false };
}

/** Warning for a model whose cost is only a guess. */
export function unknownModelWarning(model: string): string {
  const { input_per_million_usd: input, output_per_million_usd: output } = defaultModelPricing();
  return (
    `no price known for model '${model}'; its cost is estimated at gpt-4o-mini rates ` +
    `($${input.toFixed(2)} in / $${output.toFixed(2)} out per 1M tokens). Set its price with --prices.`
  );
}

/** Built-in input and output prices of a model, or the default rates if it is unknown. */
export function pricingForModel(model: string): ModelPricing {
  const { pricing } = resolvePricing(model);
  return {
    input_per_million_usd: pricing.input_per_million_usd,
    output_per_million_usd: pricing.output_per_million_usd,
  };
}

export function estimateCostUsd(pricing: ModelPricing, usage: TokenUsage): number {
  const uncachedPrompt = Math.max(0, usage.prompt_tokens - usage.cached_prompt_tokens);
  const cachedPrompt = usage.prompt_tokens - uncachedPrompt;
  return (
    (uncachedPrompt / 1_000_000.0) * pricing.input_per_million_usd +
    (cachedPrompt / 1_000_000.0) * (pricing.cached_input_per_million_usd ?? 0.0) +
    (usage.completion_tokens / 1_000_000.0) * pricing.output_per_million_usd
  );
}

export interface ToolCallInvocation {
  id: string;
  name: string;
  arguments: JsonValue;
}

export interface LlmCallSpan {
  span_id: string;
  latency_ms: number;
  started_at: string;
  kind: "llm_call";
  model: string;
  messages: JsonValue;
  response_text: string;
  tool_calls: ToolCallInvocation[];
  usage: TokenUsage;
  ttft_ms: number | null;
  cost_usd: number;
  replayed: boolean;
  /** Set when the upstream sent no token usage and `usage` only counts the streamed text chunks. */
  usage_estimated?: boolean;
  /** Set when the call failed or its response is incomplete. */
  error?: string;
}

export interface ToolCallSpan {
  span_id: string;
  latency_ms: number;
  started_at: string;
  kind: "tool_call";
  tool_name: string;
  arguments: JsonValue;
  output: JsonValue;
  replayed: boolean;
  error: string | null;
}

export type Span = LlmCallSpan | ToolCallSpan;

/**
 * Complete structured trace for a single agent/LLM execution.
 */
export interface Trace {
  trace_id: string;
  case_id: string;
  trial_index: number;
  final_output: string;
  total_latency_ms: number;
  total_cost_usd: number;
  usage: TokenUsage;
  spans: Span[];
  created_at: string;
}

/** Names of the tools the model asked for, in order. Scripted tool calls are not included. */
export function traceModelToolNames(trace: Trace): string[] {
  const names: string[] = [];
  for (const s of trace.spans) {
    if (s.kind === "llm_call") {
      names.push(...(s.tool_calls ?? []).map((tc) => tc.name));
    }
  }
  return names;
}

/**
 * A single recorded deterministic interaction stored inside a `Cassette`.
 */
export interface RecordedInteraction {
  key: string;
  namespace: string;
  request: JsonValue;
  response: JsonValue;
  latency_ms: number;
  usage: TokenUsage | null;
  /** Set when the recorded call failed; replaying it fails the same way. */
  error?: string;
}

export interface SerializedCassette {
  name: string;
  entries: Record<string, RecordedInteraction[]>;
}

/**
 * Ordered record/replay cassette keyed by canonical SHA-256 request hash.
 */
export class Cassette {
  public name: string;
  public entries: Map<string, RecordedInteraction[]>;

  constructor(name = "") {
    this.name = name;
    this.entries = new Map();
  }

  push(interaction: RecordedInteraction): void {
    const existing = this.entries.get(interaction.key);
    if (existing) {
      existing.push(interaction);
    } else {
      this.entries.set(interaction.key, [interaction]);
    }
  }

  get(key: string, cursor: number): RecordedInteraction | undefined {
    const list = this.entries.get(key);
    return list ? list[cursor] : undefined;
  }

  totalEntries(): number {
    let total = 0;
    for (const list of this.entries.values()) {
      total += list.length;
    }
    return total;
  }

  toJSON(): SerializedCassette {
    const sortedEntries: Record<string, RecordedInteraction[]> = {};
    const keys = Array.from(this.entries.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const k of keys) {
      sortedEntries[k] = this.entries.get(k) ?? [];
    }
    return {
      name: this.name,
      entries: sortedEntries,
    };
  }

  static fromJSON(data: SerializedCassette): Cassette {
    const cas = new Cassette(data.name ?? "");
    const rawEntries = data.entries ?? {};
    for (const [k, list] of Object.entries(rawEntries)) {
      if (Array.isArray(list)) {
        cas.entries.set(
          k,
          list.map((item) => ({
            key: item.key,
            namespace: item.namespace,
            request: item.request,
            response: item.response,
            latency_ms: item.latency_ms ?? 0,
            usage: item.usage ?? null,
            ...(typeof item.error === "string" ? { error: item.error } : {}),
          })),
        );
      }
    }
    return cas;
  }
}

/** Limits of the tool loop of one trial. */
export interface ToolLoop {
  /** Most model calls in one trial. Default: 8. */
  max_turns?: number;
  /** No further model call is made once the trial has cost this much. Default: no limit. */
  max_cost_usd?: number;
}

export const DEFAULT_MAX_TURNS = 8;

/**
 * Specification for a single evaluation test case.
 */
export interface EvalCase {
  id: string;
  description?: string;
  system_prompt?: string | null;
  prompt: string;
  max_tokens?: number | null;
  temperature?: number | null;
  response_format?: JsonValue | null;
  /** OpenAI tool definitions sent to the model, which may answer with tool calls. */
  tools?: JsonValue[] | null;
  tool_choice?: JsonValue | null;
  /** Tool calls made by the suite itself; their results are given to the model as context. */
  scripted_tool_calls?: ToolCallInvocation[];
  /**
   * Answer the model's tool calls from recorded results and let it continue. Overrides the setting
   * of the suite; null turns it off. Without it, only the first reply is graded.
   */
  tool_loop?: ToolLoop | null;
  graders?: JsonValue[];
}

export interface EvalSuite {
  name: string;
  model?: string;
  trials?: number;
  /** Tool loop for every case without its own setting. */
  tool_loop?: ToolLoop | null;
  cases: EvalCase[];
}

export interface GraderOutcome {
  name: string;
  passed: boolean;
  score: number;
  reason: string;
}

export interface CaseResult {
  case_id: string;
  trial_index: number;
  passed: boolean;
  score: number;
  grader_outcomes: GraderOutcome[];
  trace: Trace;
  /** Set when the case could not be completed (for example an upstream error). */
  error?: string;
}

export interface RunReport {
  run_id: string;
  suite_name: string;
  model: string;
  mode: string;
  created_at: string;
  results: CaseResult[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Check that parsed JSON has the fields of a `RunReport` that reports and diffs rely on. */
export function isRunReport(value: unknown): value is RunReport {
  return (
    isObject(value) &&
    [value.run_id, value.suite_name, value.model, value.mode, value.created_at].every(
      (v) => typeof v === "string",
    ) &&
    Array.isArray(value.results) &&
    value.results.every(
      (r: unknown) =>
        isObject(r) &&
        typeof r.case_id === "string" &&
        typeof r.trial_index === "number" &&
        typeof r.passed === "boolean" &&
        isObject(r.trace) &&
        typeof r.trace.final_output === "string" &&
        typeof r.trace.total_latency_ms === "number" &&
        typeof r.trace.total_cost_usd === "number",
    )
  );
}

export function runTotalCases(report: RunReport): number {
  return report.results.length;
}

export function runPassedCases(report: RunReport): number {
  let passed = 0;
  for (const r of report.results) {
    if (r.passed) {
      passed += 1;
    }
  }
  return passed;
}

export function runPassRate(report: RunReport): number {
  if (report.results.length === 0) {
    return 0.0;
  }
  return runPassedCases(report) / report.results.length;
}

export function runTotalCostUsd(report: RunReport): number {
  let sum = 0.0;
  for (const r of report.results) {
    sum += r.trace.total_cost_usd;
  }
  return sum;
}

export function runLatenciesMs(report: RunReport): number[] {
  return report.results.map((r) => r.trace.total_latency_ms);
}
