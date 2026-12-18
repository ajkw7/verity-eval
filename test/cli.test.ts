import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { defaultTokenUsage, VerityStore } from "../src/trace/index.js";

function runCliProc(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve("dist/cli.js"), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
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
});
