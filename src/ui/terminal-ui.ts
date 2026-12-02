import { modelPreferenceEffort, updateModelPreferenceEffort } from "../config/settings-store.js";
import type { InteractiveModelProvider } from "../providers/connected-provider.js";
import { createInterface as createLineInterface, emitKeypressEvents, type Interface as LineInterface, type Key } from "node:readline";
import { createInterface, type Interface } from "node:readline/promises";
import { safeDiagnostic } from "../security/log-redaction.js";
import type { SessionPermissionPreset } from "../security/approval.js";
import type { Readable, Writable } from "node:stream";
import { AgentLoop, type SubmitInputOptions } from "../core/agent-loop.js";
import type { AgentActivity, ToolCall, ToolExecutionResult } from "../core/types.js";
import { NoActiveRunError, RunMismatchError } from "../runtime/input-inbox.js";
import {
  type ModelCatalog,
  type SubscriptionModel,
} from "../providers/model-catalog-store.js";
import { SANCHO_VERSION } from "../version.js";
import { CliInterruptedError, listenForCliSignals } from "./cli-signals.js";
import type { SkillRegistry } from "../skills/registry.js";

type TerminalReadable = Readable & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
};
type TerminalWritable = Writable & { isTTY?: boolean; columns?: number };

export interface TerminalUiOptions {
  input?: TerminalReadable;
  output?: TerminalWritable;
  alwaysApprove?: boolean;
  onModelChange?: (model: string) => void | Promise<void>;
  onModelSelection?: (model: string, effort: string | undefined) => void | Promise<void>;
  onReasoningEffortChange?: (model: string, effort: string | undefined) => void | Promise<void>;
  reasoningByModel?: Readonly<Record<string, string>>;
  getPermissionMode?: () => SessionPermissionPreset;
  onPermissions?: (action: string) => Promise<string>;
  onStorage?: (action: string) => Promise<string>;
  onProvider?: (action: string) => Promise<string>;
  onBackup?: (action: string) => Promise<string>;
  skills?: SkillRegistry;
}

interface ReasoningSelection {
  effort?: string;
}

export class TerminalUi {
  private readonly input: TerminalReadable;
  private readonly onProvider: TerminalUiOptions["onProvider"];
  private readonly onBackup: TerminalUiOptions["onBackup"];
  private readonly output: TerminalWritable;
  private readonly alwaysApprove: boolean;
  private readonly onModelSelection: TerminalUiOptions["onModelSelection"];
  private readonly onModelChange: TerminalUiOptions["onModelChange"] | undefined;
  private readonly onReasoningEffortChange:
    | ((model: string, effort: string | undefined) => void | Promise<void>)
    | undefined;
  private readonly reasoningByModel: Record<string, string>;
  private activeReadline: Interface | undefined;
  private lineRouter: LineInputRouter | undefined;
  private streamedText = false;
  private lastActivity: AgentActivity | undefined;
  private interruptOperation: (() => void) | undefined;
  private approvalQueue: Promise<unknown> = Promise.resolve();
  private readonly getPermissionMode: TerminalUiOptions["getPermissionMode"];
  private readonly onPermissions: TerminalUiOptions["onPermissions"];
  private readonly onStorage: TerminalUiOptions["onStorage"];
  private readonly skills: SkillRegistry | undefined;

  constructor(options: TerminalUiOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.alwaysApprove = options.alwaysApprove ?? false;
    this.onModelChange = options.onModelChange;
    this.onModelSelection = options.onModelSelection;
    this.onReasoningEffortChange = options.onReasoningEffortChange;
    this.reasoningByModel = { ...options.reasoningByModel };
    this.getPermissionMode = options.getPermissionMode;
    this.onPermissions = options.onPermissions;
    this.onStorage = options.onStorage;
    this.onBackup = options.onBackup;
    this.onProvider = options.onProvider;
    this.skills = options.skills;
  }

  close(): void {
    this.lineRouter?.close();
    this.lineRouter = undefined;
    this.activeReadline?.close();
    this.activeReadline = undefined;
  }

  async approve(_call: ToolCall, description: string, context?: import("../security/approval.js").ApprovalContext): Promise<boolean> {
    if (this.alwaysApprove && !context?.requireExplicit) return true;
    if (!this.input.isTTY || !this.output.isTTY) return false;
    const approval = this.approvalQueue.then(async () => {
      if (context?.signal?.aborted) return false;
      if (this.lineRouter) return this.lineRouter.requestApproval(description, context?.grantSession, context?.signal);
      const answer = (await this.question(`\n${bold("Allow this tool?")}\n  ${description}\n${yellow("❯")} ${dim(context?.grantSession ? "[y=once / s=session / N=deny]" : "[y/N]")} `, context?.signal)).trim().toLowerCase();
      if (context?.signal?.aborted) return false;
      if (answer === "s" && context?.grantSession) { context.grantSession(); return true; }
      return answer === "y" || answer === "yes";
    });
    this.approvalQueue = approval.catch(() => false);
    return approval;
  }

  async runOnce(loop: AgentLoop, prompt: string, signalScope?: ReturnType<typeof listenForCliSignals>): Promise<void> {
    this.streamedText = false;
    this.lastActivity = undefined;
    const signals = signalScope ?? listenForCliSignals(reason => { loop.cancel(undefined, reason.message); });
    const onAbort = () => this.showStopping();
    signals.signal.addEventListener("abort", onAbort, { once: true });
    if (signals.signal.aborted) onAbort();
    this.interruptOperation = () => signals.interrupt("SIGINT");
    try {
      let resolvedPrompt = prompt;
      let presentation: import("../runtime/types.js").UserInputPresentation | undefined;
      if (this.skills) {
        const expanded = await this.skills.expandSlashCommand(prompt, loop.state().cwd);
        if (expanded.invoked) {
          resolvedPrompt = expanded.expandedMessage;
          presentation = { text: prompt, contextClipIds: [] };
        }
      }
      const result = await loop.run(resolvedPrompt, { ...this.agentEvents(), ...(presentation ? { presentation } : {}), signal: signals.signal });
      if (signals.receivedSignal) {
        this.output.write(`\n${yellow("■")} Execution stopped. Saved results were kept.\n`);
        throw new CliInterruptedError(signals.receivedSignal);
      }
      if (!this.streamedText && result.text) this.output.write(result.text);
      this.output.write("\n");
    } catch (error) {
      // A persistence/cleanup failure must remain visible even if a signal arrived.
      if (signals.receivedSignal && error instanceof Error && error.name === "AbortError") {
        this.output.write(`\n${yellow("■")} Execution stopped. Saved results were kept.\n`);
        throw new CliInterruptedError(signals.receivedSignal, error);
      }
      throw error;
    } finally {
      signals.signal.removeEventListener("abort", onAbort);
      // The real CLI owns this scope through its outer loop.dispose() cleanup.
      if (!signalScope) signals.dispose();
      this.interruptOperation = undefined;
    }
  }

