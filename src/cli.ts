#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  compareRuns,
  type GatePolicy,
  renderJunitXml,
  renderTerminalTable,
} from "./grade/index.js";
import {
  createProxyServer,
  parseReplayMode,
  runEvalSuite,
  ToolRegistry,
} from "./replay/index.js";
import {
  Cassette,
  type EvalSuite,
  runPassedCases,
  runPassRate,
  runTotalCases,
  VerityStore,
} from "./trace/index.js";
import { createUiServer } from "./ui/index.js";

const VERSION = "0.1.0";

const HELP_TEXT = `verity — Deterministic LLM / Agent eval, record/replay & CI regression gate

Usage:
  verity <command> [options]

Commands:
  proxy   Run a transparent OpenAI-compatible recording proxy logging structured JSONL traces
  run     Execute an evaluation suite in record, strict replay, or hybrid mode
  gate    Compare baseline vs candidate runs and exit non-zero on regression
  ui      Serve the embedded side-by-side diff web UI

Global Options:
  -h, --help      Show help
  -V, --version   Show version
`;

const PROXY_HELP = `verity proxy — Run a transparent OpenAI-compatible recording proxy

Options:
  --upstream <url>   Upstream OpenAI-compatible base URL (default: http://127.0.0.1:8080)
  --listen <addr>    Listen host:port (default: 127.0.0.1:8081)
  --out <path>       Output JSONL trace file (default: .verity/traces.jsonl)
  --store <path>     Verity store directory (default: .verity)
  -h, --help         Show help
`;

const RUN_HELP = `verity run — Execute an evaluation suite in record, strict replay, or hybrid mode

Options:
  --suite <path>     Path to evaluation suite JSON (required)
  --mode <mode>      record | replay | hybrid (default: record)
  --upstream <url>   Upstream OpenAI-compatible base URL (default: http://127.0.0.1:8080)
  --cassette <path>  Cassette file path (default: .verity/cassettes/default.json)
  --run-id <id>      Identifier for this run (required)
  --store <path>     Verity store directory (default: .verity)
  -h, --help         Show help
`;

const GATE_HELP = `verity gate — Compare baseline vs candidate runs and exit non-zero on regression

Options:
  --baseline <id>              Baseline run ID or path (required)
  --candidate <id>             Candidate run ID or path (required)
  --store <path>               Verity store directory (default: .verity)
  --min-pass-rate <num>        Minimum candidate pass rate 0..1 (default: 0.0)
  --max-pass-drop <num>        Max pass rate drop 0..1 (default: 0.05)
  --max-p95-latency-pct <num>  Max p95 latency increase % (default: 25.0)
  --max-cost-pct <num>         Max total cost increase % (default: 25.0)
  --max-regressed <num>        Max regressed cases (default: 0)
  --junit <path>               Write JUnit XML report to path
  -h, --help                   Show help
`;

const UI_HELP = `verity ui — Serve the embedded side-by-side diff web UI

Options:
  --store <path>   Verity store directory (default: .verity)
  --host <host>    Bind host (default: 127.0.0.1)
  --port <port>    Bind port (default: 8090)
  -h, --help       Show help
`;

export function parseHostPort(listen: string): { host: string; port: number } {
  const trimmed = listen.trim();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) {
      throw new Error(`invalid listen address: ${listen}`);
    }
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest.startsWith(":")) {
      throw new Error(`invalid listen address: ${listen}`);
    }
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`invalid port in listen address: ${listen}`);
    }
    return { host, port };
  }

  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx === -1) {
    throw new Error(`invalid listen address (expected host:port): ${listen}`);
  }
  const host = trimmed.slice(0, colonIdx) || "127.0.0.1";
  const port = Number(trimmed.slice(colonIdx + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port in listen address: ${listen}`);
  }
  return { host, port };
}

function parseNumberFlag(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`invalid numeric value for --${name}: ${raw}`);
  }
  return n;
}

function parseIntFlag(name: string, raw: string | undefined, fallback: number): number {
  const n = parseNumberFlag(name, raw, fallback);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid non-negative integer for --${name}: ${raw}`);
  }
  return n;
}

