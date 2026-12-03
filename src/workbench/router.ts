import type { JsonRpcNotification } from "../runtime-host/protocol.js";
import type { WorkbenchBackend } from "./backend.js";
import { ExternalBackend } from "./external-backend.js";
import type { ExternalAgentDriver, ExternalAgentId } from "./external-agent.js";
import { isExternalSessionId } from "./external-store.js";
import type { SessionSummary } from "./session.js";

interface NativeInitialize {
  server: { runtimeId: string };
  sessions: SessionSummary[];
}

export class WorkbenchRouter implements WorkbenchBackend {
  onNotification: ((message: JsonRpcNotification) => void) | undefined;
  readonly #external: ExternalBackend;
  #runtimeId: string | undefined;

  constructor(private readonly native: WorkbenchBackend, home: string, drivers: Partial<Record<ExternalAgentId, ExternalAgentDriver>>) {
    this.#external = new ExternalBackend({
      home, drivers,
      runtimeId: () => {
        if (!this.#runtimeId) throw new Error("Initialize Workbench before using an external agent.");
        return this.#runtimeId;
      },
      emit: (method, params) => this.onNotification?.({ jsonrpc: "2.0", method, params }),
    });
    native.onNotification = notification => this.onNotification?.(notification);
  }

  recoveryIdentity(): object | undefined {
    return this.native.recoveryIdentity();
  }

  start(defaultWorkspace: string): Promise<void> {
    return this.native.start(defaultWorkspace);
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    if (method === "initialize") {
      const result = await this.native.request(method, params) as NativeInitialize;
      this.#runtimeId = result.server.runtimeId;
      return { ...result, sessions: await this.withExternal(result.sessions) };
    }
    if (method === "session/list") {
      const result = await this.native.request(method, params) as { sessions: SessionSummary[] };
      return { ...result, sessions: await this.withExternal(result.sessions) };
    }
    if (method === "workbench/agents") return this.#external.available();
    const values = properties(params);
    if (method === "workbench/session/create") return this.#external.create(values);
    if (isExternalSessionId(values.sessionId)) {
      if (await this.#external.owns(values.sessionId)) return this.#external.request(values.sessionId, method, values);
      // The native CLI accepted user-defined session IDs before Workbench.
      // An unknown external ID must not silently create a new native session.
      const { sessions } = await this.native.request("session/list") as { sessions: SessionSummary[] };
      if (!sessions.some(session => session.id === values.sessionId)) {
        throw new Error("No saved session exists for this Workbench session ID.");
      }
    }
    return this.native.request(method, params);
  }

  async stop(): Promise<void> {
    try { await this.#external.stop(); }
    finally { await this.native.stop(); }
  }

  private async withExternal(native: SessionSummary[]): Promise<SessionSummary[]> {
    const external = await this.#external.lists().catch(() => []);
    return [...native, ...external].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }
}

function properties(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
