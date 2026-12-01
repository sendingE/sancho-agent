import { join } from "node:path";
import { atomicWrite, missing, readRegular, withFileLock } from "./files.js";

export interface StoragePolicy {
  automatic: boolean; logDays: number; temporaryHours: number; cacheDays: number; orphanDays: number;
  outputMaxBytes: number; warningBytes: number;
}
export const DEFAULT_STORAGE_POLICY: StoragePolicy = {
  automatic: true, logDays: 30, temporaryHours: 24, cacheDays: 30, orphanDays: 30,
  outputMaxBytes: 64 * 1024 * 1024, warningBytes: 1024 * 1024 * 1024,
};
export function validateStoragePolicy(value: unknown): StoragePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid storage policy.");
  const policy = { ...DEFAULT_STORAGE_POLICY, ...value } as StoragePolicy;
  if (Object.keys(value).some(key => !(key in DEFAULT_STORAGE_POLICY)) || typeof policy.automatic !== "boolean") throw new Error("Unknown storage setting.");
  for (const [key, number] of Object.entries(policy)) {
    if (key !== "automatic" && (!Number.isSafeInteger(number) || Number(number) < 1)) throw new Error(`Invalid storage setting: ${key}`);
  }
  if (policy.outputMaxBytes > 64 * 1024 * 1024) throw new Error("outputMaxBytes cannot exceed the approved 64 MiB limit.");
  return policy;
}
export async function storagePolicy(home: string): Promise<StoragePolicy> {
  try { return validateStoragePolicy(JSON.parse((await readRegular(home, join(home, "storage", "policy.json"))).toString())); }
  catch (e) { if (missing(e)) return { ...DEFAULT_STORAGE_POLICY }; throw e; }
}
export async function saveStoragePolicy(home: string, value: unknown): Promise<StoragePolicy> {
  const policy = validateStoragePolicy(value), path = join(home, "storage", "policy.json");
  await withFileLock(path, () => atomicWrite(home, path, JSON.stringify(policy, null, 2) + "\n"));
  return policy;
}
