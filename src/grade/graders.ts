import { type GraderOutcome, type Trace, traceModelToolNames } from "../trace/index.js";

export type GraderSpec =
  | { type: "exact_match"; expected: string; ignore_case?: boolean; trim?: boolean }
  | { type: "contains"; substring: string; ignore_case?: boolean }
  | { type: "regex_match"; pattern: string }
  | { type: "json_valid"; required_keys?: string[] }
  | { type: "tool_call_sequence"; expected_tools: string[]; strict_order?: boolean }
  | { type: "latency_budget"; max_ms: number }
  | { type: "token_cost_budget"; max_cost_usd: number }
  | { type: "rouge_l_f1"; reference: string; min_f1: number }
  | { type: "non_empty" };

export function splitWhitespace(s: string): string[] {
  const trimmed = s.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/**
 * Parse and validate an untrusted grader spec object, applying defaults matching Rust `GraderSpec`.
 * Returns `null` if the value is not a recognized valid grader spec.
 */
export function parseGraderSpec(value: unknown): GraderSpec | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  switch (obj.type) {
    case "non_empty":
      return { type: "non_empty" };
    case "exact_match":
      if (typeof obj.expected !== "string") {
        return null;
      }
      return {
        type: "exact_match",
        expected: obj.expected,
        ignore_case: typeof obj.ignore_case === "boolean" ? obj.ignore_case : false,
        trim: typeof obj.trim === "boolean" ? obj.trim : true,
      };
    case "contains":
      if (typeof obj.substring !== "string") {
        return null;
      }
      return {
        type: "contains",
        substring: obj.substring,
        ignore_case: typeof obj.ignore_case === "boolean" ? obj.ignore_case : false,
      };
    case "regex_match":
      if (typeof obj.pattern !== "string") {
        return null;
      }
      try {
        new RegExp(obj.pattern);
      } catch {
        return null;
      }
      return { type: "regex_match", pattern: obj.pattern };
    case "json_valid": {
      const requiredKeys =
        Array.isArray(obj.required_keys) && obj.required_keys.every((k) => typeof k === "string")
          ? (obj.required_keys as string[])
          : obj.required_keys === undefined
            ? []
            : null;
      if (requiredKeys === null) {
        return null;
      }
      return { type: "json_valid", required_keys: requiredKeys };
    }
    case "tool_call_sequence":
      if (
        !Array.isArray(obj.expected_tools) ||
        !obj.expected_tools.every((t) => typeof t === "string")
      ) {
        return null;
      }
      return {
        type: "tool_call_sequence",
        expected_tools: obj.expected_tools as string[],
        strict_order: typeof obj.strict_order === "boolean" ? obj.strict_order : true,
      };
    case "latency_budget":
      if (typeof obj.max_ms !== "number") {
        return null;
      }
      return { type: "latency_budget", max_ms: obj.max_ms };
    case "token_cost_budget":
      if (typeof obj.max_cost_usd !== "number") {
        return null;
      }
      return { type: "token_cost_budget", max_cost_usd: obj.max_cost_usd };
    case "rouge_l_f1":
      if (typeof obj.reference !== "string" || typeof obj.min_f1 !== "number") {
        return null;
      }
      return { type: "rouge_l_f1", reference: obj.reference, min_f1: obj.min_f1 };
    default:
      return null;
  }
}

