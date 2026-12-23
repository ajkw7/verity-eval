import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { performance } from "node:perf_hooks";

import { parseRequestUrl } from "../http.js";
import {
  defaultTokenUsage,
  estimateCostUsd,
  type JsonObject,
  type JsonValue,
  type PriceTable,
  resolvePricing,
  type TokenUsage,
  type ToolCallInvocation,
  type Trace,
  unknownModelWarning,
  type VerityStore,
} from "../trace/index.js";
import { extractChatContent, extractTokenUsage, extractToolCalls, redactSecret } from "./replay.js";

export interface ProxyState {
  upstreamUrl: string;
  tracesPath: string;
  store: VerityStore;
  /** Custom model prices, which take precedence over the built-in ones. */
  prices?: PriceTable;
  /** Called once for each model without a known price. */
  onWarning?: (message: string) => void;
}

export interface SseSummary {
  text: string;
  toolCalls: ToolCallInvocation[];
  usage: TokenUsage;
  /** True when the stream had no usage and `usage` only counts the text chunks. */
  usageEstimated: boolean;
  /** Error sent inside the stream, as JSON or text. */
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Collects the reply of a streamed chat completion from text that arrives in any pieces. */
class SseCollector {
  /** True once the first text or tool call of the reply has arrived. */
  hasOutput = false;
  private pending = "";
  private done = false;
  private text = "";
  private textChunks = 0;
  private usage: TokenUsage | undefined;
  private error: string | undefined;
  private readonly calls: Array<{ index?: number; id: string; name: string; args: string }> = [];

  push(chunk: string): void {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) {
      this.readLine(line);
    }
  }

  finish(): SseSummary {
    this.readLine(this.pending);
    this.pending = "";
    const toolCalls = this.calls.map(({ id, name, args }) => ({
      id,
      type: "function",
      function: { name, arguments: args },
    }));
    return {
      text: this.text,
      toolCalls: extractToolCalls({ choices: [{ message: { tool_calls: toolCalls } }] }),
      usage: this.usage ?? { ...defaultTokenUsage(), completion_tokens: this.textChunks },
      usageEstimated: this.usage === undefined,
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  private readLine(line: string): void {
    if (this.done || !line.startsWith("data:")) {
      return;
    }
    const data = line.slice("data:".length).trim();
    if (data === "[DONE]") {
      this.done = true;
      return;
    }
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(data));
    } catch {
      return; // Ignore malformed SSE chunks.
    }
    if (!event) {
      return;
    }
    if (event.error !== undefined && event.error !== null) {
      this.error ??= typeof event.error === "string" ? event.error : JSON.stringify(event.error);
    }
    // Sent once at the end, or as a running total with every chunk.
    if (asRecord(event.usage)) {
      this.usage = extractTokenUsage(event as JsonObject);
    }
    // Like the non-streaming path, record only the first of several choices.
    const choices = Array.isArray(event.choices) ? event.choices.map(asRecord) : [];
    const delta = asRecord(choices.find((c) => c && (c.index ?? 0) === 0)?.delta);
    if (typeof delta?.content === "string") {
      this.text += delta.content;
      this.textChunks += 1;
      this.hasOutput ||= delta.content !== "";
    }
    for (const raw of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
      const part = asRecord(raw);
      if (part) {
        this.addToolCallPart(part);
        this.hasOutput = true;
      }
    }
  }

  private addToolCallPart(part: Record<string, unknown>): void {
    const id = typeof part.id === "string" ? part.id : "";
    const index = typeof part.index === "number" ? part.index : undefined;
    const last = this.calls.at(-1);
    // Some servers leave out the index; there a new id starts a new call.
    let call =
      index !== undefined
        ? this.calls.find((c) => c.index === index)
        : id === "" || id === last?.id
          ? last
          : undefined;
    if (!call) {
      call = { index, id: "", name: "", args: "" };
      this.calls.push(call);
    }
    call.id ||= id;
    const fn = asRecord(part.function);
    // Normally sent once, but some servers repeat the name with every part.
    if (typeof fn?.name === "string" && fn.name !== call.name) {
      call.name += fn.name;
    }
    if (typeof fn?.arguments === "string") {
      call.args += fn.arguments;
    } else if (asRecord(fn?.arguments)) {
      call.args = JSON.stringify(fn?.arguments);
    }
  }
}

