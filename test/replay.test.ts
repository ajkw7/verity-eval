import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";

import {
  extractTokenUsage,
  parseReplayMode,
  parseRetryAfter,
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

function startServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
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

  it("rejects unknown modes, graders and duplicate case ids before any call", async () => {
    assert.equal(parseReplayMode("Replay"), "replay");
    assert.throws(() => parseReplayMode("rplay"), /unknown mode/);

    const mock = await startMockOpenAi();
    const suite = (cases: EvalSuite["cases"]): EvalSuite => ({ name: "s", cases });
    const run = (cases: EvalSuite["cases"]) =>
      runEvalSuite(suite(cases), "record", mock.url, "r", new Cassette());
    const ok = { id: "a", prompt: "p" };
    try {
      for (const grader of [
        { type: "contians", substring: "x" },
        { type: "contains" },
        { type: "regex_match", pattern: "[" },
        "non_empty",
      ]) {
        await assert.rejects(run([ok, { id: "b", prompt: "p", graders: [grader] }]), /grader/);
      }
      await assert.rejects(run([ok, ok]), /duplicate case id 'a'/);
      assert.equal(mock.hits(), 0);
    } finally {
      await closeServer(mock.server);
    }
  });

  it("sends tools and grades the tool calls the model returns", async () => {
    const bodies: Array<{ tools?: unknown }> = [];
    const server = await startServer((_req, body, res) => {
      bodies.push(JSON.parse(body) as { tools?: unknown });
      const call = (name: string, args: string) => ({
        id: `call-${name}`,
        type: "function",
        function: { name, arguments: args },
      });
      const message = {
        role: "assistant",
        content: null,
        tool_calls: [call("kv_lookup", '{"key":"x"}'), call("calculator", "not json")],
      };
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
    const tools = [{ type: "function", function: { name: "kv_lookup" } }];
    const suite: EvalSuite = {
      name: "s",
      cases: [
        {
          id: "right",
          prompt: "p",
          tools,
          graders: [
            { type: "tool_call_sequence", expected_tools: ["kv_lookup", "calculator"] },
          ],
        },
        {
          id: "wrong",
          prompt: "q",
          tools,
          scripted_tool_calls: [{ id: "1", name: "weather_stub", arguments: {} }],
          graders: [{ type: "tool_call_sequence", expected_tools: ["weather_stub"] }],
        },
      ],
    };
    const cas = new Cassette("s");
    let rec;
    try {
      rec = await runEvalSuite(suite, "record", server.url, "r", cas);
    } finally {
      await closeServer(server.server);
    }
    assert.deepEqual(bodies[0]?.tools, tools);
    const rep = await runEvalSuite(suite, "replay", server.url, "r2", cas);
    for (const report of [rec, rep]) {
      assert.deepEqual(
        report.results.map((r) => r.passed),
        [true, false],
      );
      const span = report.results[0]!.trace.spans[0]!;
      assert.ok(span.kind === "llm_call");
      assert.deepEqual(
        span.tool_calls.map((t) => t.arguments),
        [{ key: "x" }, "not json"],
      );
    }
  });

  it("records a failed case, continues, saves progress, and replays the same results", async () => {
    let hits = 0;
    const server = await startServer((_req, _body, res) => {
      hits += 1;
      if (hits === 2) {
        res.writeHead(400);
        res.end("bad");
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
    // Three identical trials, so the replay must keep the failure in second place.
    const suite: EvalSuite = {
      name: "s",
      trials: 3,
      cases: [{ id: "a", prompt: "p", graders: [{ type: "non_empty" }] }],
    };
    const cas = new Cassette("s");
    const sizes: number[] = [];
    try {
      const rec = await runEvalSuite(suite, "record", server.url, "r", cas, undefined, {
        onTrialDone: () => sizes.push(cas.totalEntries()),
      });
      assert.deepEqual(
        rec.results.map((r) => r.passed),
        [true, false, true],
      );
      assert.match(rec.results[1]!.error ?? "", /status 400: bad/);
      assert.deepEqual(sizes, [1, 2, 3]);
    } finally {
      await closeServer(server.server);
    }
    const reloaded = Cassette.fromJSON(JSON.parse(JSON.stringify(cas.toJSON())));
    const rep = await runEvalSuite(suite, "replay", server.url, "r2", reloaded);
    assert.deepEqual(
      rep.results.map((r) => [r.passed, r.error !== undefined]),
      [
        [true, false],
        [false, true],
        [true, false],
      ],
    );
  });

  it("retries transient failures and times out slow upstreams", async () => {
    let hits = 0;
    const server = await startServer((_req, body, res) => {
      hits += 1;
      if (body.includes("slow")) {
        return; // never answers
      }
      if (body.includes("denied")) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(hits < 3 ? 503 : 200);
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
    const run = async (prompt: string) => {
      hits = 0;
      const suite = { name: "s", cases: [{ id: "a", prompt }] };
      const report = await runEvalSuite(
        suite,
        "record",
        server.url,
        "r",
        new Cassette(),
        undefined,
        { retries: 2, retryDelayMs: 1, timeoutMs: 1000 },
      );
      return { result: report.results[0]!, hits };
    };
    try {
      const flaky = await run("flaky");
      assert.equal(flaky.result.passed, true);
      assert.equal(flaky.hits, 3);
      const denied = await run("denied");
      assert.match(denied.result.error ?? "", /401/);
      assert.equal(denied.hits, 1);
      const slow = await run("slow");
      assert.match(slow.result.error ?? "", /no response within 1000ms/);
      assert.equal(slow.hits, 3);
    } finally {
      server.server.closeAllConnections();
      await closeServer(server.server);
    }
  });

  it("sends the API key but never records it", async () => {
    const apiKey = "sk-test-0123456789";
    const auth: Array<string | undefined> = [];
    const server = await startServer((req, body, res) => {
      auth.push(req.headers.authorization);
      const content = `echo ${req.headers.authorization}`;
      res.writeHead(body.includes("fail") ? 401 : 200);
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    const suite: EvalSuite = {
      name: "s",
      cases: [
        { id: "a", prompt: "ok" },
        { id: "b", prompt: "fail" },
      ],
    };
    const cas = new Cassette("s");
    try {
      const report = await runEvalSuite(suite, "record", server.url, "r", cas, undefined, {
        apiKey,
      });
      assert.deepEqual(auth, [`Bearer ${apiKey}`, `Bearer ${apiKey}`]);
      assert.equal(report.results[0]!.trace.final_output, "echo Bearer [redacted]");
      assert.ok(!JSON.stringify([report, cas.toJSON()]).includes(apiKey));
    } finally {
      await closeServer(server.server);
    }
  });

  it("leaves replies alone when the API key is only a placeholder", async () => {
    const server = await startServer((_req, _body, res) => {
      res.end(JSON.stringify({ choices: [{ message: { content: "There are none left" } }] }));
    });
    const graders = [{ type: "contains", substring: "none left" }];
    const suite = { name: "s", cases: [{ id: "a", prompt: "p", graders }] } as EvalSuite;
    try {
      const report = await runEvalSuite(suite, "hybrid", server.url, "r", new Cassette(), undefined, {
        apiKey: "none",
      });
      assert.equal(report.results[0]!.trace.final_output, "There are none left");
      assert.equal(report.results[0]!.passed, true);
    } finally {
      await closeServer(server.server);
    }
  });

  it("runs trials concurrently but keeps results and recordings in order", async () => {
    let active = 0;
    let peak = 0;
    let hits = 0;
    const server = await startServer((_req, body, res) => {
      const n = (hits += 1);
      active += 1;
      peak = Math.max(peak, active);
      // Earlier requests take longer, so replies arrive out of order.
      setTimeout(
        () => {
          active -= 1;
          res.end(JSON.stringify({ choices: [{ message: { content: `reply ${n}` } }] }));
        },
        body.includes("first") ? 300 - n * 60 : 5,
      );
    });
    const suite: EvalSuite = {
      name: "s",
      trials: 3,
      cases: [
        { id: "a", prompt: "first" },
        { id: "b", prompt: "second" },
      ],
    };
    const outputs = (r: Awaited<ReturnType<typeof runEvalSuite>>) =>
      r.results.map((x) => `${x.case_id}${x.trial_index} ${x.trace.final_output}`);
    const cas = new Cassette("s");
    const sizes: number[] = [];
    let rec;
    try {
      await runEvalSuite(suite, "hybrid", server.url, "seq", new Cassette());
      assert.equal(peak, 1, "sequential by default");
      hits = 0;
      rec = await runEvalSuite(suite, "record", server.url, "r", cas, undefined, {
        concurrency: 3,
        onTrialDone: () => sizes.push(cas.totalEntries()),
      });
    } finally {
      await closeServer(server.server);
    }
    assert.equal(peak, 3);
    assert.deepEqual(sizes, [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(
      rec.results.map((r) => `${r.case_id}${r.trial_index}`),
      ["a0", "a1", "a2", "b0", "b1", "b2"],
    );
    assert.equal(new Set(outputs(rec)).size, 6);
    for (const concurrency of [1, 4]) {
      const rep = await runEvalSuite(suite, "replay", server.url, "r2", cas, undefined, {
        concurrency,
      });
      assert.deepEqual(outputs(rep), outputs(rec));
    }
  });

  it("stops starting trials when saving progress fails", async () => {
    let hits = 0;
    const server = await startServer((_req, _body, res) => {
      hits += 1;
      res.end("{}");
    });
    const suite: EvalSuite = { name: "s", trials: 20, cases: [{ id: "a", prompt: "p" }] };
    const run = runEvalSuite(suite, "record", server.url, "r", new Cassette(), undefined, {
      concurrency: 2,
      onTrialDone: () => {
        throw new Error("disk full");
      },
    });
    try {
      await assert.rejects(run, /disk full/);
    } finally {
      await closeServer(server.server);
    }
    assert.ok(hits <= 3, `${hits} calls`);
  });

  it("parses Retry-After and waits for it up to the limit", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    assert.equal(parseRetryAfter("7", now), 7000);
    assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", now), 30_000);
    assert.equal(parseRetryAfter("Thursday, 01-Jan-26 00:00:30 GMT", now), 30_000);
    assert.equal(parseRetryAfter("Thu Jan  1 00:00:30 2026", now), 30_000);
    assert.equal(parseRetryAfter("Wed, 31 Dec 2025 00:00:00 GMT", now), 0);
    for (const bad of [null, "", "-5", "1.5", "soon", "Thu, nonsense"]) {
      assert.equal(parseRetryAfter(bad, now), undefined, String(bad));
    }

    let times: number[] = [];
    let retryAfter = "";
    const server = await startServer((_req, _body, res) => {
      times.push(performance.now());
      res.writeHead(times.length === 1 ? 429 : 200, { "retry-after": retryAfter });
      res.end("{}");
    });
    const waited = async (header: string, maxRetryAfterMs?: number) => {
      times = [];
      retryAfter = header;
      const suite = { name: "s", cases: [{ id: "a", prompt: "p" }] };
      await runEvalSuite(suite, "record", server.url, "r", new Cassette(), undefined, {
        retries: 1,
        retryDelayMs: 1,
        maxRetryAfterMs,
      });
      assert.equal(times.length, 2);
      return times[1]! - times[0]!;
    };
    try {
      assert.ok((await waited("1")) >= 950);
      const capped = await waited("3600", 200);
      assert.ok(capped >= 190 && capped < 5000, `${capped}ms`);
      const date = await waited(new Date(Date.now() + 3_600_000).toUTCString(), 200);
      assert.ok(date >= 190 && date < 5000, `${date}ms`);
    } finally {
      await closeServer(server.server);
    }
  });

  it("reads cached prompt tokens in both formats", () => {
    const usage = { prompt_tokens: 10, completion_tokens: 2 };
    for (const extra of [
      { prompt_tokens_cached: 4 },
      { prompt_tokens_details: { cached_tokens: 4 } },
    ]) {
      assert.equal(extractTokenUsage({ usage: { ...usage, ...extra } }).cached_prompt_tokens, 4);
    }
  });
});
