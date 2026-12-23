import fs from "node:fs";
import path from "node:path";

import { Cassette, isRunReport, type RunReport, type SerializedCassette, type Trace } from "./model.js";

export type StoreErrorCode = "IO" | "JSON" | "RUN_NOT_FOUND" | "INVALID_RUN" | "INVALID_RUN_ID";

export class StoreError extends Error {
  public readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreError";
    this.code = code;
  }
}

// Windows opens a device for these names, whatever extension follows.
const RESERVED_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i;
const MAX_RUN_ID_BYTES = 200;

/**
 * Check that a run id is usable as a single file name on every platform, so that `<id>.json`
 * stays in the runs directory. Throws a `StoreError` that names the problem.
 */
export function validateRunId(id: string): void {
  let problem: string | undefined;
  if (id.trim() === "" || id === "." || id === "..") {
    problem = "it is not a usable name";
  // oxlint-disable-next-line eslint/no-control-regex
  } else if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(id)) {
    problem = 'it must not contain / \\ : * ? " < > | or control characters';
  } else if (RESERVED_NAME.test(id)) {
    problem = "it is a reserved device name on Windows";
  } else if (Buffer.byteLength(id, "utf8") > MAX_RUN_ID_BYTES) {
    problem = `it is longer than ${MAX_RUN_ID_BYTES} bytes`;
  }
  if (problem !== undefined) {
    throw new StoreError("INVALID_RUN_ID", `invalid run id ${JSON.stringify(id)}: ${problem}`);
  }
}

function isValidRunId(id: string): boolean {
  try {
    validateRunId(id);
    return true;
  } catch {
    return false;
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
    validateRunId(report.run_id);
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

  /** Load a run of this store by id only. Safe for ids that come from a request. */
  loadRunById(id: string): RunReport {
    const target = path.join(this.runsDir(), `${id}.json`);
    // An id is a single file name, so without separators it cannot leave the runs directory.
    // Windows also has device names and drive letters. Elsewhere, older runs may use such ids.
    const unsafe = process.platform === "win32" ? !isValidRunId(id) : /[\\/]/.test(id);
    if (unsafe || !fs.existsSync(target)) {
      throw new StoreError("RUN_NOT_FOUND", `run not found: ${id}`);
    }
    return this.readRun(target);
  }

  /** Load a run by id or file path (command line use). */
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

    return this.readRun(targetPath);
  }

  private readRun(targetPath: string): RunReport {
    let raw: string;
    try {
      raw = fs.readFileSync(targetPath, "utf8");
    } catch (err) {
      throw new StoreError("IO", `I/O error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StoreError("JSON", `JSON error: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    if (!isRunReport(parsed)) {
      throw new StoreError("INVALID_RUN", `not a verity run report: ${path.basename(targetPath)}`);
    }
    return parsed;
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
        const parsed: unknown = JSON.parse(raw);
        if (isRunReport(parsed)) {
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
      // Write aside and rename, so an interrupted save keeps the previous cassette readable.
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(tmpPath, json, "utf8");
      fs.renameSync(tmpPath, filePath);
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
