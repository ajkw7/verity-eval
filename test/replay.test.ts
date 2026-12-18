import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";

import {
  ReplayError,
  ReplayExecutor,
  runEvalSuite,
  ToolRegistry,
} from "../src/replay/index.js";
import { Cassette, type EvalSuite } from "../src/trace/index.js";

function startMockOpenAi(): Promise<{ server: http.Server; url: string; hits: () => number }> {
  let count = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        count += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          response_format?: unknown;
        };
        const content = body.response_format ? '{"status":"ok"}' : "status is healthy";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-mock",
            choices: [{ index: 0, message: { role: "assistant", content } }],
            usage: { prompt_tokens: 12, completion_tokens: 5 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, hits: () => count });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("verity-replay", () => {
  it("records then strictly replays tools and fails with CACHE_MISS on mutated args", () => {
    const reg = new ToolRegistry();
    const cas = new Cassette("t1");
    const args = { op: "mul", a: 6, b: 7 };

    const rec = new ReplayExecutor("record", cas, reg).invokeTool("calculator", args);
    assert.equal(rec.replayed, false);
    assert.deepEqual(rec.output, { result: 42 });

    const reordered = { b: 7, op: "mul", a: 6 };
    const rep = new ReplayExecutor("replay", cas, reg).invokeTool("calculator", reordered);
    assert.equal(rep.replayed, true);
    assert.deepEqual(rep.output, { result: 42 });

    const mutated = { op: "mul", a: 6, b: 8 };
    assert.throws(
      () => new ReplayExecutor("replay", cas, reg).invokeTool("calculator", mutated),
      (err: unknown) => err instanceof ReplayError && err.code === "CACHE_MISS",
    );
  });

  it("handles built-in tools and division by zero safely", () => {
    const reg = new ToolRegistry();
    assert.deepEqual(reg.invoke("calculator", { op: "div", a: 10, b: 0 }), { result: null });
    assert.deepEqual(reg.invoke("kv_lookup", { key: "slo.ttft_ms" }), {
      key: "slo.ttft_ms",
      value: "50",
    });
    assert.deepEqual(reg.invoke("weather_stub", { city: "Tokyo" }), {
      city: "Tokyo",
      temp_c: 21,
      condition: "clear",
    });
  });

  it("runs examples/ferrite_suite.json and examples/agent_suite.json in record, offline replay, and hybrid modes", async () => {
    const ferriteSuite = JSON.parse(
      fs.readFileSync(path.resolve("examples/ferrite_suite.json"), "utf8"),
    ) as EvalSuite;
    const agentSuite = JSON.parse(
      fs.readFileSync(path.resolve("examples/agent_suite.json"), "utf8"),
    ) as EvalSuite;

    const mock = await startMockOpenAi();
    const ferriteCas = new Cassette(ferriteSuite.name);
    const agentCas = new Cassette(agentSuite.name);

    try {
      const recFerrite = await runEvalSuite(ferriteSuite, "record", mock.url, "f-rec", ferriteCas);
      assert.equal(recFerrite.results.length, 2);
      assert.ok(recFerrite.results.every((r) => r.passed));

      const recAgent = await runEvalSuite(agentSuite, "record", mock.url, "a-rec", agentCas);
      assert.equal(recAgent.results.length, 6);
      assert.ok(recAgent.results.every((r) => r.passed));

      const hybridAgent = await runEvalSuite(agentSuite, "hybrid", mock.url, "a-hyb", agentCas);
      assert.equal(hybridAgent.results.length, 6);
      assert.ok(
        hybridAgent.results.every((r) =>
          r.trace.spans.every((s) => (s.kind === "tool_call" ? s.replayed : !s.replayed)),
        ),
      );
    } finally {
      await closeServer(mock.server);
    }

    // Strict offline replay after mock server is closed.
    const repFerrite = await runEvalSuite(ferriteSuite, "replay", mock.url, "f-rep", ferriteCas);
    assert.equal(repFerrite.results.length, 2);
    assert.ok(repFerrite.results.every((r) => r.passed));
    assert.ok(repFerrite.results.every((r) => r.trace.spans.every((s) => s.replayed)));

    const repAgent = await runEvalSuite(agentSuite, "replay", mock.url, "a-rep", agentCas);
    assert.equal(repAgent.results.length, 6);
    assert.ok(repAgent.results.every((r) => r.passed));
  });
});