export function parseSseSummary(sse: string): SseSummary {
  const collector = new SseCollector();
  collector.push(sse);
  return collector.finish();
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

/** Message of an error with its cause, where `fetch` puts the actual reason. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  return err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message;
}

const EMPTY_REPLY: SseSummary = {
  text: "",
  toolCalls: [],
  usage: defaultTokenUsage(),
  usageEstimated: false,
};

function parseJsonReply(bodyText: string): SseSummary {
  let parsed: JsonValue = null;
  let error: string | undefined;
  try {
    parsed = JSON.parse(bodyText) as JsonValue;
  } catch {
    error = "upstream reply is not valid JSON";
  }
  return {
    text: extractChatContent(parsed),
    toolCalls: extractToolCalls(parsed),
    usage: extractTokenUsage(parsed),
    usageEstimated: false,
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * Transparent OpenAI-compatible recording proxy that forwards `/v1/chat/completions`
 * (streaming & non-streaming) and appends structured `Trace` entries to JSONL.
 */
export function createProxyServer(state: ProxyState): http.Server {
  const warnedModels = new Set<string>();
  const baseUpstream = state.upstreamUrl.replace(/\/+$/, "");

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const reqUrl = parseRequestUrl(req.url);
    if (!reqUrl) {
      sendJson(res, 400, { error: "invalid request URL" });
      return;
    }
    const pathname = reqUrl.pathname;
    // Forwarded to the upstream only; it never reaches the trace file.
    const authorization = req.headers.authorization;
    const authHeaders: Record<string, string> = authorization ? { authorization } : {};

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok", proxy: "verity-eval" });
      return;
    }

    if (method === "GET" && pathname === "/v1/models") {
      try {
        const upstreamResp = await fetch(`${baseUpstream}/v1/models`, { headers: authHeaders });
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
      const startedAt = new Date().toISOString();

      const record = (reply: SseSummary, ttftMs: number | null): void => {
        const latencyMs = performance.now() - t0;
        const { pricing, known } = resolvePricing(model, state.prices);
        if (!known && !warnedModels.has(model)) {
          warnedModels.add(model);
          state.onWarning?.(unknownModelWarning(model));
        }
        const costUsd = estimateCostUsd(pricing, reply.usage);
        const trace: Trace = {
          trace_id: makeSimpleId("tr"),
          case_id: "proxy",
          trial_index: 0,
          final_output: reply.text,
          total_latency_ms: latencyMs,
          total_cost_usd: costUsd,
          usage: reply.usage,
          spans: [
            {
              span_id: makeSimpleId("sp"),
              latency_ms: latencyMs,
              started_at: startedAt,
              kind: "llm_call",
              model,
              messages,
              response_text: reply.text,
              tool_calls: reply.toolCalls,
              usage: reply.usage,
              ttft_ms: ttftMs,
              cost_usd: costUsd,
              replayed: false,
              ...(reply.usageEstimated ? { usage_estimated: true } : {}),
              ...(reply.error === undefined ? {} : { error: reply.error }),
            },
          ],
          created_at: new Date().toISOString(),
        };
        try {
          const secret = authorization?.replace(/^\S+\s+/, "");
          state.store.appendTraceJsonl(state.tracesPath, redactSecret(trace, secret));
        } catch {
          // Ignore logging errors so proxying continues, matching Rust behavior.
        }
      };

      // Stop the upstream call when the client goes away before the response is complete.
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) {
          abort.abort();
        }
      });
      const failure = (err: unknown): string =>
        abort.signal.aborted ? "client disconnected" : `upstream request failed: ${describe(err)}`;

      let upstreamResp: Response;
      try {
        upstreamResp = await fetch(`${baseUpstream}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeaders },
          body: JSON.stringify(parsedReq),
          signal: abort.signal,
        });
      } catch (err) {
        record({ ...EMPTY_REPLY, error: failure(err) }, null);
        sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
        return;
      }

      const contentType = upstreamResp.headers.get("content-type");
      // An error reply to a streaming request is normally plain JSON.
      const isSse = contentType
        ? contentType.toLowerCase().includes("text/event-stream")
        : isStream && upstreamResp.ok;
      const retryAfter = upstreamResp.headers.get("retry-after");
      res.writeHead(upstreamResp.status, {
        "content-type": contentType ?? (isSse ? "text/event-stream" : "application/json"),
        ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
      });
      res.flushHeaders();

      const collector = isSse ? new SseCollector() : undefined;
      // Keeps characters that are split across chunks together. Only the trace uses this text;
      // the client gets the original bytes.
      const decoder = new TextDecoder();
      let bodyText = "";
      let ttftMs: number | null = null;
      let streamError: string | undefined;
      const collect = (text: string): void => {
        if (!collector) {
          bodyText += text;
          return;
        }
        collector.push(text);
        if (ttftMs === null && collector.hasOutput) {
          ttftMs = performance.now() - t0;
        }
      };
      try {
        for await (const chunk of upstreamResp.body ?? []) {
          collect(decoder.decode(chunk, { stream: true }));
          if (!res.write(chunk)) {
            await once(res, "drain", { signal: abort.signal });
          }
        }
      } catch (err) {
        streamError = failure(err);
      }
      collect(decoder.decode());

      const reply = collector ? collector.finish() : parseJsonReply(bodyText);
      if (!upstreamResp.ok) {
        const detail = collector ? (reply.error ?? reply.text) : bodyText;
        reply.error = `upstream returned status ${upstreamResp.status}: ${detail}`;
        reply.usageEstimated = false;
      }
      if (streamError !== undefined) {
        reply.error = reply.error === undefined ? streamError : `${reply.error} (${streamError})`;
      }
      record(reply, ttftMs);

      if (streamError === undefined) {
        res.end();
      } else {
        // Break the connection, so that the client does not take the partial reply as complete.
        res.destroy();
      }
      return;
    }

    sendJson(res, 404, { error: "not found" });
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
      } else {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}
