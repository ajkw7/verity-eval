# `verity-eval`

Deterministic LLM & Agent Evaluation, Record/Replay Harness, and CI Regression Gate in pure TypeScript (zero runtime dependencies, Node.js >= 20).

Designed to work standalone with any OpenAI-compatible API or as the companion eval/CI platform for [`ferrite-llm`](../ferrite-llm).

## Features

- **Canonical Trace & Cassette Store (`src/trace`)**:
  - Records LLM calls, tool calls, latency, token usage, and estimated USD cost as structured JSON traces and JSONL logs.
  - Content-addressed **cassettes** keyed by SHA-256 of recursively key-sorted canonical JSON so reordered JSON keys never cause spurious cache misses.
- **Deterministic Record / Replay Engine & Recording Proxy (`src/replay`)**:
  - Three modes: `record`, `replay` (strict offline CI — fails immediately on unrecorded calls with `CACHE_MISS`), and `hybrid` (live LLM + replayed tool outputs).
  - Transparent OpenAI-compatible HTTP proxy (`verity proxy`) forwarding `/v1/chat/completions` (streaming SSE & non-streaming) and `/v1/models` while logging JSONL traces.
- **Statistical Graders & CI Regression Gates (`src/grade`)**:
  - Graders: `exact_match`, `contains`, `regex_match`, `json_valid`, `tool_call_sequence`, `latency_budget`, `token_cost_budget`, `rouge_l_f1`, `non_empty`.
  - Statistics: Wilson 95% confidence intervals, two-proportion z-test p-value, Welch's t-test p-value, and p95 latency deltas.
  - Exits with status code `1` on pass-rate, latency, cost, or per-case regressions; emits terminal summary tables and JUnit XML (`--junit`).
- **CLI & Side-by-Side Diff Web UI (`src/cli.ts`, `src/ui`)**:
  - Zero-runtime-dependency Node.js CLI (`verity`) with a dark-mode HTML/CSS/JS diff viewer (`verity ui`) showing Gate PASS/FAIL banners, KPI delta cards, filterable case lists, inline LCS word diffs, grader results, and trace waterfalls with `LIVE` / `REPLAYED` span badges.

## Development

```sh
npm install
npm run typecheck
npm run build
npm test
```

## Quickstart

### 1. Run against `ferrite-llm` (or any OpenAI-compatible endpoint)

```sh
# Terminal 1: start ferrite-llm
cd ../ferrite-llm
cargo run --release --bin ferrite-serve -- --synthetic tiny --port 8080

# Terminal 2: record baseline cassette & run
cd ../verity-eval
npm run build
node dist/cli.js run \
  --suite examples/ferrite_suite.json \
  --mode record \
  --upstream http://127.0.0.1:8080 \
  --cassette .verity/cassettes/ferrite.json \
  --run-id baseline

# Offline deterministic CI replay (zero network calls to upstream)
node dist/cli.js run \
  --suite examples/ferrite_suite.json \
  --mode replay \
  --cassette .verity/cassettes/ferrite.json \
  --run-id replay-check

# CI regression gate (exits 0 on pass, 1 on regression)
node dist/cli.js gate \
  --baseline baseline \
  --candidate replay-check \
  --junit .verity/junit.xml
```

### 2. Inspect side-by-side diffs in the Web UI

```sh
node dist/cli.js ui --store .verity --port 8090
# Open http://127.0.0.1:8090
```

### 3. Record production/local traffic with the proxy

```sh
node dist/cli.js proxy \
  --upstream http://127.0.0.1:8080 \
  --listen 127.0.0.1:8081 \
  --out .verity/traces.jsonl
```

## License

Apache-2.0
