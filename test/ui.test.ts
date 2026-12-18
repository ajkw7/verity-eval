import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { defaultTokenUsage, type RunReport, VerityStore } from "../src/trace/index.js";
import { createUiServer } from "../src/ui/index.js";

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeRun(runId: string, passed: boolean, output: string, createdAt: string): RunReport {
  return {
    run_id: runId,
    suite_name: "ui-suite",
    model: "ferrite-synthetic-tiny",
    mode: "replay",
    created_at: createdAt,
    results: [
      {
        case_id: "case-1",
        trial_index: 0,
        passed,
        score: passed ? 1 : 0,
        grader_outcomes: [
          {
            name: "non_empty",
            passed,
            score: passed ? 1 : 0,
            reason: passed ? "ok" : "fail",
          },
        ],
        trace: {
          trace_id: `tr-${runId}`,
          case_id: "case-1",
          trial_index: 0,
          final_output: output,
          total_latency_ms: 10,
          total_cost_usd: 0,
          usage: defaultTokenUsage(),
          spans: [],
          created_at: createdAt,
        },
      },
    ],
  };
}

describe("verity ui server", () => {
  it("serves index.html, run summaries, run details, diffs, and error statuses", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-ui-test-"));
    const store = new VerityStore(tmp);
    store.saveRun(makeRun("base", true, "hello world", "2026-01-01T00:00:00.000Z"));
    store.saveRun(makeRun("cand", false, "hello broken", "2026-01-02T00:00:00.000Z"));

    const server = createUiServer({ store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const indexRes = await fetch(`${baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.ok((await indexRes.text()).includes("verity-eval"));

      const listRes = await fetch(`${baseUrl}/api/runs`);
      assert.equal(listRes.status, 200);
      const list = (await listRes.json()) as Array<{ run_id: string }>;
      assert.deepEqual(
        list.map((r) => r.run_id),
        ["cand", "base"],
      );

      const oneRes = await fetch(`${baseUrl}/api/runs/base`);
      assert.equal(oneRes.status, 200);
      assert.equal(((await oneRes.json()) as RunReport).run_id, "base");

      const missingRes = await fetch(`${baseUrl}/api/runs/missing`);
      assert.equal(missingRes.status, 404);

      const badDiffRes = await fetch(`${baseUrl}/api/diff?baseline=base`);
      assert.equal(badDiffRes.status, 400);

      const diffRes = await fetch(`${baseUrl}/api/diff?baseline=base&candidate=cand`);
      assert.equal(diffRes.status, 200);
      const diff = (await diffRes.json()) as { passed: boolean; regressed_count: number };
      assert.equal(diff.passed, false);
      assert.equal(diff.regressed_count, 1);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
