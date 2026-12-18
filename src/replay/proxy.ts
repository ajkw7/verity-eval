import { randomUUID } from "node:crypto";
import http from "node:http";
import { performance } from "node:perf_hooks";

import {
  estimateCostUsd,
  type JsonObject,
  type JsonValue,
  pricingForModel,
  type TokenUsage,
  type Trace,
  type VerityStore,
} from "../trace/index.js";
import { extractChatContent, extractTokenUsage } from "./replay.js";

export interface ProxyState {
  upstreamUrl: string;
  tracesPath: string;
  store: VerityStore;
}

export function parseSseSummary(sse: string): { text: string; usage: TokenUsage } {
  let assembled = "";
  let completionTokens = 0;

  for (const rawLine of sse.split(/\r?\n/)) {
    if (!rawLine.startsWith("data:")) {
      continue;
    }
    const data = rawLine.slice("data:".length).trim();
    if (data === "[DONE]") {
      break;
    }
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      const choices = parsed.choices;
      if (Array.isArray(choices) && choices.length > 0) {
        const first = choices[0] as Record<string, unknown> | undefined;
        const delta = first?.delta as Record<string, unknown> | undefined;
        if (typeof delta?.content === "string") {
          assembled += delta.content;
          completionTokens += 1;
        }
      }
    } catch {
      // Ignore malformed SSE chunks.
    }
  }

  return {
    text: assembled,
    usage: {
      prompt_tokens: 0,
      completion_tokens: completionTokens,
      cached_prompt_tokens: 0,
    },
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function makeSimpleId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll("-", "")}`;
}

/**
 * Transparent OpenAI-compatible recording proxy that forwards `/v1/chat/completions`
 * (streaming & non-streaming) and appends structured `Trace` entries to JSONL.
 */
export function createProxyServer(state: ProxyState): http.Server {
  const baseUpstream = state.upstreamUrl.replace(/\/+$/, "");

  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok", proxy: "verity-eval" });
      return;
    }

    if (method === "GET" && pathname === "/v1/models") {
      try {
        const upstreamResp = await fetch(`${baseUpstream}/v1/models`);
        const body = await upstreamResp.text();
        res.writeHead(upstreamResp.status, { "content-type": "application/json" });
        res.end(body);
      } catch (err) {
        sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/v1/chat/completions") {
      let rawBody: string;
      let parsedReq: JsonObject;
      try {
        rawBody = await readRequestBody(req);
        const decoded = JSON.parse(rawBody) as unknown;
        if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
          sendJson(res, 400, { error: "request body must be a JSON object" });
          return;
        }
        parsedReq = decoded as JsonObject;
      } catch (err) {
        sendJson(res, 400, {
          error: `invalid JSON body: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      const model = typeof parsedReq.model === "string" ? parsedReq.model : "unknown";
      const messages: JsonValue = parsedReq.messages !== undefined ? parsedReq.messages : null;
      const isStream = parsedReq.stream === true;
      const t0 = performance.now();

      let upstreamResp: Response;
      let bodyText: string;
      try {
        upstreamResp = await fetch(`${baseUpstream}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsedReq),
        });
        bodyText = await upstreamResp.text();
      } catch (err) {
        sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
        return;
      }

      const latencyMs = performance.now() - t0;

      let responseText = "";
      let usage: TokenUsage;
      if (isStream) {
        const summary = parseSseSummary(bodyText);
        responseText = summary.text;
        usage = summary.usage;
      } else {
        let parsedResp: JsonValue = null;
        try {
          parsedResp = JSON.parse(bodyText) as JsonValue;
        } catch {
          parsedResp = null;
        }
        responseText = extractChatContent(parsedResp);
        usage = extractTokenUsage(parsedResp);
      }

      const pricing = pricingForModel(model);
      const costUsd = estimateCostUsd(pricing, usage);
      const trace: Trace = {
        trace_id: makeSimpleId("tr"),
        case_id: "proxy",
        trial_index: 0,
        final_output: responseText,
        total_latency_ms: latencyMs,
        total_cost_usd: costUsd,
        usage,
        spans: [
          {
            span_id: makeSimpleId("sp"),
            latency_ms: latencyMs,
            started_at: new Date().toISOString(),
            kind: "llm_call",
            model,
            messages,
            response_text: responseText,
            tool_calls: [],
            usage,
            ttft_ms: null,
            cost_usd: costUsd,
            replayed: false,
          },
        ],
        created_at: new Date().toISOString(),
      };

      try {
        state.store.appendTraceJsonl(state.tracesPath, trace);
      } catch {
        // Ignore logging errors so proxying continues, matching Rust behavior.
      }

      res.writeHead(upstreamResp.status, {
        "content-type": isStream ? "text/event-stream" : "application/json",
      });
      res.end(bodyText);
      return;
    }

    sendJson(res, 404, { error: "not found" });
  });
}
