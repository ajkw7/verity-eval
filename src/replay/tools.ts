import {
  Cassette,
  canonicalHash,
  canonicalJson,
  type JsonObject,
  type JsonValue,
  type SerializedCassette,
  type ToolCallInvocation,
  type Trace,
} from "../trace/index.js";

export function asObject(value: JsonValue | undefined): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/** Read one entry of an OpenAI `tool_calls` list. Arguments that are not valid JSON stay text. */
function readToolCall(raw: JsonValue): ToolCallInvocation | null {
  const call = asObject(raw);
  const fn = asObject(call?.function);
  if (typeof fn?.name !== "string") {
    return null;
  }
  let args: JsonValue = fn.arguments ?? null;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args) as JsonValue;
    } catch {
      // Keep the text the model produced.
    }
  }
  return { id: typeof call?.id === "string" ? call.id : "", name: fn.name, arguments: args };
}

/** Read an OpenAI `tool_calls` list, leaving out entries without a function name. */
export function readToolCalls(value: JsonValue | undefined): ToolCallInvocation[] {
  return Array.isArray(value) ? value.map(readToolCall).filter((call) => call !== null) : [];
}

/**
 * Turn a reply with tool calls into the assistant message for the next request, with an id for
 * every call. Other fields are kept, because some providers need their own back (for example
 * signatures). `turn` makes generated ids unique and the same in every replay.
 */
export function assistantToolMessage(
  reply: JsonObject,
  turn: number,
): { message: JsonObject; calls: ToolCallInvocation[] } {
  const calls: ToolCallInvocation[] = [];
  const rawCalls: JsonValue[] = [];
  for (const raw of Array.isArray(reply.tool_calls) ? reply.tool_calls : []) {
    const call = readToolCall(raw);
    if (call) {
      const id = call.id || `call_${turn}_${calls.length + 1}`;
      calls.push({ ...call, id });
      rawCalls.push({ type: "function", ...asObject(raw), id });
    }
  }
  return {
    message: { ...reply, role: "assistant", content: reply.content ?? null, tool_calls: rawCalls },
    calls,
  };
}

/** A tool call as recorded. Calls without arguments are sent as null, "" or {}, which are equal. */
export function toolRequest(name: string, args: JsonValue): JsonObject {
  return { tool: name, arguments: args === null || args === "" ? {} : args };
}

export interface RecordedToolResult {
  name: string;
  arguments: JsonValue;
  output: JsonValue;
  latencyMs: number;
}

function resultKey(name: string, args: JsonValue): string {
  return canonicalHash("tool", toolRequest(name, args));
}

/** Text of a `tool` message, whose content may be a list of parts. */
function messageText(content: JsonValue | undefined): string {
  if (Array.isArray(content)) {
    return content.map((part) => asObject(part)?.text ?? "").join("");
  }
  return typeof content === "string" ? content : "";
}

/** Tool results inside an OpenAI message history, matched to their calls by id. */
function resultsInMessages(messages: JsonValue): RecordedToolResult[] {
  const results: RecordedToolResult[] = [];
  // Some servers use the same ids in every turn, so only the latest calls count.
  let open: ToolCallInvocation[] = [];
  for (const raw of Array.isArray(messages) ? messages : []) {
    const message = asObject(raw);
    if (message?.role === "assistant") {
      open = readToolCalls(message.tool_calls);
    } else if (message?.role === "tool") {
      const index = open.findIndex((call) => call.id === message.tool_call_id);
      if (index !== -1) {
        const [call] = open.splice(index, 1);
        results.push({
          name: call!.name,
          arguments: call!.arguments,
          output: messageText(message.content),
          latencyMs: 0,
        });
      }
    }
  }
  return results;
}

function resultsInTrace(trace: Trace): RecordedToolResult[] {
  const results: RecordedToolResult[] = [];
  let history: JsonValue = null;
  for (const span of trace.spans) {
    if (span.kind === "llm_call") {
      history = span.messages;
    } else if (span.kind === "tool_call" && !span.error) {
      results.push({
        name: span.tool_name,
        arguments: span.arguments,
        output: span.output,
        latencyMs: span.latency_ms ?? 0,
      });
    }
  }
  // Proxy traces have no tool spans; the results are in the messages the client sent.
  return results.length > 0 ? results : resultsInMessages(history);
}

/** Recorded tool results, looked up by tool name and arguments. */
export class ToolResults {
  private readonly byKey = new Map<string, RecordedToolResult[]>();

  /**
   * Add the results of one conversation. If a call is already known, its first results are kept,
   * unless the new ones continue them: each proxy trace repeats the conversation before it.
   */
  add(results: RecordedToolResult[]): void {
    const added = new Map<string, RecordedToolResult[]>();
    for (const result of results) {
      const key = resultKey(result.name, result.arguments);
      added.set(key, [...(added.get(key) ?? []), result]);
    }
    for (const [key, list] of added) {
      const known = this.byKey.get(key) ?? [];
      const continues = known.every(
        (r, i) => i < list.length && canonicalJson(r.output) === canonicalJson(list[i]!.output),
      );
      if (continues) {
        this.byKey.set(key, list);
      }
    }
  }

  addCassette(cassette: Cassette): void {
    const results: RecordedToolResult[] = [];
    for (const entry of [...cassette.entries.values()].flat()) {
      const request = asObject(entry.request);
      const isTool = entry.namespace === "tool" || entry.namespace === "model_tool";
      if (isTool && entry.error === undefined && typeof request?.tool === "string") {
        results.push({
          name: request.tool,
          arguments: request.arguments ?? null,
          output: entry.response,
          latencyMs: entry.latency_ms,
        });
      }
    }
    this.add(results);
  }

  addTrace(trace: Trace): void {
    this.add(resultsInTrace(trace));
  }

  /** Result of the `nth` identical call (from 0), or the last one if fewer were recorded. */
  get(name: string, args: JsonValue, nth = 0): RecordedToolResult | undefined {
    const list = this.byKey.get(resultKey(name, args));
    return list?.[Math.min(nth, list.length - 1)];
  }
}

function isTrace(value: unknown): value is Trace {
  return (
    value !== null &&
    typeof value === "object" &&
    Array.isArray((value as Partial<Trace>).spans) &&
    (value as Partial<Trace>).spans!.every((span) => span !== null && typeof span === "object")
  );
}

/**
 * Add the tool results of a recording to `into`: a cassette, a run report, or proxy traces
 * (JSON Lines). Throws if the text is none of these.
 */
export function parseToolResults(text: string, into = new ToolResults()): ToolResults {
  let whole: unknown;
  try {
    whole = JSON.parse(text);
  } catch {
    // More than one line of traces, or not JSON at all.
  }
  const file = asObject(whole as JsonValue | undefined);
  let traces: unknown[];
  if (file?.entries !== undefined) {
    into.addCassette(Cassette.fromJSON(whole as SerializedCassette));
    return into;
  } else if (file?.results !== undefined) {
    const results: unknown = file.results;
    traces = Array.isArray(results)
      ? results.map((r: { trace?: unknown } | null) => r?.trace)
      : [undefined];
  } else if (whole !== undefined) {
    traces = [whole];
  } else {
    traces = text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return undefined;
        }
      });
  }
  if (traces.length === 0 || !traces.every(isTrace)) {
    throw new Error("invalid tool results: expected a cassette, a run report or JSONL traces");
  }
  for (const trace of traces) {
    into.addTrace(trace);
  }
  return into;
}
