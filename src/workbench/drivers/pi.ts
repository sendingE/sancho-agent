import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { missing } from "../../storage/files.js";
import {
  ExternalAgentError,
  type ExternalAgentDriver,
  type ExternalAgentInput,
} from "../external-agent.js";
import { openJsonLines } from "../json-lines.js";

const COMMAND_TIMEOUT_MS = 30_000;

type RpcRecord = Record<string, unknown>;
type TurnResult = "completed" | "cancelled" | Error;

interface PiTurn {
  acceptance: Promise<RpcRecord>;
  accepted: boolean;
  settled: boolean;
  error: string | undefined;
  settle(result: TurnResult): void;
  cancellation?: Promise<void>;
}

function record(value: unknown): RpcRecord {
  return value !== null && typeof value === "object" ? (value as RpcRecord) : {};
}

function promptContent(input: ExternalAgentInput): RpcRecord {
  return {
    message: input.text,
    ...(input.images.length > 0 && { images: input.images.map((image) => ({ type: "image", ...image })) }),
  };
}

export const piDriver: ExternalAgentDriver = {
  async connect({ executable, cwd, remoteSessionId, env, signal, emit }) {
    const args = ["--mode", "rpc"];
    if (remoteSessionId !== undefined) args.push("--session", remoteSessionId);

    const pending = new Map<string, (reply: RpcRecord | Error) => void>();
    let nextId = 0;
    let activeTurn: PiTurn | undefined;
    let disconnected: Error | undefined;
    let connected = false;
    let closePromise: Promise<void> | undefined;

    const transport = openJsonLines(executable, args, {
      cwd,
      env,
      signal,
      onMessage(value) {
        const event = record(value);
        if (event.type === "response") {
          if (typeof event.id !== "string") return;
          pending.get(event.id)?.(event);
          return;
        }

        if (event.type === "extension_ui_request") {
          if (event.method === "notify" && typeof event.message === "string") {
            emit({ kind: "notice", message: event.message });
          } else if (
            typeof event.id === "string" &&
            (event.method === "confirm" || event.method === "select" || event.method === "input" || event.method === "editor")
          ) {
            void transport.write({ type: "extension_ui_response", id: event.id, cancelled: true }).then(() => {
              emit({ kind: "notice", message: "Pi requested an extension dialog that the workbench does not support. The dialog was dismissed." });
            }).catch((error: unknown) => {
              emit({ kind: "notice", message: `Could not dismiss the Pi extension dialog: ${String(error)}` });
            });
          }
          return;
        }

        if (!activeTurn?.accepted || activeTurn.settled) return;
        switch (event.type) {
          case "message_update": {
            const update = record(event.assistantMessageEvent);
            if (typeof update.delta !== "string" || !update.delta) break;
            if (update.type === "text_delta") emit({ kind: "text", text: update.delta });
            if (update.type === "thinking_delta") emit({ kind: "thought", text: update.delta });
            break;
          }
          case "message_end": {
            const message = record(event.message);
            if (message.role !== "assistant") break;
            activeTurn.error = message.stopReason === "error"
              ? typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage : "Pi reported a model error."
              : undefined;
            break;
          }
          case "tool_execution_start":
          case "tool_execution_end": {
            if (typeof event.toolCallId !== "string" || typeof event.toolName !== "string") break;
            const status = event.type === "tool_execution_start" ? "running" : event.isError === true ? "failed" : "completed";
            emit({ kind: "tool", id: event.toolCallId, title: event.toolName, status });
            break;
          }
          case "agent_settled":
            // An agent_end may still be followed by retry, compaction, or queued work.
            if (event.aborted === true) activeTurn.settle("cancelled");
            else if (event.aborted === false) activeTurn.settle(activeTurn.error ? new Error(activeTurn.error) : "completed");
            break;
        }
      },
      onClose(error) {
        disconnected = error;
        const lost = new ExternalAgentError(`Pi RPC disconnected: ${error.message}`);
        for (const finish of pending.values()) finish(lost);
        activeTurn?.settle(lost);
        if (connected && !closePromise) emit({ kind: "disconnect", message: lost.message });
      },
    });

    function request(type: string, fields: RpcRecord = {}, onReply?: (data: RpcRecord) => void): Promise<RpcRecord> {
      if (disconnected || closePromise) return Promise.reject(new ExternalAgentError("Pi RPC connection is closed.", "not_started"));
      const id = `sancho-pi-${++nextId}`;
      return new Promise<RpcRecord>((resolve, reject) => {
        const timer = setTimeout(() => {
          finish(new ExternalAgentError(`Pi did not acknowledge ${type}. Its delivery is unknown.`));
        }, COMMAND_TIMEOUT_MS);

        function finish(reply: RpcRecord | Error): void {
          if (!pending.delete(id)) return;
          clearTimeout(timer);
          if (reply instanceof Error) {
            reject(reply);
          } else if (reply.command !== type || typeof reply.success !== "boolean") {
            reject(new ExternalAgentError(`Pi sent an invalid response to ${type}. Its delivery is unknown.`));
          } else if (reply.success === false) {
            reject(new ExternalAgentError(typeof reply.error === "string" ? reply.error : `Pi rejected ${type}.`, "not_started"));
          } else {
            const data = record(reply.data);
            onReply?.(data);
            resolve(data);
          }
        }

        pending.set(id, finish);
        // Register pending work before writing, even when a transport answers synchronously.
        void Promise.resolve().then(() => transport.write({ ...fields, id, type })).catch((error: unknown) => {
          finish(new ExternalAgentError(`Could not send ${type} to Pi: ${String(error)}`));
        });
      });
    }

    function close(): Promise<void> {
      closePromise ??= Promise.resolve().then(() => transport.close());
      return closePromise;
    }

    let sessionId: string;
    let sessionFile: string;
    try {
      const state = await request("get_state");
      if (disconnected) throw disconnected;
      if (typeof state.sessionId !== "string" || !state.sessionId || typeof state.sessionFile !== "string" || !state.sessionFile) {
        throw new ExternalAgentError("Pi did not report a persistent session identity.", "not_started");
      }
      if (remoteSessionId !== undefined && state.sessionId !== remoteSessionId) {
        throw new ExternalAgentError("Pi opened a different session from the one requested.", "not_started");
      }
      sessionId = state.sessionId;
      sessionFile = state.sessionFile;
      connected = true;
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }

    let provisional = remoteSessionId === undefined;
    return {
      remoteSessionId: sessionId,
      // Pi reports a session path before it creates the file. A fresh ID
      // must only be pinned when Workbench is about to submit a prompt.
      ...(provisional && { remoteSessionIdProvisional: true }),
      capabilities: { image: true, steer: true },
      async send(input) {
        if (activeTurn) throw new ExternalAgentError("Pi already has an active request.", "not_started");
        if (!input.text.trim() && input.images.length === 0) {
          throw new ExternalAgentError("A Pi prompt needs text or an image.", "not_started");
        }

        let settle!: (result: TurnResult) => void;
        const settled = new Promise<TurnResult>((resolve) => { settle = resolve; });
        const turn: PiTurn = {
          accepted: false,
          settled: false,
          error: undefined,
          settle(result) {
            turn.settled = true;
            settle(result);
          },
          acceptance: request("prompt", promptContent(input), (data) => {
            turn.accepted = data.disposition === "started" || data.disposition === "queued";
          }),
        };
        activeTurn = turn;

        try {
          let acknowledgement: RpcRecord;
          try {
            acknowledgement = await turn.acceptance;
            if (acknowledgement.disposition === "handled") {
              if (provisional && isAbsolute(sessionFile)) {
                try { await lstat(sessionFile); }
                catch (error) { if (missing(error)) return "completed_without_session"; }
              }
              provisional = false;
              return "completed";
            }
            if (!turn.accepted) throw new ExternalAgentError("Pi did not report whether the prompt was accepted.");
            provisional = false;
          } catch (error) {
            if (!(error instanceof ExternalAgentError) || error.delivery !== "not_started") {
              // A later unlabelled event could refer to this prompt. Retire the transport before accepting another.
              await close().catch(() => {});
            }
            throw error;
          }

          const outcome = await settled;
          if (outcome instanceof Error) throw outcome;
          return outcome;
        } finally {
          activeTurn = undefined;
        }
      },
      async steer(input) {
        const turn = activeTurn;
        if (!turn) throw new ExternalAgentError("Pi has no active request to steer.", "not_started");
        await turn.acceptance;
        if (!turn.accepted || turn.settled || turn.cancellation) {
          throw new ExternalAgentError("The Pi request can no longer be steered.", "not_started");
        }
        await request("steer", promptContent(input));
      },
      async cancel() {
        const turn = activeTurn;
        if (!turn) return;
        turn.cancellation ??= (async () => {
          await turn.acceptance;
          if (!turn.accepted || turn.settled) return;
          try {
            await request("abort");
            if (!turn.settled) throw new ExternalAgentError("Pi acknowledged abort without reporting the turn's final state.");
          } catch (error) {
            if (error instanceof ExternalAgentError && error.delivery === "unknown" && !turn.settled) {
              turn.settle(error);
              await close().catch(() => {});
            }
            throw error;
          }
        })();
        await turn.cancellation;
      },
      close,
    };
  },
};
