import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { defaultTokenUsage, VerityStore } from "../src/trace/index.js";

function runCliProc(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve("dist/cli.js"), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
      cwd,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

describe("verity CLI", () => {
  it("records to a default cassette outside .verity/ and points to one at the old default", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-cli-default-"));
    const mock = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"status":"ok"}' } }] }));
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const { port } = mock.address() as AddressInfo;
    const suite = path.resolve("examples/ferrite_suite.json");
    const run = (mode: string) =>
      runCliProc(
        ["run", "--suite", suite, "--mode", mode, "--upstream", `http://127.0.0.1:${port}`, "--run-id", mode],
        {},
        tmp,
      );
    const current = path.join(tmp, "baselines", "cassettes", "default.json");
    const old = path.join(tmp, ".verity", "cassettes", "default.json");
    try {
      const rec = await run("record");
      assert.equal(rec.code, 0, rec.stderr);
      assert.ok(fs.existsSync(current));
      assert.ok(!fs.existsSync(old));
      const rep = await run("replay");
      assert.equal(rep.code, 0, rep.stderr);

      fs.renameSync(current, old);
      const moved = await run("replay");
      assert.equal(moved.code, 2);
      assert.match(moved.stderr, /\.verity\/cassettes\/default\.json, which exists/);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs help, record, offline replay, gate pass with JUnit XML, gate fail, and invalid args", async () => {
    const help = await runCliProc(["--help"]);
    assert.equal(help.code, 0);
    assert.ok(help.stdout.includes("proxy"));
    assert.ok(help.stdout.includes("run"));
    assert.ok(help.stdout.includes("gate"));
    assert.ok(help.stdout.includes("ui"));

    const bad = await runCliProc(["bogus"]);
    assert.equal(bad.code, 2);
    assert.ok(bad.stderr.includes("error:"));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-cli-test-"));
    const cassettePath = path.join(tmp, "cassettes", "ferrite.json");
    const junitPath = path.join(tmp, "reports", "junit.xml");

    const mock = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            response_format?: unknown;
          };
          const content = body.response_format ? '{"status":"ok"}' : "all systems go";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [{ message: { content } }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const addr = mock.address() as AddressInfo;
    const upstreamUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const rec = await runCliProc([
        "run",
        "--suite",
        "examples/ferrite_suite.json",
        "--mode",
        "record",
        "--upstream",
        upstreamUrl,
        "--cassette",
        cassettePath,
        "--run-id",
        "baseline",
        "--store",
        tmp,
      ]);
      assert.equal(rec.code, 0, rec.stderr);
      assert.ok(rec.stdout.includes("passed=2/2"));
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }

    try {
      const rep = await runCliProc([
        "run",
        "--suite",
        "examples/ferrite_suite.json",
        "--mode",
        "replay",
        "--cassette",
        cassettePath,
        "--run-id",
        "replay-check",
        "--store",
        tmp,
      ]);
      assert.equal(rep.code, 0, rep.stderr);
      assert.ok(rep.stdout.includes("passed=2/2"));

      const gatePass = await runCliProc([
        "gate",
        "--baseline",
        "baseline",
        "--candidate",
        "replay-check",
        "--store",
        tmp,
        "--junit",
        junitPath,
      ]);
      assert.equal(gatePass.code, 0, gatePass.stderr);
      assert.ok(gatePass.stdout.includes("PASS"));
      assert.ok(fs.existsSync(junitPath));
      assert.ok(fs.readFileSync(junitPath, "utf8").includes("<testsuite"));

      // Save a regressed candidate run and assert exit code 1.
      const store = new VerityStore(tmp);
      const baseRun = store.loadRun("baseline");
      store.saveRun({
        ...baseRun,
        run_id: "regressed",
        results: baseRun.results.map((r, idx) =>
          idx === 0
            ? {
                ...r,
                passed: false,
                score: 0,
                trace: { ...r.trace, final_output: "", usage: defaultTokenUsage() },
              }
            : r,
        ),
      });

      const gateFail = await runCliProc([
        "gate",
        "--baseline",
        "baseline",
        "--candidate",
        "regressed",
        "--store",
        tmp,
      ]);
      assert.equal(gateFail.code, 1);
      assert.ok(gateFail.stdout.includes("FAIL"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exits 2 on bad input, protects cassettes, and reports failed cases with exit 1", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-cli-test-"));
    const cassette = path.join(tmp, "c.json");
    const suitePath = path.join(tmp, "suite.json");
    const writeSuite = (graders: unknown[], ids = ["a", "b"]) =>
      fs.writeFileSync(
        suitePath,
        JSON.stringify({ name: "s", cases: ids.map((id) => ({ id, prompt: id, graders })) }),
      );
    const auth: Array<string | undefined> = [];
    let status = 200;
    const mock = http.createServer((req, res) => {
      auth.push(req.headers.authorization);
      req.resume();
      res.writeHead(status);
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const upstream = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
    const run = (extra: string[], env: NodeJS.ProcessEnv = {}) =>
      runCliProc(
        ["run", "--suite", suitePath, "--upstream", upstream, "--cassette", cassette]
          .concat(["--store", tmp, "--run-id", "r"], extra),
        env,
      );
    try {
      writeSuite([{ type: "contians", substring: "x" }]);
      const badGrader = await run([]);
      assert.equal(badGrader.code, 2);
      assert.match(badGrader.stderr, /unknown or invalid grader/);
      writeSuite([], ["a", "a"]);
      assert.equal((await run([])).code, 2);
      writeSuite([{ type: "non_empty" }]);
      assert.equal((await run(["--mode", "rplay"])).code, 2);
      const noKey = await run(["--api-key-env", "VERITY_TEST_KEY"], { VERITY_TEST_KEY: "" });
      assert.equal(noKey.code, 2);
      assert.equal(auth.length, 0, "no live call on invalid input");

      const withKey = ["--api-key-env", "VERITY_TEST_KEY"];
      const rec = await run(withKey, { VERITY_TEST_KEY: "sk-cli-secret" });
      assert.equal(rec.code, 0, rec.stderr);
      assert.deepEqual(auth, ["Bearer sk-cli-secret", "Bearer sk-cli-secret"]);
      const recorded = fs.readFileSync(cassette, "utf8");
      assert.ok(!recorded.includes("sk-cli-secret"));

      assert.doesNotMatch(rec.stderr, /not redacted/);
      const placeholder = await run(["--mode", "hybrid", ...withKey], { VERITY_TEST_KEY: "none" });
      assert.equal(placeholder.code, 0, placeholder.stderr);
      assert.match(placeholder.stderr, /VERITY_TEST_KEY is shorter than 8 characters/);

      const again = await run([]);
      assert.equal(again.code, 2);
      assert.match(again.stderr, /--force/);
      assert.equal(fs.readFileSync(cassette, "utf8"), recorded);

      status = 500;
      const failed = await run(["--force", "--retries", "0", "--timeout", "5000"]);
      assert.equal(failed.code, 1);
      assert.match(failed.stdout, /passed=0\/2/);
      assert.match(failed.stderr, /b#t0: upstream returned status 500/);
      assert.equal(new VerityStore(tmp).loadRun("r").results.length, 2);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects bad run ids before any call, takes prices, and warns about unknown models", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-cli-test-"));
    const suitePath = path.join(tmp, "suite.json");
    const pricesPath = path.join(tmp, "prices.json");
    fs.writeFileSync(
      suitePath,
      JSON.stringify({ name: "s", model: "mystery", cases: [{ id: "a", prompt: "p" }] }),
    );
    let hits = 0;
    const mock = http.createServer((req, res) => {
      hits += 1;
      req.resume();
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
        }),
      );
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const upstream = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
    const store = path.join(tmp, "store");
    const run = (id: string, extra: string[] = []) =>
      runCliProc(
        ["run", "--suite", suitePath, "--upstream", upstream, "--store", store, "--run-id", id]
          .concat(["--force", "--cassette", path.join(tmp, "c.json")], extra),
      );
    const cost = (id: string) =>
      new VerityStore(store).loadRun(id).results[0]!.trace.total_cost_usd;
    try {
      for (const id of ["../../escaped", "..\\escaped", "C:escaped", "NUL"]) {
        const bad = await run(id);
        assert.equal(bad.code, 2, id);
        assert.match(bad.stderr, /invalid run id/);
      }
      assert.equal((await run("r", ["--concurrency", "0"])).code, 2);
      fs.writeFileSync(pricesPath, '{"mystery":{}}');
      assert.equal((await run("r", ["--prices", pricesPath])).code, 2);
      assert.equal(hits, 0);

      const unknown = await run("unknown");
      assert.equal(unknown.code, 0, unknown.stderr);
      assert.match(unknown.stderr, /warning: no price known for model 'mystery'/);
      assert.ok(Math.abs(cost("unknown") - 0.15) < 1e-9);

      fs.writeFileSync(
        pricesPath,
        '{"mystery":{"input_per_million_usd":7,"output_per_million_usd":1}}',
      );
      const priced = await run("priced", ["--prices", pricesPath, "--concurrency", "2"]);
      assert.equal(priced.code, 0);
      assert.equal(priced.stderr, "");
      assert.equal(cost("priced"), 7);

      const gate = ["gate", "--baseline", "priced", "--candidate", "priced", "--store", store];
      assert.equal((await runCliProc([...gate, "--pass-drop-alpha", "0.05"])).code, 0);
      assert.equal((await runCliProc([...gate, "--pass-drop-alpha", "5"])).code, 2);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("answers tool calls from --tool-results and replays without them", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-cli-tools-"));
    const mock = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString("utf8")));
      req.on("end", () => {
        const { messages } = JSON.parse(body) as { messages: Array<{ content: string }> };
        const tool_calls = [{ id: "1", function: { name: "t", arguments: '{"a":1}' } }];
        const message =
          messages.length === 1 ? { tool_calls } : { content: `got ${messages.at(-1)!.content}` };
        res.end(JSON.stringify({ choices: [{ message }] }));
      });
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const upstream = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
    const suite = path.join(tmp, "suite.json");
    const traces = path.join(tmp, "traces.jsonl");
    const graders = [{ type: "exact_match", expected: "got 42" }];
    fs.writeFileSync(
      suite,
      JSON.stringify({ name: "s", model: "local", tool_loop: {}, cases: [{ id: "a", prompt: "p", graders }] }),
    );
    const span = { kind: "tool_call", tool_name: "t", arguments: { a: 1 }, output: "42" };
    fs.writeFileSync(traces, `${JSON.stringify({ spans: [span] })}\n`);
    const run = (id: string, mode: string, extra: string[]) =>
      runCliProc([
        "run", "--suite", suite, "--mode", mode, "--upstream", upstream, "--run-id", id,
        "--store", tmp, "--cassette", path.join(tmp, `${mode}.json`), ...extra,
      ]);
    try {
      const without = await run("without", "record", []);
      assert.equal(without.code, 0, without.stderr);
      assert.match(without.stdout, /passed=0\/1/);
      const bad = await run("bad", "record", ["--force", "--tool-results", suite]);
      assert.equal(bad.code, 2);
      assert.match(bad.stderr, /--tool-results .*invalid tool results/);
      const rec = await run("rec", "record", ["--force", "--tool-results", traces]);
      assert.match(rec.stdout, /passed=1\/1/, rec.stderr);
      fs.renameSync(path.join(tmp, "record.json"), path.join(tmp, "replay.json"));
      const rep = await run("rep", "replay", ["--tool-results", traces]);
      assert.match(rep.stdout, /passed=1\/1/, rep.stderr);
      assert.match(rep.stderr, /warning: --tool-results is not used in replay mode/);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs the README record, replay and gate commands on a checkout without .verity", async () => {
    const readme = fs.readFileSync("README.md", "utf8").replaceAll("\\\n", " ");
    const command = (pattern: RegExp): string[] => {
      const line = readme.split(/\r?\n/).find((l) => l.startsWith("node dist") && pattern.test(l));
      assert.ok(line, `README has no command matching ${pattern}`);
      return line.trim().split(/\s+/).slice(2);
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verity-cli-test-"));
    const cli = path.resolve("dist/cli.js");
    fs.cpSync("examples", path.join(tmp, "examples"), { recursive: true });
    const mock = http.createServer((req, res) => {
      req.resume();
      res.end(JSON.stringify({ choices: [{ message: { content: '{"status":"ok"}' } }] }));
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    const upstream = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
    const exec = (args: string[]) =>
      new Promise<number | null>((resolve) => {
        spawn(process.execPath, [cli, ...args], { cwd: tmp, stdio: "ignore" }).on("close", resolve);
      });
    try {
      const record = command(/--mode record/);
      record[record.indexOf("--upstream") + 1] = upstream;
      assert.equal(await exec(record), 0);
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }
    try {
      // What git would not carry over to a fresh checkout.
      fs.rmSync(path.join(tmp, ".verity"), { recursive: true, force: true });
      assert.equal(await exec(command(/--mode replay/)), 0);
      assert.equal(await exec(command(/ gate /)), 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
