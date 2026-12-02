interface RecoveryOptions {
  readonly runtime: () => object | undefined;
  readonly current: () => boolean;
  readonly reload: () => Promise<void>;
  readonly fallback: (state: "retry" | "runtime-gone" | "reload-failed") => Promise<boolean>;
}

// A launch or integrity failure may be persistent. Do not retry it unattended.
const automaticallyRecoverable = new Set(["abnormal-exit", "killed", "crashed", "oom", "memory-eviction"]);

/** A per-window crash budget. This can load a view, never start or restart work. */
export class RendererRecovery {
  private automaticAttempted = false;
  private pending: Promise<void> | undefined;
  private crash = 0;

  constructor(private readonly options: RecoveryOptions) {}

  recover(reason: string, owner: object | undefined): Promise<void> {
    if (reason === "clean-exit" || !this.options.current()) return Promise.resolve();
    this.crash++;
    if (this.pending) return this.pending;
    this.pending = Promise.resolve().then(() => this.recoverOwned(owner, automaticallyRecoverable.has(reason)))
      .finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async recoverOwned(owner: object | undefined, automatic: boolean): Promise<void> {
    const sameRuntime = () => owner !== undefined && this.options.runtime() === owner;
    const reload = async () => {
      if (!this.options.current() || !sameRuntime()) return false;
      const crash = this.crash;
      try { await this.options.reload(); } catch { return false; }
      return crash === this.crash && sameRuntime();
    };
    // Only a crashed view with an unchanged, reachable Host gets automatic work.
    if (automatic && sameRuntime() && !this.automaticAttempted) {
      this.automaticAttempted = true;
      if (await reload()) return;
    }
    if (!this.options.current()) return;
    if (!sameRuntime()) { await this.options.fallback("runtime-gone"); return; }
    const retry = await this.options.fallback("retry");
    if (!retry || !this.options.current()) return;
    if (!sameRuntime()) { await this.options.fallback("runtime-gone"); return; }
    if (!(await reload()) && this.options.current()) {
      await this.options.fallback(sameRuntime() ? "reload-failed" : "runtime-gone");
    }
  }
}
