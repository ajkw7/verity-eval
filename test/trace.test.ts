import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canonicalHash,
  canonicalJson,
  Cassette,
  defaultTokenUsage,
  estimateCostUsd,
  parsePriceTable,
  pricingForModel,
  resolvePricing,
  StoreError,
  totalTokens,
  validateRunId,
  VerityStore,
  type RunReport,
  type Trace,
} from "../src/trace/index.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "verity-trace-test-"));
}

function makeDummyRun(runId: string, createdAt: string): RunReport {
  return {
    run_id: runId,
    suite_name: "demo-suite",
    model: "ferrite-synthetic-tiny",
    mode: "replay",
    created_at: createdAt,
    results: [],
  };
}

describe("verity-trace", () => {
  it("canonicalHash is key-order invariant and namespace-scoped", () => {
    const a = { b: 2, a: { y: 1, x: 2 }, ignored: undefined };
    const b = { a: { x: 2, y: 1 }, b: 2 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalJson(a), '{"a":{"x":2,"y":1},"b":2}');
    assert.equal(canonicalHash("tool", a), canonicalHash("tool", b));
    assert.notEqual(canonicalHash("llm", a), canonicalHash("tool", a));
  });

  it("computes pricing and cost with cached prompt token deduction", () => {
    assert.deepEqual(pricingForModel("ferrite-synthetic-tiny"), {
      input_per_million_usd: 0,
      output_per_million_usd: 0,
    });
    assert.deepEqual(pricingForModel("gpt-4o-mini"), {
      input_per_million_usd: 0.15,
      output_per_million_usd: 0.6,
    });
    assert.deepEqual(pricingForModel("gpt-4o"), {
      input_per_million_usd: 2.5,
      output_per_million_usd: 10.0,
    });
    assert.deepEqual(pricingForModel("claude-3-5-sonnet"), {
      input_per_million_usd: 3.0,
      output_per_million_usd: 15.0,
    });

    const usage = { prompt_tokens: 1_500_000, completion_tokens: 500_000, cached_prompt_tokens: 500_000 };
    assert.equal(totalTokens(usage), 2_000_000);
    const cost = estimateCostUsd(pricingForModel("gpt-4o"), usage);
    assert.ok(Math.abs(cost - (2.5 + 5.0)) < 1e-9);
  });

  it("uses custom prices first and tells unknown models apart", () => {
    const table = parsePriceTable({
      "My-Model": { input_per_million_usd: 1, output_per_million_usd: 4 },
      "gpt-4o": {
        input_per_million_usd: 5,
        output_per_million_usd: 6,
        cached_input_per_million_usd: 2,
      },
    });
    const usage = { prompt_tokens: 2e6, completion_tokens: 1e6, cached_prompt_tokens: 1e6 };
    const cost = (model: string, custom?: typeof table) =>
      estimateCostUsd(resolvePricing(model, custom).pricing, usage);
    assert.equal(cost("my-model", table), 1 + 1 + 4);
    assert.equal(cost("gpt-4o", table), 5 + 2 + 6);
    assert.equal(cost("gpt-4o"), 2.5 + 1.25 + 10);
    assert.equal(resolvePricing("my-model", table).known, true);
    assert.equal(resolvePricing("gpt-4o-mini", table).known, true);
    // Only whole names match, and unknown models keep the default rates.
    const unknown = resolvePricing("my-model-2", table);
    assert.equal(unknown.known, false);
    assert.deepEqual(unknown.pricing, pricingForModel("gpt-4o-mini"));

    for (const bad of [
      [],
      { m: 1 },
      { m: { input_per_million_usd: 1 } },
      { m: { input_per_million_usd: -1, output_per_million_usd: 1 } },
      { m: { input_per_million_usd: "1", output_per_million_usd: 1 } },
      { m: { input_per_million_usd: 1, output_per_million_usd: 1, cached: 1 } },
    ]) {
      assert.throws(() => parsePriceTable(bad), /invalid price file/, JSON.stringify(bad));
    }
  });

  it("accepts only run ids that are plain file names on every platform", () => {
    for (const id of ["baseline", "pr-12_v1.2", "2026-01-01 run", "console", "com10", "é"]) {
      validateRunId(id);
    }
    const bad = ["", " ", ".", "..", "../x", "..\\x", "/x", "a/b", "C:x", "C:\\x", "x:stream"];
    bad.push("CON", "nul.txt", "com1", "LPT9.a", "aux ", "a\0b", "a\nb", "a*", "x".repeat(201));
    const tmp = makeTempDir();
    try {
      const store = new VerityStore(path.join(tmp, "store"));
      for (const id of bad) {
        assert.throws(
          () => store.saveRun(makeDummyRun(id, "2026-01-01T00:00:00.000Z")),
          (err: unknown) => err instanceof StoreError && err.code === "INVALID_RUN_ID",
          JSON.stringify(id),
        );
      }
      assert.deepEqual(fs.readdirSync(tmp), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips cassettes, runs, and JSONL traces in VerityStore", () => {
    const tmp = makeTempDir();
    try {
      const store = new VerityStore(tmp);
      const cas = new Cassette("demo");
      cas.push({
        key: "k1",
        namespace: "tool",
        request: { x: 1 },
        response: { y: 2 },
        latency_ms: 1.5,
        usage: null,
      });

      const casPath = path.join(store.cassettesDir(), "demo.json");
      store.saveCassette(casPath, cas);
      const loaded = store.loadCassette(casPath);
      assert.equal(loaded.totalEntries(), 1);
      assert.deepEqual(loaded.get("k1", 0)?.response, { y: 2 });

      store.saveRun(makeDummyRun("older", "2026-01-01T00:00:00.000Z"));
      store.saveRun(makeDummyRun("newer", "2026-01-02T00:00:00.000Z"));
      const runs = store.listRuns();
      assert.deepEqual(
        runs.map((r) => r.run_id),
        ["newer", "older"],
      );
      assert.equal(store.loadRun("older").run_id, "older");

      assert.throws(
        () => store.loadRun("does-not-exist"),
        (err: unknown) => err instanceof StoreError && err.code === "RUN_NOT_FOUND",
      );

      const trace: Trace = {
        trace_id: "tr-1",
        case_id: "c1",
        trial_index: 0,
        final_output: "hello",
        total_latency_ms: 3.2,
        total_cost_usd: 0,
        usage: defaultTokenUsage(),
        spans: [],
        created_at: "2026-01-02T00:00:00.000Z",
      };
      store.appendTraceJsonl(store.tracesJsonlPath(), trace);
      const lines = fs.readFileSync(store.tracesJsonlPath(), "utf8").trim().split(/\r?\n/);
      assert.equal(lines.length, 1);
      assert.equal((JSON.parse(lines[0]!) as Trace).trace_id, "tr-1");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
