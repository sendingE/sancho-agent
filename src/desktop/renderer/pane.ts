import { displayModelEffort, displayModelProvider, language, sessionDisplayTitle, t } from "../i18n.js";
import type { PaneState } from "../layout-state.js";
import type { FailedAttemptPreview, OpenSession, TranscriptItem, WorkbenchApproval } from "../../workbench/session.js";
import { continueTaskMessage, failureSummary, recoveryInput } from "./failure.js";
import { approvalCard } from "./approval-card.js";
import type { ApprovalChoice, PermissionPreset, SessionPermissionPreset, SessionPermissions } from "../../security/approval.js";
import type { TimedAgentActivity } from "../../core/types.js";
import { renderMarkdown, type MarkdownActions } from "./markdown.js";
import { ReplyImages } from "./reply-images.js";
import { ContextComposer, installContextCapture, imageElement } from "./context.js";
import type { UserImage, UserInputPresentation } from "../../runtime/types.js";
import { matchesDraft, type DraftSnapshot } from "../draft-state.js";
import { activityLabel, isSessionBusy, queuesComposerInput } from "./activity.js";
import type { CompactionRequest } from "../../runtime/types.js";
import { parseComposerCommand } from "../composer-command.js";
import { ComposerCommands } from "./composer-commands.js";
import type { SyncStatus } from "../session-sync.js";

const permissionPresets = {
  manual: ["Manual", "手动", "Asks before executing any tool call, including reading files and listing directories.", "每次执行工具前都询问，包括读取文件和列出目录。"],
  "auto-edit": ["Auto Edit", "自动编辑", "Allows routine workspace reads, edits, and recognized low-risk commands. Asks before other actions that need approval.", "自动允许常规项目读取、编辑及可识别的低风险命令。其他需要批准的操作会询问。"],
  auto: ["Auto", "自动审核", "Allows routine operations. A separate model request reviews eligible commands, including ordinary pipelines and multiple lines. Network targets are authorized separately. You decide if the review is inconclusive or unavailable.", "自动允许常规操作，符合条件的命令（含普通管道和多行）交给独立模型请求审核。联网目标单独授权；审核无结论或不可用时会询问。"],
  "full-allow": ["Full Allow", "全允许", "Automatically allows sandboxed reads, edits, commands, and ordinary external destinations while active. Explicit rules and private-address restrictions still apply. First workspace trust, listening, real credentials, and team launches retain confirmation.", "自动允许沙箱内读取、编辑、命令及普通外网目标。切换模式后恢复对应审批；明确规则和私网限制仍生效。首次工作区信任、监听、真实凭据和队友启动保留独立确认。"],
} as const satisfies Record<PermissionPreset, readonly [string, string, string, string]>;
const permissionPresentations = {
  ...permissionPresets,
  review: ["Legacy Review", "旧版逐次询问", "Allows routine reads and asks when operations require confirmation.", "自动允许常规读取，操作需要授权时询问。"],
  "read-only": ["Legacy Read-only", "旧版只读", "Allows workspace reads and blocks commands, edits, and tool network access.", "允许读取工作区，禁用命令、编辑和工具联网。"],
  "workspace-edits": ["Legacy Workspace Edits", "旧版工作区编辑", "Allows file edits after workspace trust is confirmed. Command and network approvals still apply.", "信任工作区后允许文件编辑，命令及联网仍需遵守审批规则。"],
} as const satisfies Record<SessionPermissionPreset, readonly [string, string, string, string]>;

export type { OpenSession } from "../../workbench/session.js";

export interface PaneActions {
  retrySync?(): void;
  activate(): void;
  save(draft: string, scrollTop: number, contextClipIds?: string[], contextOriginalImageIds?: string[], draftRevision?: string): void;
  submit(text: string, contextClipIds?: string[], contextOriginalImageIds?: string[], queue?: boolean): Promise<void>;
  acceptedDraft?(sessionId: string, draft: DraftSnapshot): Promise<void>;
  stop(): Promise<void>;
  cancelCompaction?(operationId: string): Promise<void>;
  resumeQueue?(): Promise<void>;
  removeQueuedInput?(inputId: string): Promise<void>;
  command(command: string, params?: Record<string, unknown>): void;
  copy(text: string): void;
  checkConnection(): void;
  providerLabel?(provider: string): string;
  openModelConnection?(pane: AgentPane): void;
  hasChatGptPlan?(): boolean;
  manageChatGptUsage?(): void;
  approve?(approvalId: string, choice: ApprovalChoice | { optionId: string }): Promise<void>;
  setPermissionPreset?(preset: PermissionPreset): Promise<void>;
  revokePermissions?(commandId?: string): Promise<void>;
  openWorkspaceNetworkSettings?(sessionId: string): Promise<void>;
  openLink?(url: string): void;
}

export class AgentPane {
  private static readonly instances = new Set<AgentPane>();
  private static readonly admissions = new Map<string, number>();
  private static readonly pendingAdmissions = new Set<Promise<void>>();
  private static languageChangePending = false;

  static setLanguageChangePending(pending: boolean): void {
    AgentPane.languageChangePending = pending;
    AgentPane.refreshAdmissions();
  }

  static async waitForAdmissions(): Promise<void> {
    while (AgentPane.pendingAdmissions.size) {
      await Promise.allSettled(AgentPane.pendingAdmissions);
    }
  }
  readonly element = document.createElement("section");
  readonly conversation = document.createElement("div");
  readonly messages = document.createElement("div");
  readonly prompt = document.createElement("textarea");
  readonly title = document.createElement("span");
  private readonly status = document.createElement("span");
  private readonly send = document.createElement("button");
  private readonly queue = document.createElement("button");
  private readonly modelConnection = document.createElement("button");
  private readonly modelProvider = document.createElement("span");
  private readonly modelId = document.createElement("span");
  private readonly modelEffort = document.createElement("span");
  private readonly chatGptPlanUsage = document.createElement("div");
  readonly contextComposer: ContextComposer;
  private readonly disposeContextCapture: () => void;
  private readonly pendingStreamRender = new Map<HTMLElement, string>();
  private readonly replyImages = new ReplyImages(() => ({ ...(this.opened ? { sessionId: this.opened.session.id } : {}), workspace: this.state.cwd }));
  private readonly markdownActions: MarkdownActions = {
    copy: text => this.actions.copy(text), openLink: url => this.actions.openLink?.(url),
  };
  private readonly selectionEnded = () => {
    const selection = window.getSelection();
    for (const [target, text] of this.pendingStreamRender) {
      if (selection?.anchorNode && !selection.isCollapsed && target.contains(selection.anchorNode)) continue;
      if (target.isConnected) this.renderAssistant(target, text);
      this.pendingStreamRender.delete(target);
    }
  };
  private readonly stop = document.createElement("button");
  private readonly tailButton = document.createElement("button");
  private readonly recovery = document.createElement("div");
  private readonly syncBanner = document.createElement("div");
  private syncStatus: SyncStatus = "synced";
  private readonly composerCommands: ComposerCommands;
  private readonly maintenance = document.createElement("div");
  private maintenanceKey = "";
  private readonly approvalArea = document.createElement("div");
  private readonly permissionMenu = document.createElement("details");
  private readonly permissionLabel = document.createElement("summary");
  private readonly permissionPreset = document.createElement("select");
  private readonly permissionPresetPlaceholder = new Option();
  private readonly permissionDescription = document.createElement("p");
  private readonly permissionGrants = document.createElement("p");
  private permissionPresetChanging = false;
  private readonly revoke = document.createElement("button");
  private readonly permissionError = document.createElement("p");
  private readonly permissionPath = document.createElement("code");
  private readonly commandGrants = document.createElement("div");
  private permissionKey = "";
  private readonly activityRow = document.createElement("div");
  private readonly activityText = document.createElement("span");
  private readonly activityTime = document.createElement("span");
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private streamTimer: ReturnType<typeof setTimeout> | undefined;
  private streamText = "";
  private approvalIds = "";
  private waiting = false;
  private get submitting(): boolean { return this.state.sessionId !== null && AgentPane.admissions.has(this.state.sessionId); }
  private get submissionStartedAt(): number { return this.state.sessionId ? AgentPane.admissions.get(this.state.sessionId) ?? Date.now() : Date.now(); }
  private disconnected = false;
  private stream: HTMLElement | undefined;
  private failedAttemptView: HTMLElement | undefined;
  private readonly tools = new Map<string, HTMLDetailsElement>();
  private readonly noticeIds = new Set<string>();
  private readonly userInputIds = new Set<string>();
  private readonly finishedCompactions = new Set<string>();
  private activeAutoCompactionId: string | undefined;
  opened: OpenSession | undefined;
  loading = false;
  copyMode = false;
  followTail = false;
  unread = false;
  private restoring = false;

