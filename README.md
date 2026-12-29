# verity-eval

LLM/agent eval runner, HTTP record/replay proxy, and CI regression gate in TypeScript (Node.js >= 20, no runtime dependencies). Works with any OpenAI-compatible API including [`ferrite-llm`](../ferrite-llm).

## Quick start

```sh
npm install
npm run build
```

```sh
# Record the baseline: cassette and run report go to baselines/, which you commit
node dist/cli.js run --suite examples/ferrite_suite.json --mode record \
  --upstream http://127.0.0.1:8080 --cassette baselines/cassettes/ferrite.json \
  --store baselines --run-id ferrite
# Recording over an existing cassette needs --force. Hosted APIs: --api-key-env OPENAI_API_KEY

# Offline CI replay and regression gate (exits 1 on regression); works on a fresh checkout
node dist/cli.js run --suite examples/ferrite_suite.json --mode replay \
  --cassette baselines/cassettes/ferrite.json --run-id replay-check
node dist/cli.js gate --baseline baselines/runs/ferrite.json --candidate replay-check --junit .verity/junit.xml

# Diff viewer UI and recording proxy
node dist/cli.js ui --store .verity --port 8090
node dist/cli.js proxy --upstream http://127.0.0.1:8080 --listen 127.0.0.1:8081 --out .verity/traces.jsonl
```

`.verity/` holds local state and is gitignored, so anything a fresh checkout needs must live outside it. Without `--cassette`, recordings go to `baselines/cassettes/default.json`. Earlier versions used `.verity/cassettes/default.json`: move that file, or pass it with `--cassette`. Run reports still go to `.verity/` unless you pass `--store`. Cassettes and run reports contain the prompts and replies in full, so check them before you commit them.

## Results and exit codes

`run` exits 0 when every case ran, 1 when a case could not be completed (it is recorded as failed and the run continues), and 2 on invalid input such as an unknown grader. `gate` also fails when a baseline case is missing from the candidate (`--allow-removed` accepts that), when a run is empty, or when the runs come from different suites. The latency and cost limits are percentages of the baseline, so they are not checked if that is 0; `gate` then prints a note.

`tool_call_sequence` grades the tool calls the model returns, over all turns of a tool loop. Give the case OpenAI `tools` definitions so that it can make them; `scripted_tool_calls` only add context and are not graded.

## Tool loop

By default a trial is one model call, and only that first reply is graded. With `tool_loop`, `run` answers the model's tool calls and calls it again until it replies without any. That last reply is graded, and usage, cost and latency cover all turns. Set it for the whole suite or for one case (which overrides the suite; `null` turns it off):

```json
{ "name": "my-suite", "tool_loop": { "max_turns": 8, "max_cost_usd": 0.05 }, "cases": [] }
```

Both limits are optional and apply to each trial. `max_turns` counts model calls (default 8). `max_cost_usd` stops further calls once the trial has cost that much, so the last call can exceed it (default: no limit).

Tools are not executed. Their results come from recordings, matched by tool name and arguments (the order of object keys does not matter):

- `--tool-results <path>` takes proxy traces, a run report or a cassette, and can be given more than once. The simplest source is your real agent, run once through `verity proxy`.
- In hybrid mode, the results in the cassette are used too.
- The results of the case's own `scripted_tool_calls` also answer the same call by the model.

If the same call was recorded several times, repeated calls in a trial get the results in order, then the last one again. If recordings disagree, the first one given wins.

A trial fails with a `tool_loop` grader outcome when a call has no recorded result, or when a limit is reached while the model still calls tools. The other graders still run, and the exit code stays 0. Record mode saves everything in the cassette, so a replay needs no `--tool-results`. Adding `tool_loop` to a suite whose cassette has tool calls, or raising a limit, needs a new recording.

A `tool_choice` that forces a call applies to the first turn only and becomes `auto` after it. Library users can let `runEvalSuite` run handlers of the `ToolRegistry` for calls without a recorded result with `executeTools: true`.

## Run options

- `--run-id` becomes a file name, so it must not contain `/ \ : * ? " < > |` or be a reserved Windows name such as `CON`.
- `--concurrency <n>` runs up to `n` trials at the same time (default 1). Results and cassettes keep suite order. A replay always runs one at a time, as it waits for nothing. Measured latencies can rise when the upstream is busy, which affects latency graders and the latency gate.
- `--retries <n>` retries network errors, timeouts, 429 and 5xx. The wait doubles each time, or is as long as a `Retry-After` header asks if that is longer, up to 60 seconds.
- `--api-key-env <name>` sends that variable's value as the API key and replaces it with `[redacted]` in recordings and reports. Keys under 8 characters, such as `none` for a local server, are not replaced.

## Prices

Built-in prices cover `gpt-4o`, `gpt-4o-mini` and Claude (one rate, $3 in / $15 out, for every Claude model); local ferrite models are free. Any other model is charged at `gpt-4o-mini` rates with a warning. Give `run` or `proxy` your own prices, in USD per 1M tokens, with `--prices prices.json`:

```json
{
  "my-model": {
    "input_per_million_usd": 1.0,
    "output_per_million_usd": 4.0,
    "cached_input_per_million_usd": 0.1
  }
}
```

Names must match the whole model name (case is ignored) and take precedence over the built-in prices. Without a cached price, cached input costs the same as other input. Costs are stored in the run, so use the same prices for a baseline and its candidate.

## Proxy traces

The proxy passes replies through as they arrive and appends one trace per call, including failed ones: the `error` of the `llm_call` span holds upstream errors, broken streams and client disconnects. A stream reports token usage only if the client sends `"stream_options": {"include_usage": true}`; otherwise the trace counts the text chunks as completion tokens and sets `usage_estimated`.

## Significance

By default the gate fails on any pass rate drop above `--max-pass-drop`; the p-values are only shown. With `--pass-drop-alpha 0.05`, such a drop fails the gate only if its two-proportion z-test gives p < 0.05, and is listed as a note otherwise. The other limits still apply, so raise `--max-regressed` (default 0) as well if single regressed cases should be tolerated. With few trials even large drops are not significant.

## Testing

```sh
npm run typecheck
npm test
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
