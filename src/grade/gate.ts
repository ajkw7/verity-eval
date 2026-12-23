import {
  type CaseResult,
  type RunReport,
  runLatenciesMs,
  runPassedCases,
  runPassRate,
  runTotalCases,
  runTotalCostUsd,
} from "../trace/index.js";
import { splitWhitespace } from "./graders.js";
import { percentile, twoProportionZTest, welchTTest, wilsonInterval } from "./stats.js";

export interface GatePolicy {
  min_pass_rate: number;
  max_pass_rate_drop: number;
  max_p95_latency_increase_pct: number;
  max_cost_increase_pct: number;
  max_regressed_cases: number;
  /** Accept baseline cases (or trials) that the candidate did not run. Default: false. */
  allow_removed_cases?: boolean;
  /**
   * Fail on a pass rate drop only if it is also statistically significant, that is if the
   * two-proportion z-test gives p < alpha. Unset: any drop over the limit fails. The other
   * limits, including `max_regressed_cases`, are not affected.
   */
  pass_rate_alpha?: number;
}

export function defaultGatePolicy(): GatePolicy {
  return {
    min_pass_rate: 0.0,
    max_pass_rate_drop: 0.05,
    max_p95_latency_increase_pct: 25.0,
    max_cost_increase_pct: 25.0,
    max_regressed_cases: 0,
    allow_removed_cases: false,
  };
}

export type DiffStatus =
  | "regressed"
  | "improved"
  | "unchanged_pass"
  | "unchanged_fail"
  | "added"
  | "removed";

export type WordDiffKind = "equal" | "removed" | "added";

export interface WordDiffSegment {
  kind: WordDiffKind;
  text: string;
}

export interface CaseDiff {
  case_id: string;
  trial_index: number;
  status: DiffStatus;
  baseline_passed: boolean | null;
  candidate_passed: boolean | null;
  baseline_output: string | null;
  candidate_output: string | null;
  baseline_latency_ms: number | null;
  candidate_latency_ms: number | null;
  baseline_cost_usd: number | null;
  candidate_cost_usd: number | null;
  word_diff: WordDiffSegment[];
  baseline_result: CaseResult | null;
  candidate_result: CaseResult | null;
}

export interface GateReport {
  baseline_run_id: string;
  candidate_run_id: string;
  passed: boolean;
  violations: string[];
  /** Findings that did not fail the gate. */
  notes: string[];
  baseline_pass_rate: number;
  candidate_pass_rate: number;
  pass_rate_delta: number;
  baseline_wilson_95: [number, number];
  candidate_wilson_95: [number, number];
  pass_rate_p_value: number;
  baseline_p95_latency_ms: number;
  candidate_p95_latency_ms: number;
  latency_p_value: number;
  baseline_total_cost_usd: number;
  candidate_total_cost_usd: number;
  regressed_count: number;
  improved_count: number;
  diffs: CaseDiff[];
}

function caseKey(caseId: string, trialIndex: number): string {
  return `${caseId}\0${trialIndex}`;
}

/**
 * Compare two evaluation runs against a CI regression gate policy.
 */