  async chat(loop: AgentLoop, provider: InteractiveModelProvider, cwd: string): Promise<void> {
    this.renderHeader(provider.model, provider.reasoningEffort, cwd, loop.sessionId);
    const router = new LineInputRouter(this.input, this.output, `${green("❯")} `);
    this.lineRouter = router;
    let activeTask: Promise<void> | undefined;
    let closing = false;
    let terminating = false;
    let taskFailure: unknown;
    let stopObservation: Promise<unknown> | undefined;

    const enqueue = async (text: string, options?: SubmitInputOptions) => {
      try { return await loop.enqueue(text, options); }
      catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) throw error;
        this.output.write(`${yellow("!")} ${formatError(error)}\n\n`);
        return undefined;
      }
    };

    const startTask = (operation: () => Promise<{ text: string } | undefined>) => {
      if (activeTask || closing) return;
      this.streamedText = false;
      this.lastActivity = undefined;
      taskFailure = undefined;
      const task = operation()
        .then((result) => {
          if (result && !this.streamedText && result.text) this.output.write(result.text);
          if (result) this.output.write("\n\n");
        })
        .catch((error) => {
          taskFailure = error;
          if (error instanceof Error && error.name === "AbortError") this.output.write(`\n${yellow("■")} Execution stopped. Queued messages were kept. Use /resume-queue to continue.\n\n`);
          else this.output.write(`\n${red("✗")} ${formatError(error)}\n\n`);
        })
        .finally(() => {
          if (activeTask === task) activeTask = undefined;
        });
      activeTask = task;
    };

    const requestStop = (): boolean => {
      if (!loop.cancel()) return false;
      this.showStopping();
      if (!stopObservation) {
        stopObservation = loop.observeRequestedStop().then(result => {
          if (closing || result.outcome === "settled") return;
          const message = result.outcome === "unconfirmed"
            ? "Stop requested. Local completion is not yet confirmed."
            : "Local stop or cleanup could not be confirmed.";
          const tracked = result.pendingProcessIds.length ? ` Still tracked: ${result.pendingProcessIds.join(", ")}` : "";
          this.output.write(`\n${yellow("■")} ${message}${tracked}\n\n`);
        }).finally(() => { stopObservation = undefined; });
      }
      return true;
    };
    const interrupt = () => {
      if (loop.isRunning) {
        router.resolveApproval(false);
        requestStop();
      } else {
        loop.cancel();
        closing = true;
        router.close();
      }
    };
    const terminate = () => {
      terminating = true;
      closing = true;
      router.resolveApproval(false);
      if (loop.cancel()) this.showStopping();
      router.close();
    };
    router.start(interrupt);
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);

    try {
      while (!closing) {
        let message: string;
        try {
          message = await router.nextLine();
        } catch {
          break;
        }
        const trimmed = message.trim();
        if (!trimmed) continue;

        if (trimmed === "/exit" || trimmed === "/quit") {
          closing = true;
          router.resolveApproval(false);
          loop.cancel();
          break;
        }
        if (trimmed === "/cancel") {
          router.resolveApproval(false);
          if (!requestStop()) this.output.write(`${dim("No active run to cancel.")}\n\n`);
          continue;
        }
        if (trimmed === "/pending") {
          this.renderPendingInputs(loop);
          continue;
        }
        if (trimmed === "/compact" || trimmed.startsWith("/compact ")) {
          try {
            await loop.compact(trimmed.slice(8).trim(), this.agentEvents());
            if (!activeTask && loop.isRunning) startTask(async () => { await loop.waitForIdle(); return undefined; });
          } catch (error) { this.output.write(`${red("✗")} ${formatError(error)}\n`); }
          continue;
        }
        if (trimmed === "/resume-queue") {
          startTask(() => loop.resumeQueue(this.agentEvents()));
          continue;
        }
        if (trimmed.startsWith("/drop ")) {
          await this.dropPendingInput(loop, trimmed.slice(6).trim());
          continue;
        }
        if (trimmed === "/queue" || trimmed.startsWith("/queue ")) {
          const queued = trimmed.slice(6).trim();
          if (!queued) {
            this.output.write(`${red("✗")} /queue requires a message.\n\n`);
            continue;
          }
          const admission = await enqueue(queued);
          if (!admission) continue;
          this.output.write(`${yellow("↳")} Queued for the next run ${dim(shortId(admission.messageId))}\n\n`);
          if (!loop.isRunning && !loop.state().queuePaused) startTask(() => loop.runQueued(this.agentEvents()));
          continue;
        }
        const stillCurrent = loop.captureInputAdmission();
        let runText = trimmed;
        let runPresentation: import("../runtime/types.js").UserInputPresentation | undefined;
        if (trimmed === "/skill" || trimmed === "/skill:" || /^\/skill(?:\s+|:)/.test(trimmed)) {
          if (!this.skills) {
            this.output.write(`${red("✗")} Skills are unavailable in this session.\n\n`);
            continue;
          }
          try {
            const expanded = await this.skills.expandSlashCommand(trimmed, cwd);
            stillCurrent();
            if (expanded.invoked) {
              runText = expanded.expandedMessage;
              runPresentation = { text: trimmed, contextClipIds: [] };
            }
          } catch (error) {
            this.output.write(`${red("✗")} ${formatError(error)}\n\n`);
            continue;
          }
        } else if (trimmed.startsWith("/")) {
          if (
            loop.isRunning &&
            (trimmed === "/clear" ||
              trimmed.startsWith("/model") ||
              trimmed.startsWith("/provider") ||
              trimmed.startsWith("/effort") ||
              trimmed.startsWith("/reasoning"))
          ) {
            this.output.write(`${yellow("!")} Finish or cancel the active run before using ${trimmed.split(/\s+/)[0]}.\n\n`);
            continue;
          }
          const keepInputOpen = canHandleCommandWithoutSuspendingInput(trimmed);
          if (!keepInputOpen) router.suspend();
          try {
            const shouldContinue = await this.handleCommand(trimmed, loop, provider);
            if (!shouldContinue) {
              closing = true;
              break;
            }
          } finally {
            if (!keepInputOpen && !closing) router.resume();
          }
          continue;
        }

        const activeRunId = loop.activeRunId;
        if (activeRunId && !loop.state().queuePaused && this.lastActivity?.phase !== "stopping") {
          try {
            const admission = await loop.steer(runText, activeRunId, runPresentation ? { presentation: runPresentation } : {});
            this.output.write(
              `${cyan("↳")} Steering accepted; it will apply at the next model/tool boundary (after automatic compaction, before the next model request) ${dim(shortId(admission.messageId))}\n\n`,
            );
          } catch (error) {
            if (error instanceof Error && error.name === "AbortError") {
              this.output.write(`${yellow("!")} ${formatError(error)}\n\n`);
              continue;
            }
            if (!(error instanceof NoActiveRunError) && !(error instanceof RunMismatchError)) throw error;
            try { stillCurrent(); }
            catch (stale) {
              this.output.write(`${yellow("!")} ${formatError(stale)}\n\n`);
              continue;
            }
            const admission = await enqueue(runText, runPresentation ? { presentation: runPresentation } : {});
            if (!admission) continue;
            this.output.write(
              `${yellow("↳")} The run just ended; queued for the next run ${dim(shortId(admission.messageId))}\n\n`,
            );
            if (!loop.isRunning && !loop.state().queuePaused) startTask(() => loop.runQueued(this.agentEvents()));
          }
          continue;
        }

        if (loop.isRunning || activeTask || loop.state().queuePaused) {
          const admission = await enqueue(runText, runPresentation ? { presentation: runPresentation } : {});
          if (!admission) continue;
          const label = loop.state().queuePaused || this.lastActivity?.phase === "stopping"
            ? "The queue is paused. The message was kept. Use /resume-queue to continue."
            : loop.state().activeCompactionId
              ? "The message was queued during compaction and will be processed afterward. It does not change the current summary request."
              : "The previous run is settling; queued for the next run";
          this.output.write(
            `${yellow("↳")} ${label} ${dim(shortId(admission.messageId))}\n\n`,
          );
          continue;
        }
        startTask(() => loop.run(runText, { ...this.agentEvents(), ...(runPresentation ? { presentation: runPresentation } : {}) }));
      }
    } finally {
      closing = true;
      router.resolveApproval(false);
      loop.cancel();
      await activeTask;
      await loop.waitForIdle().catch(() => undefined);
      router.close();
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
      if (this.lineRouter === router) this.lineRouter = undefined;
    }
    if (terminating) {
      if (taskFailure && !(taskFailure instanceof Error && taskFailure.name === "AbortError")) throw taskFailure;
      throw new CliInterruptedError("SIGTERM");
    }
  }

  private question(prompt: string, signal?: AbortSignal): Promise<string> {
    const readline = createInterface({
      input: this.input,
      output: this.output,
      terminal: Boolean(this.input.isTTY && this.output.isTTY),
    });
    this.activeReadline = readline;
    const onInterrupt = () => this.interruptOperation?.();
    if (this.interruptOperation) readline.on("SIGINT", onInterrupt);
    return readline.question(prompt, signal ? { signal } : {}).finally(() => {
      readline.removeListener("SIGINT", onInterrupt);
      readline.close();
      if (this.activeReadline === readline) this.activeReadline = undefined;
    });
  }

  private agentEvents() {
    return {
      onBackup: (result: import("../backup/store.js").BackupResult) => {
        if (result.status === "failed") this.output.write(`\n${yellow(safeDiagnostic(result.message))}\n`);
        if (result.status === "saved") this.output.write(`\n${dim(`Backed up ${result.snapshot.files} files · ${result.snapshot.id}`)}\n`);
      },
      onModelAttempt: (attempt: import("../runtime/agent-stepper.js").ModelAttempt) => {
        if (attempt.purpose === "summary") return;
        if (attempt.phase === "failed") { this.output.write(`\n${yellow("! This attempt did not finish. The retry will appear separately.")}\n`); this.streamedText = false; }
        if (attempt.phase === "started") this.streamedText = false;
      },
      onActivity: (activity: import("../core/types.js").AgentActivity) => {
        if (activity.phase === "stopping") { this.showStopping(); return; }
        if (this.lastActivity?.phase === "stopping") return;
        if (activity.phase === "waiting_model") this.output.write(`\n${dim("◌ Waiting for the model…")}\n`);
        if (activity.phase === "compacting") this.output.write(`\n${cyan("◌ Compacting context…")}\n`);
        if (activity.phase === "retrying") this.output.write(`\n${yellow(`Retrying the ${activity.purpose === "summary" ? "summary" : "reply"} request (attempt ${activity.attempt}) in ${activity.delayMs ?? 0} ms`)}\n`);
        this.lastActivity = activity;
      },
      onCompaction: (event: import("../core/types.js").CompactionEvent) => {
        const labels = { queued: "Compaction queued", running: "Compaction started", completed: "Context compacted. The original conversation was kept.", noop: "The context and request are unchanged. Compaction was skipped.", cancelled: "Compaction cancelled", failed: "Compaction failed. The queue is paused.", paused: "Queue paused" };
        const label = event.saved && event.status === "failed" ? "The summary was saved, but compaction could not finish. The queue is paused."
          : event.saved && event.stopped ? "The summary was saved and execution stopped. The queue is paused."
          : labels[event.status];
        this.output.write(`\n${dim(shortId(event.operationId))} ${event.trigger && event.trigger !== "manual" ? "Automatic compaction · " : ""}${label}${event.message ? `: ${safeDiagnostic(event.message)}` : ""}\n`);
      },
      onContextBudget: (budget: import("../runtime/context-budget.js").ContextBudget) => {
        if (budget.warning) this.output.write(`\n${dim(safeDiagnostic(budget.warning))}\n`);
      },
      onTextDelta: (delta: string) => {
        if (this.lastActivity?.phase === "stopping") return;
        this.streamedText = true;
        this.output.write(delta);
      },
      onToolCall: (call: ToolCall) => {
        this.output.write(`\n${cyan("●")} ${bold(call.name)} ${dim(compactArguments(call.arguments))}\n`);
      },
      onToolResult: (_call: ToolCall, result: ToolExecutionResult) => {
        const marker = result.ok ? green("└ ✓") : red("└ ✗");
        this.output.write(`  ${marker} ${dim(compactOutput(result.output))}\n`);
      },
    };
  }

  private showStopping(): void {
    if (this.lastActivity?.phase === "stopping") return;
    this.lastActivity = { phase: "stopping" };
    this.output.write(`\n${yellow("■")} Stopping. Waiting for the current request and saves to finish…\n`);
  }

  private async handleCommand(
    commandLine: string,
    loop: AgentLoop,
    provider: InteractiveModelProvider,
  ): Promise<boolean> {
    const [command, ...arguments_] = commandLine.split(/\s+/);
    switch (command) {
      case "/exit":
      case "/quit":
        return false;
      case "/clear":
        await loop.reset();
        this.output.write(`${green("✓")} Conversation cleared.\n\n`);
        return true;
      case "/processes":
        this.output.write(`${JSON.stringify(loop.backgroundProcesses(), null, 2)}\n\n`);
        return true;
      case "/stop":
        if (arguments_.length) { this.output.write("Usage: /stop (stop this session's background processes)\n\n"); return true; }
        try {
          this.output.write(`${dim("Checking this session's background processes…")}\n`);
          const stopped = await loop.stopBackgroundProcesses();
          this.output.write(stopped ? `Stopped ${stopped} background processes.\n\n` : "There are no registered background processes to stop in this session.\n\n");
        } catch (error) { this.output.write(`${red("✗")} ${formatError(error)}\n\n`); }
        return true;
      case "/stop-process":
        if (!arguments_[0]) { this.output.write("Use /stop-process <id|all>\n\n"); return true; }
        await loop.stopProcesses(arguments_[0] === "all" ? undefined : arguments_[0]);
        this.output.write("Background process stopped.\n\n");
        return true;
      case "/provider":
        if (!this.onProvider) throw new Error("Provider selection is unavailable.");
        this.output.write(`${await this.onProvider(arguments_.join(" ").trim())}\n\n`);
        return true;
      case "/model":
      case "/models": {
        const requestedModel = arguments_.join(" ").trim();
        if (requestedModel) await this.applyModelById(requestedModel, loop, provider);
        else await this.openModelPicker(loop, provider);
        return true;
      }
      case "/effort":
      case "/reasoning": {
        const previousEffort = provider.reasoningEffort;
        const requestedEffort = arguments_.join(" ").trim();
        if (requestedEffort) await this.applyReasoningByName(requestedEffort, provider);
        else await this.openReasoningPicker(provider);
        if (previousEffort !== provider.reasoningEffort) await loop.invalidateCompactions();
        return true;
      }
      case "/help":
        this.output.write(
          "\n/model         choose from models available to this ChatGPT account\n" +
            "/model <id>    use a model ID directly\n" +
            "/effort        choose reasoning effort for the current model\n" +
            "/effort <name> use an effort directly; auto uses the model default\n" +
            "/queue <text>  run this after the active run finishes\n" +
            "/pending       show steering and follow-up messages\n" +
            "/compact [focus]  Compact context. Queues while busy.\n" +
            "/resume-queue  Resume a paused queue\n" +
            "/drop <id>     remove a pending message\n" +
            "/cancel        cancel the active run\n" +
            "/processes     list background sandbox jobs\n" +
            "/stop          Stop this session's background processes without cancelling the turn\n" +
            "/permissions [show|revoke|reload] manage scoped permissions\n" +
            "/permissions mode [mode]  show or switch the current approval mode\n" +
            "/storage [preview|confirm <token>] inspect and clean eligible storage\n" +
            "/backup [status|on|off|auto|list|show <id>|usage|prune|clear|confirm <token>] workspace backups\n" +
            "/stop-process <id|all> stop background jobs\n" +
            "/session       show durable session id\n" +
            "/skills        list discovered workspace and global skills\n" +
            "/skill <name> [task]  explicitly invoke an enabled skill\n" +
            "/provider [id]   list or switch provider (optionally followed by a model)\n" +
            "/clear         clear conversation and journal\n" +
            "/exit          quit\n\n",
        );
        return true;
      case "/session":
        this.output.write(`Session ${loop.sessionId}\n\n`);
        return true;
      case "/permissions":
        try {
          if (!this.onPermissions) throw new Error("Permission management is unavailable.");
          this.output.write(`${await this.onPermissions(arguments_.join(" ").trim())}\n`);
        } catch (error) {
          this.output.write(`${red("✗")} ${formatError(error)}\n\n`);
        }
        if (arguments_[0] === "mode") this.lineRouter?.showPendingApproval();
        return true;
      case "/storage":
        if (!this.onStorage) throw new Error("Storage management is unavailable.");
        this.output.write(`${await this.onStorage(arguments_.join(" ").trim())}\n`);
        return true;
      case "/backup":
        if (!this.onBackup) throw new Error("Backup management is unavailable.");
        this.output.write(`${await this.onBackup(arguments_.join(" ").trim())}\n`);
        return true;
      case "/skills": {
        if (!this.skills) throw new Error("Skills management is unavailable.");
        const inspection = await this.skills.inspect(loop.state().cwd);
        if (!inspection.skills.length) {
          this.output.write(`${dim("No skills discovered.")}\n\n`);
          return true;
        }
        for (const item of inspection.skills) {
          this.output.write(`${bold(item.name)} ${dim(`[${item.status} · ${item.source}]`)} ${item.description}\n`);
        }
        this.output.write("\n");
        return true;
      }
      default:
        this.output.write(`${red("✗")} Unknown command: ${command ?? commandLine}. Use /help.\n\n`);
        return true;
    }
  }

  private async openModelPicker(loop: AgentLoop, provider: InteractiveModelProvider): Promise<void> {
    const catalog = await this.loadModelCatalog(provider);
    if (!catalog) return;
    const selected = await this.pickModel(catalog, provider.model);
    if (!selected) {
      this.output.write(`${dim("Model selection cancelled.")}\n\n`);
      return;
    }
    const model = findOrCreateModel(catalog, selected);
    const requestedPreference = this.preferenceFor(model.id, provider);
    const preferredEffort = this.supportedPreference(model, requestedPreference);
    if (requestedPreference && !preferredEffort) {
      this.output.write(
        `${yellow("!")} Saved effort ${requestedPreference} is not supported by ${model.id}; select a replacement.\n`,
      );
    }
    const reasoning = await this.pickReasoningEffort(model, preferredEffort);
    if (!reasoning) {
      this.output.write(`${dim("Model selection cancelled.")}\n\n`);
      return;
    }
    await this.applyModelConfiguration(model, reasoning.effort, loop, provider);
  }

  private async applyModelById(
    modelId: string,
    loop: AgentLoop,
    provider: InteractiveModelProvider,
  ): Promise<void> {
    const catalog = await this.loadModelCatalog(provider);
    if (!catalog) return;
    const model = findOrCreateModel(catalog, modelId);
    const requestedPreference = this.preferenceFor(model.id, provider);
    const effort = this.supportedPreference(model, requestedPreference);
    if (requestedPreference && !effort) {
      this.output.write(
        `${yellow("!")} Saved effort ${requestedPreference} is not supported by ${model.id}; using auto.\n`,
      );
    }
    await this.applyModelConfiguration(model, effort, loop, provider);
  }

  private async openReasoningPicker(provider: InteractiveModelProvider): Promise<void> {
    const catalog = await this.loadModelCatalog(provider);
    if (!catalog) return;
    const model = findOrCreateModel(catalog, provider.model);
    const current = this.supportedPreference(model, provider.reasoningEffort);
    if (provider.reasoningEffort && !current) {
      this.output.write(
        `${yellow("!")} Current effort ${provider.reasoningEffort} is not supported by ${model.id}; select a replacement.\n`,
      );
    }
    const selection = await this.pickReasoningEffort(model, current);
    if (!selection) {
      this.output.write(`${dim("Reasoning effort selection cancelled.")}\n\n`);
      return;
    }
    await this.applyReasoningEffort(model, selection.effort, provider);
  }

  private async applyReasoningByName(
    requestedEffort: string,
    provider: InteractiveModelProvider,
  ): Promise<void> {
    const catalog = await this.loadModelCatalog(provider);
    if (!catalog) return;
    const model = findOrCreateModel(catalog, provider.model);
    const normalized = requestedEffort.trim().toLowerCase();
    const effort = normalized === "auto" ? undefined : normalized;
    if (!normalized) {
      this.output.write(`${red("✗")} /effort requires a value or auto.\n\n`);
      return;
    }
    if (effort && model.supportedReasoningEfforts.length > 0 && !model.supportedReasoningEfforts.includes(effort)) {
      this.output.write(
        `${red("✗")} ${model.id} supports: auto, ${model.supportedReasoningEfforts.join(", ")}.\n\n`,
      );
      return;
    }
    await this.applyReasoningEffort(model, effort, provider);
  }

  private async applyModelConfiguration(
    model: SubscriptionModel,
    effort: string | undefined,
    loop: AgentLoop,
    provider: InteractiveModelProvider,
  ): Promise<void> {
    const previousModel = provider.model;
    const previousEffort = provider.reasoningEffort;
    if (model.id !== previousModel) await loop.invalidateCompactions();
    await this.onModelSelection?.(model.id, effort);
    provider.setModel(model.id);
    provider.setReasoningEffort(effort);
    updateModelPreferenceEffort(this.reasoningByModel, model.id, effort, provider.providerId);
    if (!this.onModelSelection) {
      await this.onModelChange?.(model.id);
      await this.onReasoningEffortChange?.(model.id, effort);
    }
    this.renderExtendedEffortWarning(provider.reasoningEffort);

    if (provider.model !== previousModel) {
      this.output.write(
        `${green("✓")} Model changed to ${bold(provider.model)} · effort ${formatReasoning(provider.reasoningEffort, model)}. Conversation kept.\n\n`,
      );
    } else if (provider.reasoningEffort !== previousEffort) {
      this.output.write(
        `${green("✓")} ${provider.model} reasoning effort changed to ${formatReasoning(provider.reasoningEffort, model)}.\n\n`,
      );
    } else {
      this.output.write(
        `${green("✓")} Already using ${provider.model} · effort ${formatReasoning(provider.reasoningEffort, model)}.\n\n`,
      );
    }
  }

  private async applyReasoningEffort(
    model: SubscriptionModel,
    effort: string | undefined,
    provider: InteractiveModelProvider,
  ): Promise<void> {
    const previous = provider.reasoningEffort;
    await this.persistReasoningPreference(provider, effort);
    provider.setReasoningEffort(effort);
    this.renderExtendedEffortWarning(provider.reasoningEffort);
    const message =
      previous === provider.reasoningEffort
        ? `Already using effort ${formatReasoning(provider.reasoningEffort, model)}.`
        : `Reasoning effort changed to ${formatReasoning(provider.reasoningEffort, model)}.`;
    this.output.write(`${green("✓")} ${message}\n\n`);
  }

  private async persistReasoningPreference(provider: InteractiveModelProvider, effort: string | undefined): Promise<void> {
    await this.onReasoningEffortChange?.(provider.model, effort);
    updateModelPreferenceEffort(this.reasoningByModel, provider.model, effort, provider.providerId);
  }

  private preferenceFor(model: string, provider: InteractiveModelProvider): string | undefined {
    return model === provider.model ? provider.reasoningEffort : modelPreferenceEffort(this.reasoningByModel, model, provider.providerId);
  }

  private supportedPreference(model: SubscriptionModel, effort: string | undefined): string | undefined {
    if (!effort || model.supportedReasoningEfforts.length === 0) return effort;
    return model.supportedReasoningEfforts.includes(effort) ? effort : undefined;
  }

  private renderExtendedEffortWarning(effort: string | undefined): void {
    if (effort === "max" || effort === "ultra") {
      this.output.write(`${yellow("!")} ${effort} can use substantially more time and quota.\n`);
    }
  }

  private async loadModelCatalog(
    provider: InteractiveModelProvider,
  ): Promise<ModelCatalog | undefined> {
    this.output.write(`${dim("Loading models for the selected connection…")}\n`);
    try {
      const catalog = await provider.listModels();
      if (catalog.warning) this.output.write(`${yellow("!")} ${safeDiagnostic(catalog.warning)}\n`);
      return catalog;
    } catch (error) {
      this.output.write(`${red("✗")} ${formatError(error)}\n\n`);
      return undefined;
    }
  }

  private pickModel(catalog: ModelCatalog, currentModel: string): Promise<string | undefined> {
    if (this.input.isTTY && this.output.isTTY && this.input.setRawMode) {
      return this.pickModelRaw(catalog, currentModel);
    }
    return this.pickModelByNumber(catalog, currentModel);
  }

  private async pickModelByNumber(catalog: ModelCatalog, currentModel: string): Promise<string | undefined> {
    this.output.write(`\n${bold("Models")} ${dim(catalogLabel(catalog))}\n`);
    catalog.models.forEach((model, index) => {
      const current = model.id === currentModel ? ` ${green("current")}` : "";
      this.output.write(`  ${index + 1}. ${model.displayName}${current} ${dim(model.id)}\n`);
    });
    const answer = await this.question(`${green("❯")} Enter a number or model ID ${dim("(blank to cancel)")} `);
    const value = answer.trim();
    if (!value) return undefined;
    const index = Number.parseInt(value, 10);
    if (String(index) === value && index >= 1 && index <= catalog.models.length) {
      return catalog.models[index - 1]?.id;
    }
    return value;
  }

  private pickReasoningEffort(
    model: SubscriptionModel,
    currentEffort: string | undefined,
  ): Promise<ReasoningSelection | undefined> {
    if (this.input.isTTY && this.output.isTTY && this.input.setRawMode) {
      return this.pickReasoningEffortRaw(model, currentEffort);
    }
    return this.pickReasoningEffortByNumber(model, currentEffort);
  }

  private async pickReasoningEffortByNumber(
    model: SubscriptionModel,
    currentEffort: string | undefined,
  ): Promise<ReasoningSelection | undefined> {
    const choices = reasoningChoices(model, currentEffort);
    this.output.write(`\n${bold(`Reasoning effort · ${model.displayName}`)}\n`);
    choices.forEach((choice, index) => {
      const current = choice.effort === currentEffort ? ` ${green("current")}` : "";
      this.output.write(`  ${index + 1}. ${formatReasoning(choice.effort, model)}${current}\n`);
    });
    if (model.supportedReasoningEfforts.length === 0) {
      this.output.write(`${dim("  This catalog does not advertise effort choices; use /effort <name> for a manual override.")}\n`);
    }
    const answer = await this.question(`${green("❯")} Enter a number ${dim("(blank to cancel)")} `);
    const value = answer.trim();
    if (!value) return undefined;
    const index = Number.parseInt(value, 10);
    return String(index) === value && index >= 1 && index <= choices.length ? choices[index - 1] : undefined;
  }

  private pickReasoningEffortRaw(
    model: SubscriptionModel,
    currentEffort: string | undefined,
  ): Promise<ReasoningSelection | undefined> {
    return new Promise((resolvePromise) => {
      const choices = reasoningChoices(model, currentEffort);
      let selectedIndex = Math.max(0, choices.findIndex((choice) => choice.effort === currentEffort));
      let renderedLines = 0;
      const wasRaw = Boolean(this.input.isRaw);

      const clear = () => {
        if (renderedLines > 0) this.output.write(`\u001B[${renderedLines}A\r\u001B[J`);
        renderedLines = 0;
      };

      const render = () => {
        clear();
        const lines = [`${bold("Select reasoning effort")} ${dim(`· ${model.displayName}`)}`];
        choices.forEach((choice, index) => {
          const pointer = index === selectedIndex ? cyan("›") : " ";
          const current = choice.effort === currentEffort ? dim(" · current") : "";
          lines.push(`${pointer} ${formatReasoning(choice.effort, model)}${current}`);
        });
        if (model.supportedReasoningEfforts.length === 0) {
          lines.push(dim("No advertised choices · /effort <name> accepts a manual override"));
        }
        lines.push(dim("↑↓ move · enter select · esc cancel"));
        this.output.write(`${lines.join("\n")}\n`);
        renderedLines = lines.length;
      };

      const finish = (selection: ReasoningSelection | undefined) => {
        this.input.removeListener("keypress", onKeypress);
        this.input.removeListener("end", onEnd);
        clear();
        this.output.write("\u001B[?25h");
        this.input.setRawMode?.(wasRaw);
        resolvePromise(selection);
      };

      const onEnd = () => finish(undefined);
      const onKeypress = (_character: string | undefined, key: Key) => {
        if ((key.ctrl && key.name === "c") || key.name === "escape") return finish(undefined);
        if (key.name === "return" || key.name === "enter") return finish(choices[selectedIndex]);
        if (key.name === "up") selectedIndex = Math.max(0, selectedIndex - 1);
        else if (key.name === "down") selectedIndex = Math.min(choices.length - 1, selectedIndex + 1);
        else return;
        render();
      };

      emitKeypressEvents(this.input);
      this.input.on("keypress", onKeypress);
      this.input.once("end", onEnd);
      this.input.setRawMode?.(true);
      this.input.resume();
      this.output.write("\u001B[?25l");
      render();
    });
  }

  private pickModelRaw(catalog: ModelCatalog, currentModel: string): Promise<string | undefined> {
    return new Promise((resolvePromise) => {
      let query = "";
      let selectedIndex = Math.max(0, catalog.models.findIndex((model) => model.id === currentModel));
      let renderedLines = 0;
      const wasRaw = Boolean(this.input.isRaw);

      const matchingModels = (): SubscriptionModel[] => {
        const needle = query.toLowerCase();
        if (!needle) return catalog.models;
        return catalog.models.filter((model) =>
          [model.id, model.displayName, model.description ?? ""].some((value) => value.toLowerCase().includes(needle)),
        );
      };

      const clear = () => {
        if (renderedLines > 0) this.output.write(`\u001B[${renderedLines}A\r\u001B[J`);
        renderedLines = 0;
      };

      const render = () => {
        clear();
        const matches = matchingModels();
        selectedIndex = Math.min(selectedIndex, Math.max(0, matches.length - 1));
        const start = Math.max(0, Math.min(selectedIndex - 3, Math.max(0, matches.length - 8)));
        const visible = matches.slice(start, start + 8);
        const lines = [
          `${bold("Select a model")} ${dim(catalogLabel(catalog))}`,
          `${green("❯")} ${query || dim("Type to search")}`,
        ];
        if (visible.length === 0) {
          lines.push(query ? `${yellow("›")} Use model ID “${query}”` : dim("  No models returned. Type a model ID manually."));
        } else {
          visible.forEach((model, visibleIndex) => {
            const index = start + visibleIndex;
            const pointer = index === selectedIndex ? cyan("›") : " ";
            const current = model.id === currentModel ? dim(" · current") : "";
            const name = model.displayName === model.id ? model.id : `${model.displayName} ${dim(model.id)}`;
            lines.push(`${pointer} ${name}${current}`);
          });
        }
        lines.push(dim("↑↓ move · enter select · esc cancel"));
        const block = `${lines.join("\n")}\n`;
        this.output.write(block);
        renderedLines = lines.length;
      };

      const finish = (model: string | undefined) => {
        this.input.removeListener("keypress", onKeypress);
        this.input.removeListener("end", onEnd);
        clear();
        this.output.write("\u001B[?25h");
        this.input.setRawMode?.(wasRaw);
        resolvePromise(model);
      };

      const onEnd = () => finish(undefined);
      const onKeypress = (character: string | undefined, key: Key) => {
        const matches = matchingModels();
        if ((key.ctrl && key.name === "c") || key.name === "escape") return finish(undefined);
        if (key.name === "return" || key.name === "enter") {
          return finish(matches[selectedIndex]?.id ?? (query.trim() || undefined));
        }
        if (key.name === "up") selectedIndex = Math.max(0, selectedIndex - 1);
        else if (key.name === "down") selectedIndex = Math.min(Math.max(0, matches.length - 1), selectedIndex + 1);
        else if (key.name === "backspace") {
          query = [...query].slice(0, -1).join("");
          selectedIndex = 0;
        } else if (character && !key.ctrl && !key.meta && character >= " ") {
          query += character;
          selectedIndex = 0;
        } else return;
        render();
      };

      emitKeypressEvents(this.input);
      this.input.on("keypress", onKeypress);
      this.input.once("end", onEnd);
      this.input.setRawMode?.(true);
      this.input.resume();
      this.output.write("\u001B[?25l");
      render();
    });
  }

  private renderHeader(model: string, reasoningEffort: string | undefined, cwd: string, sessionId: string): void {
    const mode = this.getPermissionMode?.();
    this.output.write(
      `\n${bold("Sancho")} ${dim(`v${SANCHO_VERSION}`)}\n` +
        `${dim(`${shortenPath(cwd)} · ${model} · effort ${reasoningEffort ?? "auto"}${mode ? ` · permissions ${mode}` : ""} · ${shortSession(sessionId)}`)}\n` +
        `${dim("Enter steers an active run · /queue schedules a follow-up · /help for commands")}\n\n`,
    );
  }

  private renderPendingInputs(loop: AgentLoop): void {
    const inputs = loop.pendingInputs();
    const compactions = loop.pendingCompactions();
    if (loop.state().queuePaused) this.output.write(`${yellow("The queue is paused. Use /resume-queue to continue or /drop <id> to cancel a queued message. ")}\n`);
    if (inputs.length === 0 && compactions.length === 0) {
      this.output.write(`${dim("No pending input.")}\n\n`);
      return;
    }
    this.output.write(`\n${bold("Pending input")}\n`);
    for (const input of inputs) {
      const label = input.delivery === "steer" ? cyan("steer") : yellow("follow-up");
      this.output.write(`  ${label} ${dim(shortId(input.id))} ${compactOutput(input.text)}\n`);
    }
    for (const item of compactions) this.output.write(`  compact ${item.status} ${dim(shortId(item.id))} ${compactOutput(item.focus)}\n`);
    this.output.write("\n");
  }

  private async dropPendingInput(loop: AgentLoop, idPrefix: string): Promise<void> {
    if (!idPrefix) {
      this.output.write(`${red("✗")} /drop requires a message ID from /pending.\n\n`);
      return;
    }
    const matches = [...loop.pendingInputs(), ...loop.pendingCompactions()].filter((input) => input.id.startsWith(idPrefix));
    if (matches.length !== 1) {
      const message = matches.length === 0 ? "No pending message matches that ID." : "That ID prefix is ambiguous.";
      this.output.write(`${red("✗")} ${message}\n\n`);
      return;
    }
    const selected = matches[0];
    if (!selected) return;
    if ("focus" in selected) await loop.cancelCompaction(selected.id);
    else await loop.cancelPendingInput(selected.id);
    this.output.write(`${green("✓")} Removed pending message ${dim(shortId(selected.id))}.\n\n`);
  }
}

