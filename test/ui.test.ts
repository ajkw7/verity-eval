import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";

import { defaultTokenUsage, type RunReport, VerityStore } from "../src/trace/index.js";
import { createUiServer } from "../src/ui/index.js";

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Send a raw request target, which `fetch` would normalise, and return the status code. */
function rawStatus(port: number, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: target }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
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

  it("shows the selected case of the new pair after another comparison", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-ui-test-"));
    const store = new VerityStore(tmp);
    store.saveRun(makeRun("r1", true, "first", "2026-01-01T00:00:00.000Z"));
    store.saveRun(makeRun("r2", true, "second", "2026-01-02T00:00:00.000Z"));
    store.saveRun(makeRun("r3", false, "third", "2026-01-03T00:00:00.000Z"));
    store.saveRun({ ...makeRun("r4", true, "", "2026-01-04T00:00:00.000Z"), results: [] });

    const server = createUiServer({ store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const script = /<script>([\s\S]*)<\/script>/.exec(page)![1]!;
      // Just enough of a page for the script to run.
      const makeElement = () => ({
        value: "",
        innerHTML: "",
        style: {},
        add: () => {},
        appendChild: () => {},
        onclick: async () => {},
      });
      const elements = new Map<string, ReturnType<typeof makeElement>>();
      const byId = (id: string) => {
        const element = elements.get(id) ?? makeElement();
        elements.set(id, element);
        return element;
      };
      vm.runInNewContext(script, {
        document: {
          getElementById: byId,
          createElement: makeElement,
          querySelectorAll: () => [],
        },
        Option: class {},
        encodeURIComponent,
        // The run list stays empty, so that the script compares only when asked to.
        fetch: async (url: string) =>
          url === "/api/runs" ? { json: async () => [] } : fetch(`http://127.0.0.1:${port}${url}`),
      });
      const compare = async (baseline: string, candidate: string) => {
        byId("baseSel").value = baseline;
        byId("candSel").value = candidate;
        await byId("compareBtn").onclick();
        return byId("caseDetail").innerHTML;
      };
      assert.match(await compare("r1", "r2"), /second/);
      const next = await compare("r1", "r3");
      assert.match(next, /third/);
      assert.doesNotMatch(next, /second/);
      assert.match(await compare("r4", "r4"), /no cases/);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves runs by id only and survives malformed requests", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-ui-test-"));
    const store = new VerityStore(path.join(tmp, "store"));
    store.saveRun(makeRun("base", true, "hello", "2026-01-01T00:00:00.000Z"));
    // A valid report outside the store, and a JSON file inside it that is not a report.
    const outside = path.join(tmp, "outside.json");
    fs.copyFileSync(path.join(store.runsDir(), "base.json"), outside);
    fs.writeFileSync(path.join(store.runsDir(), "junk.json"), '{"run_id":"junk","results":[{}]}');

    const server = createUiServer({ store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const status = async (id: string) => {
        const enc = encodeURIComponent(id);
        const one = await rawStatus(port, `/api/runs/${enc}`);
        const diff = await rawStatus(port, `/api/diff?baseline=base&candidate=${enc}`);
        assert.equal(one, diff);
        return one;
      };
      assert.equal(await status("base"), 200);
      for (const id of [outside, "../../outside", "..\\..\\outside", "junk", ".", "base:x"]) {
        assert.equal(await status(id), 404, id);
      }
      assert.equal(await rawStatus(port, "//"), 404);
      assert.equal(await rawStatus(port, "http://["), 400);
      assert.equal(await rawStatus(port, "/api/runs"), 200);
      // The command line may still use paths, but only to run reports.
      assert.equal(store.loadRun(outside).run_id, "base");
      assert.throws(() => store.loadRun("junk"), /not a verity run report/);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