export function compareRuns(
  baseline: RunReport,
  candidate: RunReport,
  policy: GatePolicy = defaultGatePolicy(),
): GateReport {
  const bMap = new Map<string, CaseResult>();
  const cMap = new Map<string, CaseResult>();
  const keyMeta = new Map<string, [string, number]>();

  for (const r of baseline.results) {
    const k = caseKey(r.case_id, r.trial_index);
    bMap.set(k, r);
    keyMeta.set(k, [r.case_id, r.trial_index]);
  }
  for (const r of candidate.results) {
    const k = caseKey(r.case_id, r.trial_index);
    cMap.set(k, r);
    keyMeta.set(k, [r.case_id, r.trial_index]);
  }

  const allKeys = Array.from(keyMeta.entries()).sort((a, b) => {
    const [aId, aTrial] = a[1];
    const [bId, bTrial] = b[1];
    if (aId < bId) return -1;
    if (aId > bId) return 1;
    return aTrial - bTrial;
  });

  const diffs: CaseDiff[] = [];
  let regressedCount = 0;
  let improvedCount = 0;

  for (const [k, [caseId, trialIndex]] of allKeys) {
    const b = bMap.get(k);
    const c = cMap.get(k);

    let status: DiffStatus;
    if (b && c) {
      if (b.passed && !c.passed) {
        regressedCount += 1;
        status = "regressed";
      } else if (!b.passed && c.passed) {
        improvedCount += 1;
        status = "improved";
      } else if (b.passed && c.passed) {
        status = "unchanged_pass";
      } else {
        status = "unchanged_fail";
      }
    } else if (!b && c) {
      status = "added";
    } else if (b && !c) {
      status = "removed";
    } else {
      status = "unchanged_pass";
    }

    const bOut = b ? b.trace.final_output : null;
    const cOut = c ? c.trace.final_output : null;
    const wordDiff = diffWords(bOut ?? "", cOut ?? "");

    diffs.push({
      case_id: caseId,
      trial_index: trialIndex,
      status,
      baseline_passed: b ? b.passed : null,
      candidate_passed: c ? c.passed : null,
      baseline_output: bOut,
      candidate_output: cOut,
      baseline_latency_ms: b ? b.trace.total_latency_ms : null,
      candidate_latency_ms: c ? c.trace.total_latency_ms : null,
      baseline_cost_usd: b ? b.trace.total_cost_usd : null,
      candidate_cost_usd: c ? c.trace.total_cost_usd : null,
      word_diff: wordDiff,
      baseline_result: b ?? null,
      candidate_result: c ?? null,
    });
  }

  const bPass = runPassedCases(baseline);
  const bN = runTotalCases(baseline);
  const cPass = runPassedCases(candidate);
  const cN = runTotalCases(candidate);
  const bRate = runPassRate(baseline);
  const cRate = runPassRate(candidate);
  const passRateDelta = cRate - bRate;

  const bLats = runLatenciesMs(baseline);
  const cLats = runLatenciesMs(candidate);
  const bP95 = percentile(bLats, 0.95);
  const cP95 = percentile(cLats, 0.95);
  const bCost = runTotalCostUsd(baseline);
  const cCost = runTotalCostUsd(candidate);

  const passRateP = twoProportionZTest(bPass, bN, cPass, cN);

  const violations: string[] = [];
  const notes: string[] = [];
  if (baseline.suite_name !== candidate.suite_name) {
    violations.push(
      `runs are from different suites: baseline '${baseline.suite_name}', candidate '${candidate.suite_name}'`,
    );
  }
  if (bN === 0) {
    violations.push("baseline run has no results");
  }
  if (cN === 0) {
    violations.push("candidate run has no results");
  }
  const removed = diffs.filter((d) => d.status === "removed");
  if (removed.length > 0 && !policy.allow_removed_cases) {
    const names = removed.slice(0, 5).map((d) => `${d.case_id}#t${d.trial_index}`);
    const more = removed.length > 5 ? ", ..." : "";
    violations.push(
      `${removed.length} baseline case(s) missing from candidate: ${names.join(", ")}${more}`,
    );
  }
  if (cRate < policy.min_pass_rate) {
    violations.push(
      `candidate pass rate ${(cRate * 100.0).toFixed(1)}% below minimum ${(policy.min_pass_rate * 100.0).toFixed(1)}%`,
    );
  }
  if (bRate - cRate > policy.max_pass_rate_drop + 1e-9) {
    const drop = `pass rate dropped ${((bRate - cRate) * 100.0).toFixed(1)}% (max allowed ${(policy.max_pass_rate_drop * 100.0).toFixed(1)}%)`;
    const alpha = policy.pass_rate_alpha;
    if (alpha === undefined) {
      violations.push(drop);
    } else if (passRateP < alpha) {
      violations.push(`${drop}, significant at ${alpha} (p=${passRateP.toFixed(4)})`);
    } else {
      notes.push(`${drop}, not significant at ${alpha} (p=${passRateP.toFixed(4)})`);
    }
  }
  if (regressedCount > policy.max_regressed_cases) {
    violations.push(
      `${regressedCount} regressed case(s) exceed max allowed ${policy.max_regressed_cases}`,
    );
  }
  if (bP95 > 0.0) {
    const pct = ((cP95 - bP95) / bP95) * 100.0;
    if (pct > policy.max_p95_latency_increase_pct) {
      violations.push(
        `p95 latency increased by ${pct.toFixed(1)}% (${bP95.toFixed(2)}ms -> ${cP95.toFixed(2)}ms, max ${policy.max_p95_latency_increase_pct.toFixed(1)}%)`,
      );
    }
  } else if (cP95 > 0.0) {
    // No percentage can be given. It is no failure, as the baseline may have had only errors.
    notes.push(
      `p95 latency limit not checked: the baseline is 0ms, the candidate ${cP95.toFixed(2)}ms`,
    );
  }
  if (bCost > 0.0) {
    const pct = ((cCost - bCost) / bCost) * 100.0;
    if (pct > policy.max_cost_increase_pct) {
      violations.push(
        `total cost increased by ${pct.toFixed(1)}% ($${bCost.toFixed(6)} -> $${cCost.toFixed(6)}, max ${policy.max_cost_increase_pct.toFixed(1)}%)`,
      );
    }
  } else if (cCost > 0.0) {
    notes.push(`cost limit not checked: the baseline is $0, the candidate $${cCost.toFixed(6)}`);
  }

  return {
    baseline_run_id: baseline.run_id,
    candidate_run_id: candidate.run_id,
    passed: violations.length === 0,
    violations,
    notes,
    baseline_pass_rate: bRate,
    candidate_pass_rate: cRate,
    pass_rate_delta: passRateDelta,
    baseline_wilson_95: wilsonInterval(bPass, bN, 1.96),
    candidate_wilson_95: wilsonInterval(cPass, cN, 1.96),
    pass_rate_p_value: passRateP,
    baseline_p95_latency_ms: bP95,
    candidate_p95_latency_ms: cP95,
    latency_p_value: welchTTest(bLats, cLats),
    baseline_total_cost_usd: bCost,
    candidate_total_cost_usd: cCost,
    regressed_count: regressedCount,
    improved_count: improvedCount,
    diffs,
  };
}

