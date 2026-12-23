import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createProxyServer, parseSseSummary } from "../src/replay/index.js";
import { type LlmCallSpan, parsePriceTable, type Trace, VerityStore } from "../src/trace/index.js";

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

describe("verity proxy", () => {
  it("parses SSE summaries cleanly", () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}',
      'data: {"choices":[{"delta":{"content":"world"}}]}',
      "data: [DONE]",
    ].join("\r\n");
    const parsed = parseSseSummary(sse);
    assert.equal(parsed.text, "Hello world");
    assert.equal(parsed.usage.completion_tokens, 2);
  });

  it("forwards health, models, non-streaming, and streaming chat completions while logging JSONL traces", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
          if (body.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"choices":[{"delta":{"content":"hi "}}]}\n\n' +
                'data: {"choices":[{"delta":{"content":"there"}}]}\n\n' +
                "data: [DONE]\n\n",
            );
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                choices: [{ message: { content: "pong" } }],
                usage: { prompt_tokens: 4, completion_tokens: 1 },
              }),
            );
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-proxy-test-"));
    const tracesPath = path.join(tmp, "traces.jsonl");

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamAddr = upstream.address() as AddressInfo;

    const proxy = createProxyServer({
      upstreamUrl: `http://127.0.0.1:${upstreamAddr.port}`,
      tracesPath,
      store: new VerityStore(tmp),
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddr = proxy.address() as AddressInfo;
    const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

    try {
      const health = await fetch(`${proxyUrl}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok", proxy: "verity-eval" });

      const models = await fetch(`${proxyUrl}/v1/models`);
      assert.equal(models.status, 200);
      assert.deepEqual(await models.json(), { data: [{ id: "gpt-4o-mini" }] });

      const nonStream = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "ping" }] }),
      });
      assert.equal(nonStream.status, 200);
      const nsJson = (await nonStream.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(nsJson.choices[0]?.message.content, "pong");

      const stream = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(stream.status, 200);
      assert.equal(stream.headers.get("content-type"), "text/event-stream");
      const streamBody = await stream.text();
      assert.ok(streamBody.includes("[DONE]"));

      const lines = fs.readFileSync(tracesPath, "utf8").trim().split(/\r?\n/);
      assert.equal(lines.length, 2);
      const t1 = JSON.parse(lines[0]!) as Trace;
      const t2 = JSON.parse(lines[1]!) as Trace;
      assert.equal(t1.final_output, "pong");
      assert.equal(t2.final_output, "hi there");
    } finally {
      await closeServer(proxy);
      await closeServer(upstream);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("forwards Authorization without recording it and survives malformed URLs", async () => {
    const key = "sk-proxy-0123456789";
    const seen: Array<string | undefined> = [];
    const upstream = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      req.resume();
      res.end(JSON.stringify({ choices: [{ message: { content: `key ${key}` } }] }));
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-proxy-test-"));
    const tracesPath = path.join(tmp, "traces.jsonl");
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const proxy = createProxyServer({
      upstreamUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      tracesPath,
      store: new VerityStore(tmp),
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const { port } = proxy.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const headers = { authorization: `Bearer ${key}` };
    try {
      assert.equal(await rawStatus(port, "//"), 404);
      assert.equal(await rawStatus(port, "http://["), 400);
      await (await fetch(`${url}/v1/models`, { headers })).text();
      const resp = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "m", messages: [] }),
      });
      assert.ok((await resp.text()).includes(key), "the client gets the unmodified response");
      assert.deepEqual(seen, [`Bearer ${key}`, `Bearer ${key}`]);
      const traces = fs.readFileSync(tracesPath, "utf8");
      assert.ok(traces.includes("[redacted]") && !traces.includes(key));
    } finally {
      await closeServer(proxy);
      await closeServer(upstream);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  /** Run `fn` with a proxy in front of `handler`; `spans` reads the recorded calls. */
  async function withProxy(
    handler: (body: string, res: http.ServerResponse) => void | Promise<void>,
    fn: (ctx: {
      post: (body: object, signal?: AbortSignal) => Promise<Response>;
      spans: () => LlmCallSpan[];
      warnings: string[];
      stopUpstream: () => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => void handler(Buffer.concat(chunks).toString("utf8"), res));
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-proxy-test-"));
    const tracesPath = path.join(tmp, "traces.jsonl");
    const warnings: string[] = [];
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const proxy = createProxyServer({
      upstreamUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      tracesPath,
      store: new VerityStore(tmp),
      prices: parsePriceTable({ m: { input_per_million_usd: 1, output_per_million_usd: 2 } }),
      onWarning: (w) => warnings.push(w),
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/chat/completions`;
    const stopUpstream = () => {
      upstream.closeAllConnections();
      return closeServer(upstream);
    };
    try {
      await fn({
        post: (body, signal) =>
          fetch(url, {
            method: "POST",
            body: JSON.stringify({ model: "m", messages: [], ...body }),
            signal,
          }),
        spans: () =>
          fs.existsSync(tracesPath)
            ? fs
                .readFileSync(tracesPath, "utf8")
                .trim()
                .split("\n")
                .map((l) => (JSON.parse(l) as Trace).spans[0] as LlmCallSpan)
            : [],
        warnings,
        stopUpstream,
      });
    } finally {
      proxy.closeAllConnections();
      await closeServer(proxy);
      await stopUpstream();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  const sse = (...events: unknown[]): string =>
    events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  const delta = (d: object, index = 0) => ({ choices: [{ index, delta: d }] });

  it("passes chunks on before the upstream has finished", async () => {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await withProxy(
      async (_body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse(delta({ content: "one" })));
        await released;
        res.end(sse(delta({ content: " two" }), "[DONE]"));
      },
      async ({ post, spans }) => {
        const resp = await post({ stream: true });
        const reader = resp.body!.getReader();
        // The upstream only goes on once this first chunk has been read.
        const first = Buffer.from((await reader.read()).value!).toString("utf8");
        assert.ok(first.includes("one") && !first.includes("two"));
        assert.equal(spans().length, 0);
        release();
        while (!(await reader.read()).done);
        const span = spans()[0]!;
        assert.equal(span.response_text, "one two");
        assert.ok(span.ttft_ms !== null && span.ttft_ms <= span.latency_ms);
        assert.equal(span.usage_estimated, true);
        assert.equal(span.usage.completion_tokens, 2);
      },
    );
  });

  it("records text, tool calls and usage from a stream split at every byte", async () => {
    const tool = (index: number, fn: object, id?: string) =>
      delta({ tool_calls: [{ index, ...(id ? { id, type: "function" } : {}), function: fn }] });
    const body = Buffer.from(
      sse(
        delta({ role: "assistant", content: "" }),
        delta({ content: "héllo 🌍" }),
        delta({ content: "other choice" }, 1),
        tool(0, { name: "weather", arguments: "" }, "c0"),
        tool(0, { arguments: '{"city":"Zür' }),
        tool(1, { name: "calc", arguments: '{"a"' }, "c1"),
        tool(0, { arguments: 'ich 🌧"}' }),
        tool(1, { arguments: ":1}" }),
        {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            prompt_tokens_details: { cached_tokens: 40 },
          },
        },
        "[DONE]",
      ),
    );
    await withProxy(
      async (_body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.socket?.setNoDelay(true);
        for (const byte of body) {
          res.write(Buffer.from([byte]));
          await new Promise((resolve) => setImmediate(resolve));
        }
        res.end();
      },
      async ({ post, spans }) => {
        const resp = await post({ stream: true });
        assert.ok(Buffer.from(await resp.arrayBuffer()).equals(body), "bytes are unchanged");
        const span = spans()[0]!;
        assert.equal(span.response_text, "héllo 🌍");
        assert.deepEqual(span.tool_calls, [
          { id: "c0", name: "weather", arguments: { city: "Zürich 🌧" } },
          { id: "c1", name: "calc", arguments: { a: 1 } },
        ]);
        assert.deepEqual(span.usage, {
          prompt_tokens: 100,
          completion_tokens: 20,
          cached_prompt_tokens: 40,
        });
        assert.equal(span.usage_estimated, undefined);
        assert.ok(Math.abs(span.cost_usd - 140e-6) < 1e-12);
      },
    );
  });

  it("separates streamed tool calls without an index and keeps repeated names", () => {
    const call = (id: string, args: string) =>
      delta({ tool_calls: [{ id, function: { name: "f", arguments: args } }] });
    const { toolCalls } = parseSseSummary(sse(call("a", '{"x"'), call("a", ":1}"), call("b", "{}")));
    assert.deepEqual(toolCalls, [
      { id: "a", name: "f", arguments: { x: 1 } },
      { id: "b", name: "f", arguments: {} },
    ]);
  });

  it("records upstream errors and passes them on", async () => {
    await withProxy(
      (body, res) => {
        const { user } = JSON.parse(body) as { user?: string };
        if (user === "status") {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
          res.end('{"error":{"message":"slow down"}}');
        } else if (user === "in-stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse(delta({ content: "par" }), { error: { message: "overloaded" } }));
        } else if (user === "broken") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(sse(delta({ content: "partial" })), () => res.destroy());
        } else {
          res.end(
            JSON.stringify({
              choices: [
                { message: { tool_calls: [{ id: "t", function: { name: "f", arguments: "{}" } }] } },
              ],
            }),
          );
        }
      },
      async ({ post, spans, warnings, stopUpstream }) => {
        const status = await post({ stream: true, user: "status" });
        assert.equal(status.status, 429);
        assert.equal(status.headers.get("content-type"), "application/json");
        assert.equal(status.headers.get("retry-after"), "7");
        assert.equal(await status.text(), '{"error":{"message":"slow down"}}');
        assert.match(spans()[0]!.error ?? "", /status 429: .*slow down/);

        await (await post({ stream: true, user: "in-stream" })).text();
        assert.equal(spans()[1]!.response_text, "par");
        assert.match(spans()[1]!.error ?? "", /overloaded/);

        const broken = await post({ stream: true, user: "broken" });
        await assert.rejects(broken.text(), "the client must notice the truncation");
        assert.equal(spans()[2]!.response_text, "partial");
        assert.match(spans()[2]!.error ?? "", /upstream request failed/);

        await (await post({})).text();
        assert.deepEqual(spans()[3]!.tool_calls, [{ id: "t", name: "f", arguments: {} }]);
        assert.equal(spans()[3]!.error, undefined);
        assert.deepEqual(warnings, []);

        await stopUpstream();
        for (let i = 0; i < 2; i += 1) {
          assert.equal((await post({ model: "mystery" })).status, 502);
        }
        assert.match(spans()[4]!.error ?? "", /ECONNREFUSED/);
        assert.equal(warnings.length, 1, "one warning per unknown model");
        assert.match(warnings[0]!, /'mystery'/);
      },
    );
  });

  it("stops the upstream call when the client disconnects", async () => {
    let upstreamClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
    await withProxy(
      (_body, res) => {
        res.on("close", upstreamClosed);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse(delta({ content: "partial" })));
      },
      async ({ post, spans }) => {
        const abort = new AbortController();
        const resp = await post({ stream: true }, abort.signal);
        await resp.body!.getReader().read();
        abort.abort();
        await closed;
        while (spans().length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(spans()[0]!.response_text, "partial");
        assert.equal(spans()[0]!.error, "client disconnected");
      },
    );
  });
});
