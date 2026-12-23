import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  compareRuns,
  defaultGatePolicy,
  diffWords,
  gradeTrace,
  normalCdf,
  parseGraderSpec,
  percentile,
  renderJunitXml,
  renderTerminalTable,
  rougeLF1,
  twoProportionZTest,
  welchTTest,
  wilsonInterval,
} from "../src/grade/index.js";
import { defaultTokenUsage, type RunReport, type Trace } from "../src/trace/index.js";

function dummyTrace(
  id: string,
  output: string,
  lat: number,
  cost: number,
  tools: string[],
): Trace {
  return {
    trace_id: id,
    case_id: id,
    trial_index: 0,
    final_output: output,
    total_latency_ms: lat,
    total_cost_usd: cost,
    usage: defaultTokenUsage(),
    spans: [
      {
        span_id: `s-${id}`,
        latency_ms: 1.0,
        started_at: new Date().toISOString(),
        kind: "llm_call",
        model: "m",
        messages: [],
        response_text: output,
        tool_calls: tools.map((t) => ({ id: `tc-${t}`, name: t, arguments: {} })),
        usage: defaultTokenUsage(),
        ttft_ms: null,
        cost_usd: cost,
        replayed: true,
      },
    ],
    created_at: new Date().toISOString(),
  };
}

