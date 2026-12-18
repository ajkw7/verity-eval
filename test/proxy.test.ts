import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createProxyServer, parseSseSummary } from "../src/replay/index.js";
import { type Trace, VerityStore } from "../src/trace/index.js";

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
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
});
