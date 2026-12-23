import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";

import {
  parseToolResults,
  runEvalSuite,
  ToolRegistry,
  ToolResults,
  validateSuite,
  type RunOptions,
} from "../src/replay/index.js";
import {
  Cassette,
  type EvalCase,
  type EvalSuite,
  type JsonValue,
  type RunReport,
} from "../src/trace/index.js";

interface Message {
  role: string;
  content: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
}
interface Body {
  messages: Message[];
  tool_choice?: unknown;
}

const PRICES = new Map([["m", { input_per_million_usd: 1, output_per_million_usd: 10 }]]);
const USAGE = {
  prompt_tokens: 100,
  completion_tokens: 10,
  prompt_tokens_details: { cached_tokens: 20 },
};
/** 80 uncached input tokens and 10 output tokens; cached input is free here. */
const TURN_COST = (80 * 1 + 10 * 10) / 1e6;

const call = (name: string, args: string, id?: string) => ({
  ...(id === undefined ? {} : { id }),
  type: "function",
  function: { name, arguments: args },
});

/** Fake upstream: `reply` gets the request and its number (from 1) and returns the message. */
async function withUpstream(
  reply: (body: Body, hit: number) => object | number | Promise<object>,
  use: (url: string, bodies: Body[]) => Promise<void>,
): Promise<void> {
  const bodies: Body[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
      bodies.push(body);
      void Promise.resolve(reply(body, bodies.length)).then((message) => {
        if (typeof message === "number") {
          res.writeHead(message);
          res.end("failed");
        } else {
          res.end(JSON.stringify({ choices: [{ message }], usage: USAGE }));
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const suiteOf = (evalCase: Partial<EvalCase>, extra: Partial<EvalSuite> = {}): EvalSuite => ({
  name: "s",
  model: "m",
  tool_loop: {},
  cases: [{ id: "a", prompt: "p", ...evalCase }],
  ...extra,
});

function results(...list: Array<[string, JsonValue, JsonValue]>): ToolResults {
  const all = new ToolResults();
  all.add(list.map(([name, args, output]) => ({ name, arguments: args, output, latencyMs: 5 })));
  return all;
}

const run = (
  suite: EvalSuite,
  mode: "record" | "replay" | "hybrid",
  url: string,
  cassette: Cassette,
  options: RunOptions = {},
) => runEvalSuite(suite, mode, url, mode, cassette, undefined, { prices: PRICES, ...options });

/** The parts of a report that a replay must repeat. */
const essence = (report: RunReport) =>
  report.results.map((r) => ({
    id: `${r.case_id}${r.trial_index}`,
    passed: r.passed,
    score: r.score,
    error: r.error,
    outcomes: r.grader_outcomes,
    output: r.trace.final_output,
    usage: r.trace.usage,
    cost: r.trace.total_cost_usd,
    latency: r.trace.total_latency_ms,
    spans: r.trace.spans.map(({ span_id: _id, started_at: _at, replayed: _r, ...rest }) => rest),
  }));

const reload = (cassette: Cassette) =>
  Cassette.fromJSON(JSON.parse(JSON.stringify(cassette.toJSON())));

const DEAD_URL = "http://127.0.0.1:1";

describe("tool loop", () => {
  it("answers parallel calls, grades the last reply, and replays offline", async () => {
    const suite = suiteOf({
      tool_choice: "required",
      graders: [
        { type: "exact_match", expected: "done" },
        { type: "tool_call_sequence", expected_tools: ["lookup", "lookup", "sum"] },
      ],
    });
    const first = {
      role: "assistant",
      content: null,
      reasoning_content: "hm",
      tool_calls: [
        { ...call("lookup", '{"b":2,"a":1}', "x"), extra_content: { signature: "s" } },
        call("lookup", '{"a":2}', "y"),
      ],
    };
    const cas = new Cassette("s");
    let rec: RunReport | undefined;
    await withUpstream(
      (_body, hit) =>
        hit === 1
          ? first
          : hit === 2
            ? { content: "wait", tool_calls: [call("sum", "")] }
            : { content: "done" },
      async (url, bodies) => {
        rec = await run(suite, "record", url, cas, {
          toolResults: results(
            ["lookup", { a: 1, b: 2 }, "one"],
            ["lookup", { a: 2 }, { v: 2 }],
            ["sum", {}, 3],
          ),
        });
        assert.equal(bodies.length, 3);
        assert.deepEqual(bodies[1]!.messages, [
          { role: "user", content: "p" },
          first,
          { role: "tool", tool_call_id: "x", content: "one" },
          { role: "tool", tool_call_id: "y", content: '{"v":2}' },
        ]);
        // The server sent no id, so one is made up.
        const [asked, answered] = bodies[2]!.messages.slice(-2);
        assert.equal((asked!.tool_calls![0] as { id: string }).id, "call_2_1");
        assert.deepEqual(answered, { role: "tool", tool_call_id: "call_2_1", content: "3" });
        assert.deepEqual(
          bodies.map((b) => b.tool_choice),
          ["required", "auto", "auto"],
        );
      },
    );
    const { trace, passed, grader_outcomes } = rec!.results[0]!;
    assert.ok(passed, JSON.stringify(grader_outcomes));
    assert.equal(grader_outcomes.length, 2);
    assert.deepEqual(
      trace.spans.map((s) => s.kind),
      ["llm_call", "tool_call", "tool_call", "llm_call", "tool_call", "llm_call"],
    );
    assert.deepEqual(
      trace.spans.flatMap((s) => (s.kind === "llm_call" ? [(s.messages as unknown[]).length] : [])),
      [1, 4, 6],
      "each span keeps the messages of its own request",
    );
    assert.deepEqual(trace.usage, {
      prompt_tokens: 300,
      completion_tokens: 30,
      cached_prompt_tokens: 60,
    });
    assert.ok(Math.abs(trace.total_cost_usd - 3 * TURN_COST) < 1e-12);

    const rep = await run(suite, "replay", DEAD_URL, reload(cas));
    assert.deepEqual(essence(rep), essence(rec!));
    assert.ok(rep.results[0]!.trace.spans.every((s) => s.replayed));
  });

  it("fails the trial when a call has no recorded result, and runs no handler", async () => {
    const suite = suiteOf({ graders: [{ type: "non_empty" }] });
    const cas = new Cassette("s");
    let rec: RunReport | undefined;
    const invoked: string[] = [];
    const registry = new ToolRegistry();
    registry.register("rm", () => {
      invoked.push("rm");
      return "ok";
    });
    registry.register("broken", () => {
      throw new Error("no disk");
    });
    const message = {
      content: "thinking",
      tool_calls: [call("known", "{}", "1"), call("rm", '{"path":"/"}', "2"), call("bad", "{", "3")],
    };
    await withUpstream(
      () => message,
      async (url, bodies) => {
        const options = { prices: PRICES, toolResults: results(["known", {}, "k"]) };
        rec = await runEvalSuite(suite, "record", url, "r", cas, registry, options);
        assert.equal(bodies.length, 1);
      },
    );
    assert.deepEqual(invoked, []);
    const result = rec!.results[0]!;
    assert.equal(result.passed, false);
    assert.equal(result.error, undefined);
    assert.equal(result.score, 0.5);
    assert.deepEqual(result.grader_outcomes[1], {
      name: "tool_loop",
      passed: false,
      score: 0,
      reason:
        "no recorded result for tool 'rm' with arguments {\"path\":\"/\"}; " +
        "no recorded result for tool 'bad' with arguments \"{\"",
    });
    assert.equal(result.trace.spans.length, 4);
    assert.deepEqual(essence(await run(suite, "replay", DEAD_URL, reload(cas))), essence(rec!));

    // Handlers run only when asked for, and a failing one is graded the same way.
    await withUpstream(
      (_body, hit) =>
        hit === 1
          ? { tool_calls: [call("rm", "{}", "1")] }
          : { tool_calls: [call("broken", "{}", "2")] },
      async (url) => {
        const executed = new Cassette("s");
        const live = await runEvalSuite(suite, "record", url, "r", executed, registry, {
          prices: PRICES,
          executeTools: true,
        });
        assert.deepEqual(invoked, ["rm"]);
        assert.equal(live.results[0]!.grader_outcomes.at(-1)!.reason, "tool 'broken' failed: no disk");
        assert.deepEqual(essence(await run(suite, "replay", DEAD_URL, executed)), essence(live));
        assert.deepEqual(invoked, ["rm"]);
      },
    );
  });

  it("stops at the turn and cost limits", async () => {
    const toolResults = results(["t", {}, "again"]);
    await withUpstream(
      () => ({ content: "", tool_calls: [call("t", "{}", "1")] }),
      async (url, bodies) => {
        const stop = async (suite: EvalSuite) => {
          bodies.length = 0;
          const cas = new Cassette("s");
          const report = await run(suite, "record", url, cas, { toolResults });
          const hits = bodies.length;
          assert.deepEqual(essence(await run(suite, "replay", DEAD_URL, cas)), essence(report));
          const outcomes = report.results[0]!.grader_outcomes;
          assert.equal(report.results[0]!.error, undefined);
          return { hits, reason: outcomes.at(-1)?.reason ?? "" };
        };
        const byDefault = await stop(suiteOf({}));
        assert.equal(byDefault.hits, 8);
        assert.match(byDefault.reason, /limit of 8 turn/);
        assert.equal((await stop(suiteOf({ tool_loop: { max_turns: 3 } }))).hits, 3);
        const cost = await stop(suiteOf({ tool_loop: { max_cost_usd: TURN_COST * 1.5 } }));
        assert.equal(cost.hits, 2);
        assert.match(cost.reason, /cost \$0\.000360 reached the limit of \$0\.000270 after 2 turn/);
      },
    );
  });

  it("leaves suites without a tool loop, and replies without tool calls, as they were", async () => {
    await withUpstream(
      (body) =>
        body.messages[0]!.content === "p"
          ? { content: "text", tool_calls: [call("t", "{}", "1")] }
          : { content: "plain" },
      async (url, bodies) => {
        const graders = [{ type: "tool_call_sequence", expected_tools: ["t"] }];
        const off = [
          suiteOf({ graders }, { tool_loop: undefined }),
          suiteOf({ graders, tool_loop: null }),
        ];
        for (const suite of off) {
          bodies.length = 0;
          const report = await run(suite, "record", url, new Cassette());
          assert.equal(bodies.length, 1);
          assert.ok(report.results[0]!.passed);
          assert.equal(report.results[0]!.trace.spans.length, 1);
        }
        // An older recording of a plain reply still replays after the loop is turned on.
        const old = new Cassette("s");
        const plain = { prompt: "q", graders: [{ type: "non_empty" }] };
        const before = await run(suiteOf(plain, { tool_loop: undefined }), "record", url, old);
        const after = await run(suiteOf(plain), "replay", DEAD_URL, reload(old));
        assert.deepEqual(essence(after), essence(before));
      },
    );
  });

  it("retries a later turn, and keeps the finished turns when it fails for good", async () => {
    const suite = suiteOf({});
    const toolResults = results(["t", {}, "r"]);
    const reply = (failures: number) => (body: Body, hit: number) =>
      body.messages.length === 1
        ? { content: "", tool_calls: [call("t", "{}", "1")] }
        : hit <= failures + 1
          ? 503
          : { content: "done" };
    const options = { toolResults, retries: 1, retryDelayMs: 1 };
    await withUpstream(reply(1), async (url, bodies) => {
      const report = await run(suite, "record", url, new Cassette(), options);
      assert.equal(bodies.length, 3);
      assert.equal(report.results[0]!.trace.final_output, "done");
      assert.equal(report.results[0]!.trace.usage.prompt_tokens, 200);
    });
    await withUpstream(reply(9), async (url) => {
      const cas = new Cassette("s");
      const report = await run(suite, "record", url, cas, options);
      assert.match(report.results[0]!.error ?? "", /status 503/);
      assert.equal(report.results[0]!.trace.usage.prompt_tokens, 100);
      assert.deepEqual(essence(await run(suite, "replay", DEAD_URL, reload(cas))), essence(report));
    });
  });

  it("replays concurrent trials that take different paths in the recorded order", async () => {
    const suite = suiteOf(
      { scripted_tool_calls: [{ id: "s", name: "kv_lookup", arguments: { key: "k" } }] },
      { trials: 6 },
    );
    suite.cases.push({ ...suite.cases[0]!, id: "b" });
    const cas = new Cassette("s");
    let rec: RunReport | undefined;
    await withUpstream(
      async (body, hit) => {
        await new Promise((resolve) => setTimeout(resolve, (hit * 7) % 20));
        // Some trials end at once, some call the scripted tool, some one without a result.
        const next = [{ content: `end ${hit}` }, "kv_lookup", "kv_lookup", "none"][hit % 4]!;
        return typeof next === "string"
          ? { content: `go ${hit}`, tool_calls: [call(next, '{"key":"k"}', `${body.messages.length}`)] }
          : next;
      },
      async (url) => {
        rec = await run(suite, "record", url, cas, { concurrency: 4 });
      },
    );
    assert.ok(rec!.results.some((r) => r.trace.spans.length > 3));
    assert.ok(rec!.results.some((r) => !r.passed));
    for (const concurrency of [1, 5]) {
      const rep = await run(suite, "replay", DEAD_URL, reload(cas), { concurrency });
      assert.deepEqual(essence(rep), essence(rec!));
    }

    // Hybrid: the live model gets its results from the cassette.
    await withUpstream(
      (body) =>
        body.messages.length < 4
          ? { content: "", tool_calls: [call("kv_lookup", '{"key":"k"}', "1")] }
          : { content: String(body.messages.at(-1)!.content) },
      async (url) => {
        const hybrid = await run(suite, "hybrid", url, reload(cas), { concurrency: 4 });
        assert.deepEqual(
          new Set(hybrid.results.map((r) => r.trace.final_output)),
          new Set(['{"key":"k","value":"not_found"}']),
        );
      },
    );
  });

  it("does not record the API key when a tool result contains it", async () => {
    const apiKey = "sk-test-0123456789";
    const cas = new Cassette("s");
    await withUpstream(
      (body) =>
        body.messages.length === 1
          ? { content: "", tool_calls: [call("env", "{}", "1")] }
          : { content: "done" },
      async (url) => {
        const toolResults = results(["env", {}, `KEY=${apiKey}`]);
        const report = await run(suiteOf({}), "record", url, cas, { apiKey, toolResults });
        assert.ok(!JSON.stringify([report, cas.toJSON()]).includes(apiKey));
        const rep = await run(suiteOf({}), "replay", DEAD_URL, cas);
        assert.deepEqual(essence(rep), essence(report));
      },
    );
  });

  it("reads tool results from proxy traces, run reports and cassettes", async () => {
    const history: JsonValue[] = [
      { role: "user", content: "p" },
      { role: "assistant", content: null, tool_calls: [call("t", '{"a":1}', "0"), call("u", "", "1")] },
      { role: "tool", tool_call_id: "1", content: [{ type: "text", text: "u1" }] },
      { role: "tool", tool_call_id: "0", content: "first" },
      // The same id and the same call again, with another result.
      { role: "assistant", content: null, tool_calls: [call("t", '{"a":1}', "0")] },
      { role: "tool", tool_call_id: "0", content: "second" },
    ];
    const trace = (messages: JsonValue) =>
      JSON.stringify({ spans: [{ kind: "llm_call", messages, tool_calls: [] }] });
    // The proxy writes one trace per call, each with the whole conversation so far.
    const jsonl = [1, 4, 6].map((n) => trace(history.slice(0, n))).join("\n") + "\n";
    const other = trace([
      history[1]!,
      { role: "tool", tool_call_id: "0", content: "from another conversation" },
    ]);
    const found = parseToolResults(`${jsonl}${other}\n`);
    assert.deepEqual(
      [0, 1, 2].map((n) => found.get("t", { a: 1 }, n)?.output),
      ["first", "second", "second"],
    );
    assert.equal(found.get("u", {})?.output, "u1");
    assert.equal(found.get("t", { a: 2 }), undefined);
    assert.equal(parseToolResults(trace(history)).get("t", { a: 1 })?.output, "first");

    const cas = new Cassette("s");
    let report: RunReport | undefined;
    await withUpstream(
      (body) =>
        body.messages.length === 1
          ? { content: "", tool_calls: [call("t", '{"a":1}', "1"), call("nope", "{}", "2")] }
          : { content: "done" },
      async (url) => {
        report = await run(suiteOf({}), "record", url, cas, { toolResults: found });
      },
    );
    for (const source of [report, cas]) {
      const parsed = parseToolResults(JSON.stringify(source));
      assert.equal(parsed.get("t", { a: 1 })?.output, "first");
      assert.equal(parsed.get("nope", {}), undefined);
    }
    for (const bad of ["", "nonsense", "[]", "{}", "null", '{"results":[{}]}', `${trace([])}\n{`]) {
      assert.throws(() => parseToolResults(bad), /invalid tool results/, bad);
    }
  });

  it("rejects invalid limits before any call", () => {
    for (const bad of [
      [],
      "on",
      { max_turns: 0 },
      { max_turns: 1.5 },
      { max_turns: null },
      { max_cost_usd: 0 },
      { max_cost_usd: "1" },
      { max_turn: 3 },
    ]) {
      const toolLoop = bad as unknown as EvalSuite["tool_loop"];
      assert.throws(() => validateSuite(suiteOf({}, { tool_loop: toolLoop })), /of the suite/);
      assert.throws(() => validateSuite(suiteOf({ tool_loop: toolLoop })), /of case 'a'/);
    }
    validateSuite(suiteOf({ tool_loop: { max_turns: 2, max_cost_usd: 0.1 } }));
  });
});