describe("verity-grade", () => {
  it("evaluates all 9 graders correctly", () => {
    const t = dummyTrace("c1", '{"status":"ok","count":3}', 12.0, 0.001, ["calc", "kv_lookup"]);

    assert.equal(gradeTrace({ type: "non_empty" }, t).passed, true);
    assert.equal(gradeTrace({ type: "non_empty" }, dummyTrace("e", "   ", 1, 0, [])).passed, false);

    assert.equal(
      gradeTrace({ type: "exact_match", expected: '  {"status":"ok","count":3}  ', trim: true }, t)
        .passed,
      true,
    );
    assert.equal(
      gradeTrace({ type: "exact_match", expected: "OK", ignore_case: true }, dummyTrace("e", "ok", 1, 0, []))
        .passed,
      true,
    );

    assert.equal(gradeTrace({ type: "contains", substring: "ok" }, t).passed, true);
    assert.equal(gradeTrace({ type: "contains", substring: "OK", ignore_case: true }, t).passed, true);
    assert.equal(gradeTrace({ type: "contains", substring: "missing" }, t).passed, false);

    assert.equal(gradeTrace({ type: "regex_match", pattern: '"count":\\s*3' }, t).passed, true);
    assert.equal(gradeTrace({ type: "regex_match", pattern: "[invalid" }, t).passed, false);

    assert.equal(
      gradeTrace({ type: "json_valid", required_keys: ["status", "count"] }, t).passed,
      true,
    );
    assert.equal(
      gradeTrace({ type: "json_valid", required_keys: ["missing"] }, t).passed,
      false,
    );
    assert.equal(
      gradeTrace({ type: "json_valid", required_keys: ["status"] }, dummyTrace("a", "[1,2]", 1, 0, []))
        .passed,
      false,
    );
    assert.equal(
      gradeTrace({ type: "json_valid", required_keys: ["status"] }, dummyTrace("n", "null", 1, 0, []))
        .passed,
      false,
    );

    assert.equal(
      gradeTrace(
        { type: "tool_call_sequence", expected_tools: ["calc", "kv_lookup"], strict_order: true },
        t,
      ).passed,
      true,
    );
    assert.equal(
      gradeTrace(
        { type: "tool_call_sequence", expected_tools: ["kv_lookup", "calc"], strict_order: true },
        t,
      ).passed,
      false,
    );
    assert.equal(
      gradeTrace(
        { type: "tool_call_sequence", expected_tools: ["kv_lookup", "calc"], strict_order: false },
        t,
      ).passed,
      true,
    );

    assert.equal(gradeTrace({ type: "latency_budget", max_ms: 20.0 }, t).passed, true);
    assert.equal(gradeTrace({ type: "latency_budget", max_ms: 5.0 }, t).passed, false);

    assert.equal(gradeTrace({ type: "token_cost_budget", max_cost_usd: 0.002 }, t).passed, true);
    assert.equal(gradeTrace({ type: "token_cost_budget", max_cost_usd: 0.0001 }, t).passed, false);

    assert.equal(rougeLF1("", ""), 1.0);
    assert.equal(rougeLF1("hello world", ""), 0.0);
    const rf = gradeTrace(
      { type: "rouge_l_f1", reference: "hello brave world", min_f1: 0.5 },
      dummyTrace("r", "hello world", 1, 0, []),
    );
    assert.equal(rf.passed, true);
    assert.ok(rf.score > 0.7 && rf.score < 0.9);

    assert.equal(parseGraderSpec({ type: "unknown" }), null);
    assert.deepEqual(parseGraderSpec({ type: "json_valid" }), {
      type: "json_valid",
      required_keys: [],
    });
  });

  it("computes statistics, word diffs, regression gate, terminal table, and JUnit XML", () => {
    assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
    const [lo, hi] = wilsonInterval(8, 10, 1.96);
    assert.ok(lo > 0.45 && hi < 0.96);
    assert.ok(twoProportionZTest(9, 10, 2, 10) < 0.01);
    assert.ok(welchTTest([10, 11, 10, 11], [50, 51, 50, 51]) < 0.001);
    assert.equal(percentile([10, 20, 30, 40, 100], 0.95), 100);
    assert.equal(percentile([], 0.95), 0);

    assert.deepEqual(diffWords("", ""), []);
    assert.deepEqual(diffWords("hello world", "hello bad"), [
      { kind: "equal", text: "hello" },
      { kind: "removed", text: "world" },
      { kind: "added", text: "bad" },
    ]);

    const base: RunReport = {
      run_id: "base",
      suite_name: "s",
      model: "m",
      mode: "replay",
      created_at: new Date().toISOString(),
      results: [
        {
          case_id: "c1",
          trial_index: 0,
          passed: true,
          score: 1.0,
          grader_outcomes: [],
          trace: dummyTrace("c1", "hello world", 10.0, 0.001, []),
        },
      ],
    };
    const cand: RunReport = {
      run_id: "cand",
      suite_name: "s",
      model: "m",
      mode: "replay",
      created_at: new Date().toISOString(),
      results: [
        {
          case_id: "c1",
          trial_index: 0,
          passed: false,
          score: 0.0,
          grader_outcomes: [],
          trace: dummyTrace("c1", "hello bad", 15.0, 0.002, []),
        },
      ],
    };

    const rep = compareRuns(base, cand, defaultGatePolicy());
    assert.equal(rep.passed, false);
    assert.equal(rep.regressed_count, 1);
    assert.ok(rep.violations.length >= 3);

    const table = renderTerminalTable(rep);
    assert.ok(table.includes("verity gate [FAIL]"));

    const xml = renderJunitXml(rep);
    assert.ok(xml.includes("<failure"));
    // The regressed case plus the gate itself.
    assert.ok(xml.includes('tests="2" failures="2"'));
  });

  it("ignores tool calls scripted by the suite when grading tool_call_sequence", () => {
    const t = dummyTrace("c1", "x", 1, 0, []);
    t.spans.push({
      span_id: "s",
      latency_ms: 1,
      started_at: new Date().toISOString(),
      kind: "tool_call",
      tool_name: "calc",
      arguments: {},
      output: {},
      replayed: false,
      error: null,
    });
    const spec = { type: "tool_call_sequence" as const, expected_tools: ["calc"] };
    assert.equal(gradeTrace(spec, t).passed, false);
  });

  it("fails the gate on removed cases, empty runs and different suites", () => {
    const run = (ids: string[], passed = true, suite = "s"): RunReport => ({
      run_id: `run-${ids.length}`,
      suite_name: suite,
      model: "m",
      mode: "replay",
      created_at: "2026-01-01T00:00:00.000Z",
      results: ids.map((id) => ({
        case_id: id,
        trial_index: 0,
        passed,
        score: passed ? 1 : 0,
        grader_outcomes: [],
        trace: dummyTrace(id, "out", 1, 0, []),
      })),
    });
    const only = (b: RunReport, c: RunReport, pattern: RegExp) => {
      const rep = compareRuns(b, c);
      assert.equal(rep.passed, false);
      assert.ok(rep.violations.some((v) => pattern.test(v)), rep.violations.join());
    };
    only(run(["a", "b"]), run(["a"]), /1 baseline case\(s\) missing from candidate: b#t0/);
    only(run([]), run(["a"]), /baseline run has no results/);
    only(run([], true), run([]), /candidate run has no results/);
    only(run(["a"]), run(["a"], true, "other"), /different suites/);

    const allow = { ...defaultGatePolicy(), allow_removed_cases: true };
    assert.equal(compareRuns(run(["a", "b"]), run(["a"]), allow).passed, true);
    assert.equal(compareRuns(run(["a"]), run(["a", "b"])).passed, true);
  });

  it("uses significance for the pass rate drop only when asked", () => {
    const run = (failures: number, total: number): RunReport => ({
      run_id: "r",
      suite_name: "s",
      model: "m",
      mode: "replay",
      created_at: "2026-01-01T00:00:00.000Z",
      results: Array.from({ length: total }, (_, i) => ({
        case_id: `c${i}`,
        trial_index: 0,
        passed: i >= failures,
        score: i >= failures ? 1 : 0,
        grader_outcomes: [],
        trace: dummyTrace(`c${i}`, "out", 10, 0, []),
      })),
    });
    const base = { ...defaultGatePolicy(), max_regressed_cases: 100 };
    const strict = { ...base, pass_rate_alpha: 0.05 };
    // One of ten fails: a 10% drop with p = 0.30.
    assert.equal(compareRuns(run(0, 10), run(1, 10), base).passed, false);
    const noise = compareRuns(run(0, 10), run(1, 10), strict);
    assert.equal(noise.passed, true);
    assert.match(noise.notes.join(), /dropped 10\.0%.*not significant at 0\.05/);
    assert.match(renderTerminalTable(noise), /Notes:\n {4}- pass rate dropped/);
    // The same drop over 100 cases has p = 0.001.
    const real = compareRuns(run(0, 100), run(10, 100), strict);
    assert.equal(real.passed, false);
    assert.match(real.violations.join(), /significant at 0\.05/);
    // The other limits still apply.
    const regressed = { ...strict, max_regressed_cases: 0 };
    assert.equal(compareRuns(run(0, 10), run(1, 10), regressed).passed, false);
  });

  it("notes a cost or latency limit that a baseline of 0 leaves unchecked", () => {
    const run = (latency: number, cost: number): RunReport => ({
      run_id: "r",
      suite_name: "s",
      model: "m",
      mode: "replay",
      created_at: "2026-01-01T00:00:00.000Z",
      results: [
        {
          case_id: "c",
          trial_index: 0,
          passed: true,
          score: 1,
          grader_outcomes: [],
          trace: { ...dummyTrace("c", "out", latency, 0, []), total_cost_usd: cost },
        },
      ],
    });
    const both = compareRuns(run(0, 0), run(10, 0.5));
    assert.equal(both.passed, true);
    assert.deepEqual(both.notes, [
      "p95 latency limit not checked: the baseline is 0ms, the candidate 10.00ms",
      "cost limit not checked: the baseline is $0, the candidate $0.500000",
    ]);
    assert.match(renderTerminalTable(both), /Notes:\n {4}- p95 latency limit not checked/);
    assert.deepEqual(compareRuns(run(0, 0), run(0, 0)).notes, []);
    assert.deepEqual(compareRuns(run(10, 0.5), run(10, 0.5)).notes, []);
  });

  it("renders JUnit failures exactly when the gate fails", () => {
    const run = (passed: boolean[], latency = 10): RunReport => ({
      run_id: "r",
      suite_name: "s",
      model: "m",
      mode: "replay",
      created_at: "2026-01-01T00:00:00.000Z",
      results: passed.map((p, i) => ({
        case_id: `c${i}`,
        trial_index: 0,
        passed: p,
        score: p ? 1 : 0,
        grader_outcomes: [],
        trace: dummyTrace(`c${i}`, "out", latency, 0, []),
      })),
    });
    const lenient = {
      ...defaultGatePolicy(),
      max_regressed_cases: 1,
      max_pass_rate_drop: 1,
      allow_removed_cases: true,
    };
    const reports = [
      compareRuns(run([true, false]), run([true, false])), // known failure, gate passes
      compareRuns(run([true, true]), run([true, false]), lenient), // tolerated regression
      compareRuns(run([true, true]), run([true]), lenient), // allowed removal
      compareRuns(run([true]), run([true], 100)), // latency violation only
      compareRuns(run([true]), run([false])),
      compareRuns(run([true, true]), run([true])),
    ];
    assert.deepEqual(
      reports.map((rep) => rep.passed),
      [true, true, true, false, false, false],
    );
    for (const rep of reports) {
      const xml = renderJunitXml(rep);
      const count = Number(/failures="(\d+)"/.exec(xml)?.[1]);
      assert.equal(count === 0, rep.passed, xml);
      assert.equal((xml.match(/<failure /g) ?? []).length, count);
      assert.equal((xml.match(/<testcase /g) ?? []).length, rep.diffs.length + 1);
    }
    assert.ok(renderJunitXml(reports[3]!).includes("p95 latency increased"));
  });
});
