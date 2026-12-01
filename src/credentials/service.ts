import { watchFile, unwatchFile, type Stats } from "node:fs";
import { join } from "node:path";
import { CredentialStore, type CredentialRecord } from "./store.js";

/** All use is scoped to an approved invocation. Never persists grants. */
export class CredentialService {
  private readonly active = new Set<AbortController>();
  private watching = false;
  private readonly onVaultChange = (next: Stats, previous: Stats) => { if (previous.mtimeMs && next.mtimeMs !== previous.mtimeMs) this.cancelAll(); };
  constructor(readonly store = new CredentialStore()) {}
  cancelAll(): void { for (const controller of this.active) controller.abort(new Error("Credential approval was revoked or the configuration changed.")); }
  async withRecords<T>(ids: string[], cwd: string, revisions: string[], signal: AbortSignal | undefined, use: (records: CredentialRecord[], signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.watching) {
      this.watching = true;
      watchFile(join(this.store.directory, "vault.json"), { persistent: false, interval: 250 }, this.onVaultChange);
    }
    const controller = new AbortController();
    this.active.add(controller);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const records = await Promise.all(ids.map((id, index) => this.store.get(id, cwd, revisions[index])));
      combined.throwIfAborted();
      if (new Set(records.map((entry) => entry.env)).size !== records.length) throw new Error("Credential environment variable names conflict.");
      return await use(records, combined);
    } finally { this.active.delete(controller); }
  }
  close(): void { this.cancelAll(); if (this.watching) unwatchFile(join(this.store.directory, "vault.json"), this.onVaultChange); this.watching = false; }
}
