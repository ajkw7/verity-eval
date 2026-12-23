import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { parseRequestUrl } from "../http.js";
import { compareRuns, defaultGatePolicy } from "../grade/index.js";
import {
  runPassedCases,
  runPassRate,
  runTotalCases,
  runTotalCostUsd,
  type VerityStore,
} from "../trace/index.js";

export interface UiState {
  store: VerityStore;
}

export function loadIndexHtml(): string {
  const sameDir = fileURLToPath(new URL("./index.html", import.meta.url));
  if (fs.existsSync(sameDir)) {
    return fs.readFileSync(sameDir, "utf8");
  }
  const fallback = fileURLToPath(new URL("../../../src/ui/index.html", import.meta.url));
  return fs.readFileSync(fallback, "utf8");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createUiServer(state: UiState): http.Server {
  const indexHtml = loadIndexHtml();

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const method = req.method ?? "GET";
    const reqUrl = parseRequestUrl(req.url);
    if (!reqUrl) {
      sendJson(res, 400, { error: "invalid request URL" });
      return;
    }
    const pathname = reqUrl.pathname;

    if (method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    if (pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(indexHtml);
      return;
    }

    if (pathname === "/api/runs") {
      try {
        const runs = state.store.listRuns();
        const summaries = runs.map((r) => ({
          run_id: r.run_id,
          suite_name: r.suite_name,
          model: r.model,
          mode: r.mode,
          created_at: r.created_at,
          total_cases: runTotalCases(r),
          passed_cases: runPassedCases(r),
          pass_rate: runPassRate(r),
          total_cost_usd: runTotalCostUsd(r),
        }));
        sendJson(res, 200, summaries);
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (pathname.startsWith("/api/runs/")) {
      const encodedId = pathname.slice("/api/runs/".length);
      let id: string;
      try {
        id = decodeURIComponent(encodedId);
      } catch {
        sendJson(res, 400, { error: "invalid run id encoding" });
        return;
      }
      if (!id) {
        sendJson(res, 404, { error: "run not found" });
        return;
      }
      try {
        const run = state.store.loadRunById(id);
        sendJson(res, 200, run);
      } catch (err) {
        sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (pathname === "/api/diff") {
      const baselineId = reqUrl.searchParams.get("baseline");
      const candidateId = reqUrl.searchParams.get("candidate");
      if (!baselineId || !candidateId) {
        sendJson(res, 400, { error: "missing required query parameters: baseline and candidate" });
        return;
      }

      let baseline;
      try {
        baseline = state.store.loadRunById(baselineId);
      } catch (err) {
        sendJson(res, 404, {
          error: `baseline: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      let candidate;
      try {
        candidate = state.store.loadRunById(candidateId);
      } catch (err) {
        sendJson(res, 404, {
          error: `candidate: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      const report = compareRuns(baseline, candidate, defaultGatePolicy());
      sendJson(res, 200, report);
      return;
    }

    sendJson(res, 404, { error: "not found" });
  };

  return http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      // A bad request must never take the server down.
      if (res.headersSent) {
        res.destroy();
      } else {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });
}