/**
 * Simple LCS-based word-level diff for side-by-side output inspection.
 */
export function diffWords(a: string, b: string): WordDiffSegment[] {
  const aw = splitWhitespace(a);
  const bw = splitWhitespace(b);
  const m = aw.length;
  const n = bw.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => 0),
  );
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    const aWord = aw[i]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aWord === bw[j]) {
        row[j] = nextRow[j + 1]! + 1;
      } else {
        row[j] = Math.max(nextRow[j]!, row[j + 1]!);
      }
    }
  }

  const out: WordDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aw[i] === bw[j]) {
      out.push({ kind: "equal", text: aw[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "removed", text: aw[i]! });
      i += 1;
    } else {
      out.push({ kind: "added", text: bw[j]! });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: "removed", text: aw[i]! });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: "added", text: bw[j]! });
    j += 1;
  }
  return out;
}

function fmtSigned(value: number, digits: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`;
}

export function renderTerminalTable(report: GateReport): string {
  const badge = report.passed ? "PASS" : "FAIL";
  const lines = [
    `verity gate [${badge}]  baseline=${report.baseline_run_id}  candidate=${report.candidate_run_id}`,
    `  Pass Rate : ${(report.baseline_pass_rate * 100.0).toFixed(1)}% -> ${(report.candidate_pass_rate * 100.0).toFixed(1)}% (delta ${fmtSigned(report.pass_rate_delta * 100.0, 1)}%, p=${report.pass_rate_p_value.toFixed(4)})`,
    `  Latency   : p95 ${report.baseline_p95_latency_ms.toFixed(2)}ms -> ${report.candidate_p95_latency_ms.toFixed(2)}ms (Welch p=${report.latency_p_value.toFixed(4)})`,
    `  Cost      : $${report.baseline_total_cost_usd.toFixed(6)} -> $${report.candidate_total_cost_usd.toFixed(6)}`,
    `  Cases     : ${report.regressed_count} regressed, ${report.improved_count} improved, ${report.diffs.length} total`,
  ];
  if (report.violations.length > 0) {
    lines.push("  Violations:");
    for (const v of report.violations) {
      lines.push(`    - ${v}`);
    }
  }
  if (report.notes.length > 0) {
    lines.push("  Notes:");
    for (const n of report.notes) {
      lines.push(`    - ${n}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function xmlEscape(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Render the gate as JUnit XML. The suite has failures exactly when the gate fails: the `gate`
 * test case carries the violations, and regressed cases are marked only if the gate failed.
 * Other case differences are reported as output, and cases the candidate did not run as skipped.
 */
export function renderJunitXml(report: GateReport): string {
  const attrClass = xmlEscape(report.candidate_run_id);
  const cases: string[] = [];
  let failures = 0;
  let skipped = 0;

  if (report.passed) {
    cases.push(`  <testcase classname="${attrClass}" name="gate" />`);
  } else {
    failures += 1;
    const body = xmlEscape(report.violations.join("\n"));
    cases.push(
      `  <testcase classname="${attrClass}" name="gate">`,
      `    <failure message="${report.violations.length} gate violation(s)">${body}</failure>`,
      "  </testcase>",
    );
  }

  for (const d of report.diffs) {
    const open = `  <testcase classname="${attrClass}" name="${xmlEscape(d.case_id)}#t${d.trial_index}"`;
    const body = xmlEscape(
      `baseline=${JSON.stringify(d.baseline_output)} candidate=${JSON.stringify(d.candidate_output)}`,
    );
    if (d.status === "regressed" && !report.passed) {
      failures += 1;
      cases.push(
        `${open}>`,
        `    <failure message="status=regressed">${body}</failure>`,
        "  </testcase>",
      );
    } else if (d.status === "regressed" || d.status === "unchanged_fail") {
      cases.push(
        `${open}>`,
        `    <system-out>status=${d.status} ${body}</system-out>`,
        "  </testcase>",
      );
    } else if (d.status === "removed") {
      skipped += 1;
      cases.push(
        `${open}>`,
        '    <skipped message="not run by the candidate" />',
        "  </testcase>",
      );
    } else {
      cases.push(`${open} />`);
    }
  }

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="verity-gate" tests="${report.diffs.length + 1}" failures="${failures}" skipped="${skipped}">`,
    ...cases,
    "</testsuite>",
  ];
  return `${lines.join("\n")}\n`;
}
