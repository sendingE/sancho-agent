import { createHash } from "node:crypto";
import type { NormalizedToolCall } from "./types.js";

export function fingerprintToolCall(call: Omit<NormalizedToolCall, "fingerprint">): string {
  return createHash("sha256").update(stableJson(call)).digest("hex");
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortValue(item)]),
  );
}
