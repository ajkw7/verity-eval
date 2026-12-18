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
}

export function defaultModelPricing(): ModelPricing {
  return {
    input_per_million_usd: 0.15,
    output_per_million_usd: 0.60,
  };
}

export function pricingForModel(model: string): ModelPricing {
  const lower = model.toLowerCase();
  if (lower.includes("ferrite-synthetic") || lower.includes("local")) {
    return { input_per_million_usd: 0.0, output_per_million_usd: 0.0 };
  }
  if (lower.includes("gpt-4o-mini")) {
    return { input_per_million_usd: 0.15, output_per_million_usd: 0.60 };
  }
  if (lower.includes("gpt-4o")) {
    return { input_per_million_usd: 2.50, output_per_million_usd: 10.0 };
  }
  if (lower.includes("claude")) {
    return { input_per_million_usd: 3.00, output_per_million_usd: 15.0 };
  }
  return defaultModelPricing();
}

export function estimateCostUsd(pricing: ModelPricing, usage: TokenUsage): number {
  const uncachedPrompt = Math.max(0, usage.prompt_tokens - usage.cached_prompt_tokens);
  return (
    (uncachedPrompt / 1_000_000.0) * pricing.input_per_million_usd +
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

export function traceToolNames(trace: Trace): string[] {
  const names: string[] = [];
  for (const s of trace.spans) {
    if (s.kind === "tool_call") {
      names.push(s.tool_name);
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
          })),
        );
      }
    }
    return cas;
  }
}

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
  scripted_tool_calls?: ToolCallInvocation[];
  graders?: JsonValue[];
}

export interface EvalSuite {
  name: string;
  model?: string;
  trials?: number;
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
}

export interface RunReport {
  run_id: string;
  suite_name: string;
  model: string;
  mode: string;
  created_at: string;
  results: CaseResult[];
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
