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
    spans: tools.map((t) => ({
      span_id: `s-${t}`,
      latency_ms: 1.0,
      started_at: new Date().toISOString(),
      kind: "tool_call" as const,
      tool_name: t,
      arguments: {},
      output: { ok: true },
      replayed: true,
      error: null,
    })),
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
    assert.ok(xml.includes('tests="1" failures="1"'));
  });
});
