import fs from "node:fs";
import path from "node:path";

import { Cassette, type RunReport, type SerializedCassette, type Trace } from "./model.js";

export type StoreErrorCode = "IO" | "JSON" | "RUN_NOT_FOUND";

export class StoreError extends Error {
  public readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreError";
    this.code = code;
  }
}

/**
 * Filesystem store under `.verity/` holding cassettes, run reports, and JSONL proxy traces.
 */
export class VerityStore {
  public readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  runsDir(): string {
    return path.join(this.root, "runs");
  }

  cassettesDir(): string {
    return path.join(this.root, "cassettes");
  }

  tracesJsonlPath(): string {
    return path.join(this.root, "traces.jsonl");
  }

  ensureDirs(): void {
    try {
      fs.mkdirSync(this.runsDir(), { recursive: true });
      fs.mkdirSync(this.cassettesDir(), { recursive: true });
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  saveRun(report: RunReport): string {
    this.ensureDirs();
    const outPath = path.join(this.runsDir(), `${report.run_id}.json`);
    try {
      const json = JSON.stringify(report, null, 2);
      fs.writeFileSync(outPath, json, "utf8");
      return outPath;
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  loadRun(idOrPath: string): RunReport {
    let targetPath: string;
    if (fs.existsSync(idOrPath)) {
      targetPath = idOrPath;
    } else {
      const candidate = path.join(this.runsDir(), `${idOrPath}.json`);
      if (fs.existsSync(candidate)) {
        targetPath = candidate;
      } else {
        throw new StoreError("RUN_NOT_FOUND", `run not found: ${idOrPath}`);
      }
    }

    let raw: string;
    try {
      raw = fs.readFileSync(targetPath, "utf8");
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    try {
      return JSON.parse(raw) as RunReport;
    } catch (err) {
      throw new StoreError("JSON", `JSON error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  listRuns(): RunReport[] {
    const dir = this.runsDir();
    if (!fs.existsSync(dir)) {
      return [];
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    const runs: RunReport[] = [];
    for (const name of entries) {
      if (path.extname(name) !== ".json") {
        continue;
      }
      const filePath = path.join(dir, name);
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as RunReport;
        if (parsed && typeof parsed.run_id === "string" && Array.isArray(parsed.results)) {
          runs.push(parsed);
        }
      } catch {
        // Ignore unreadable or invalid JSON files in runs dir, matching Rust behavior.
      }
    }

    runs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return runs;
  }

  saveCassette(filePath: string, cassette: Cassette): void {
    try {
      const parent = path.dirname(filePath);
      if (parent && parent !== ".") {
        fs.mkdirSync(parent, { recursive: true });
      }
      const json = JSON.stringify(cassette.toJSON(), null, 2);
      fs.writeFileSync(filePath, json, "utf8");
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  loadCassette(filePath: string): Cassette {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    try {
      const parsed = JSON.parse(raw) as SerializedCassette;
      return Cassette.fromJSON(parsed);
    } catch (err) {
      throw new StoreError("JSON", `JSON error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  appendTraceJsonl(filePath: string, trace: Trace): void {
    try {
      const parent = path.dirname(filePath);
      if (parent && parent !== ".") {
        fs.mkdirSync(parent, { recursive: true });
      }
      const line = `${JSON.stringify(trace)}\n`;
      fs.appendFileSync(filePath, line, "utf8");
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }
}