function findOrCreateModel(catalog: ModelCatalog, modelId: string): SubscriptionModel {
  const normalized = modelId.trim();
  const model = catalog.models.find((candidate) => candidate.id === normalized);
  return (
    model ?? {
      id: normalized,
      displayName: normalized,
      supportedReasoningEfforts: [],
      priority: Number.MAX_SAFE_INTEGER,
    }
  );
}

function reasoningChoices(model: SubscriptionModel, currentEffort: string | undefined): ReasoningSelection[] {
  const efforts = [...new Set(model.supportedReasoningEfforts)];
  if (currentEffort && !efforts.includes(currentEffort)) efforts.push(currentEffort);
  return [{}, ...efforts.map((effort) => ({ effort }))];
}

function formatReasoning(effort: string | undefined, model: SubscriptionModel): string {
  if (!effort) {
    return model.defaultReasoningEffort ? `auto ${dim(`(model default: ${model.defaultReasoningEffort})`)}` : "auto";
  }
  return effort === model.defaultReasoningEffort ? `${effort} ${dim("(model default)")}` : effort;
}

class LineInputRouter {
  private interface: LineInterface | undefined;
  private queuedLines: string[] = [];
  private lineWaiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  private approval: { resolve: (approved: boolean) => void; description: string; grantSession?: () => void } | undefined;
  private closed = false;
  private suspended = false;
  private onInterrupt: (() => void) | undefined;

