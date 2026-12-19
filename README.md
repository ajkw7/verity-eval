# `verity-eval`

LLM/agent eval runner, HTTP record/replay proxy, and CI regression gate in TypeScript (Node.js >= 20, no runtime dependencies). Works with any OpenAI-compatible API including [`ferrite-llm`](../ferrite-llm).

```sh
npm install
npm run typecheck
npm run build
npm test
```

```sh
# Record baseline cassette
node dist/cli.js run --suite examples/ferrite_suite.json --mode record \
  --upstream http://127.0.0.1:8080 --cassette .verity/cassettes/ferrite.json --run-id baseline

# Offline CI replay and regression gate (exits 1 on regression)
node dist/cli.js run --suite examples/ferrite_suite.json --mode replay \
  --cassette .verity/cassettes/ferrite.json --run-id replay-check
node dist/cli.js gate --baseline baseline --candidate replay-check --junit .verity/junit.xml

# Diff viewer UI and recording proxy
node dist/cli.js ui --store .verity --port 8090
node dist/cli.js proxy --upstream http://127.0.0.1:8080 --listen 127.0.0.1:8081 --out .verity/traces.jsonl
```