  constructor(public state: PaneState, private readonly actions: PaneActions) {
    state.draftRevision ??= crypto.randomUUID();
    AgentPane.instances.add(this);
    this.element.className = "agent-pane";
    this.element.dataset.paneId = state.id;
    this.element.tabIndex = -1;
    const header = document.createElement("header");
    header.className = "pane-header";
    this.title.className = "pane-title";
    this.title.textContent = t("Opening session…", "正在打开会话…");
    this.status.className = "pane-phase";
    const heading = document.createElement("div");
    heading.className = "pane-heading";
    heading.append(this.title, this.status);
    header.append(heading);
    this.permissionMenu.className = "pane-permissions";
    this.permissionMenu.append(this.permissionLabel);
    const permissionContent = document.createElement("div");
    permissionContent.className = "permission-popover";
    const presetLabel = document.createElement("label");
    presetLabel.className = "permission-preset";
    presetLabel.textContent = t("Approval mode", "审批模式");
    this.permissionDescription.id = `permission-preset-description-${state.id}`;
    this.permissionPreset.setAttribute("aria-describedby", this.permissionDescription.id);
    for (const [preset, [english, chinese]] of Object.entries(permissionPresets)) {
      this.permissionPreset.add(new Option(t(english, chinese), preset));
    }
    this.permissionPresetPlaceholder.text = t("Choose an approval mode", "选择审批模式");
    this.permissionPresetPlaceholder.value = "";
    this.permissionPresetPlaceholder.hidden = true;
    this.permissionPresetPlaceholder.disabled = true;
    this.permissionPreset.addEventListener("change", async () => {
      if (this.permissionPreset.disabled || !actions.setPermissionPreset || !Object.hasOwn(permissionPresets, this.permissionPreset.value)) return;
      this.permissionPresetChanging = true;
      this.permissionPreset.disabled = true;
      this.permissionError.textContent = "";
      try { await actions.setPermissionPreset(this.permissionPreset.value as PermissionPreset); }
      catch (error) { this.permissionError.textContent = String(error); }
      finally { this.permissionPresetChanging = false; this.update(); }
    });
    presetLabel.append(this.permissionPreset);
    const explanation = document.createElement("p");
    explanation.textContent = t("Every mode uses the sandbox for commands and workspace files and follows workspace rules. The mode resets to Manual when the runtime restarts.", "所有模式都保留命令与项目文件沙箱，并遵守工作区规则。运行服务重启后恢复为手动。");
    this.permissionGrants.title = t("Session grants expire on restart or reset. Command grants match the exact command, arguments and working directory. Revoking grants cannot undo completed actions.", "运行服务重启或会话重置后，临时授权失效。命令授权仅匹配完整命令、参数和工作目录。撤销授权不会回滚已执行操作。");
    this.revoke.textContent = t("Revoke all session grants", "撤销本会话全部授权"); this.revoke.type = "button";
    this.permissionError.setAttribute("role", "alert");
    this.revoke.addEventListener("click", async () => {
      this.revoke.disabled = true; this.permissionError.textContent = "";
      try {
        if (!actions.revokePermissions) throw new Error(t("Permission management is unavailable", "权限管理不可用"));
        await actions.revokePermissions(); this.permissionMenu.open = false;
      } catch (error) { this.permissionError.textContent = String(error); }
      finally { this.revoke.disabled = false; }
    });
    this.permissionPath.className = "permission-workspace";
    this.commandGrants.className = "trusted-commands";
    permissionContent.append(presetLabel, this.permissionDescription, explanation, this.permissionPath, this.permissionGrants, this.commandGrants, this.revoke, this.permissionError);
    this.permissionMenu.append(permissionContent);
    header.append(this.permissionMenu);
    const controls = document.createElement("div");
    controls.className = "pane-controls";
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", t("Pane actions", "分屏操作"));
    for (const [icon, title, command, params] of [
      ["M4 6h16v12H4zM12 6v12", t("Split left and right · Ctrl-b %", "左右分屏 · Ctrl-b %"), "split_pane", { direction: "columns" }],
      ["M4 6h16v12H4zM4 12h16", t("Split top and bottom · Ctrl-b \"", "上下分屏 · Ctrl-b \""), "split_pane", { direction: "rows" }],
      ["M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5", t("Zoom or restore pane · Ctrl-b z", "放大 / 还原分屏 · Ctrl-b z"), "zoom_pane", {}],
      ["M8 16 17 7m-6 0h6v6", t("Move to new tab · Ctrl-b !", "移到新标签 · Ctrl-b !"), "break_pane", {}],
      ["M6 6l12 12M18 6 6 18", t("Close pane and keep its session · Ctrl-b x / Shift+X · Reopen anytime", "关闭分屏，保留会话 · Ctrl-b x / Shift+X；可恢复"), "kill_pane", {}],
    ] as const) {
      const button = document.createElement("button");
      button.type = "button";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "ui-icon");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", icon);
      svg.append(path);
      button.append(svg);
      button.title = title;
      button.setAttribute("aria-label", title);
      button.addEventListener("click", () => actions.command(command, params));
      controls.append(button);
    }
    header.append(controls);
    this.conversation.className = "conversation";
    this.conversation.tabIndex = 0;
    this.conversation.setAttribute("aria-label", t("Conversation history", "对话历史"));
    this.messages.className = "messages";
    this.conversation.append(this.messages);
    this.tailButton.className = "new-output hidden";
    this.tailButton.textContent = t("↓ Latest output", "↓ 最新输出");
    this.tailButton.addEventListener("click", () => this.toBottom());
    const footer = document.createElement("footer");
    footer.className = "composer-area";
    const form = document.createElement("form");
    form.className = "composer";
    this.prompt.className = "pane-prompt";
    this.prompt.rows = 2;
    this.prompt.value = state.draft;
    this.prompt.setAttribute("aria-label", t("Message Sancho", "给 Sancho 发消息"));
    const bottom = document.createElement("div");
    bottom.className = "composer-bottom";
    this.modelConnection.className = "composer-model";
    this.modelConnection.type = "button";
    this.modelConnection.setAttribute("aria-haspopup", "dialog");
    this.modelConnection.setAttribute("aria-controls", "connection-dialog");
    this.modelProvider.className = "composer-model-provider";
    this.modelId.className = "composer-model-id";
    this.modelEffort.className = "composer-model-effort";
    const modelSeparator = document.createElement("span");
    modelSeparator.className = "composer-model-separator";
    modelSeparator.setAttribute("aria-hidden", "true");
    modelSeparator.textContent = "·";
    const modelArrow = document.createElement("span");
    modelArrow.className = "composer-model-arrow";
    modelArrow.setAttribute("aria-hidden", "true");
    modelArrow.textContent = "▾";
    this.modelConnection.append(this.modelProvider, modelSeparator, this.modelId, modelSeparator.cloneNode(true), this.modelEffort, modelArrow);
    this.modelConnection.addEventListener("click", () => this.actions.openModelConnection?.(this));
    this.chatGptPlanUsage.className = "chatgpt-plan-usage hidden";
    const planLabel = document.createElement("span");
    planLabel.textContent = t("Using ChatGPT plan", "正在使用 ChatGPT 订阅");
    const manageUsage = document.createElement("button");
    manageUsage.type = "button";
    manageUsage.textContent = t("Manage usage", "管理用量");
    manageUsage.addEventListener("click", () => this.actions.manageChatGptUsage?.());
    this.chatGptPlanUsage.append(planLabel, manageUsage);
    const hint = document.createElement("span");
    hint.className = "key-hint";
    hint.textContent = t("↵ Send · ⇧↵ New line", "↵ 发送 · ⇧↵ 换行");
    this.send.className = "round-button send-button";
    this.send.type = "submit";
    this.send.textContent = "↑";
    this.send.title = t("Send", "发送");
    this.stop.className = "round-button stop-button hidden";
    this.stop.type = "button";
    this.stop.textContent = "■";
    this.stop.title = t("Stop run", "停止执行");
    this.queue.type = "submit";
    this.queue.className = "secondary-button hidden";
    this.queue.textContent = t("Queue", "排队");
    this.queue.title = t("Send as a separate turn after the current turn", "在当前轮结束后另起一轮发送");
    bottom.append(hint, this.modelConnection, this.stop, this.queue, this.send);
    form.append(this.prompt, this.chatGptPlanUsage, bottom);
    this.contextComposer = new ContextComposer(state, form, this.prompt, () => { this.markDraftChanged(); this.persist(); this.update(); }, () => ({ ...(this.opened ? { sessionId: this.opened.session.id } : {}), workspace: this.state.cwd }), this.element);
    this.composerCommands = new ComposerCommands(form, this.prompt, state.id, () => this.state.cwd);
    this.disposeContextCapture = installContextCapture(this.messages, () => ({ ...(this.opened ? { sessionId: this.opened.session.id } : {}), workspace: this.state.cwd }));
    document.addEventListener("selectionchange", this.selectionEnded);
    this.recovery.className = "recovery-bar hidden";
    this.approvalArea.className = "pane-approvals hidden";
    this.activityRow.className = "agent-activity hidden";
    this.activityRow.setAttribute("role", "status"); this.activityRow.setAttribute("aria-live", "polite");
    const activityDot = document.createElement("span"); activityDot.className = "activity-orbit"; activityDot.setAttribute("aria-hidden", "true");
    this.activityText.className = "activity-label"; this.activityTime.className = "activity-time";
    this.activityTime.setAttribute("aria-hidden", "true");
    this.activityRow.append(activityDot, this.activityText, this.activityTime);
    this.maintenance.className = "maintenance-queue hidden";
    this.syncBanner.className = "pane-sync hidden";
    this.syncBanner.setAttribute("role", "status");
    footer.append(this.tailButton, this.syncBanner, this.recovery, this.approvalArea, this.maintenance, this.activityRow, form);
    this.element.append(header, this.conversation, footer);
    this.element.addEventListener("pointerdown", () => actions.activate());
    this.element.addEventListener("focusin", () => actions.activate());
    this.prompt.addEventListener("input", () => { this.markDraftChanged(); this.persist(); this.update(); });
    this.prompt.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if(event.repeat)return;
        form.requestSubmit(this.send);
      }
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = this.prompt.value.trim();
      const contextClipIds = this.contextComposer.ids;
      const contextOriginalImageIds = this.contextComposer.originalImageIds;
      if ((!text && !contextClipIds.length) || this.send.disabled) return;
      const sessionId = this.opened?.session.id;
      if (!sessionId) return;
      const snapshot: DraftSnapshot = { draft: this.prompt.value, draftRevision: this.state.draftRevision!, contextClipIds, contextOriginalImageIds };
      this.persist();
      this.toBottom();
      this.send.disabled = true;
      AgentPane.admissions.set(sessionId, Date.now());
      AgentPane.refreshAdmissions();
      const admission = actions.submit(text, contextClipIds, contextOriginalImageIds, event.submitter === this.queue).then(() => {
        if (actions.acceptedDraft) return actions.acceptedDraft(sessionId, snapshot);
        this.clearAcceptedDraft(sessionId, snapshot);
      })
        .catch(() => { /* Unaccepted input was never cleared or moved to another view. */ })
        .finally(() => {
          AgentPane.pendingAdmissions.delete(admission);
          AgentPane.admissions.delete(sessionId);
          AgentPane.refreshAdmissions();
        });
      AgentPane.pendingAdmissions.add(admission);
    });
    this.stop.addEventListener("click", () => void actions.stop());
    this.conversation.addEventListener("scroll", () => {
      if (this.restoring) return;
      this.followTail = this.conversation.scrollHeight - this.conversation.scrollTop - this.conversation.clientHeight < 40;
      if (this.followTail) this.unread = false;
      this.tailButton.classList.toggle("hidden", !this.unread);
      this.persist();
    });
    this.conversation.addEventListener("mouseup", () => {
      const selection = window.getSelection();
      if (selection?.anchorNode && selection.focusNode && this.conversation.contains(selection.anchorNode) && this.conversation.contains(selection.focusNode)) {
        const text = selection.toString();
        if ([...text].length > 1) actions.copy(text);
      }
    });
    this.messages.addEventListener("sancho-image-loaded", () => { if (this.followTail && !this.copyMode) this.toBottom(); });
    this.update();
  }

  selectSessionView(state: PaneState): void {
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.streamTimer = undefined; this.stream = undefined; this.streamText = ""; this.pendingStreamRender.clear();
    this.opened = undefined; this.copyMode = false; this.followTail = false; this.unread = false; this.restoring = true;
    this.state.sessionId = state.sessionId; this.state.cwd = state.cwd; this.state.draft = state.draft; this.state.scrollTop = state.scrollTop;
    this.state.draftRevision = state.draftRevision ?? crypto.randomUUID();
    this.prompt.value = state.draft; this.contextComposer.replace(state.contextClipIds ?? [], false, state.contextOriginalImageIds ?? []);
    this.messages.replaceChildren(); this.failedAttemptView = undefined; this.tools.clear(); this.recovery.classList.add("hidden"); this.tailButton.classList.add("hidden");
    this.setApprovals([]); this.setSyncStatus("syncing");
  }

  apply(opened: OpenSession): void {
    const top = this.state.scrollTop;
    if (this.opened?.session.id !== opened.session.id) { this.finishedCompactions.clear(); this.replyImages.clear(); }
    if (this.opened?.session.id !== opened.session.id || this.opened?.state.activeRunId !== opened.state.activeRunId) this.activeAutoCompactionId = undefined;
    // Two panes may receive the same snapshot. Each view owns its event projection.
    opened = structuredClone(opened);
    this.opened = opened;
    this.state.sessionId = opened.session.id;
    this.state.cwd = opened.session.cwd;
    this.messages.replaceChildren();
    this.noticeIds.clear();
    this.userInputIds.clear();
    this.tools.clear();
    this.stream = undefined;
    this.streamText = "";
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    for (const item of opened.transcript) {
      if (item.kind === "tool") {
        this.tool(item.callId ?? item.id, item.name ?? "tool", item.arguments);
        if (item.ok !== undefined) this.toolResult(item.callId ?? item.id, item.ok, item.text ?? "");
      } else if (item.kind === "notice") this.notice(item.id, language === "en" ? item.englishText ?? item.text ?? "" : item.text ?? "");
      else if (item.kind === "user") this.userMessage(item.id, item.text ?? "", item.images, item.presentation);
      else {
        const content = this.message(item.kind, language === "en" ? item.englishText ?? item.text ?? "" : item.text ?? "", item.id);
        for (const image of item.images ?? []) content.append(imageElement(image, { sessionId: opened.session.id, messageId: item.id, workspace: this.state.cwd }));
      }
    }
    this.renderFailedAttempt(opened.failedAttempt);
    if (opened.streamingText) { this.streamText = opened.streamingText; this.stream = this.message("assistant", opened.streamingText); }
    if (opened.state.activeRunId && !opened.activity) opened.activity = { phase: "waiting_model", startedAt: Date.now(), updatedAt: Date.now() };
    this.restoreScroll(top);
    this.renderRecovery();
    this.update();
  }

  setApprovals(requests: WorkbenchApproval[]): void {
    if (this.opened?.state.persistenceError) requests = [];
    const key = JSON.stringify([this.opened?.session.id, requests.map((request) => request.approvalId)]);
    this.waiting = requests.length > 0;
    if (key !== this.approvalIds) {
      this.approvalIds = key;
      this.approvalArea.replaceChildren(...requests.map((request) => approvalCard(request, async (choice) => {
        if (!this.actions.approve) throw new Error(t("Approval service is unavailable", "授权服务不可用"));
        await this.actions.approve(request.approvalId, choice);
      }, this.actions.copy)));
    }
    this.approvalArea.classList.toggle("hidden", !this.waiting);
    this.update();
  }

  setPermissions(permissions: SessionPermissions): void {
    if (this.opened) this.opened.permissions = permissions;
    this.update();
  }

  get synchronized(): boolean { return this.syncStatus === "synced" && !this.disconnected; }
  get synchronizationFailed(): boolean { return this.syncStatus === "failed"; }

  setSyncStatus(status: SyncStatus): void {
    this.syncStatus = status;
    this.element.dataset.syncStatus = status;
    this.syncBanner.replaceChildren();
    if (status !== "synced") {
      const label = document.createElement("span");
      label.textContent = status === "syncing" ? t("Restoring session progress…", "正在恢复会话进度…") : status === "failed"
        ? t("Could not restore session progress. Existing content and drafts are kept. Tasks will not run again.", "会话进度恢复失败。已有内容和草稿保留，任务不会重新执行。") : t("The runtime has exited. Restart Sancho.", "运行服务已退出，请重启 Sancho。");
      this.syncBanner.append(label);
      if (status === "failed") {
        const retry = document.createElement("button"); retry.type = "button"; retry.textContent = t("Sync again", "重新同步");
        retry.addEventListener("click", () => this.actions.retrySync?.());
        this.syncBanner.append(retry);
      }
    }
    this.syncBanner.classList.toggle("hidden", status === "synced");
    this.update();
  }

  event(method: string, params: Record<string, unknown>): void {
    if (!this.opened) return;
    if (typeof params.sessionId === "string" && params.sessionId !== this.opened.session.id) return;
    if (method === "turn/stop_result") {
      // This is a diagnostic notice, never a live state replacement. A stale
      // result must not mark a newer turn or summary stopped.
      const state = this.opened.state;
      if ((state.activeRunId && state.activeRunId !== params.runId)
        || (state.activeCompactionId && state.activeCompactionId !== params.operationId)) return;
      if (params.outcome === "unconfirmed" || params.outcome === "failed") {
        const processIds = Array.isArray(params.pendingProcessIds)
          ? params.pendingProcessIds.filter(id => typeof id === "string" && /^process-\d+$/.test(id)).join(", ")
          : "";
        const message = params.outcome === "unconfirmed"
          ? t("Stop requested. Local completion is not yet confirmed.", "已请求停止，尚未确认本地执行退出。")
          : t("Local stop or cleanup could not be confirmed.", "无法确认本地执行或清理已结束。");
        this.message("status", processIds ? `${message} ${t("Still tracked:", "仍在跟踪：")} ${processIds}` : message);
      }
      return;
    }
    const runScoped = ["turn/model_attempt", "turn/text_delta", "tool/call", "tool/result", "turn/completed", "turn/failed", "turn/aborted"].includes(method);
    if (runScoped && typeof params.runId === "string" && params.runId !== this.opened.state.activeRunId) return;
    if (method === "session/compaction" || method === "session/operation_error") {
      const operationId = typeof params.operationId === "string" ? params.operationId : undefined;
      const automatic = params.trigger === "threshold" || params.trigger === "overflow";
      const terminal = ["completed", "noop", "cancelled", "failed"].includes(String(params.status));
      const ownsActivity = automatic
        ? params.runId === this.opened.state.activeRunId && (!this.activeAutoCompactionId || this.activeAutoCompactionId === operationId)
        : Boolean(this.opened.state.activeCompactionId && (!operationId || this.opened.state.activeCompactionId === operationId));
      if (operationId && this.finishedCompactions.has(operationId)) return;
      if (automatic) {
        if (params.runId !== this.opened.state.activeRunId) return;
        if (terminal && this.activeAutoCompactionId && operationId !== this.activeAutoCompactionId) return;
        if (params.status === "running") {
          if (this.activeAutoCompactionId && this.activeAutoCompactionId !== operationId) this.finishedCompactions.add(this.activeAutoCompactionId);
          this.activeAutoCompactionId = operationId;
        }
      } else if (terminal && operationId && operationId !== this.opened.state.activeCompactionId
        && !this.opened.state.compactions?.some(item => item.id === operationId && item.status === "queued")) {
        // A retired/unknown manual operation cannot replace a newer business turn's state.
        // Replayed completions are rendered from transcript, so they need no live replay here.
        return;
      }
      if (params.state) this.opened.state = structuredClone(params.state) as OpenSession["state"];
      if (method === "session/operation_error") this.message("status", String(params.message));
      else if (terminal) {
        const notice = params.notice as { id?: string; text?: string; englishText?: string } | undefined;
        const label = params.saved === true && params.status === "failed" ? t("The summary was saved, but compaction did not finish. Further execution has stopped. Check the state before continuing.", "摘要已保存，但整理收尾未完成；后续执行已停止，请检查状态后继续。")
          : params.saved === true && params.stopped === true ? t("The summary was saved and further execution has stopped. Queued messages are kept.", "摘要已保存，后续执行已停止；排队输入仍保留。")
          : params.status === "noop" ? t("Context and compaction instructions are unchanged. A new summary is unnecessary.", "上下文和整理要求未变，无需再次生成摘要。") : params.status === "completed" ? t("Context compacted. The original conversation is kept.", "上下文已整理，原始对话仍保留。")
          : params.status === "cancelled" ? t("Compaction cancelled. The unsaved summary was discarded. Queued messages are kept.", "整理已取消，未提交的摘要已丢弃；排队输入仍保留。")
          : t(
            `Compaction did not finish${params.saved === true ? " (saved summary kept)" : ""}: ${String(params.message ?? "Check the status and try again")}`,
            `整理未完成${params.saved === true ? "，已保存的摘要仍保留" : ""}：${String(params.message ?? "请检查后重试")}`,
          );
        this.notice(notice?.id ?? `compaction:${operationId ?? String(params.status)}`, (language === "zh-CN" ? notice?.text : notice?.englishText) ?? label);
        if (operationId) this.finishedCompactions.add(operationId);
        if (automatic) this.activeAutoCompactionId = undefined;
        // A cancellation request is not proof the enclosing turn has settled.
        if (ownsActivity && this.opened.activity?.phase !== "stopping") delete this.opened.activity;
      }
      this.update(); return;
    }
    if (method === "turn/model_attempt") {
      if (params.purpose === "summary") return;
      if (params.phase === "failed") {
        if (this.stream) {
          this.pendingStreamRender.delete(this.stream);
          this.stream.closest("article")?.remove();
        }
        if (this.streamTimer) clearTimeout(this.streamTimer);
        this.streamTimer = undefined;
        this.stream = undefined; this.streamText = "";
        if (params.failedAttempt) this.renderFailedAttempt(params.failedAttempt as FailedAttemptPreview);
        if (this.followTail && !this.copyMode) this.toBottom();
      } else if (params.phase === "started") { this.flushStream(); this.stream = undefined; this.streamText = ""; }
      return;
    }
    if (method === "turn/context_budget") {
      const budget = params.budget as { warning?: string } | undefined;
      if (budget?.warning) {
        const warning = language === "en" && typeof params.englishWarning === "string" ? params.englishWarning : budget.warning;
        this.notice(typeof params.recordId === "string" ? params.recordId : crypto.randomUUID(), warning);
      }
      return;
    }
    if (method === "turn/backup") {
      const id = typeof params.recordId === "string" ? params.recordId : crypto.randomUUID();
      if (params.status === "failed") this.notice(id, t(`No backup is available for this run. ${String(params.message)}`, String(params.message)));
      if (params.status === "saved") {
        const backup = params.snapshot as { files: number; id: string };
        this.notice(id, t(`Backed up ${backup.files} ${backup.files === 1 ? "file" : "files"} · ${backup.id}`, `已备份 ${backup.files} 个文件 · ${backup.id}`));
      }
      return;
    }
    if (method === "session/persistence_error") {
      this.opened.state = structuredClone(params.state) as OpenSession["state"];
      this.renderFailedAttempt();
      this.flushStream(); this.stream = undefined; this.streamText = "";
      delete this.opened.activity;
      this.message("status", String(params.message));
      this.setApprovals([]);
      this.renderRecovery(); this.update();
      return;
    }
    if (method === "turn/activity") {
      const matchesRun = Boolean(params.runId && params.runId === this.opened.state.activeRunId);
      const matchesCompact = Boolean(params.operationId && params.operationId === this.opened.state.activeCompactionId);
      if (!matchesRun && !matchesCompact) return;
      const activity = params.activity as TimedAgentActivity;
      if (this.opened.activity?.phase === "stopping" && activity.phase !== "stopping") return;
      this.opened.activity = activity;
      if (this.opened.activity.phase === "waiting_model") { this.flushStream(); this.stream = undefined; this.streamText = ""; }
      this.update(); return;
    }
    if (method === "turn/started" || method === "turn/follow_up_started") {
      // The committed run may already be in an attachment snapshot before its
      // start notification is delivered. Do not add the user row or clear text twice.
      if (params.runId && this.opened.state.activeRunId === params.runId) return;
      this.renderFailedAttempt();
      this.flushStream();
      this.opened.state.activeRunId = typeof params.runId === "string" ? params.runId : null;
      this.opened.state.phase = "sampling";
      this.recovery.classList.add("hidden");
      if (typeof params.inputId === "string") this.userMessage(`input-${params.inputId}`, String(params.message ?? ""), params.images as UserImage[] | undefined, params.presentation as UserInputPresentation | undefined);
      else this.userMessage(`run-${String(params.runId)}`, String(params.message ?? ""), params.images as UserImage[] | undefined, params.presentation as UserInputPresentation | undefined);
      this.stream = undefined;
      this.streamText = "";
      this.opened.activity = params.activity as TimedAgentActivity | undefined ?? { phase: "waiting_model", startedAt: Date.now(), updatedAt: Date.now() };
    } else if (method === "turn/text_delta") {
      if (this.opened.activity?.phase === "stopping") return;
      this.stream ??= this.message("assistant", "");
      this.streamText += String(params.delta ?? "");
      this.opened.activity = { phase: "responding", startedAt: this.opened.activity?.startedAt ?? Date.now(), updatedAt: Date.now() };
      this.streamTimer ??= setTimeout(() => this.flushStream(), 80);
    } else if (method === "tool/call") {
      const call = params.call as { callId: string; name: string; arguments: unknown };
      this.flushStream(); this.stream = undefined; this.streamText = "";
      this.tool(call.callId, call.name, call.arguments);
    } else if (method === "image/saved") {
      const image = params.image as UserImage | undefined, id = `generated-${String(params.callId)}`;
      if (image?.assetId && ![...this.messages.children].some(row => (row as HTMLElement).dataset.messageId === id)) {
        const content = this.message("assistant", "", id);
        content.append(imageElement(image, { sessionId: this.opened.session.id, messageId: id, workspace: this.state.cwd }));
      }
    } else if (method === "tool/result") {
      const call = params.call as { callId: string; name?: string };
      const result = params.result as { ok: boolean; output: string; images?: UserImage[]; terminal?: boolean };
      this.toolResult(call.callId, result.ok, result.output);
      const id = `generated-${call.callId}`;
      if (result.ok && result.images?.length && ![...this.messages.children].some(row => (row as HTMLElement).dataset.messageId === id)) {
        const content = this.message("assistant", "", id);
        for (const image of result.images) content.append(imageElement(image, { sessionId: this.opened.session.id, messageId: id, workspace: this.state.cwd }));
      }
      if (call.name === "generate_image" && !result.ok && result.terminal) {
        const saved = [...this.messages.children].some(row => (row as HTMLElement).dataset.messageId === id);
        this.notice(saved ? `generated-error-${call.callId}` : id, result.output);
      }
    } else if (method === "input/admitted") {
      if (typeof params.messageId === "string") this.userMessage(`input-${params.messageId}`, String(params.message ?? ""), params.images as UserImage[] | undefined, params.presentation as UserInputPresentation | undefined);
      else this.message("user", String(params.message ?? ""));
    } else if (["turn/completed", "turn/failed", "turn/aborted"].includes(method)) {
      this.renderFailedAttempt();
      this.flushStream();
      this.opened.state.activeRunId = null;
      this.opened.state.phase = method === "turn/failed" ? "failed" : method === "turn/aborted" ? "aborted" : "completed";
      if (params.state) this.opened.state = structuredClone(params.state) as OpenSession["state"];
      this.activeAutoCompactionId = undefined;
      this.stream = undefined;
      this.streamText = "";
      delete this.opened.activity;
      if (params.message) this.message("status", String(params.message));
    } else if (method === "config/changed") {
      if (typeof params.provider === "string") this.opened.config.provider = params.provider;
      this.opened.config.model = String(params.model ?? this.opened.config.model);
      this.opened.config.reasoningEffort = typeof params.reasoningEffort === "string" ? params.reasoningEffort : null;
      this.opened.config.longContext = params.longContext === true;
    }
    this.update();
    if (this.followTail && !this.copyMode) this.toBottom();
    else {
      this.unread = true;
      this.tailButton.classList.remove("hidden");
    }
  }

  updateModelConnection(running = isSessionBusy(this.opened?.state, this.opened?.activity)): void {
    const config = this.opened?.config;
    const busy = this.submitting || running;
    const external = this.opened?.external;
    this.modelId.classList.toggle("hidden", Boolean(external));
    this.modelEffort.classList.toggle("hidden", Boolean(external));
    this.modelConnection.disabled = Boolean(external) || !config || !this.synchronized || busy || AgentPane.languageChangePending || !this.actions.openModelConnection;
    this.modelConnection.classList.toggle("loading", !config);
    this.modelConnection.classList.toggle("external-route", Boolean(external));
    if (external) {
      this.modelConnection.removeAttribute("aria-haspopup");
      this.modelConnection.removeAttribute("aria-controls");
    } else {
      this.modelConnection.setAttribute("aria-haspopup", "dialog");
      this.modelConnection.setAttribute("aria-controls", "connection-dialog");
    }
    const usingChatGptPlan = config && (config.provider ?? "chatgpt") === "chatgpt" && this.actions.hasChatGptPlan?.();
    this.chatGptPlanUsage.classList.toggle("hidden", !usingChatGptPlan);
    if (!config) {
      const loading = t("Loading model…", "正在加载模型…");
      this.modelId.textContent = loading;
      this.modelConnection.title = loading;
      this.modelConnection.setAttribute("aria-label", loading);
      return;
    }
    if (external) {
      this.modelProvider.textContent = config.model;
      this.modelConnection.title = t("Model and settings are managed by this agent.", "模型和设置由此 Agent 管理。");
      this.modelConnection.setAttribute("aria-label", config.model);
      return;
    }
    const providerId = config.provider ?? "chatgpt";
    const provider = displayModelProvider(providerId, this.actions.providerLabel?.(providerId));
    const effort = displayModelEffort(providerId, config.reasoningEffort);
    this.modelProvider.textContent = provider;
    this.modelId.textContent = config.model;
    this.modelEffort.textContent = effort;
    const route = `${provider} · ${config.model} · ${effort}`;
    this.modelConnection.setAttribute("aria-label", t(`Model connection · ${route}`, `模型连接 · ${route}`));
    this.modelConnection.title = busy ? `${route}\n${t("Wait for this session to become idle before changing its model.", "请等待当前会话空闲后再切换模型。")}` : route;
  }

  update(): void {
    this.title.textContent = this.opened ? sessionDisplayTitle(this.opened.session) : t("Opening session…", "正在打开会话…");
    this.title.title = `${this.title.textContent}\n${this.state.cwd}`;
    const running = isSessionBusy(this.opened?.state, this.opened?.activity);
    this.updateModelConnection(running);
    const stopping = this.opened?.activity?.phase === "stopping" || this.opened?.external?.stopping === true;
    const pending = this.opened?.state.compactions?.filter((item) => item.status === "queued" || item.status === "running") ?? [];
    const paused = this.opened?.state.queuePaused;
    const queued = this.opened?.external?.pending ?? [];
    const maintenanceKey = JSON.stringify([pending, paused, running, stopping, queued]);
    if (maintenanceKey !== this.maintenanceKey) {
      this.maintenanceKey = maintenanceKey; this.maintenance.replaceChildren();
      for (const item of pending) {
        const row = document.createElement("div"), label = document.createElement("span"), cancel = document.createElement("button");
        label.textContent = `${item.status === "running" ? stopping ? t("Stopping compaction", "正在停止整理") : t("Compacting context", "正在整理上下文") : t("Compaction queued", "整理已排队")}${item.focus ? ` · ${item.focus.slice(0, 80)}` : ""}`;
        cancel.type = "button"; cancel.textContent = t("Cancel compaction", "取消整理");
        cancel.disabled = stopping && item.status === "running";
        cancel.addEventListener("click", () => void this.actions.cancelCompaction?.(item.id));
        row.append(label, cancel); this.maintenance.append(row);
      }
      for (const input of queued) {
        const row = document.createElement("div"), label = document.createElement("span"), remove = document.createElement("button");
        const preview = input.text.replace(/\s+/g, " ").trim().slice(0, 80);
        label.textContent = preview ? t(`Queued · ${preview}`, `已排队 · ${preview}`) : t("Queued attachment", "附件已排队");
        remove.type = "button"; remove.textContent = t("Remove", "移除");
        remove.setAttribute("aria-label", t("Remove queued message", "移除排队消息"));
        remove.addEventListener("click", () => void this.actions.removeQueuedInput?.(input.id));
        row.append(label, remove); this.maintenance.append(row);
      }
      if (paused) {
        const resume = document.createElement("button"); resume.type = "button"; resume.textContent = t("Queue paused · Resume", "队列已暂停 · 确认继续"); resume.disabled = running;
        resume.addEventListener("click", () => void this.actions.resumeQueue?.()); this.maintenance.append(resume);
      }
    }
    this.maintenance.classList.toggle("hidden", !pending.length && !paused && !queued.length);
    this.permissionMenu.classList.toggle("hidden", Boolean(this.opened?.external));
    this.status.textContent = this.disconnected ? t("Runtime disconnected", "服务已断开") : this.syncStatus === "syncing" ? t("Syncing", "正在同步") : this.syncStatus === "failed" ? t("Sync failed", "同步失败") : this.copyMode ? "COPY" : stopping ? t("◷ Stopping", "◷ 正在停止") : this.waiting ? t("◷ Awaiting approval", "◷ 待授权") : running ? t("● Running", "● 进行中") : this.opened?.state.phase === "failed" ? t("Incomplete", "未完成") : this.opened?.state.phase === "aborted" ? t("Stopped", "已停止") : "";
    this.status.title = this.status.textContent;
    const writeGranted = this.opened?.permissions?.workspaceWrite === true;
    const commands = this.opened?.permissions?.commands ?? [];
    const mcpTools = this.opened?.permissions?.mcpTools ?? [];
    const network = this.opened?.permissions?.network ?? [];
    const granted = writeGranted || commands.length > 0 || mcpTools.length > 0 || network.length > 0;
    const preset = this.opened?.permissions?.preset ?? "manual";
    const [english, chinese, description, descriptionZh] = permissionPresentations[preset];
    const presetName = t(english, chinese);
    const grants = Number(writeGranted) + commands.length + mcpTools.length + network.length;
    this.permissionLabel.textContent = presetName;
    this.permissionLabel.setAttribute("aria-label", t(`Approval mode · ${presetName}`, `审批模式 · ${presetName}`));
    if (!this.permissionPresetChanging) {
      const selectable = Object.hasOwn(permissionPresets, preset);
      if (selectable) this.permissionPresetPlaceholder.remove();
      else if (!this.permissionPresetPlaceholder.parentElement) this.permissionPreset.prepend(this.permissionPresetPlaceholder);
      this.permissionPreset.value = selectable ? preset : "";
    }
    this.permissionPreset.disabled = this.permissionPresetChanging || !this.synchronized || !this.opened || !this.actions.setPermissionPreset;
    this.permissionDescription.textContent = t(description, descriptionZh);
    this.permissionGrants.textContent = preset === "read-only" && granted
      ? t("Session grants are paused in Read-only.", "只读模式会暂停临时授权。")
      : t(`Temporary session grants (${grants})`, `临时会话授权（${grants}）`);
    if (writeGranted) this.permissionGrants.textContent += t(" · Project edits", " · 项目编辑");
    this.permissionPath.textContent = this.opened?.permissions?.workspace ?? this.state.cwd;
    this.permissionPath.title = this.permissionPath.textContent;
    this.permissionMenu.classList.toggle("granted", preset !== "read-only" && granted);
    this.revoke.classList.toggle("hidden", !granted);
    this.stop.classList.toggle("hidden", !running && !(!this.synchronized && !this.disconnected && this.state.sessionId));
    this.stop.disabled = stopping;
    this.stop.title = stopping ? t("Stop requested. Waiting for the current operation.", "已请求停止，等待当前操作收尾") : t("Stop this run and keep queued messages", "停止当前执行；保留排队输入");
    this.messages.setAttribute("aria-busy", String(running));
    const key = JSON.stringify([commands, mcpTools, network]);
    if (key !== this.permissionKey) {
      this.permissionKey = key; this.commandGrants.replaceChildren();
      for (const grant of commands) {
        const row = document.createElement("div"), code = document.createElement("code"), button = document.createElement("button");
        code.textContent = grant.command; code.title = t(`Timeout: ${grant.timeoutMs} ms`, `超时参数：${grant.timeoutMs} ms`);
        button.type = "button"; button.textContent = t("Revoke", "撤销");
        button.addEventListener("click", async () => {
          button.disabled = true; this.permissionError.textContent = "";
          try { if (!this.actions.revokePermissions) throw new Error(t("Permission management is unavailable", "权限管理不可用")); await this.actions.revokePermissions(grant.id); }
          catch (error) { this.permissionError.textContent = String(error); button.disabled = false; }
        });
        row.append(code, button); this.commandGrants.append(row);
      }
      for (const grant of mcpTools) {
        const row = document.createElement("div"), code = document.createElement("code"), button = document.createElement("button");
        code.textContent = `MCP · ${grant.serverId}/${grant.toolName}`;
        code.title = `${grant.transport} · ${grant.target}`;
        button.type = "button"; button.textContent = t("Revoke", "撤销");
        button.addEventListener("click", async () => {
          button.disabled = true; this.permissionError.textContent = "";
          try { if (!this.actions.revokePermissions) throw new Error(t("Permission management is unavailable", "权限管理不可用")); await this.actions.revokePermissions(grant.id); }
          catch (error) { this.permissionError.textContent = String(error); button.disabled = false; }
        });
        row.append(code, button); this.commandGrants.append(row);
      }
      for (const grant of network) {
        const row = document.createElement("div"), code = document.createElement("code"), button = document.createElement("button");
        code.textContent = `${grant.scope === "shell_network" ? t("Command", "命令") : t("Tool", "工具")} · ${grant.origin}`;
        button.type = "button"; button.textContent = t("Revoke", "撤销");
        button.addEventListener("click", async () => { button.disabled = true; try { await this.actions.revokePermissions?.(grant.id); } catch (error) { this.permissionError.textContent = String(error); button.disabled = false; } });
        row.append(code, button); this.commandGrants.append(row);
      }
    }
    this.activityRow.classList.toggle("hidden", !running && !this.submitting && !this.waiting);
    this.activityRow.classList.toggle("waiting", this.waiting);
    this.renderActivity();
    if ((running || this.submitting || this.waiting) && !this.activityTimer) this.activityTimer = setInterval(() => this.renderActivity(), 1000);
    if (!running && !this.submitting && !this.waiting && this.activityTimer) { clearInterval(this.activityTimer); this.activityTimer = undefined; }
    this.queue.classList.toggle("hidden", !this.opened?.external || !isSessionBusy(this.opened.state, this.opened.activity));
    this.send.disabled = AgentPane.languageChangePending || !this.synchronized || Boolean(this.opened?.state.persistenceError) || this.submitting || !this.opened || (!this.prompt.value.trim() && !this.contextComposer.ids.length);
    this.queue.disabled = this.send.disabled;
    for (const actions of this.approvalArea.querySelectorAll<HTMLFieldSetElement>(".approval-actions")) actions.disabled = !this.synchronized;
    this.prompt.placeholder = this.opened?.state.persistenceError ? t("Sending is paused because the session log could not be saved. Your draft is kept. Resolve the storage issue, then restart the runtime.", "日志保存异常，暂停发送；草稿保留。请处理存储问题后重启运行服务。") : this.disconnected ? t("The runtime is disconnected. Restart Sancho. Your draft is kept.", "运行服务已断开，请重启 Sancho；草稿会保留。")
      : stopping || paused ? t("New messages will queue until you resume…", "新消息将排队保留，确认继续后处理…")
      : queuesComposerInput(this.opened?.state, this.opened?.activity) ? t("Compacting context. New messages will be queued…", "正在整理；新消息将排队，整理后处理…")
      : this.waiting ? t("Add instructions or wait for approval…", "补充要求，或等待授权后继续…") : running ? t("Add instructions or redirect the current task…", "补充要求，或调整当前方向…") : t("Give Sancho a task… Type / for commands", "给 Sancho 一个任务… 输入 / 查看命令");
    this.composerCommands.refresh();
    this.element.classList.toggle("copy-mode", this.copyMode);
  }

  disconnect(message: string): void {
    this.disconnected = true;
    this.renderFailedAttempt();
    this.flushStream(); this.stream = undefined; this.streamText = "";
    if (this.opened) {
      if (this.opened.state.activeRunId) this.message("status", `Runtime Host disconnected: ${message}`);
      this.opened.state.activeRunId = null; this.opened.state.phase = "failed";
      this.opened.state.activeCompactionId = null;
      delete this.opened.activity;
      this.opened.permissions = { preset: "review", workspace: this.state.cwd, workspaceWrite: false, commands: [] };
    }
    this.setApprovals([]);
    this.recovery.classList.add("hidden");
    this.update();
  }

  dispose(): void {
    AgentPane.instances.delete(this);
    this.contextComposer.dispose();
    this.composerCommands.dispose();
    this.replyImages.clear();
    this.disposeContextCapture();
    document.removeEventListener("selectionchange", this.selectionEnded);
    this.pendingStreamRender.clear();
    if (this.activityTimer) clearInterval(this.activityTimer);
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.element.remove();
  }
  private static refreshAdmissions(): void { for (const pane of AgentPane.instances) pane.update(); }
  clearAcceptedDraft(sessionId: string, snapshot: DraftSnapshot): boolean {
    if (this.state.sessionId !== sessionId || !matchesDraft({ draft: this.prompt.value, draftRevision: this.state.draftRevision!, scrollTop: this.state.scrollTop,
      contextClipIds: this.contextComposer.ids, contextOriginalImageIds: this.contextComposer.originalImageIds }, snapshot)) return false;
    this.prompt.value = ""; this.markDraftChanged();
    if (!parseComposerCommand(snapshot.draft)) this.contextComposer.replace([], false, []);
    this.persist(); this.update(); return true;
  }
  private markDraftChanged(): void { this.state.draftRevision = crypto.randomUUID(); }

  private renderActivity(): void {
    const { label, detail } = activityLabel(this.opened?.activity, this.waiting, this.submitting, Date.now(), this.submissionStartedAt);
    if (this.activityText.textContent !== label) this.activityText.textContent = label;
    this.activityTime.textContent = detail;
  }

  private renderFailedAttempt(preview?: FailedAttemptPreview): void {
    this.failedAttemptView?.remove();
    this.failedAttemptView = undefined;
    if (!preview?.text || preview.runId !== this.opened?.state.activeRunId) return;
    const view = document.createElement("aside");
    view.className = "failed-attempt";
    view.setAttribute("aria-label", t("Incomplete response, not the final answer", "未完成的回复，不作为最终回答"));
    const label = document.createElement("small");
    label.textContent = t("Incomplete response · Temporary preview", "未完成的回复 · 临时预览");
    const text = document.createElement("div");
    text.textContent = preview.text;
    view.append(label, text);
    if (preview.truncated) {
      const caption = document.createElement("small");
      caption.textContent = t("Preview truncated.", "预览已截断。");
      view.append(caption);
    }
    this.messages.append(view);
    this.failedAttemptView = view;
  }

  revealContextSource(messageId?: string, text?: string): boolean {
    const rows = [...this.messages.querySelectorAll<HTMLElement>("article.message")];
    const target = (messageId ? rows.find(row => row.dataset.messageId === messageId) : undefined)
      ?? (text ? rows.find(row => row.innerText.replace(/\s+/g, " ").includes(text.replace(/\s+/g, " "))) : undefined);
    if (!target) return false;
    this.followTail = false; target.scrollIntoView({ block: "center" }); target.classList.add("context-source-highlight");
    setTimeout(() => target.classList.remove("context-source-highlight"), 2200); return true;
  }

  private flushStream(): void {
    if (this.streamTimer) clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    if (this.stream) {
      const selection = window.getSelection();
      if (selection?.anchorNode && !selection.isCollapsed && this.stream.contains(selection.anchorNode)) this.pendingStreamRender.set(this.stream, this.streamText);
      else { this.renderAssistant(this.stream, this.streamText); this.pendingStreamRender.delete(this.stream); }
    }
    if (this.followTail && !this.copyMode) this.toBottom();
  }

  persist(): void {
    this.state.draft = this.prompt.value;
    // Hidden panes have zero layout dimensions; retain their last real position.
    if (this.opened && !this.loading && this.conversation.clientHeight > 0 && !this.restoring) this.state.scrollTop = this.conversation.scrollTop;
    this.actions.save(this.state.draft, this.state.scrollTop, this.contextComposer.ids, this.contextComposer.originalImageIds, this.state.draftRevision);
  }

  restoreScroll(top = this.state.scrollTop): void {
    this.restoring = true;
    requestAnimationFrame(() => {
      this.conversation.scrollTop = this.followTail ? this.conversation.scrollHeight : top;
      requestAnimationFrame(() => { this.restoring = false; });
    });
  }

  toBottom(): void {
    this.followTail = true;
    this.unread = false;
    this.tailButton.classList.add("hidden");
    this.conversation.scrollTop = this.conversation.scrollHeight;
  }

  private message(kind: string, text: string, id?: string): HTMLElement {
    const storageFailure = kind === "status" && failureSummary(text).storage;
    if (storageFailure) {
      // The writer, turn failure, and final session update can report the same
      // sticky fault. Keep one warning when a damaged log cannot be reloaded.
      const existing = this.messages.querySelector<HTMLElement>("[data-storage-failure] .message-content");
      if (existing) return existing;
    }
    const row = document.createElement("article");
    row.className = kind === "status" ? "status-message" : `message ${kind}`;
    if (kind === "assistant") {
      const avatar = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      avatar.classList.add("assistant-avatar"); avatar.setAttribute("viewBox", "56 104 848 848");
      avatar.setAttribute("role", "img"); avatar.setAttribute("aria-label", "Sancho"); avatar.setAttribute("focusable", "false");
      const image = document.createElementNS("http://www.w3.org/2000/svg", "image");
      image.setAttribute("href", "./assets/icon.png"); image.setAttribute("width", "1024"); image.setAttribute("height", "1024");
      avatar.append(image); row.append(avatar);
    }
    if (id) row.dataset.messageId = id;
    if (storageFailure) row.dataset.storageFailure = "true";
    const content = document.createElement("div");
    content.className = "message-content";
    if (kind === "assistant") { if (id) content.dataset.imageScope = id; this.renderAssistant(content, text); }
    else content.textContent = kind === "status" ? failureSummary(text).title : text;
    row.append(content);
    if (kind === "status") {
      const hint = document.createElement("p");
      hint.textContent = failureSummary(text).hint;
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = t("Technical details", "技术详情");
      const pre = document.createElement("pre");
      pre.textContent = text;
      details.append(summary, pre);
      row.append(hint, details);
    }
    this.messages.append(row);
    return content;
  }

  private notice(id: string, text: string): void {
    if (this.noticeIds.has(id)) return;
    this.noticeIds.add(id);
    this.message("notice", text);
  }

  private renderAssistant(target: HTMLElement, text: string): void {
    const scope = target.dataset.imageScope ??= crypto.randomUUID();
    renderMarkdown(target, text, { ...this.markdownActions, image: (href, alt) => this.replyImages.create(href, alt, scope) });
  }

  private userMessage(id: string, text: string, images?: UserImage[], presentation?: UserInputPresentation): void {
    if (this.userInputIds.has(id)) return;
    this.userInputIds.add(id);
    const content = this.message("user", presentation?.text ?? text, id);
    for (const clipId of presentation?.contextClipIds ?? []) {
      const link = document.createElement("button"); link.className = "context-source-link"; link.type = "button";
      link.textContent = t("↗ Context source", "↗ 资料来源"); link.title = t("Open the source of the referenced item", "打开引用资料的来源");
      link.addEventListener("click", () => { void (async () => {
        const clip = await window.sancho.request("context/get", { id: clipId }) as import("../../context/clip-store.js").ContextClip;
        if (clip.source?.sessionId && clip.source.workspace) { await window.sancho.desktopCommand("context_source", { id: clipId }); return; }
        const dialog = document.createElement("dialog"); dialog.className = "context-text-dialog";
        const title = document.createElement("h3"); title.textContent = clip.title;
        const original = document.createElement("pre"); original.textContent = clip.text ?? "";
        const close = document.createElement("button"); close.type = "button"; close.textContent = t("Close", "关闭"); close.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => dialog.remove(), { once: true }); dialog.append(title, original, close); document.body.append(dialog); dialog.showModal();
      })().catch(error => {
        this.notice(crypto.randomUUID(), String(error));
        if (!content.querySelector(".context-reference-fallback")) {
          const fallback = document.createElement("pre"); fallback.className = "context-reference-fallback"; fallback.textContent = text; content.append(fallback);
        }
      }); });
      content.append(link);
    }
    if (presentation?.originalText !== undefined) {
      const details = document.createElement("details"), summary = document.createElement("summary"), original = document.createElement("pre");
      details.className = "context-original-message"; summary.textContent = t("View original message", "查看原始消息"); original.textContent = presentation.originalText;
      details.append(summary, original); content.append(details);
    }
    for (const image of images ?? []) content.append(imageElement(image, { sessionId: this.opened!.session.id, messageId: id, workspace: this.state.cwd }));
  }

  private renderRecovery(): void {
    this.recovery.replaceChildren();
    if (this.opened?.state.persistenceError) {
      this.recovery.classList.remove("hidden");
      this.recovery.textContent = t("Sending is paused. Check disk space and folder permissions. After resolving the issue and restarting, review any actions already performed.", "当前会话已暂停发送。请检查磁盘空间和目录权限，修复并重启后先核对已执行结果。");
      return;
    }
    const input = this.opened && recoveryInput(this.opened.transcript);
    const failed = this.opened?.state.phase === "failed";
    this.recovery.classList.toggle("hidden", !failed || !input);
    if (!failed || !input) return;
    const failure = failureSummary(this.opened?.transcript.findLast((item) => item.kind === "status")?.text ?? "");
    const label = document.createElement("span");
    label.textContent = failure.limit ? t("Continuing starts a fresh run budget and checks existing results first.", "继续会开启新一轮执行额度，并先核对已有结果。") : input.canResend ? t("Your message is kept and can be resent.", "输入已保留，可重新发送。") : t("This run used tools. Check their results before continuing.", "本次包含工具操作，请检查结果后再继续。");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = failure.limit ? t("Continue unfinished task", "继续未完成任务") : input.canResend ? t("Resend", "重新发送") : t("Restore to composer", "放回输入框");
    retry.addEventListener("click", () => {
      if (this.opened?.state.activeRunId) return;
      if (failure.limit) {
        // Continue with existing history; never replay the original user request or discard a draft.
        if (this.prompt.value.trim()) { this.prompt.focus(); return; }
        this.prompt.value = continueTaskMessage;
        this.markDraftChanged();
        this.update();
        this.prompt.closest("form")?.requestSubmit();
        return;
      }
      // Never overwrite a newer draft or replay a turn that included tool operations.
      if (this.prompt.value.trim() === input.text.trim()) { this.markDraftChanged(); this.persist(); this.update(); this.prompt.focus(); return; }
      if (this.prompt.value.trim() || !input.canResend) {
        this.prompt.value = this.prompt.value.trim() ? `${this.prompt.value}\n${input.text}` : input.text;
        this.markDraftChanged();
        this.persist(); this.update(); this.prompt.focus(); return;
      }
      this.prompt.value = input.text;
      this.markDraftChanged();
      this.update();
      this.prompt.closest("form")?.requestSubmit();
    });
    const check = document.createElement("button");
    check.type = "button";
    check.textContent = t("Check connection", "检查连接");
    check.addEventListener("click", () => this.actions.checkConnection());
    this.recovery.append(label);
    if (failure.connection) this.recovery.append(check);
    this.recovery.append(retry);
  }

  private tool(id: string, name: string, args: unknown): void {
    if (this.tools.has(id)) return;
    const card = document.createElement("details");
    card.className = "tool-card";
    card.dataset.toolName = name;
    const summary = document.createElement("summary");
    summary.textContent = name;
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(args, null, 2);
    card.append(summary, pre);
    this.tools.set(id, card);
    this.messages.append(card);
  }

  private toolResult(id: string, ok: boolean, output: string): void {
    const card = this.tools.get(id);
    if (!card || card.dataset.finished) return;
    card.dataset.finished = "true";
    card.classList.add(ok ? "ok" : "failed");
    const summary = card.querySelector("summary");
    if (summary) summary.textContent += ok ? t(" · done", " · 完成") : t(" · blocked", " · 已阻止");
    const pre = card.querySelector("pre");
    if (pre) pre.textContent += `\n\n${output}`;
    // Old journals store proxy diagnostics as output text. This cue can only
    // render a local button. The pane's session, never the output, owns the settings.
    const sessionId = this.opened?.session.id;
    if (ok || card.dataset.toolName !== "run_command" || !sessionId || !this.actions.openWorkspaceNetworkSettings
      || !/^(?:https?):\/\/[^\s]+: fake_ip_requires_trusted_proxy_dns$/m.test(output)) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button tool-network-settings";
    button.setAttribute("aria-haspopup", "dialog");
    button.textContent = t("Workspace Network Settings", "工作区网络设置");
    button.addEventListener("click", async () => {
      if (button.disabled || !button.isConnected || this.opened?.session.id !== sessionId) return;
      button.disabled = true;
      try { await this.actions.openWorkspaceNetworkSettings?.(sessionId); }
      catch (error) { this.notice(crypto.randomUUID(), String(error)); }
      finally { button.disabled = false; }
    });
    card.after(button);
  }
}
