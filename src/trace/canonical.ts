import { createHash } from "node:crypto";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export interface JsonObject {
  [key: string]: JsonValue | undefined;
}
export type JsonArray = JsonValue[];

function sortValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => sortValue(item));
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: JsonObject = {};
    for (const k of keys) {
      const v = value[k];
      if (v !== undefined) {
        sorted[k] = sortValue(v);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Recursively sort all JSON object keys to produce a deterministic canonical string.
 */
export function canonicalJson(value: JsonValue): string {
  const normalized = sortValue(value);
  return JSON.stringify(normalized) ?? "null";
}

/**
 * Compute a deterministic SHA-256 hex digest over `(namespace, canonicalJson(payload))`.
 */
export function canonicalHash(namespace: string, payload: JsonValue): string {
  const canon = canonicalJson(payload);
  const hash = createHash("sha256");
  hash.update(namespace, "utf8");
  hash.update(Buffer.from([0]));
  hash.update(canon, "utf8");
  return hash.digest("hex");
}
