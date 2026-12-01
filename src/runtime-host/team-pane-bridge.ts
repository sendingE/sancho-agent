import { randomUUID } from "node:crypto";

export const teamPaneRequestMethod = "desktop/team/pane_request";
export const teamPaneResultMethod = "desktop/team/pane_result";

export interface TeamPaneAttachment {
  parentSessionId: string;
  childSessionId: string;
  cwd: string;
  direction: "columns" | "rows";
}

/** A private stdio exchange between Runtime Host and Electron Main. */
export class TeamPaneBridge {
  private readonly pending = new Map<string, (error?: Error) => void>();

  constructor(private readonly emit: (method: string, params: unknown) => void) {}

  attach = (request: TeamPaneAttachment, signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const requestId = randomUUID();
      const finish = (error?: Error) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error("The team pane request was cancelled."));
      const timer = setTimeout(() => finish(new Error("The workbench did not confirm the team pane.")), 10_000);
      this.pending.set(requestId, finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const { parentSessionId, childSessionId, cwd, direction } = request;
        this.emit(teamPaneRequestMethod, { requestId, parentSessionId, childSessionId, cwd, direction });
      } catch (error) {
        finish(error instanceof Error ? error : new Error("The workbench could not receive the team pane request."));
      }
    });
  };

  accept(value: unknown): { accepted: boolean } {
    if (!value || typeof value !== "object" || !("requestId" in value) || typeof value.requestId !== "string"
        || !("attached" in value) || typeof value.attached !== "boolean") return { accepted: false };
    const finish = this.pending.get(value.requestId);
    if (!finish) return { accepted: false };
    const message = "message" in value && typeof value.message === "string"
      ? value.message.slice(0, 400) : "The team pane was not attached.";
    finish(value.attached ? undefined : new Error(message));
    return { accepted: true };
  }
}