  constructor(
    private readonly input: TerminalReadable,
    private readonly output: TerminalWritable,
    private readonly prompt: string,
  ) {}

  start(onInterrupt: () => void): void {
    this.onInterrupt = onInterrupt;
    this.open();
  }

  nextLine(): Promise<string> {
    const queued = this.queuedLines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("Terminal input closed."));
    return new Promise<string>((resolve, reject) => this.lineWaiters.push({ resolve, reject }));
  }

  requestApproval(description: string, grantSession?: () => void, signal?: AbortSignal): Promise<boolean> {
    if (this.approval) return Promise.reject(new Error("Another tool approval is already pending."));
    return new Promise<boolean>((resolve) => {
      const abort = () => this.resolveApproval(false);
      this.approval = { resolve: (approved) => { signal?.removeEventListener("abort", abort); resolve(approved); }, description, ...(grantSession ? { grantSession } : {}) };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      this.showPendingApproval();
    });
  }

  showPendingApproval(): void {
    const pending = this.approval;
    if (pending) {
      this.output.write(`\n${bold("Allow this tool?")}\n  ${pending.description}\n${yellow("❯")} ${dim(pending.grantSession ? "[y=once / s=session / N=deny]" : "[y/N]")} `);
    }
  }

  resolveApproval(approved: boolean): void {
    const pending = this.approval;
    if (!pending) return;
    this.approval = undefined;
    pending.resolve(approved);
  }

  suspend(): void {
    if (this.closed || this.suspended) return;
    this.suspended = true;
    this.disposeInterface();
  }

  resume(): void {
    if (this.closed || !this.suspended) return;
    this.suspended = false;
    this.open();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.resolveApproval(false);
    this.disposeInterface();
    const error = new Error("Terminal input closed.");
    for (const waiter of this.lineWaiters.splice(0)) waiter.reject(error);
  }

  private open(): void {
    if (this.closed || this.interface) return;
    const readline = createLineInterface({
      input: this.input,
      output: this.output,
      terminal: Boolean(this.input.isTTY && this.output.isTTY),
    });
    this.interface = readline;
    readline.setPrompt(this.prompt);
    readline.on("line", (line) => {
      if (this.routeApproval(line)) return;
      const waiter = this.lineWaiters.shift();
      if (waiter) waiter.resolve(line);
      else this.queuedLines.push(line);
      readline.prompt();
    });
    readline.on("SIGINT", () => {
      this.onInterrupt?.();
      if (!this.closed) readline.prompt();
    });
    readline.on("close", () => {
      if (this.interface === readline) this.interface = undefined;
      if (!this.closed && !this.suspended) this.close();
    });
    readline.prompt();
  }

  private routeApproval(line: string): boolean {
    const pending = this.approval;
    if (!pending || canHandleCommandWithoutSuspendingInput(line.trim())) return false;
    const answer = line.trim().toLowerCase();
    if (answer === "s" && pending.grantSession) {
      this.approval = undefined;
      try { pending.grantSession(); pending.resolve(true); } catch { pending.resolve(false); }
      return true;
    }
    if (answer === "y" || answer === "yes" || answer === "n" || answer === "no" || answer === "") {
      this.approval = undefined;
      pending.resolve(answer === "y" || answer === "yes");
      return true;
    }
    this.output.write(`${dim("Approval still pending; answer y or n. Your message was sent to the Agent input queue.")}\n`);
    return false;
  }

  private disposeInterface(): void {
    const readline = this.interface;
    if (!readline) return;
    this.interface = undefined;
    readline.removeAllListeners();
    readline.close();
  }
}