export async function runCli(argv: string[]): Promise<number> {
  const first = argv[0];
  if (!first || first === "-h" || first === "--help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (first === "-V" || first === "--version") {
    process.stdout.write(`verity ${VERSION}\n`);
    return 0;
  }

  const rest = argv.slice(1);

  try {
    switch (first) {
      case "proxy": {
        const { values } = parseArgs({
          args: rest,
          options: {
            upstream: { type: "string", default: "http://127.0.0.1:8080" },
            listen: { type: "string", default: "127.0.0.1:8081" },
            out: { type: "string", default: ".verity/traces.jsonl" },
            store: { type: "string", default: ".verity" },
            help: { type: "boolean", short: "h", default: false },
          },
          strict: true,
        });
        if (values.help) {
          process.stdout.write(PROXY_HELP);
          return 0;
        }
        const upstream = values.upstream ?? "http://127.0.0.1:8080";
        const listen = values.listen ?? "127.0.0.1:8081";
        const out = values.out ?? ".verity/traces.jsonl";
        const storeDir = values.store ?? ".verity";
        const { host, port } = parseHostPort(listen);

        const server = createProxyServer({
          upstreamUrl: upstream,
          tracesPath: out,
          store: new VerityStore(storeDir),
        });

        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, host, () => {
            server.off("error", reject);
            process.stdout.write(
              `verity proxy listening on http://${host}:${port} -> ${upstream} (traces: ${out})\n`,
            );
            resolve();
          });
        });

        await new Promise<void>((resolve) => {
          const shutdown = () => {
            server.close(() => resolve());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return 0;
      }

      case "run": {
        const { values } = parseArgs({
          args: rest,
          options: {
            suite: { type: "string" },
            mode: { type: "string", default: "record" },
            upstream: { type: "string", default: "http://127.0.0.1:8080" },
            cassette: { type: "string", default: ".verity/cassettes/default.json" },
            "run-id": { type: "string" },
            store: { type: "string", default: ".verity" },
            help: { type: "boolean", short: "h", default: false },
          },
          strict: true,
        });
        if (values.help) {
          process.stdout.write(RUN_HELP);
          return 0;
        }
        if (!values.suite) {
          throw new Error("missing required option: --suite");
        }
        const runId = values["run-id"];
        if (!runId) {
          throw new Error("missing required option: --run-id");
        }
        const storeDir = values.store ?? ".verity";
        const cassettePath = values.cassette ?? ".verity/cassettes/default.json";
        const upstream = values.upstream ?? "http://127.0.0.1:8080";
        const replayMode = parseReplayMode(values.mode ?? "record");

        const store = new VerityStore(storeDir);
        const rawSuite = fs.readFileSync(values.suite, "utf8");
        const evalSuite = JSON.parse(rawSuite) as EvalSuite;

        const cas =
          replayMode === "replay" || replayMode === "hybrid"
            ? store.loadCassette(cassettePath)
            : new Cassette(evalSuite.name);
        const registry = new ToolRegistry();
        const report = await runEvalSuite(evalSuite, replayMode, upstream, runId, cas, registry);

        if (replayMode === "record") {
          store.saveCassette(cassettePath, cas);
        }
        const savedPath = store.saveRun(report);
        process.stdout.write(
          `verity run complete: run_id=${report.run_id} mode=${report.mode} passed=${runPassedCases(report)}/${runTotalCases(report)} (${(runPassRate(report) * 100.0).toFixed(1)}%) saved=${savedPath}\n`,
        );
        return 0;
      }

      case "gate": {
        const { values } = parseArgs({
          args: rest,
          options: {
            baseline: { type: "string" },
            candidate: { type: "string" },
            store: { type: "string", default: ".verity" },
            "min-pass-rate": { type: "string" },
            "max-pass-drop": { type: "string" },
            "max-p95-latency-pct": { type: "string" },
            "max-cost-pct": { type: "string" },
            "max-regressed": { type: "string" },
            junit: { type: "string" },
            help: { type: "boolean", short: "h", default: false },
          },
          strict: true,
        });
        if (values.help) {
          process.stdout.write(GATE_HELP);
          return 0;
        }
        if (!values.baseline) {
          throw new Error("missing required option: --baseline");
        }
        if (!values.candidate) {
          throw new Error("missing required option: --candidate");
        }

        const store = new VerityStore(values.store ?? ".verity");
        const bRun = store.loadRun(values.baseline);
        const cRun = store.loadRun(values.candidate);
        const policy: GatePolicy = {
          min_pass_rate: parseNumberFlag("min-pass-rate", values["min-pass-rate"], 0.0),
          max_pass_rate_drop: parseNumberFlag("max-pass-drop", values["max-pass-drop"], 0.05),
          max_p95_latency_increase_pct: parseNumberFlag(
            "max-p95-latency-pct",
            values["max-p95-latency-pct"],
            25.0,
          ),
          max_cost_increase_pct: parseNumberFlag("max-cost-pct", values["max-cost-pct"], 25.0),
          max_regressed_cases: parseIntFlag("max-regressed", values["max-regressed"], 0),
        };
        const gateReport = compareRuns(bRun, cRun, policy);
        process.stdout.write(renderTerminalTable(gateReport));

        if (values.junit) {
          const parent = path.dirname(values.junit);
          if (parent && parent !== ".") {
            fs.mkdirSync(parent, { recursive: true });
          }
          fs.writeFileSync(values.junit, renderJunitXml(gateReport), "utf8");
          process.stdout.write(`wrote JUnit XML to ${values.junit}\n`);
        }

        return gateReport.passed ? 0 : 1;
      }

      case "ui": {
        const { values } = parseArgs({
          args: rest,
          options: {
            store: { type: "string", default: ".verity" },
            host: { type: "string", default: "127.0.0.1" },
            port: { type: "string", default: "8090" },
            help: { type: "boolean", short: "h", default: false },
          },
          strict: true,
        });
        if (values.help) {
          process.stdout.write(UI_HELP);
          return 0;
        }
        const host = values.host ?? "127.0.0.1";
        const port = parseIntFlag("port", values.port, 8090);
        if (port > 65535) {
          throw new Error(`invalid port: ${port}`);
        }
        const server = createUiServer({
          store: new VerityStore(values.store ?? ".verity"),
        });

        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, host, () => {
            server.off("error", reject);
            process.stdout.write(`verity ui listening on http://${host}:${port}\n`);
            resolve();
          });
        });

        await new Promise<void>((resolve) => {
          const shutdown = () => {
            server.close(() => resolve());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return 0;
      }

      default:
        throw new Error(`unknown command: ${first}`);
    }
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

function isMainModule(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const resolvedEntry = fs.realpathSync(entryArg);
    const resolvedSelf = fs.realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === "win32") {
      return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