export function gradeTrace(spec: GraderSpec, trace: Trace): GraderOutcome {
  const out = trace.final_output;
  switch (spec.type) {
    case "non_empty": {
      const passed = out.trim().length > 0;
      return {
        name: "non_empty",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: passed ? "output is non-empty" : "output is empty",
      };
    }
    case "exact_match": {
      const trim = spec.trim ?? true;
      const ignoreCase = spec.ignore_case ?? false;
      let a = trim ? out.trim() : out;
      let b = trim ? spec.expected.trim() : spec.expected;
      if (ignoreCase) {
        a = a.toLowerCase();
        b = b.toLowerCase();
      }
      const passed = a === b;
      return {
        name: "exact_match",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: passed
          ? "exact match"
          : `expected ${JSON.stringify(spec.expected)}, got ${JSON.stringify(out)}`,
      };
    }
    case "contains": {
      const ignoreCase = spec.ignore_case ?? false;
      const passed = ignoreCase
        ? out.toLowerCase().includes(spec.substring.toLowerCase())
        : out.includes(spec.substring);
      return {
        name: "contains",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: passed
          ? `contains ${JSON.stringify(spec.substring)}`
          : `missing substring ${JSON.stringify(spec.substring)}`,
      };
    }
    case "regex_match": {
      try {
        const re = new RegExp(spec.pattern);
        const passed = re.test(out);
        return {
          name: "regex_match",
          passed,
          score: passed ? 1.0 : 0.0,
          reason: passed
            ? `matched /${spec.pattern}/`
            : `did not match /${spec.pattern}/`,
        };
      } catch (err) {
        return {
          name: "regex_match",
          passed: false,
          score: 0.0,
          reason: `invalid regex: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    case "json_valid": {
      const requiredKeys = spec.required_keys ?? [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(out.trim());
      } catch (err) {
        return {
          name: "json_valid",
          passed: false,
          score: 0.0,
          reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (requiredKeys.length === 0) {
        return {
          name: "json_valid",
          passed: true,
          score: 1.0,
          reason: "valid JSON with all required keys",
        };
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          name: "json_valid",
          passed: false,
          score: 0.0,
          reason: `missing keys: ${JSON.stringify(requiredKeys)}`,
        };
      }

      const obj = parsed as Record<string, unknown>;
      const missing = requiredKeys.filter((k) => !Object.prototype.hasOwnProperty.call(obj, k));
      const passed = missing.length === 0;
      return {
        name: "json_valid",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: passed
          ? "valid JSON with all required keys"
          : `missing keys: ${JSON.stringify(missing)}`,
      };
    }
    case "tool_call_sequence": {
      const actual = traceModelToolNames(trace);
      const strictOrder = spec.strict_order ?? true;
      const passed = strictOrder
        ? actual.length === spec.expected_tools.length &&
          actual.every((name, idx) => name === spec.expected_tools[idx])
        : spec.expected_tools.every((t) => actual.includes(t));
      return {
        name: "tool_call_sequence",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: passed
          ? `tools matched: ${JSON.stringify(actual)}`
          : `expected tools ${JSON.stringify(spec.expected_tools)}, got ${JSON.stringify(actual)}`,
      };
    }
    case "latency_budget": {
      const passed = trace.total_latency_ms <= spec.max_ms;
      return {
        name: "latency_budget",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: `latency ${trace.total_latency_ms.toFixed(2)}ms (budget ${spec.max_ms.toFixed(2)}ms)`,
      };
    }
    case "token_cost_budget": {
      const passed = trace.total_cost_usd <= spec.max_cost_usd;
      return {
        name: "token_cost_budget",
        passed,
        score: passed ? 1.0 : 0.0,
        reason: `cost $${trace.total_cost_usd.toFixed(6)} (budget $${spec.max_cost_usd.toFixed(6)})`,
      };
    }
    case "rouge_l_f1": {
      const f1 = rougeLF1(spec.reference, out);
      const passed = f1 >= spec.min_f1;
      return {
        name: "rouge_l_f1",
        passed,
        score: f1,
        reason: `ROUGE-L F1=${f1.toFixed(3)} (min ${spec.min_f1.toFixed(3)})`,
      };
    }
  }
}

export function rougeLF1(reference: string, candidate: string): number {
  const r = splitWhitespace(reference);
  const c = splitWhitespace(candidate);
  if (r.length === 0 && c.length === 0) {
    return 1.0;
  }
  if (r.length === 0 || c.length === 0) {
    return 0.0;
  }
  const m = r.length;
  const n = c.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => 0),
  );
  for (let i = 1; i <= m; i += 1) {
    const row = dp[i]!;
    const prevRow = dp[i - 1]!;
    const rTok = r[i - 1]!.toLowerCase();
    for (let j = 1; j <= n; j += 1) {
      if (rTok === c[j - 1]!.toLowerCase()) {
        row[j] = prevRow[j - 1]! + 1;
      } else {
        row[j] = Math.max(prevRow[j]!, row[j - 1]!);
      }
    }
  }
  const lcs = dp[m]![n]!;
  const prec = lcs / n;
  const rec = lcs / m;
  if (prec + rec === 0.0) {
    return 0.0;
  }
  return (2.0 * prec * rec) / (prec + rec);
}