function canHandleCommandWithoutSuspendingInput(line: string): boolean { return /^\/(?:stop|permissions|skills)(?:\s|$)/.test(line); }

function catalogLabel(catalog: ModelCatalog): string {
  if (catalog.authority === "account_live") return "· live from ChatGPT";
  if (catalog.authority === "account_cache") return `· cached ${formatAge(catalog.fetchedAt)}`;
  return "· built-in fallback";
}

function formatAge(timestamp: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function shortenPath(path: string): string {
  const home = process.env.HOME;
  return home && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function shortSession(sessionId: string): string {
  return sessionId.length > 12 ? `session ${sessionId.slice(0, 8)}` : `session ${sessionId}`;
}

function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) : id;
}

function compactArguments(arguments_: Record<string, unknown>): string {
  const serialized = JSON.stringify(arguments_);
  return serialized.length > 180 ? `${serialized.slice(0, 177)}...` : serialized;
}

function compactOutput(output: string): string {
  const normalized = output.replace(/\s+/g, " ").trim();
  return normalized.length > 200 ? `${normalized.slice(0, 197)}...` : normalized;
}

function formatError(error: unknown): string {
  return safeDiagnostic(error);
}

const colorsEnabled = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
const color = (code: number, text: string) => (colorsEnabled ? `\u001B[${code}m${text}\u001B[0m` : text);
const bold = (text: string) => color(1, text);
const dim = (text: string) => color(2, text);
const red = (text: string) => color(31, text);
const green = (text: string) => color(32, text);
const yellow = (text: string) => color(33, text);
const cyan = (text: string) => color(36, text);
