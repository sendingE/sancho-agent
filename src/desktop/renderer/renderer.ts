import { installDialogFocus } from "./dialog-frame.js";
import { watchAppearance } from "./appearance.js";
import { canSetModelEffort, displayModelEffort, displayModelProvider, language, localizeDocument, sessionDisplayPhase, sessionDisplayTitle, t as translate } from "../i18n.js";
import { standardPriceInputLimit } from "../../providers/bundled-model-limits.js";
import type { DesktopLayoutState, LayoutNode, NativeWindowState, WorkspaceWindowState, PaneState } from "../layout-state.js";
import type { SessionSummary, WorkbenchApproval } from "../../workbench/session.js";
import type { ExternalAgentId } from "../../workbench/external-agent.js";
import { AgentPane, type OpenSession } from "./pane.js";
import { parseComposerCommand } from "../composer-command.js";
import { isSessionBusy, queuesComposerInput } from "./activity.js";
import { failureSummary } from "./failure.js";
import { installCredentialSettings } from "./credentials.js";
import { installPermissionSettings } from "./permissions.js";
import { installStorageSettings } from "./storage.js";
import { installBackupSettings } from "./backup.js";
import { installExtensionsSettings } from "./extensions.js";
import { setWorkspaceSkillCommands } from "./composer-commands.js";
import { contextNotice } from "./context.js";
import type { SessionPermissions } from "../../security/approval.js";
import { canonicalKey, parseKeyboardSettings, shortcutBindings, shortcutActionId, validateKeyboardSettings, resolveShortcut, type ShortcutBinding, type ShortcutOutcome } from "../shortcuts.js";
import { orderedPanes } from "../pane-layout.js";
import { composerPrefixSelection } from "../prompt-model.js";
import { parseWorkbenchCommand,validateCommand,commandTarget,commandNumber,workbenchCommandNames } from "../workbench-command.js";
import { CopyModeView } from "./copy-mode.js";
import type { CopyBuffer } from "../copy-buffer-store.js";
import { chooseItems, textPrompt, keyPrompt,showMenu, setDialogErrorHandler, type ChoiceOptions, type MenuAction } from "./workbench-dialogs.js";
import { showShortcutSettings } from "./shortcut-settings.js";
import { configurePromptKeys, installPromptKeys } from "./prompt-keys.js";
import { copyBindings, copyActionLabel, effectiveCopyBindings } from "../copy-bindings.js";
import { SessionSynchronizer, type SyncDiagnostic } from "../session-sync.js";
import { syncPoint, type SessionSyncPoint } from "../../workbench/session-sync.js";
import { WorkspaceTabStripController, handleWorkspaceTabsWheel } from "./workspace-tabs.js";

interface DesktopSnapshot { state: DesktopLayoutState; nativeWindowId: string }
interface Notification { method: string; params?: unknown }
interface Model { id: string; displayName: string; supportedReasoningEfforts: string[] }
interface ModelSelection { provider: string; model: string; reasoningEffort: string | null }
interface ConnectionEffort { provider: string; model: string; value: string; loading: boolean; edited?: boolean; unavailable?: boolean }
interface ProviderConnection { id: string; label: string; configured: boolean }
interface ChatGptAccount { accountId: string; email?: string; active: boolean; signedIn: boolean; planAccess: boolean }
interface ModelList { models: Model[]; currentModel?: string; warning?: string; authority?: string; stale?: boolean }
declare global {
  interface Window {
    sancho: {
      request(method: string, params?: unknown): Promise<unknown>;
      desktopState(): Promise<DesktopSnapshot>;
      desktopCommand(command: string, params?: unknown): Promise<unknown>;
      selectWorkspace(): Promise<string | null>;
      openExternal(url: string): Promise<void>;
      openWebLink(url: string): Promise<void>;
      openChatGptUsage(): Promise<void>;
      copyText(text: string): Promise<boolean>;
      keyboardContext(flags: { ready: boolean; blocked: boolean; copy: boolean; cancel?: boolean; menuKeys?: string[] }): void;
      contextDrag(payload: unknown): void;
      contextDragRead(text: string): Promise<unknown>;
      contextFileDrag(id: string): Promise<unknown>;
      contextFileDragRead(files: File[]): Promise<unknown>;
      onNotification(listener: (message: Notification) => void): () => void;
      onDesktopState(listener: (snapshot: DesktopSnapshot) => void): () => void;
      syncDiagnostic(event: SyncDiagnostic): void;
    };
  }
}

localizeDocument();

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element as T;
};
const panes = new Map<string, AgentPane>();
const synchronizers = new Map<string, SessionSynchronizer<OpenSession>>();
const attachments = new WeakMap<AgentPane, number>();
const approvalVersions = new Map<string, SessionSyncPoint>();
const summaryVersions = new Map<string, SessionSyncPoint>();
let runtimeId: string | undefined;
const copyViews = new Map<string, CopyModeView>();
const connectionModelSelect = $<HTMLSelectElement>("connection-model-select");
const connectionModelInput = $<HTMLInputElement>("connection-model");
const connectionEffort = $<HTMLSelectElement>("connection-effort");
const connectionLongContext = $<HTMLInputElement>("connection-long-context");
let snapshot: DesktopSnapshot;
let sessions: SessionSummary[] = [];
const generatedTitles = new Map<string, { title: string; titleUpdatedAt: string }>();
let loggedIn = false;
let accountProvider = "chatgpt";
let accountProviderKnown = false;
let accountEmail: string | undefined;
let planWelcome: { accountId: string; returnToConnections: boolean } | undefined;
let savedChatGptAccounts: ChatGptAccount[] = [];
let accountChangePending = false;
let remoteDisconnectPending = false;
let providerConnections: ProviderConnection[] = [];
let providerInventoryRevision = 0;
let accountInventoryRevision = 0;
let contextSource: { sessionId?: string; messageId?: string; text?: string } | undefined;
const modelLists = new Map<string, ModelList>();
const pendingModelLists = new Map<string, Promise<ModelList>>();
let connectionPane: AgentPane | undefined;
let connectionSessionId: string | undefined;
let connectionRevision = 0;
let connectionOpening = 0;
let connectionEffortSelection: ConnectionEffort | undefined;
let connectionLongContextSelection: { provider: string; model: string; sessionId: string | undefined } | undefined;
let newSessionDefault: ModelSelection | undefined;
let defaultModelReadRevision = 0;
let defaultModelReadFailed = false;
let credentialMutation: { provider: string; remove: boolean } | undefined;
let keyError: { provider: string; message: string } | undefined;
let modelChangePending = false;
let loginUrl = "";
let layoutSignature = "";
let toastTimer: number | undefined;
let languageChangeId: string | undefined;
let keyboardSequence = 0;
let keyboardGeneration=0;
let shortcutTail:Promise<unknown>=Promise.resolve();
let composing = false;
const previousSessions=new Map<string,string>();
const notices:Array<{id:string;time:string;message:string}>=[];
const clockViews=new Map<string,()=>void>();
let numberPicker:{windowId:string;ids:string[];close():void}|undefined;
const approvals = new Map<string, WorkbenchApproval>();
const resolvedApprovals = new Set<string>();
const sessionPermissions = new Map<string, SessionPermissions>();

function nativeWindow(): NativeWindowState | undefined {
  return snapshot?.state.nativeWindows.find((item) => item.id === snapshot.nativeWindowId);
}
function paneOwner(paneId: string): WorkspaceWindowState | undefined {
  return nativeWindow()?.windows.find(tab => allPanes(tab.root).some(pane => pane.id === paneId));
}
function workspace(): WorkspaceWindowState | undefined {
  const native = nativeWindow();
  return native?.windows.find((item) => item.id === native.activeWindowId);
}
function activePane(): AgentPane | undefined { return panes.get(workspace()?.activePaneId ?? ""); }
const openWorkspaceNetworkSettings = installPermissionSettings(() => activePane()?.opened?.session.id);
installStorageSettings();
installBackupSettings(() => activePane()?.opened?.session);
const extensionsUi = installExtensionsSettings({
  getWorkspace: () => activePane()?.opened?.session.cwd ?? activePane()?.state.cwd,
  insertIntoComposer: (text) => {
    const pane = activePane();
    if (!pane) return;
    pane.prompt.value = text;
    pane.prompt.focus();
    pane.prompt.setSelectionRange(text.length, text.length);
    pane.prompt.dispatchEvent(new Event("input", { bubbles: true }));
    pane.persist();
  },
  onSkillsUpdated: (ws, list) => setWorkspaceSkillCommands(ws, list),
});
function allPanes(node: LayoutNode): PaneState[] { return node.type === "pane" ? [node] : [...allPanes(node.first), ...allPanes(node.second)]; }

async function command(name: string, params: Record<string, unknown> = {}): Promise<void> {
  for (const pane of panes.values()) pane.persist();
  const result = await window.sancho.desktopCommand(name, params) as Partial<DesktopSnapshot>&{keyboardCanceled?:boolean};
  if (result.state && result.nativeWindowId === snapshot.nativeWindowId) receiveLayout(result as DesktopSnapshot);
  if(result.keyboardCanceled)return;
  if (["activate_pane", "select_pane", "last_window", "split_pane", "new_window", "new_session", "select_window", "switch_window", "kill_pane", "break_pane", "join_pane", "close_window", "restore_view", "open_session", "set_session","zoom_pane","select_layout","swap_pane","rotate_panes","equalize_panes","join_tab","restore_snapshot"].includes(name)) {
    focusWorkbench();
  }
}
function run(name: string, params: Record<string, unknown> = {}): void {
  void command(name, params).catch(showError);
}

function receiveLayout(value: DesktopSnapshot): void {
  if (!runtimeId) return; // initialize establishes the identity before any session attachment.
  if (snapshot && value.nativeWindowId === snapshot.nativeWindowId && (value.state.revision ?? 0) < (snapshot.state.revision ?? 0)) return;
  snapshot = value;
  const native = nativeWindow();
  const current = workspace();
  if (!native || !current) return;
  if(numberPicker&&(numberPicker.windowId!==current.id||numberPicker.ids.some(id=>!allPanes(current.root).some(pane=>pane.id===id))))numberPicker.close();
  const surviving = new Set<string>();
  for (const tab of native.windows) for (const state of allPanes(tab.root)) {
    surviving.add(state.id);
    let pane = panes.get(state.id);
    if (!pane) {
      pane = new AgentPane(state, {
        activate: () => {
          const owner = paneOwner(state.id);
          if (panes.get(state.id)===pane&&owner && workspace()?.activePaneId !== state.id) run("activate_pane", { windowId: owner.id, paneId: state.id });
        },
        save: (draft, scrollTop, contextClipIds, contextOriginalImageIds, draftRevision) => {
          const owner = paneOwner(state.id); if (!owner||panes.get(state.id)!==pane) return;
          void window.sancho.desktopCommand("set_pane_view", { windowId: owner.id, paneId: state.id, draft, scrollTop, contextClipIds, contextOriginalImageIds, draftRevision }).catch(() => undefined);
        },
        submit: async (message, contextClipIds = [], contextOriginalImageIds = [], queue = false) => {
          const target = panes.get(state.id);
          if (target!==pane||!target?.opened||!target.synchronized) throw new Error(translate("The original pane has closed or the session is still syncing. Your message was not sent.", "原分屏已经关闭或会话尚未同步，消息未发送。"));
          const composerCommand = parseComposerCommand(message);
          const sessionId = target.opened.session.id;
          if (target.opened.external) {
            if (composerCommand) {
              const error = new Error(translate("Use the external agent's CLI for this command.", "此命令请在外部 Agent 自己的 CLI 中使用。"));
              showError(error); throw error;
            }
            const runId = target.opened.state.activeRunId;
            const method = !runId ? "turn/start" : !queue && target.opened.external.capabilities.steer && !target.opened.external.stopping && !target.opened.pendingApprovals?.length
              ? "turn/steer" : "turn/queue";
            try { await window.sancho.request(method, { sessionId, runId, message, contextClipIds, contextOriginalImageIds }); }
            catch (error) { showError(error); throw error; }
            return;
          }
          if (composerCommand?.name === "stop") {
            try {
              if (composerCommand.arguments) throw new Error(translate("Usage: /stop. It takes no arguments and stops background processes registered to this session.", "用法：/stop（不接受参数，只停止本会话已登记的后台程序）"));
              contextNotice(translate("Checking this session's background processes…", "正在检查本会话的后台程序…"));
              const result = await window.sancho.request("session/processes/stop_background", { sessionId }) as { stopped: number };
              const count = result.stopped;
              contextNotice(count ? translate(`Stopped ${count} background ${count === 1 ? "process" : "processes"}. The current conversation will continue.`, `已停止 ${count} 个后台程序；当前对话继续。`) : translate("This session has no registered background processes to stop.", "本会话没有可停止的已登记后台程序。"));
            } catch (error) { showError(error); throw error; }
            return;
          }
          const provider = activeProvider(target);
          if (!providerReady(provider)) {
            await refreshProviderConnections().catch(() => undefined);
            if (!providerReady(provider)) {
              void openConnections(target).catch(showError);
              throw new Error(translate("Connect a model provider before sending.", "请先连接模型供应商，再发送。"));
            }
          }
          const runId = target.opened.state.activeRunId;
          try {
            if (composerCommand) {
              await window.sancho.request("session/compact", { sessionId, focus: composerCommand.focus });
            } else await window.sancho.request(queuesComposerInput(target.opened.state, target.opened.activity) ? "turn/queue" : runId ? "turn/steer" : "turn/start", { sessionId, runId, message, contextClipIds, contextOriginalImageIds });
          } catch (error) { showError(error); throw error; }
        },
        acceptedDraft: async (sessionId, draft) => {
          const target = panes.get(state.id);
          if (target?.state.sessionId === sessionId) {
            if (!target.clearAcceptedDraft(sessionId, draft)) contextNotice(translate("Message received. Edits made while waiting were kept in the composer.", "消息已接收；等待期间有新修改，输入框内容已保留。"));
            return;
          }
          for (const pane of panes.values()) pane.persist();
          const result = await window.sancho.desktopCommand("clear_admitted_draft", { paneId: state.id, sessionId, ...draft }) as DesktopSnapshot;
          receiveLayout(result);
          panes.get(state.id)?.clearAcceptedDraft(sessionId, draft);
        },
        cancelCompaction: async (operationId) => {
          if(panes.get(state.id)!==pane)return;
          const sessionId = panes.get(state.id)?.opened?.session.id;
          if (sessionId) await window.sancho.request("session/compact/cancel", { sessionId, operationId }).catch(showError);
        },
        resumeQueue: async () => {
          if(panes.get(state.id)!==pane)return;
          const sessionId = panes.get(state.id)?.opened?.session.id;
          if (sessionId) await window.sancho.request("session/queue/resume", { sessionId }).catch(showError);
        },
        removeQueuedInput: async (inputId) => {
          const sessionId = pane?.opened?.session.id;
          if (panes.get(state.id) === pane && pane?.synchronized && sessionId) {
            await window.sancho.request("workbench/queue/remove", { sessionId, inputId }).catch(showError);
          }
        },
        stop: async () => {
          if(panes.get(state.id)!==pane)return;
          const target = panes.get(state.id), sessionId = target?.opened?.session.id ?? target?.state.sessionId;
          if (sessionId) await window.sancho.request("turn/cancel", { sessionId, ...(target?.synchronized ? { runId: target.opened?.state.activeRunId } : {}) }).catch(showError);
        },
        command: (name, params = {}) => { const owner = paneOwner(state.id); if (panes.get(state.id)===pane&&owner) run(name, { ...params, windowId: owner.id, paneId: state.id }); },
        copy: (text) => { void window.sancho.copyText(text).catch(showError); },
        openModelConnection: target => { void openConnections(target).catch(showError); },
        hasChatGptPlan: () => loggedIn && accountProvider === "chatgpt",
        manageChatGptUsage,
        providerLabel,
        checkConnection: () => { void checkConnection(pane).catch(showError); },
        approve: async (approvalId, choice) => {
          if (panes.get(state.id)!==pane || !pane?.synchronized) throw new Error(translate("The session is still syncing. Approval was not submitted.", "会话尚未同步，授权未提交。"));
          if (typeof choice === "string") await window.sancho.request("approval/respond", { approvalId, choice });
          else await window.sancho.request("approval/respond", { sessionId: pane.opened?.session.id, approvalId, optionId: choice.optionId });
        },
        retrySync: () => {
          const owner = paneOwner(state.id);
          if (owner && pane && panes.get(state.id)===pane) void attach(pane, pane.state.sessionId, owner.id);
        },
        openLink: (url) => { void window.sancho.openWebLink(url).catch(showError); },
        openWorkspaceNetworkSettings: async (sessionId) => {
          if (panes.get(state.id) !== pane || !pane?.synchronized || pane.opened?.session.id !== sessionId) {
            throw new Error(translate("Open this session again before viewing its network settings.", "请重新打开此会话，再查看工作区网络设置。"));
          }
          await openWorkspaceNetworkSettings(sessionId);
        },
        setPermissionPreset: async (preset) => {
          const sessionId = pane?.opened?.session.id;
          if (panes.get(state.id) !== pane || !pane?.synchronized || !sessionId) {
            throw new Error(translate("Session is still syncing. The approval mode was not changed.", "会话尚未同步，审批模式未切换。"));
          }
          await window.sancho.request("session/permissions/set_preset", { sessionId, preset });
        },
        revokePermissions: async (commandId) => {
          if(panes.get(state.id)!==pane)return;
          const sessionId = panes.get(state.id)?.opened?.session.id;
          if (!sessionId) throw new Error(translate("Session is not ready.", "会话尚未就绪。"));
          await window.sancho.request("session/permissions/revoke", { sessionId, ...(commandId ? { commandId } : {}) });
        },
      });
      panes.set(state.id, pane);
      const target = pane;
      synchronizers.set(state.id, new SessionSynchronizer<OpenSession>({
        runtimeId: () => runtimeId,
        snapshot: opened => installSessionSnapshot(target, opened),
        event: message => applySessionEvent(target, message),
        status: status => { target.setSyncStatus(status); updateControls(); },
        diagnostic: event => window.sancho.syncDiagnostic(event),
      }));
      pane.element.addEventListener("pointerdown",event=>{
        if(event.button!==1||(event.target as HTMLElement).closest("a,button,input,textarea,[contenteditable=true],.copy-surface,.workbench-clock,img,.reply-image"))return;
        event.preventDefault();const target=pane!,source=target.state.sessionId;void window.sancho.desktopCommand("buffer_list").then(values=>{const buffer=(values as CopyBuffer[])[0];if(buffer)putText(target,buffer.text,source);else toast(translate("The copy buffer is empty.", "复制缓冲为空"));}).catch(showError);
      });
      pane.element.addEventListener("contextmenu",event=>{
        if(event.defaultPrevented||(event.target as HTMLElement).closest("input,textarea,[contenteditable=true],.copy-surface,img,.reply-image"))return;
        event.preventDefault();showPaneMenu(pane!,event.clientX,event.clientY,event.target as HTMLElement);
      });
    }
    // Draft and scroll position belong to the local view until explicitly persisted.
    if (pane.state.sessionId !== state.sessionId) {
      if(pane.state.sessionId)previousSessions.set(state.id,pane.state.sessionId);
      clockViews.get(state.id)?.();
      copyViews.get(state.id)?.close(false);copyViews.delete(state.id);
      pane.selectSessionView(state);
      synchronizers.get(state.id)?.dispose();
      pane.loading = false;
    }
    pane.state.cwd = state.cwd;
    if(state.lastSessionId)pane.state.lastSessionId=state.lastSessionId;else delete pane.state.lastSessionId;
    if (state.sessionViews) pane.state.sessionViews = structuredClone(state.sessionViews); else delete pane.state.sessionViews;
    if (pane.opened?.session.id !== state.sessionId && !pane.loading && !pane.synchronizationFailed && !synchronizers.get(state.id)?.attached) void attach(pane, state.sessionId, tab.id);
  }
  for (const [id, pane] of panes) if (!surviving.has(id)) { clockViews.get(id)?.();copyViews.get(id)?.close(false); copyViews.delete(id); synchronizers.get(id)?.dispose(); synchronizers.delete(id); pane.dispose(); panes.delete(id); }
  const signature = JSON.stringify([current.id, shape(current.root), current.zoomedPaneId]);
  if (signature !== layoutSignature) {
    numberPicker?.close();
    layoutSignature = signature;
    const focused = document.activeElement,focusedPane=focused instanceof HTMLElement?focused.closest<HTMLElement>(".agent-pane")?.dataset.paneId:undefined;
    const root = current.zoomedPaneId ? allPanes(current.root).find((pane) => pane.id === current.zoomedPaneId) ?? current.root : current.root;
    $("pane-host").replaceChildren(renderNode(root, current.id));
    for (const pane of panes.values()) if (pane.element.isConnected) pane.restoreScroll();
    if(focusedPane&&focusedPane!==current.activePaneId)focusWorkbench();
    else if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
  }
  updateRatios(current.root);
  $("pane-host").classList.toggle("single-pane", allPanes(current.root).length === 1 || Boolean(current.zoomedPaneId));
  for (const [id, pane] of panes) pane.element.classList.toggle("active", id === current.activePaneId);
  renderWorkspaceTabs();
  updateControls();
  renderSessions();
  syncKeyboardContext();
}

function tabLabel(tab: { name: string; customName?: boolean; activePaneId: string }): string {
  if (tab.customName || !/^(?:main|shell|新会话|\d+)$/.test(tab.name)) return tab.name;
  return sessionDisplayTitle(panes.get(tab.activePaneId)?.opened?.session);
}

const workspaceTabStrip = new WorkspaceTabStripController();

function renderWorkspaceTabs(): void {
  const native = nativeWindow(), current = workspace(); if (!native || !current) return;
  const tabStrip = $("window-tabs"), previousScrollLeft = tabStrip.scrollLeft;
  let selectedElement: HTMLElement | undefined;
  tabStrip.replaceChildren(...native.windows.map((tab, index) => {
    const isSelected = tab.id === current.id;
    const item = document.createElement("div"); item.className = `workspace-tab${isSelected ? " selected" : ""}`; item.setAttribute("role", "presentation");
    if (isSelected) selectedElement = item;
    const label = tabLabel(tab);
    const paneCount = allPanes(tab.root).length;
    const renameShortcut = index < 10 ? ` · Ctrl-b ${index}` : "";
    const button = document.createElement("button"); button.setAttribute("role", "tab"); button.setAttribute("aria-selected", String(isSelected));
    const paneSuffix = paneCount > 1 ? translate(` · ${paneCount} panes`, ` · ${paneCount}分屏`) : "";
    button.textContent = `${index}: ${label}${paneSuffix}`;
    button.title = translate(`${label} · Double-click to rename${renameShortcut}`, `${label} · 双击重命名${renameShortcut}`);
    button.className = isSelected ? "active" : "";
    button.addEventListener("click", () => { workspaceTabStrip.revealTab(tabStrip, item); run("select_window", { targetWindowId:tab.id }); });
    button.addEventListener("contextmenu",event=>{event.preventDefault();showWindowMenu(tab,event.clientX,event.clientY);});
    button.addEventListener("dblclick", () => {
      const dialog = $<HTMLDialogElement>("rename-tab-dialog"); dialog.dataset.windowId = tab.id;
      const input = $<HTMLInputElement>("rename-tab-input"); input.value = label; dialog.showModal(); input.focus(); input.select();
    });
    const close = document.createElement("button"); close.type = "button"; close.className = "tab-close"; close.textContent = "×";
    close.title = translate("Close the tab and keep its sessions. Use Restore to reopen it.", "关闭标签，保留会话；可从恢复按钮找回"); close.setAttribute("aria-label", translate(`Close tab ${label}`, `关闭标签 ${label}`));
    close.addEventListener("click", () => run("close_window", { windowId: tab.id })); item.append(button, close); return item;
  }));
  const revealed = workspaceTabStrip.syncAfterRender({
    strip: tabStrip,
    selectedTab: selectedElement,
    activeWindowId: current.id,
    windowCount: native.windows.length,
    previousScrollLeft,
  });
  if (revealed) {
    const expectedWindowId = current.id;
    requestAnimationFrame(() => {
      if (workspace()?.id !== expectedWindowId) return;
      workspaceTabStrip.syncOnResize(tabStrip, tabStrip.querySelector<HTMLElement>(".workspace-tab.selected"));
    });
  }
  $<HTMLButtonElement>("restore-view").disabled = !snapshot.state.closedViews?.length;
  $<HTMLButtonElement>("join-tab").disabled = native.windows.length < 2;
  const paneCount = allPanes(current.root).length;
  const zoomStatus = current.zoomedPaneId ? translate(" · Zoomed", " · 已放大") : "";
  $("pane-status").textContent = translate(`Tabs: ${native.windows.length} · Panes: ${paneCount}${zoomStatus}`, `${native.windows.length} 标签 · ${paneCount} 分屏${zoomStatus}`);
}

function shape(node: LayoutNode): unknown {
  return node.type === "pane" ? node.id : [node.id, node.direction, shape(node.first), shape(node.second)];
}

function updateRatios(node: LayoutNode): void {
  if (node.type === "pane") return;
  const container = document.querySelector<HTMLElement>(`[data-split-id="${CSS.escape(node.id)}"]`);
  const first = container?.firstElementChild as HTMLElement | null;
  const second = container?.lastElementChild as HTMLElement | null;
  if (first && second) {
    first.style.flex = `${node.ratio} 1 0px`;
    second.style.flex = `${1 - node.ratio} 1 0px`;
  }
  updateRatios(node.first); updateRatios(node.second);
}

function renderNode(node: LayoutNode, windowId: string): HTMLElement {
  if (node.type === "pane") return panes.get(node.id)!.element;
  const container = document.createElement("div");
  container.className = `split ${node.direction}`;
  container.dataset.splitId = node.id;
  const first = document.createElement("div");
  const second = document.createElement("div");
  first.className = second.className = "split-child";
  first.style.flex = `${node.ratio} 1 0px`;
  second.style.flex = `${1 - node.ratio} 1 0px`;
  first.append(renderNode(node.first, windowId));
  second.append(renderNode(node.second, windowId));
  const divider = document.createElement("div");
  divider.className = "split-divider";
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-orientation", node.direction === "columns" ? "vertical" : "horizontal");
  let ratio = node.ratio;
  divider.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    divider.setPointerCapture(event.pointerId);
  });
  divider.addEventListener("pointermove", (event) => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    const rect = container.getBoundingClientRect();
    ratio = Math.max(0.18, Math.min(0.82, node.direction === "columns" ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height));
    first.style.flex = `${ratio} 1 0px`;
    second.style.flex = `${1 - ratio} 1 0px`;
  });
  divider.addEventListener("pointerup", (event) => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    divider.releasePointerCapture(event.pointerId);
    run("set_split_ratio", { windowId, splitId: node.id, ratio });
  });
  container.append(first, divider, second);
  return container;
}

async function attach(pane: AgentPane, sessionId: string | null, windowId: string): Promise<void> {
  if(panes.get(pane.state.id)!==pane)return;
  const attachment = (attachments.get(pane) ?? 0) + 1;
  attachments.set(pane, attachment);
  pane.loading = true;
  pane.setSyncStatus("syncing");
  const id = sessionId ?? crypto.randomUUID();
  let identityInstalled = sessionId !== null;
  try {
    // Persist the identity before opening: retry/reload cannot create duplicate sessions.
    if (!sessionId) await command("set_session", { windowId, paneId: pane.state.id, sessionId: id, cwd: pane.state.cwd, initializing: true });
    identityInstalled = true;
    if (attachments.get(pane) !== attachment) return;
    const ready = await synchronizers.get(pane.state.id)?.connect(id,
      () => window.sancho.request("session/open", { sessionId: id, cwd: pane.state.cwd }) as Promise<OpenSession>);
    if (!ready || attachments.get(pane) !== attachment || panes.get(pane.state.id)!==pane || !pane.opened) return;
    const opened = pane.opened;
    if (contextSource?.sessionId === opened.session.id) {
      if (!pane.revealContextSource(contextSource.messageId, contextSource.text)) contextNotice(translate("Opened the source session. The original message could not be located. Your saved item is still available.", "已打开来源会话；原消息目前无法定位，保存的资料仍保留。"));
      contextSource = undefined;
    }
    if (pane === activePane() && document.activeElement === document.body) pane.prompt.focus({ preventScroll: true });
    updateControls();
  } catch (error) { if(attachments.get(pane)===attachment&&panes.get(pane.state.id)===pane&&(!identityInstalled||pane.state.sessionId===id)){pane.setSyncStatus("failed"); showError(error);} }
  finally {
    if (attachments.get(pane) === attachment) pane.loading = false;
    const owner = paneOwner(pane.state.id), latest = owner && allPanes(owner.root).find(current => current.id === pane.state.id);
    if (attachments.get(pane)===attachment&&panes.get(pane.state.id)===pane&&identityInstalled && latest && latest.sessionId !== id && pane.opened?.session.id !== latest.sessionId) void attach(pane, latest.sessionId, owner!.id);
  }
}

function acceptApprovalVersion(sessionId: string, value: unknown, full = false): boolean {
  return acceptVersion(approvalVersions, sessionId, value, full);
}

function acceptVersion(versions: Map<string, SessionSyncPoint>, sessionId: string, value: unknown, full = false): boolean {
  const point = syncPoint(value), previous = versions.get(sessionId);
  if (!point || point.runtimeId !== runtimeId) return false;
  if (previous && (point.sequence < previous.sequence || (point.sequence === previous.sequence
    && (!full || point.snapshot <= previous.snapshot)))) return false;
  versions.set(sessionId, point); return true;
}

function installSessionSnapshot(pane: AgentPane, opened: OpenSession): void {
  const owner = paneOwner(pane.state.id), current = owner && allPanes(owner.root).find(item => item.id === pane.state.id);
  if (panes.get(pane.state.id)!==pane || current?.sessionId !== opened.session.id) return;
  opened.session = preferredTitle(opened.session);
  pane.apply(opened);
  pane.setApprovals(pane.opened?.pendingApprovals ?? []);
  if (acceptApprovalVersion(opened.session.id, opened.sync, true)) {
    for (const [id, approval] of approvals) if (approval.sessionId === opened.session.id) approvals.delete(id);
    for (const approval of opened.pendingApprovals ?? []) approvals.set(approval.approvalId, approval);
    if (opened.permissions) sessionPermissions.set(opened.session.id, opened.permissions);
  }
  if (acceptVersion(summaryVersions, opened.session.id, opened.sync, true)) upsert(opened.session);
  if (!opened.external && typeof extensionsUi !== "undefined") void extensionsUi.refreshSkillsForWorkspace(opened.session.cwd);
}

function applySessionEvent(pane: AgentPane, message: Notification): void {
  const params = (message.params ?? {}) as Record<string, unknown>;
  const opened = pane.opened;
  if (!opened) return;
  if (message.method === "approval/requested") {
    const approval = params as unknown as WorkbenchApproval;
    opened.pendingApprovals = [...(opened.pendingApprovals ?? []).filter(item => item.approvalId !== approval.approvalId), approval];
    pane.setApprovals(opened.pendingApprovals);
  } else if (message.method === "approval/resolved") {
    opened.pendingApprovals = (opened.pendingApprovals ?? []).filter(item => item.approvalId !== params.approvalId);
    pane.setApprovals(opened.pendingApprovals);
  } else if (message.method === "session/permissions") pane.setPermissions(params as unknown as SessionPermissions);
  else pane.event(message.method, params);
}

function preferredTitle(session: SessionSummary): SessionSummary {
  const saved = generatedTitles.get(session.id);
  if (session.titleUpdatedAt && (!saved || session.titleUpdatedAt >= saved.titleUpdatedAt)) {
    generatedTitles.set(session.id, { title: session.title, titleUpdatedAt: session.titleUpdatedAt }); return session;
  }
  if (saved && saved.titleUpdatedAt >= session.createdAt) {
    const titled = { ...session, ...saved }; delete titled.titleIsDefault; return titled;
  }
  if (saved) generatedTitles.delete(session.id);
  return session;
}

function upsert(session: SessionSummary): void {
  session = preferredTitle(session);
  sessions = [session, ...sessions.filter((item) => item.id !== session.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  renderWorkspaceTabs();
  renderSessions();
}
function renderSessions(): void {
  const list = $("session-list");
  const focused = document.activeElement;
  const focusedId = focused instanceof HTMLButtonElement && list.contains(focused) ? focused.dataset.sessionId : undefined;
  let nextFocus: HTMLButtonElement | undefined;
  const currentSessionId = activePane()?.opened?.session.id;
  list.replaceChildren(...sessions.map((session) => {
    const displayTitle = sessionDisplayTitle(session);
    const button = document.createElement("button");
    button.dataset.sessionId = session.id;
    if (session.id === focusedId) nextFocus = button;
    button.className = `session-button${currentSessionId === session.id ? " active" : ""}`;
    if (currentSessionId === session.id) button.setAttribute("aria-current", "true");
    button.classList.toggle("session-running", session.active);
    const title = document.createElement("span");
    title.className = "session-title";
    title.textContent = `${session.active ? "● " : ""}${displayTitle}`;
    const path = document.createElement("span");
    path.className = "session-path";
    const folder = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    folder.setAttribute("class", "ui-icon");
    folder.setAttribute("viewBox", "0 0 24 24");
    folder.setAttribute("aria-hidden", "true");
    const outline = document.createElementNS("http://www.w3.org/2000/svg", "path");
    outline.setAttribute("d", "M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z");
    folder.append(outline);
    const name = document.createElement("span");
    name.className = "session-workspace-name";
    name.textContent = session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || session.cwd;
    path.append(folder, name);
    const agent = availableAgents.find(entry => entry.id === session.backend);
    if (agent && agent.label !== displayTitle) {
      const backend = document.createElement("span");
      backend.className = "session-backend";
      backend.textContent = agent.label;
      path.append(backend);
    }
    button.title = `${displayTitle}\n${session.cwd}\n${new Date(session.updatedAt).toLocaleString(language)}`;
    button.append(title, path);
    if ([...approvals.values()].some((approval) => approval.sessionId === session.id)) {
      const badge = document.createElement("span"); badge.className = "session-approval-badge"; badge.textContent = translate("Approval pending", "待授权"); button.append(badge);
    }
    button.addEventListener("click", () => run("open_session", { sessionId: session.id, cwd: session.cwd }));
    return button;
  }));
  nextFocus?.focus({ preventScroll: true });
}

let choosingWorkspace = false;
let availableAgents: Array<{ id: ExternalAgentId; label: string; command: string }> = [];

async function createSession(chooseFolder = false): Promise<void> {
  const tab = workspace();
  const pane = activePane();
  const source = tab && pane && allPanes(tab.root).find(item => item.id === pane.state.id);
  if (!tab || !pane || !source || choosingWorkspace) return;

  const { id: paneId, sessionId: expectedSessionId, cwd: expectedCwd } = source;
  const nativeId = snapshot.nativeWindowId;
  const current = pane.opened?.session.id === expectedSessionId ? pane.opened.session.cwd : expectedCwd;
  const assertSource = () => {
    const active = workspace();
    const currentPane = active && allPanes(active.root).find(item => item.id === paneId);
    if (snapshot.nativeWindowId !== nativeId || active?.id !== tab.id || activePane() !== pane
      || currentPane?.sessionId !== expectedSessionId || currentPane?.cwd !== expectedCwd) {
      throw new Error(translate("The original pane or session changed. Open New session again.", "原分屏或会话已切换。请重新打开「新建会话」。"));
    }
  };

  choosingWorkspace = true;
  try {
    let cwd: string | null;
    let agent: ExternalAgentId | undefined;
    let executable: string | undefined;
    if (chooseFolder) cwd = await window.sancho.selectWorkspace();
    else {
      const recent = [...new Set(sessions.map(session => session.cwd))]
        .filter(folder => folder !== current && folder !== expectedCwd);
      const selected = await pick({
        id: "new-session-dialog",
        title: translate("New session", "新建会话"),
        acceptOnClick: true,
        items: [
          { id: "current", label: translate("Current workspace", "当前工作区"), detail: current },
          { id: "browse", label: translate("Choose or create a folder…", "选择或创建文件夹…") },
          ...recent.map(folder => ({
            id: folder,
            label: folder.split(/[\\/]/).filter(Boolean).at(-1) || folder,
            group: translate("Recent workspace", "最近工作区"),
            detail: folder,
          })),
          ...(availableAgents.length ? [{ id: "external", label: translate("External agent…", "外部 Agent…") }] : []),
        ],
      });
      if (!selected) return;
      assertSource();
      const [choice] = selected;
      if (choice === "external") {
        const selectedAgent = (await pick({
          title: translate("Choose an external agent", "选择外部 Agent"),
          acceptOnClick: true,
          items: availableAgents.map(item => ({ id: item.id, label: item.label, detail: item.command })),
        }))?.[0];
        const backend = availableAgents.find(item => item.id === selectedAgent);
        if (!backend) return;
        agent = backend.id;
        const selectedFolder = (await pick({
          title: translate("Choose the agent's workspace", "选择 Agent 的工作区"),
          acceptOnClick: true,
          items: [{ id: "current", label: translate("Current workspace", "当前工作区"), detail: current },
            { id: "browse", label: translate("Choose or create a folder…", "选择或创建文件夹…") }],
        }))?.[0];
        if (!selectedFolder) return;
        cwd = selectedFolder === "browse" ? await window.sancho.selectWorkspace() : current;
        if (!cwd) return;
        executable = await textPrompt({
          title: translate(`Open ${backend.label}`, `打开 ${backend.label}`),
          label: translate(`Executable path (leave empty to find ${backend.command} automatically)`, `程序路径（留空时自动查找 ${backend.command}）`),
          validate: value => value.trim() && !value.trim().startsWith("/") ? translate("Use an absolute path.", "请输入绝对路径。") : undefined,
        });
        if (executable === undefined) return;
      } else if (choice === "browse") cwd = await window.sancho.selectWorkspace();
      else cwd = choice === "current" ? current : choice ?? null;
    }
    if (!cwd) return;
    assertSource();
    await command("new_session", { cwd, windowId: tab.id, paneId, expectedSessionId, expectedCwd, ...(agent ? { agent, executable } : {}) });
  } finally {
    choosingWorkspace = false;
  }
}

function showError(error: unknown): void { toast(error instanceof Error ? error.message : String(error)); }
function toast(message: string): void {
  $("toast").textContent = message;
  $("toast").classList.remove("hidden");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => $("toast").classList.add("hidden"), 6000);
}

// Account, notifications and keyboard wiring are kept below the layout code.
function activeProvider(pane: AgentPane | undefined = activePane()): string {
  return pane?.opened?.config.provider ?? accountProvider;
}

function isChatGpt(provider: string): boolean { return provider === "chatgpt"; }

function providerReady(provider: string): boolean {
  if (loggedIn && !accountProviderKnown && isChatGpt(provider)) return true;
  return providerConnections.find(item => item.id === provider)?.configured ?? (provider === accountProvider && loggedIn);
}

function providerLabel(provider: string): string {
  return displayModelProvider(provider, providerConnections.find(item => item.id === provider)?.label);
}

async function refreshProviderConnections(): Promise<void> {
  const revision = ++providerInventoryRevision;
  const result = await window.sancho.request("providers/list") as { providers?: ProviderConnection[] } | undefined;
  if (revision === providerInventoryRevision && Array.isArray(result?.providers)) providerConnections = result.providers;
  updateControls();
}

async function refreshChatGptAccounts(): Promise<void> {
  const revision = ++accountInventoryRevision;
  const result = await window.sancho.request("auth/accounts") as { accounts?: ChatGptAccount[] } | undefined;
  if (revision !== accountInventoryRevision || !Array.isArray(result?.accounts)) return;
  savedChatGptAccounts = result.accounts;
  const select = $<HTMLSelectElement>("connection-account");
  select.replaceChildren(...savedChatGptAccounts.map((account, index) => {
    const label = account.email ?? translate(`Saved account ${index + 1}`, `已保存的账户 ${index + 1}`);
    const suffix = account.signedIn ? (account.planAccess ? "" : translate(" · plan access unavailable", " · 无可用订阅权限")) : translate(" · signed out", " · 已退出");
    return new Option(`${label}${suffix}`, account.accountId, account.active, account.active);
  }));
  if (!savedChatGptAccounts.some(item => item.active)) select.selectedIndex = -1;
  updateProviderActions();
}

function updateControls(): void {
  const pane = activePane();
  $("workspace-name").textContent = pane?.state.cwd.split("/").filter(Boolean).slice(-2).join("/") ?? translate("Workspace", "工作区");
  $("workspace-button").title = [translate("Start a new session in a folder", "选文件夹并新建会话"), pane?.state.cwd].filter(Boolean).join("\n");
  const external = Boolean(pane?.opened?.external);
  $("auth-dot").classList.toggle("connected", !external && providerReady(activeProvider(pane)));
  for (const id of ["credentials-button", "permissions-button", "extensions-button", "processes-button"]) {
    $(id).classList.toggle("hidden", external);
  }
  for (const current of panes.values()) current.updateModelConnection();
  if ($<HTMLDialogElement>("connection-dialog").open) updateProviderActions();
}

function refreshModels(provider: string, sessionId?: string): Promise<ModelList> {
  const pending = pendingModelLists.get(provider);
  if (pending) return pending;
  const operation = (window.sancho.request("models/list", { provider, ...(sessionId ? { sessionId } : {}) }) as Promise<ModelList>).then(result => {
    if (pendingModelLists.get(provider) === operation) {
      modelLists.set(provider, result);
      updateControls();
    }
    return result;
  }).finally(() => { if (pendingModelLists.get(provider) === operation) pendingModelLists.delete(provider); });
  pendingModelLists.set(provider, operation);
  return operation;
}

function forgetModels(provider: string): void {
  modelLists.delete(provider);
  pendingModelLists.delete(provider);
}

function dialogProvider(): string { return $<HTMLSelectElement>("connection-provider").value; }

function connectionTarget(): AgentPane | undefined {
  const pane = connectionPane;
  if (pane && connectionSessionId && panes.get(pane.state.id) === pane && pane.synchronized
      && pane.state.sessionId === connectionSessionId && pane.opened?.session.id === connectionSessionId) return pane;
  return undefined;
}

function selectedConnectionModel(): string {
  return connectionModelSelect.value || connectionModelInput.value.trim();
}

async function readRememberedEffort(choice: ConnectionEffort): Promise<void> {
  const { provider, model } = choice;
  try {
    const result = await window.sancho.request("config/get_model_effort", { provider, model }) as Pick<ModelSelection, "reasoningEffort">;
    choice.value = result.reasoningEffort ?? "";
  } catch {
    choice.unavailable = true;
  }
  choice.loading = false;
  if (connectionEffortSelection === choice && $<HTMLDialogElement>("connection-dialog").open) updateProviderActions();
}

function updateConnectionEfforts(provider: string, model: string, config: OpenSession["config"] | undefined): ConnectionEffort & { unsupported: boolean } {
  const controllable = canSetModelEffort(provider);
  const current = config?.provider === provider && config.model === model ? config : undefined;
  let choice = connectionEffortSelection;
  if (!choice || choice.provider !== provider || choice.model !== model) {
    choice = { provider, model, value: controllable ? current?.reasoningEffort ?? "" : "",
      loading: Boolean(provider && model && controllable && !current) };
    connectionEffortSelection = choice;
    if (choice.loading) void readRememberedEffort(choice);
  } else if (current && controllable && !choice.edited) {
    choice.value = current.reasoningEffort ?? "";
  }
  const catalogModel = controllable ? modelLists.get(provider)?.models.find(item => item.id === model) : undefined;
  const offered = catalogModel?.supportedReasoningEfforts ?? [];
  const options = [...new Set(["", ...offered, choice.value])];
  const labels = options.map(option => option === "" && choice.loading ? translate("Loading…", "正在读取…")
    : displayModelEffort(provider, option));
  if (options.length !== connectionEffort.options.length || options.some((option, i) => option !== connectionEffort.options[i]?.value || labels[i] !== connectionEffort.options[i]?.text)) {
    connectionEffort.replaceChildren(...options.map((option, i) => new Option(labels[i], option)));
  }
  // Keep a previously saved choice visible without offering it again when the
  // official ChatGPT model catalog now supplies a different list.
  const unsupported = Boolean(provider === "chatgpt" && catalogModel && choice.value && !offered.includes(choice.value));
  for (const option of connectionEffort.options) option.disabled = unsupported && option.value === choice.value;
  connectionEffort.value = choice.value;
  return { ...choice, unsupported };
}

function renderDefaultModel(): void {
  const summary = $("connection-default-model");
  const selection = newSessionDefault;
  const description = selection
    ? [providerLabel(selection.provider), selection.model, displayModelEffort(selection.provider, selection.reasoningEffort)].join(" · ")
    : defaultModelReadFailed ? translate("Default unavailable", "暂时无法读取默认设置") : translate("Loading default…", "正在读取默认设置…");
  if (summary.textContent !== description) summary.textContent = description;
  const status = $("connection-default-status");
  const message = defaultModelReadFailed ? translate("Reopen Model connections to try again.", "请重新打开模型连接后重试。")
    : selection && providerConnections.some(item => item.id === selection.provider) && !providerReady(selection.provider)
      ? translate("Reconnect this provider or choose a different default.", "请重新连接此供应商，或另选默认模型。") : "";
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle("hidden", !message);
}

async function refreshDefaultModel(): Promise<void> {
  const revision = ++defaultModelReadRevision;
  try {
    const selection = await window.sancho.request("config/get_default_model") as ModelSelection;
    if (revision !== defaultModelReadRevision) return;
    newSessionDefault = selection;
    defaultModelReadFailed = false;
  } catch {
    if (revision !== defaultModelReadRevision) return;
    defaultModelReadFailed = true;
  }
  if ($<HTMLDialogElement>("connection-dialog").open) updateProviderActions();
}

function renderConnectionModelChoices(models: Model[], current: string): void {
  const listed = models.some(model => model.id === current);
  connectionModelSelect.replaceChildren(
    ...models.map(model => new Option(model.displayName, model.id)),
    new Option(translate("Enter a model ID…", "手动输入模型 ID…"), ""),
  );
  connectionModelSelect.value = listed ? current : "";
  connectionModelInput.value = listed ? "" : current;
}

function showConnectionCatalog(result: ModelList, preferred: string): void {
  const offered = result.models.find(model => model.id === result.currentModel)?.id;
  renderConnectionModelChoices(result.models, preferred || offered || result.models[0]?.id || "");
  updateProviderActions();
}

function updateProviderActions(): void {
  const provider = dialogProvider(), ready = providerReady(provider), account = isChatGpt(provider);
  const pane = connectionTarget();
  const config = pane?.opened?.config;
  const busy = isSessionBusy(pane?.opened?.state, pane?.opened?.activity);
  const disabled = Boolean(credentialMutation) || modelChangePending || accountChangePending;
  const model = selectedConnectionModel();
  const effort = updateConnectionEfforts(provider, model, config);
  renderDefaultModel();
  const standardLimit = standardPriceInputLimit(provider, model);
  const scopedSessionId = pane?.opened?.session.id;
  if (connectionLongContextSelection?.provider !== provider || connectionLongContextSelection?.model !== model
      || connectionLongContextSelection?.sessionId !== scopedSessionId) {
    connectionLongContextSelection = { provider, model, sessionId: scopedSessionId };
    connectionLongContext.checked = standardLimit !== undefined && config?.longContext === true
      && config.model === model && config.provider === provider;
    if (standardLimit !== undefined) {
      const formatted = new Intl.NumberFormat(language).format(standardLimit);
      $("connection-long-context-price").textContent = translate(
        `Requests over ${formatted} input tokens may cost more.`,
        `超过 ${formatted} 个输入 token 的请求可能产生更高费用。`,
      );
    }
  }
  const showLongContext = standardLimit !== undefined && ready && Boolean(pane);
  $("connection-long-context-field").classList.toggle("hidden", !showLongContext);
  connectionLongContext.disabled = disabled || busy || !showLongContext;
  $("connection-account-actions").classList.toggle("hidden", !account);
  $("connection-key-form").classList.toggle("hidden", account || !provider);
  const accountStatus = $("connection-credential-status");
  accountStatus.classList.toggle("hidden", !account);
  if (account) accountStatus.textContent = ready
    ? accountEmail ?? translate("ChatGPT sign-in is saved.", "已保存 ChatGPT 登录。")
    : translate("Sign in to an eligible ChatGPT account.", "请登录符合条件的 ChatGPT 账户。");
  const keyInput = $<HTMLInputElement>("connection-key");
  keyInput.placeholder = ready ? "••••••••" : translate("Paste an API key", "粘贴 API Key");
  keyInput.disabled = disabled;
  const keyStatus = $("connection-key-status");
  const error = keyError?.provider === provider ? keyError.message : undefined;
  const pending = credentialMutation?.provider === provider ? credentialMutation : undefined;
  keyStatus.textContent = pending
    ? pending.remove ? translate("Removing…", "正在移除…") : translate("Saving…", "正在保存…")
    : error ?? (ready ? translate("Encrypted key saved", "已加密保存") : translate("No key saved", "尚未保存"));
  keyStatus.classList.toggle("saved", ready && !pending && !error);
  keyStatus.classList.toggle("failed", Boolean(error));
  const officialAccount = accountProviderKnown && accountProvider === "chatgpt";
  const showAccounts = provider === "chatgpt" && savedChatGptAccounts.length > 0;
  $("connection-account-picker").classList.toggle("hidden", !showAccounts);
  $("account-add").classList.toggle("hidden", !(showAccounts || (provider === "chatgpt" && officialAccount)));
  $("account-login").textContent = ready ? translate("Sign in again", "重新登录") : translate("Sign in to ChatGPT", "登录 ChatGPT");
  $("account-logout").classList.toggle("hidden", provider !== accountProvider || (!ready && !officialAccount));
  $("account-disconnect-notice").classList.toggle("hidden", provider !== "chatgpt" || !remoteDisconnectPending);
  $<HTMLSelectElement>("connection-account").disabled = disabled;
  $<HTMLButtonElement>("account-add").disabled = disabled;
  $<HTMLButtonElement>("account-login").disabled = disabled;
  $<HTMLButtonElement>("account-logout").disabled = disabled;
  $<HTMLButtonElement>("connection-save-key").disabled = disabled;
  $<HTMLButtonElement>("connection-remove-key").disabled = disabled || !ready;
  $<HTMLSelectElement>("connection-provider").disabled = disabled;
  const usingCustomModel = ready && connectionModelSelect.options.length > 0 && !connectionModelSelect.value;
  $("connection-custom-model-field").classList.toggle("hidden", !usingCustomModel);
  connectionModelSelect.disabled = disabled || !ready;
  connectionModelInput.disabled = disabled || !ready || !usingCustomModel;
  connectionEffort.disabled = disabled || !ready || !model || effort.loading || connectionEffort.options.length < 2;
  connectionEffort.title = effort.unsupported
    ? translate("Choose Auto or a supported effort.", "请选择 Auto 或支持的推理档位。")
    : effort.unavailable ? translate("Could not read the remembered effort for this model.", "无法读取此前保存的推理档位。") : "";
  const selectionIsDefault = newSessionDefault?.provider === provider && newSessionDefault.model === model
    && newSessionDefault.reasoningEffort === (connectionEffort.value || null);
  $<HTMLButtonElement>("connection-set-default").disabled = disabled || !ready || !model || effort.loading || effort.unsupported || selectionIsDefault;
  $<HTMLButtonElement>("connection-use-model").disabled = disabled || !ready || busy || !pane || !model || effort.loading || effort.unsupported;
  $("connection-use-model").title = busy ? translate("Wait for this session to become idle.", "请等待当前会话空闲。") : "";
  const warning = $("connection-session-note");
  const providerChanged = Boolean(config?.provider && config.provider !== provider && provider);
  warning.classList.toggle("hidden", !providerChanged);
  if (providerChanged) warning.textContent = translate(
    `Using this provider for the current session sends its conversation context to ${providerLabel(provider)} on the next request.`,
    `用于当前会话后，下一次请求会将该会话的上下文发送给 ${providerLabel(provider)}。`,
  );
}

async function openConnections(pane = activePane(), provider = activeProvider(pane)): Promise<void> {
  const dialog = $<HTMLDialogElement>("connection-dialog");
  connectionOpening++;
  const revision = ++connectionRevision;
  connectionPane = pane;
  connectionSessionId = pane?.opened?.session.id;
  connectionEffortSelection = undefined;
  connectionLongContextSelection = undefined;
  const current = activeProvider(pane) === provider ? pane?.opened?.config.model : undefined;
  renderConnectionModelChoices(modelLists.get(provider)?.models ?? [], current ?? "");
  if (!dialog.open) dialog.showModal();
  keyError = undefined;
  $<HTMLInputElement>("connection-key").value = "";
  const select = $<HTMLSelectElement>("connection-provider");
  const populate = () => {
    const choices = [...providerConnections];
    if (!choices.some(item => item.id === provider)) choices.unshift({ id: provider, label: providerLabel(provider), configured: providerReady(provider) });
    select.replaceChildren(...choices.map(item => new Option(providerLabel(item.id), item.id)));
    select.value = provider;
    updateProviderActions();
  };
  populate();
  void refreshDefaultModel();
  void refreshChatGptAccounts().catch(() => undefined);
  try { await refreshProviderConnections(); }
  catch { /* The active connection is still available if the provider inventory could not be refreshed. */ }
  if (!dialog.open || connectionRevision !== revision) return;
  populate();
  await loadConnectionModels(true);
}

async function loadConnectionModels(keepChoices = false): Promise<void> {
  const revision = ++connectionRevision;
  const provider = dialogProvider();
  const config = connectionTarget()?.opened?.config;
  const current = config?.provider === provider ? config.model
    : newSessionDefault?.provider === provider ? newSessionDefault.model : "";
  $("connection-route").textContent = "";
  if (!providerReady(provider)) {
    connectionModelSelect.replaceChildren();
    connectionModelInput.value = "";
    $("connection-result").textContent = "";
    updateProviderActions();
    return;
  }
  if (!keepChoices) renderConnectionModelChoices(modelLists.get(provider)?.models ?? [], current);
  updateProviderActions();
  $("connection-result").textContent = translate("Loading the model catalog…", "正在加载模型目录…");
  try {
    const result = await refreshModels(provider, connectionTarget()?.opened?.session.id);
    if (connectionRevision !== revision) return;
    showConnectionCatalog(result, selectedConnectionModel());
    $("connection-result").textContent = result.authority === "bundled_fallback"
      ? translate("Showing bundled model suggestions. Model access has not been confirmed.", "当前显示内置模型候选，尚未验证模型访问权限。")
      : result.models.length ? translate("Model catalog loaded.", "已加载模型目录。") : translate("The model catalog returned no models.", "模型目录未返回模型。");
  } catch {
    if (connectionRevision !== revision) return;
    if (keepChoices) {
      renderConnectionModelChoices([], selectedConnectionModel() || current);
      updateProviderActions();
    }
    $("connection-result").textContent = translate("Could not load the model catalog. Check the connection for details.", "无法加载模型目录，可检查连接了解详情。");
  }
}

async function checkConnection(pane = activePane()): Promise<void> {
  if (!$<HTMLDialogElement>("connection-dialog").open) await openConnections(pane);
  const button = $<HTMLButtonElement>("check-connection");
  if (button.disabled) return;
  const provider = dialogProvider();
  if (!providerReady(provider)) { $("connection-result").textContent = translate("Connect this provider first.", "请先连接此供应商。"); return; }
  const revision = ++connectionRevision;
  button.disabled = true;
  $("connection-result").textContent = translate("Checking the account's model catalog…", "正在检查账户模型目录…");
  $("connection-route").textContent = "";
  try {
    const sessionId = connectionTarget()?.opened?.session.id;
    const result = await window.sancho.request("connection/check", { provider, ...(sessionId ? { sessionId } : {}) }) as { ok: boolean; message: string; englishMessage?: string; route: string; englishRoute?: string; checkedAt: string; catalog?: ModelList };
    if (connectionRevision !== revision) return;
    if (result.catalog) {
      pendingModelLists.delete(provider);
      modelLists.set(provider, result.catalog);
      updateControls();
      showConnectionCatalog(result.catalog, selectedConnectionModel());
    }
    const detail = result.englishMessage ? translate(result.englishMessage, result.message) : result.message;
    $("connection-result").textContent = detail;
    const route = result.englishRoute ? translate(result.englishRoute, result.route) : result.route;
    $("connection-route").textContent = `${route} · ${new Date(result.checkedAt).toLocaleTimeString(language)}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (connectionRevision === revision) $("connection-result").textContent = `${failureSummary(message).hint}\n${message}`;
  } finally { button.disabled = false; }
}

function authChanged(auth: Record<string, unknown>): void {
  providerInventoryRevision++;
  loggedIn = auth.loggedIn === true;
  accountProviderKnown = typeof auth.provider === "string";
  accountProvider = typeof auth.provider === "string" ? auth.provider : "chatgpt";
  accountEmail = loggedIn && typeof auth.email === "string" ? auth.email : undefined;
  providerConnections = providerConnections.map(item => item.id === accountProvider ? { ...item, configured: loggedIn } : item);
  forgetModels("chatgpt");
  if ($<HTMLDialogElement>("connection-dialog").open && dialogProvider() === "chatgpt") connectionRevision++;
  const dialog = $<HTMLDialogElement>("login-dialog");
  const completedLogin = dialog.open && (loggedIn || accountProviderKnown);
  if (completedLogin) dialog.close();
  if (loggedIn && accountProvider === "chatgpt" && auth.planUsageWelcomePending === true &&
      typeof auth.accountId === "string" && snapshot && snapshot.nativeWindowId === snapshot.state.activeNativeWindowId && !planWelcome) {
    planWelcome = { accountId: auth.accountId, returnToConnections: completedLogin };
    $<HTMLDialogElement>("chatgpt-plan-welcome-dialog").showModal();
  } else if (completedLogin) void openConnections(activePane(), accountProvider).catch(showError);
  else void refreshProviderConnections().catch(() => undefined);
  void refreshChatGptAccounts().catch(() => undefined);
  updateControls();
}

function manageChatGptUsage(): void {
  void window.sancho.openChatGptUsage().catch(showError);
}

async function finishPlanWelcome(): Promise<void> {
  const welcome = planWelcome;
  if (!welcome) return;
  await window.sancho.request("auth/acknowledge_plan_usage", { accountId: welcome.accountId }).catch(showError);
  planWelcome = undefined;
  if (welcome.returnToConnections) await openConnections(activePane(), "chatgpt");
}

async function login(options: { newAccount?: boolean; accountId?: string } = {}): Promise<void> {
  loginUrl = "";
  $("login-message").textContent = translate("Starting secure sign-in…", "正在启动安全登录…");
  $("login-spinner").classList.remove("hidden");
  $("open-login").classList.add("hidden");
  const dialog = $<HTMLDialogElement>("login-dialog");
  if (!dialog.open) dialog.showModal();
  await window.sancho.request("auth/login", options).catch(error => {
    $("login-spinner").classList.add("hidden");
    showError(error);
  });
}

async function selectChatGptAccount(accountId: string): Promise<void> {
  if (accountChangePending || !accountId) return;
  const account = savedChatGptAccounts.find(item => item.accountId === accountId);
  if (account && !account.signedIn) {
    $<HTMLDialogElement>("connection-dialog").close();
    await login({ accountId });
    return;
  }
  accountChangePending = true;
  updateProviderActions();
  try {
    await window.sancho.request("auth/select_account", { accountId });
    await refreshProviderConnections();
    await loadConnectionModels();
  } catch (error) { showError(error); }
  finally {
    accountChangePending = false;
    await refreshChatGptAccounts().catch(() => undefined);
    updateProviderActions();
  }
}

async function logout(): Promise<void> {
  if (accountChangePending || !window.confirm(translate("Sign out of ChatGPT and remove local sign-in credentials?", "退出 ChatGPT 并移除本地登录凭据？"))) return;
  accountChangePending = true;
  updateProviderActions();
  try {
    const result = await window.sancho.request("auth/logout") as { remoteRevocationConfirmed?: boolean | null };
    remoteDisconnectPending = result.remoteRevocationConfirmed === false;
    await refreshProviderConnections();
    await loadConnectionModels();
  } catch (error) { showError(error); }
  finally { accountChangePending = false; updateProviderActions(); }
}

async function changeProviderKey(remove: boolean): Promise<void> {
  if (credentialMutation) return;
  const provider = dialogProvider();
  const input = $<HTMLInputElement>("connection-key");
  const key = input.value.trim();
  input.value = "";
  if (!provider || isChatGpt(provider) || (!remove && !key)) return;
  keyError = undefined;
  credentialMutation = { provider, remove };
  updateProviderActions();
  try {
    const { configured } = await window.sancho.request(remove ? "providers/remove_key" : "providers/save_key", remove ? { provider } : { provider, key }) as { configured: boolean };
    providerInventoryRevision++;
    const entry = providerConnections.find(item => item.id === provider);
    if (entry) entry.configured = configured;
    else providerConnections.push({ id: provider, label: providerLabel(provider), configured });
    forgetModels(provider);
    if ($<HTMLDialogElement>("connection-dialog").open && dialogProvider() === provider) void loadConnectionModels(configured);
    updateControls();
  } catch {
    const message = remove ? translate("Could not remove the API key.", "无法移除 API Key。") : translate("Could not save the API key.", "无法保存 API Key。");
    if ($<HTMLDialogElement>("connection-dialog").open && dialogProvider() === provider) keyError = { provider, message };
    else toast(message);
  } finally {
    credentialMutation = undefined;
    updateProviderActions();
  }
}

async function useConnectionModel(): Promise<void> {
  if (modelChangePending || $<HTMLButtonElement>("connection-use-model").disabled) return;
  const opening = connectionOpening;
  const opened = connectionTarget()?.opened;
  const model = selectedConnectionModel();
  const provider = dialogProvider();
  if (!opened || !model || !providerReady(provider)) return;
  if (isSessionBusy(opened.state, opened.activity)) return;
  const effort = connectionEffortSelection;
  const longContext = standardPriceInputLimit(provider, model) === undefined ? undefined : connectionLongContext.checked;
  modelChangePending = true;
  updateProviderActions();
  try {
    await window.sancho.request("config/set_model", { sessionId: opened.session.id, provider, model,
      ...(effort?.edited ? { reasoningEffort: effort.value || null } : {}),
      ...(longContext !== undefined ? { longContext } : {}),
    });
    if (connectionOpening === opening) $<HTMLDialogElement>("connection-dialog").close();
  } catch (error) { showError(error); }
  finally { modelChangePending = false; updateProviderActions(); }
}

async function setNewSessionDefault(): Promise<void> {
  const button = $<HTMLButtonElement>("connection-set-default");
  if (button.disabled || modelChangePending) return;
  const selection = { provider: dialogProvider(), model: selectedConnectionModel(), reasoningEffort: connectionEffort.value || null };
  modelChangePending = true;
  updateProviderActions();
  try {
    await window.sancho.request("config/set_default_model", selection);
    await refreshDefaultModel();
    toast(translate("Default saved for new sessions.", "新会话默认设置已保存。"));
  } catch (error) { showError(error); }
  finally { modelChangePending = false; updateProviderActions(); }
}

async function prepareLanguageChange(id: string): Promise<void> {
  languageChangeId = id;
  AgentPane.setLanguageChangePending(true);
  await AgentPane.waitForAdmissions();
  if (languageChangeId !== id) return;
  for (const pane of panes.values()) pane.persist();
  await window.sancho.desktopCommand("language_ready", { id });
}

function notification(message: Notification): void {
  if(["runtime/notice","desktop/error","runtime/disconnected"].includes(message.method)){
    const details = (message.params ?? {}) as Record<string, unknown>;
    const detail = language === "en" && typeof details.englishMessage === "string" ? details.englishMessage : details.message;
    notices.push({ id: crypto.randomUUID(), time: new Date().toISOString(), message: String(detail ?? message.method) });
  }
  if (message.method === "desktop/shortcut") {
    const value = message.params as ShortcutOutcome & { nativeWindowId: string };
    if (!snapshot || value.nativeWindowId !== snapshot.nativeWindowId || value.sequence <= keyboardSequence) return;
    keyboardSequence = value.sequence;
    if(value.generation<keyboardGeneration)return;keyboardGeneration=value.generation;
    $("prefix-state").textContent = value.armed ? translate("PREFIX · Esc to cancel", "PREFIX · Esc 取消") : parseKeyboardSettings(snapshot.state.keyboard).prefix;
    $("prefix-state").classList.toggle("armed", value.armed);
    if(value.armed)numberPicker?.close();
    if (value.action && !document.querySelector("dialog[open]") && document.hasFocus() && !composing) {
      const action=value.action,generation=value.generation;
      shortcutTail=shortcutTail.catch(()=>undefined).then(async()=>{if(generation!==keyboardGeneration||document.querySelector("dialog[open]")||!document.hasFocus()||composing)return;await dispatchShortcut(action,generation);}).catch(showError);
    }
    else if (value.unknown) toast(translate(`Unbound key: ${value.unknown}`, `未绑定按键：${value.unknown}`));
    return;
  }
  if (message.method === "desktop/show_help") { resetPrefix(); showShortcutHelp(); return; }
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (message.method === "desktop/prepare_language_change" && typeof params.id === "string") {
    void prepareLanguageChange(params.id).catch(showError);
    return;
  }
  if (message.method === "desktop/cancel_language_change") {
    if (params.id === languageChangeId) {
      languageChangeId = undefined;
      AgentPane.setLanguageChangePending(false);
    }
    return;
  }
  if (message.method === "desktop/command") {
    resetPrefix();
    const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
    if (dialog) { if (params.command === "close_window") dialog.close(); return; }
    run(String(params.command), (params.params ?? {}) as Record<string, unknown>); return;
  }
  if (message.method === "context/attach") {
    const pane = panes.get(String(params.paneId)) ?? activePane();
    if (pane && Array.isArray(params.contextClipIds)) pane.contextComposer.replace(params.contextClipIds as string[]);
    else if (pane) void pane.contextComposer.attach(String(params.id)).catch(showError);
    return;
  }
  if (message.method === "context/source") {
    const source = (params.source ?? {}) as { sessionId?: string; messageId?: string };
    contextSource = { ...source, ...(typeof params.text === "string" ? { text: params.text } : {}) };
    const pane = panes.get(String(params.paneId)) ?? activePane();
    if (pane && pane.opened?.session.id === source.sessionId && pane.revealContextSource(source.messageId, contextSource.text)) contextSource = undefined;
    return;
  }
  if (message.method === "runtime/disconnected") {
    for (const [id, approval] of approvals) if (!approval.externalOptions) approvals.delete(id);
    sessionPermissions.clear();
    for (const [id, pane] of panes) {
      if (pane.opened?.external) continue;
      synchronizers.get(id)?.disconnect();
      pane.disconnect(String(params.message ?? "Runtime disconnected"));
    }
    toast(translate("The runtime disconnected. Restart Sancho. Drafts are kept and completed operations stay in effect.", "运行服务已断开，请重启 Sancho。草稿会保留，已执行操作不会回滚。"));
    return;
  }
  if (message.method === "desktop/error" || message.method === "runtime/error") { toast(String(params.message)); return; }
  if (message.method === "storage/notice") { toast(String(params.message)); return; }
  if (message.method === "extensions/changed") {
    if (typeof extensionsUi !== "undefined") {
      const cwd = typeof params.cwd === "string" ? params.cwd : activePane()?.opened?.session.cwd ?? activePane()?.state.cwd;
      void extensionsUi.refreshSkillsForWorkspace(cwd);
    }
    return;
  }
  if (message.method === "auth/changed") return authChanged(params);
  if (message.method === "config/default_model_changed") {
    if ($<HTMLDialogElement>("connection-dialog").open) void refreshDefaultModel();
    return;
  }
  if (message.method === "auth/device_code") {
    loginUrl = typeof params.verificationUrl === "string" ? params.verificationUrl : "";
    $("login-message").textContent = translate("Finish signing in to ChatGPT in your browser, then return here.", "在浏览器中完成 ChatGPT 登录，然后返回这里。");
    $("open-login").classList.toggle("hidden", !loginUrl);
    return;
  }
  if (message.method === "auth/error") { $("login-spinner").classList.add("hidden"); toast(String(params.message)); return; }
  // Shared metadata consumes a full notification before pane installation can advance its version.
  if (message.method === "session/updated") {
    const opened = params as unknown as OpenSession;
    if (acceptVersion(summaryVersions, opened.session.id, opened.sync, true)) {
      opened.session = preferredTitle(opened.session);
      upsert(opened.session);
    }
  }
  for (const sync of synchronizers.values()) sync.accept(message);
  if (message.method === "approval/requested") {
    const approval = params as unknown as WorkbenchApproval;
    if (acceptApprovalVersion(approval.sessionId, params.sync)) approvals.set(approval.approvalId, approval);
    showApprovals();
    return;
  }
  if (message.method === "approval/resolved") {
    // initialize has not supplied the Runtime identity yet. This ID tombstone
    // prevents its earlier approval list from reviving a just-resolved badge.
    if (!runtimeId) resolvedApprovals.add(String(params.approvalId));
    if (acceptApprovalVersion(String(params.sessionId), params.sync)) {
      approvals.delete(String(params.approvalId));
      resolvedApprovals.add(String(params.approvalId));
    }
    showApprovals();
    return;
  }
  if (message.method === "session/permissions") {
    if (acceptApprovalVersion(String(params.sessionId), params.sync)) sessionPermissions.set(String(params.sessionId), params as unknown as SessionPermissions);
    showApprovals();
    return;
  }
  if (message.method === "session/title_updated") {
    const id = String(params.sessionId), title = String(params.title), titleUpdatedAt = String(params.titleUpdatedAt);
    if (!acceptVersion(summaryVersions, id, params.sync)) return;
    generatedTitles.set(id, { title, titleUpdatedAt });
    for (const pane of panes.values()) if (pane.opened?.session.id === id) {
      pane.opened.session.title = title;
      delete pane.opened.session.titleIsDefault;
      pane.opened.session.titleUpdatedAt = titleUpdatedAt;
      pane.title.textContent = title;
    }
    const summary = sessions.find(item => item.id === id);
    if (summary) { const titled = { ...summary, title, titleUpdatedAt }; delete titled.titleIsDefault; upsert(titled); }
    renderWorkspaceTabs(); return;
  }
  if (message.method === "session/updated") {
    showApprovals();
  }
  updateControls();
}

function showApprovals(): void {
  for (const pane of panes.values()) {
    pane.setApprovals(pane.opened?.pendingApprovals ?? []);
  }
  renderSessions();
}

function focusDirection(direction: string): void { run("select_pane", { direction }); }

function showOverview(): void {
  void workspaceOverview().catch(showError);
}
async function workspaceOverview(search:boolean|string=false):Promise<void>{
  if(!nativeWindow()||!workspace())return;
  const options:ChoiceOptions={id:"overview-dialog",title:translate("Tabs and panes", "标签与分屏"),previewHorizontal:true,items:[],multiple:true,currentId:workspace()!.activePaneId,...(search!==false?{search:typeof search==="string"?search:""}:{}),preview:id=>{const tab=nativeWindow()?.windows.find(tab=>tab.id===id.slice(4));return id.startsWith("tab:")?tab?tabLabel(tab):translate("Tab closed", "标签已关闭"):panes.get(id)?.messages.innerText??"";},actions:[]};
  const refresh = () => {
    options.items = nativeWindow()!.windows.flatMap((tab, index) => {
      const paneCount = allPanes(tab.root).length;
      return [
        { id: `tab:${tab.id}`, label: `${index}: ${tabLabel(tab)}`, detail: translate(`Panes: ${paneCount}`, `${paneCount}分屏`), group: translate("Tab", "标签") },
        ...orderedPanes(tab).map((pane, number) => {
          const view = panes.get(pane.id);
          const mark = snapshot.state.markedPaneId === pane.id ? "◆ " : "";
          return { id: pane.id, parentId: `tab:${tab.id}`, label: `${number}: ${mark}${sessionDisplayTitle(view?.opened?.session)}`, detail: pane.cwd,
            group: sessionDisplayPhase(view?.opened?.state.phase), searchText: view?.messages.innerText ?? "" };
        }),
      ];
    });
  };
  const target=(id:string)=>{if(!id)throw new Error(translate("Select an item.", "请选择一个项目"));if(id.startsWith("tab:"))return{windowId:id.slice(4)};const owner=paneOwner(id);if(!owner)throw new Error(translate("The pane is closed.", "分屏已关闭"));return{windowId:owner.id,paneId:id};};
  const close=async(ids:string[])=>{await command("close_views",{targets:ids.map(target)});refresh();};
  options.actions=[{key:"x",label:translate("Close current item and keep sessions", "关闭当前项，保留会话"),current:true,close:true,run:close},{key:"X",label:translate("Close marked items and keep sessions", "关闭标记项，保留会话"),close:true,run:close},
    ...([-1,1]as const).map(offset=>({key:offset<0?"S-Up":"S-Down",aliases:[offset<0?"K":"J"],label:offset<0?translate("Move tab earlier", "标签前移"):translate("Move tab later", "标签后移"),current:true,run:async(ids:string[])=>{const t=target(ids[0]!);if(t.paneId)throw new Error(translate("Select a tab row first.", "请先选择标签行"));const windows=nativeWindow()!.windows,index=windows.findIndex(window=>window.id===t.windowId),next=windows[index+offset];if(next)await command("swap_window",{windowId:t.windowId,targetWindowId:next.id});refresh();}})),
    {key:"m",label:translate("Mark pane", "标记分屏"),current:true,run:async ids=>{const t=target(ids[0]!);await command("mark_pane",{...t});refresh();}},
    {key:"M",label:translate("Clear pane mark", "清除分屏标记"),requiresSelection:false,run:async()=>{await command("mark_pane",{clear:true});refresh();}},
    {key:":",label:translate("Run command on marked items", "对标记项执行命令"),run:async ids=>{const line=await textPrompt({title:translate("Run a workbench command on selected items", "对选中项执行工作台命令"),label:translate("For example, resize-pane -Z. Workbench commands only.", "例如 resize-pane -Z；不执行系统 shell")});if(line!==undefined)for(const id of ids){const t=target(id);await command("select_window",{targetWindowId:t.windowId});if(t.paneId)await command("activate_pane",{paneId:t.paneId});await executeCommand(line);}refresh();}},
  ];refresh();const selected=await pick(options);if(selected?.[0]){const t=target(selected[0]);await command("select_window",{targetWindowId:t.windowId});if(t.paneId)await command("activate_pane",{paneId:t.paneId});}
}

function syncKeyboardContext(cancel = false): void {
  const dialog=[...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
  const pane=activePane();
  window.sancho.keyboardContext({ ready: Boolean(snapshot), blocked: composing || Boolean(dialog), copy: Boolean(pane?.copyMode&&!clockViews.has(pane.state.id)), menuKeys:dialog?.dataset.menuKeys?.split(" ")??[], ...(cancel ? { cancel: true } : {}) });
}
function resetPrefix(): void {
  $("prefix-state").textContent = snapshot ? parseKeyboardSettings(snapshot.state.keyboard).prefix : "Ctrl-b";
  $("prefix-state").classList.remove("armed"); syncKeyboardContext(true);
}
function keyboard(event: KeyboardEvent): void {
  if (composing || event.isComposing || event.key==="Dead" || event.key==="Process" || document.querySelector("dialog[open]")) return;
  const pane = activePane();
  if(numberPicker){
    if(["Shift","Control","Alt","Meta","AltGraph","CapsLock"].includes(event.key))return;
    const picker=numberPicker,key=event.key,index=!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey?/^[0-9]$/.test(key)?Number(key):/^[a-z]$/.test(key)?key.charCodeAt(0)-97+10:-1:-1;
    picker.close();
    if(index>=0){event.preventDefault();event.stopImmediatePropagation();const id=picker.ids[index];if(id)run("activate_pane",{windowId:picker.windowId,paneId:id});return;}
  }
  if(pane&&clockViews.has(pane.state.id)){if(event.metaKey||event.ctrlKey||["Shift","Control","Alt","Meta","AltGraph","CapsLock"].includes(event.key))return;event.preventDefault();event.stopImmediatePropagation();clockViews.get(pane.state.id)?.();focusWorkbench();return;}
  if (!pane?.copyMode) return;
  copyViews.get(pane.state.id)?.handle(event);
}
function enterCopyMode(pane: AgentPane): CopyModeView {
  if(panes.get(pane.state.id)!==pane||!paneOwner(pane.state.id))throw new Error(translate("The original pane was closed or reopened.", "原分屏已经关闭或重新打开。"));
  clockViews.get(pane.state.id)?.();
  const existing=copyViews.get(pane.state.id);if(existing){existing.focus();return existing;}
  const sourceSessionId=pane.state.sessionId;
  const view=new CopyModeView(pane,{
    mode:()=>parseKeyboardSettings(snapshot.state.keyboard).modeKeys,
    bindings:()=>{const settings=parseKeyboardSettings(snapshot.state.keyboard);return settings.copyBindings?.[settings.modeKeys]??{};},
    save:async(text,append)=>{const owner=paneOwner(pane.state.id);if(panes.get(pane.state.id)!==pane||!owner||pane.state.sessionId!==sourceSessionId)throw new Error(translate("The original pane or session changed. Nothing was copied to the new session.", "原分屏或会话已切换，未将旧文字保存到新会话。"));return await window.sancho.desktopCommand("buffer_save",{windowId:owner.id,paneId:pane.state.id,expectedSessionId:sourceSessionId,text,append}) as {copied:boolean};},
    exited:()=>{copyViews.delete(pane.state.id);syncKeyboardContext();},error:showError,
  });copyViews.set(pane.state.id,view);syncKeyboardContext();return view;
}
async function dispatchShortcut(binding: ShortcutBinding,generation?:number): Promise<void> {
  const pane = activePane(), tab = workspace();
  const mapping: Record<string, [string, Record<string, unknown>?]> = {
    "split-columns": ["split_pane", { direction: "columns" }], "split-rows": ["split_pane", { direction: "rows" }],
    "new-window": ["new_window"], "next-window": ["switch_window", { offset: 1 }], "previous-window": ["switch_window", { offset: -1 }],
    "select-window": ["select_window", { index: Number(binding.argument) }], "last-window": ["last_window"],
    "select-pane": ["select_pane", { direction: binding.argument }], "next-pane": ["select_pane", { direction: "next" }], "last-pane": ["select_pane", { direction: "last" }],
    "zoom-pane": ["zoom_pane"], "close-pane": ["kill_pane"], "close-window": ["close_window"], "break-pane": ["break_pane"],
    "swap-pane-previous": ["swap_pane", { offset: -1 }], "swap-pane-next": ["swap_pane", { offset: 1 }],
    "rotate-panes": ["rotate_panes"], "rotate-panes-reverse": ["rotate_panes", { reverse: true }],
    "select-layout": ["select_layout", { layout: binding.argument }], "next-layout": ["select_layout"], "equalize-panes": ["equalize_panes"],
    "mark-pane": ["mark_pane"], "unmark-pane": ["mark_pane", { clear: true }], "detach": ["detach"], "suspend": ["minimize"], "save-layout": ["save_snapshot"],
  };
  const entry = mapping[binding.action];
  if (entry) { await command(entry[0], {...entry[1],...(generation===undefined?{}:{shortcutGeneration:generation})}); return; }
  if (binding.action === "resize-pane" || binding.action === "resize-pane-large") {
    if (!pane) return;
    const horizontal = ["left", "right"].includes(binding.argument ?? "");
    const parent = pane.element.closest<HTMLElement>(horizontal ? ".split.columns" : ".split.rows");
    const size = parent ? horizontal ? parent.clientWidth : parent.clientHeight : 0;
    if (size) await command("resize_pane", { direction: binding.argument, amount: (binding.action.endsWith("large") ? 5 : 1) * (horizontal ? 8 : 20) / size * 100,...(generation===undefined?{}:{shortcutGeneration:generation}) });
    return;
  }
  if (binding.action === "rename-window" && tab) {
    const dialog = $<HTMLDialogElement>("rename-tab-dialog"); dialog.dataset.windowId = tab.id;
    const input = $<HTMLInputElement>("rename-tab-input"); input.value = tabLabel(tab); dialog.showModal(); input.focus(); input.select(); return;
  }
  if (binding.action === "choose-tree" || binding.action === "find-window") { await workspaceOverview(binding.action==="find-window"); return; }
  if (binding.action === "help") { showShortcutHelp(); return; }
  if (binding.action === "command-prompt") { $<HTMLDialogElement>("command-dialog").showModal(); $("command-input").focus(); return; }
  if (binding.action === "copy-mode" || binding.action === "copy-mode-page-up") {
    if (pane) { const view=enterCopyMode(pane);if(binding.action.endsWith("page-up"))await view.perform("page-up"); } return;
  }
  if (binding.action === "send-prefix") {
    if (pane?.copyMode) { await copyViews.get(pane.state.id)?.key(parseKeyboardSettings(snapshot.state.keyboard).prefix); return; }
    if(pane){pane.prompt.focus({preventScroll:true});const selection=composerPrefixSelection(parseKeyboardSettings(snapshot.state.keyboard).prefix,pane.prompt.value,pane.prompt.selectionStart,pane.prompt.selectionEnd,/Mac/.test(navigator.platform),pane.prompt.selectionDirection);if(selection)pane.prompt.setSelectionRange(selection.start,selection.end);else await window.sancho.desktopCommand("send_prefix",generation===undefined?{}:{shortcutGeneration:generation});}return;
  }
  if (binding.action === "refresh") { layoutSignature = ""; receiveLayout(await window.sancho.desktopState()); return; }
  if (binding.action === "reload-settings") { await command("reload_keyboard_settings"); toast(translate("Saved keyboard shortcuts reloaded.", "已重新读取保存的快捷键设置")); return; }
  if (binding.action === "pan-view" && pane) {
    if (["up", "down"].includes(binding.argument ?? "")) pane.conversation.scrollTop += binding.argument === "up" ? -200 : 200;
    else pane.conversation.scrollLeft += binding.argument === "left" ? -80 : 80; return;
  }
  if (binding.action === "reset-view" && pane) { pane.conversation.scrollLeft = 0; pane.toBottom(); return; }
  await extendedShortcut(binding);
}
function showShortcutHelp(): void {
  const grid = $("help-dialog").querySelector(".key-grid")!;
  const settings=parseKeyboardSettings(snapshot.state.keyboard),pairs:Array<[HTMLElement,HTMLElement]>=[];
  const row=(keyText:string,labelText:string)=>{const key=document.createElement("kbd"),label=document.createElement("span");key.textContent=keyText;label.textContent=labelText;pairs.push([key,label]);return[key,label];};
  const heading=(text:string)=>{const h=document.createElement("h3");h.textContent=text;return h;};
  const effective=[...new Set([settings.prefix,...shortcutBindings.map(binding=>binding.key),...Object.keys(settings.bindings)])].flatMap(key=>{const binding=resolveShortcut(key,settings);return binding?[binding]:[];});
  grid.replaceChildren(heading(translate(`Keys after prefix ${settings.prefix}`, `前缀 ${settings.prefix} 后按键`)),...effective.flatMap(binding=>row(binding.key,`${binding.label}${binding.repeat?translate(" · Repeatable", " · 可连续"):""}`)),heading(translate(`Copy mode · ${settings.modeKeys}`, `复制模式 · ${settings.modeKeys}`)),...Object.entries(effectiveCopyBindings(settings.modeKeys,settings.copyBindings?.[settings.modeKeys])).filter(([key])=>!/(?:Mouse|Click|Wheel)/.test(key)).flatMap(([key,binding])=>row(key,`${copyActionLabel(binding.action)}${binding.count?` ×${binding.count}`:""}`)));
  let filter=$("help-dialog").querySelector<HTMLInputElement>(".shortcut-help-filter");if(!filter){filter=document.createElement("input");filter.className="shortcut-help-filter";filter.type="search";filter.placeholder=translate("Search by key or action", "搜索按键或操作");filter.setAttribute("aria-label",translate("Search keyboard shortcuts", "搜索快捷键"));grid.before(filter);}filter.value="";filter.oninput=()=>{const term=filter!.value.toLocaleLowerCase();for(const[key,label]of pairs)key.hidden=label.hidden=!`${key.textContent} ${label.textContent}`.toLocaleLowerCase().includes(term);};
  const note=$("help-dialog").querySelector<HTMLElement>(".dialog-heading span");if(note)note.textContent=translate(`Press ${settings.prefix} first. Modifier keys such as Shift keep the prefix active.`, `先按 ${settings.prefix}；Shift等修饰键不会消耗前缀`);
  const details=$("help-dialog").querySelectorAll<HTMLElement>(".help-note");if(details[0])details[0].textContent=translate(`Prefix timeout: ${settings.prefixTimeout?translate(`${settings.prefixTimeout} ms`, `${settings.prefixTimeout}毫秒`):translate("None", "不限时")}. Press Esc to cancel. Arrow keys repeat within ${settings.repeatTime} ms. Copy mode saves buffers locally. Regular copy keeps one temporary item. Command input uses ${settings.statusKeys} bindings.`, `前缀等待：${settings.prefixTimeout?translate(`${settings.prefixTimeout} ms`, `${settings.prefixTimeout}毫秒`):translate("None", "不限时")}；Esc取消。连续方向键窗口：${settings.repeatTime}毫秒。复制模式中的缓冲保存在本机；普通复制保留一份临时内容。命令输入采用 ${settings.statusKeys} 键。`);
  $<HTMLDialogElement>("help-dialog").showModal();
}
function focusWorkbench():void {if(document.querySelector("dialog[open]"))return;const pane=activePane();if(pane){const copy=copyViews.get(pane.state.id),clock=pane.element.querySelector<HTMLElement>(".workbench-clock");if(clock)clock.focus({preventScroll:true});else if(copy)copy.focus();else pane.prompt.focus({preventScroll:true});}}
async function pick(options:ChoiceOptions):Promise<string[]|undefined>{const selected=await chooseItems(options);focusWorkbench();return selected;}
function putText(pane:AgentPane,text:string,expectedSessionId:string|null=pane.state.sessionId):void {
  if(panes.get(pane.state.id)!==pane||!paneOwner(pane.state.id))throw new Error(translate("The original pane was closed or reopened. The text is still in the copy buffer.", "原分屏已经关闭或重新打开，复制内容仍在缓冲区。"));
  if(pane.state.sessionId!==expectedSessionId)throw new Error(translate("The target session changed. The text is still in the copy buffer and wasn't inserted.", "目标会话已切换，未插入旧操作的内容；复制缓冲仍保留。"));
  pane.prompt.setRangeText(text,pane.prompt.selectionStart,pane.prompt.selectionEnd,"end");pane.prompt.dispatchEvent(new Event("input",{bubbles:true}));pane.persist();pane.prompt.focus({preventScroll:true});
}
function showClock(pane:AgentPane):void {
  clockViews.get(pane.state.id)?.();const surface=document.createElement("div"),clock=document.createElement("time"),hint=document.createElement("small");surface.className="workbench-clock";surface.tabIndex=0;hint.textContent=translate("Press any regular key to return. Ctrl+B still opens workbench shortcuts.", "按任意普通键返回 · Ctrl+B 仍可切换工作台");surface.append(clock,hint);pane.element.append(surface);
  const tick=()=>{clock.textContent=new Date().toLocaleTimeString(language);clock.dateTime=new Date().toISOString();};tick();const timer=window.setInterval(tick,1000);
  const close=()=>{window.clearInterval(timer);surface.remove();clockViews.delete(pane.state.id);syncKeyboardContext();};clockViews.set(pane.state.id,close);surface.addEventListener("click",()=>{close();focusWorkbench();});surface.focus();syncKeyboardContext();
}
function displayPaneNumbers():void{
  const tab=workspace();if(!tab)return;numberPicker?.close();const choices=orderedPanes(tab),badges:HTMLElement[]=[],legend=document.createElement("div");legend.className="pane-number-legend";
  const title=document.createElement("strong");title.textContent=translate("Pane numbers · Press a key or click to select. Esc cancels.", "分屏编号 · 按键或点击选择，Esc取消");legend.append(title);
  choices.forEach((pane,index)=>{const key=index<10?String(index):index<36?String.fromCharCode(97+index-10):String(index),view=panes.get(pane.id),badge=document.createElement("span");badge.className="pane-number-badge";badge.textContent=key;view?.element.append(badge);badges.push(badge);
    const button=document.createElement("button");button.textContent=`${key} · ${sessionDisplayTitle(view?.opened?.session)}`;button.addEventListener("click",()=>{numberPicker?.close();run("activate_pane",{windowId:tab.id,paneId:pane.id});});legend.append(button);
  });$("pane-host").append(legend);const timer=window.setTimeout(()=>numberPicker?.close(),2000);
  const close=()=>{window.clearTimeout(timer);for(const badge of badges)badge.remove();legend.remove();numberPicker=undefined;};numberPicker={windowId:tab.id,ids:choices.map(pane=>pane.id),close};
}
async function showBuffers(target:AgentPane):Promise<void>{
  const targetSessionId=target.state.sessionId;
  const values=await window.sancho.desktopCommand("buffer_list",{includeRemoved:true})as CopyBuffer[];
  let removed=false;const active=()=>values.filter(buffer=>Boolean(buffer.removedAt)===removed);
  const options:ChoiceOptions={title:translate("Copy buffers · Contains items you copied in Sancho", "复制缓冲 · 只保存 Sancho 内明确复制的内容"),acceptLabel:translate("Insert into composer", "放入输入框"),items:[],multiple:true,preview:id=>values.find(buffer=>buffer.id===id)?.text??"",actions:[]};
  const refresh=async()=>{values.splice(0,values.length,...await window.sancho.desktopCommand("buffer_list",{includeRemoved:true})as CopyBuffer[]);options.items=active().map(buffer=>({id:buffer.id,label:buffer.name,detail:translate(`Characters: ${buffer.text.length} · ${new Date(buffer.updatedAt).toLocaleString(language)}`, `${buffer.text.length}字 · ${new Date(buffer.updatedAt).toLocaleString(language)}`),group:buffer.removedAt?translate("Removed", "已移除"):buffer.temporary?translate("Temporary · Cleared when you quit", "临时 · 退出后消失"):translate("Saved locally", "已保存到本机")}));};
  options.actions=[
    {key:"p",label:translate("Insert into composer", "放入输入框"),current:true,close:true,run:ids=>putText(target,ids.map(id=>values.find(buffer=>buffer.id===id)?.text??"").join("\n"),targetSessionId)},
    {key:"P",label:translate("Insert marked items", "放入标记内容"),close:true,run:ids=>putText(target,ids.map(id=>values.find(buffer=>buffer.id===id)?.text??"").join("\n"),targetSessionId)},
    {key:"e",label:translate("Edit", "编辑"),current:true,run:async ids=>{const buffer=values.find(value=>value.id===ids[0]);if(!buffer)return;if(buffer.removedAt)throw new Error(translate("Restore this copy buffer first.", "请先恢复这条复制"));const text=await textPrompt({title:translate("Edit copy buffer", "编辑复制缓冲"),value:buffer.text,multiline:true});if(text!==undefined){await window.sancho.desktopCommand("buffer_save",{id:buffer.id,text,name:buffer.name});await refresh();}}},
    {key:"d",label:translate("Remove / Restore", "移除 / 恢复"),current:true,run:async ids=>{for(const id of ids)await window.sancho.desktopCommand(removed?"buffer_restore":"buffer_remove",{id});await refresh();}},
    {key:"D",label:translate("Remove / Restore marked items", "移除 / 恢复标记"),run:async ids=>{for(const id of ids)await window.sancho.desktopCommand(removed?"buffer_restore":"buffer_remove",{id});await refresh();}},
    {key:"H",label:translate("Toggle removed items", "切换已移除"),requiresSelection:false,run:async()=>{removed=!removed;await refresh();}},
    {key:"o",label:translate("Open source session", "打开来源会话"),current:true,close:true,run:async ids=>{
      const buffer = values.find(buffer => buffer.id === ids[0]);
      const sources = buffer?.sourceSessionIds ?? (buffer?.sourceSessionId ? [buffer.sourceSessionId] : []);
      if (!sources.length) throw new Error(translate("This copy buffer has no source session.", "这条复制没有会话来源。"));
      const source = sources.length === 1 ? sources[0] : (await pick({
        title: translate("Choose source session", "选择来源会话"),
        items: sources.map(id => {
          const session = sessions.find(session => session.id === id);
          return { id, label: session ? sessionDisplayTitle(session) : id };
        }),
      }))?.[0];
      if (source) await command("open_session", { sessionId: source, preserveView: true });
    }},
  ];await refresh();const selected=await pick(options);if(selected)putText(target,selected.map(id=>values.find(buffer=>buffer.id===id)?.text??"").join("\n"),targetSessionId);
}
async function chooseSession(search?:string):Promise<void>{
  sessions=(await window.sancho.request("session/list")as{sessions:SessionSummary[]}).sessions.map(preferredTitle);renderSessions();
  const selected=await pick({title:translate("Agent sessions", "AI 会话"),items:sessions.map(session=>({id:session.id,label:sessionDisplayTitle(session),detail:session.cwd,group:session.active?translate("Active", "进行中"):translate("Past sessions", "历史会话")})),...(search!==undefined?{search}:{})});
  const session=sessions.find(session=>session.id===selected?.[0]);if(session)await command("set_session",{sessionId:session.id,cwd:session.cwd});
}
async function reloadPane(pane:AgentPane):Promise<void>{
  const owner=paneOwner(pane.state.id);if(panes.get(pane.state.id)!==pane||!owner)throw new Error(translate("The pane is closed.", "分屏已关闭"));if(pane.loading)return;
  copyViews.get(pane.state.id)?.close(false);await attach(pane,pane.state.sessionId,owner.id);
}
function showWindowMenu(tab:WorkspaceWindowState,x?:number,y?:number):void{
  const native=nativeWindow();if(!native)return;const index=native.windows.indexOf(tab),marked=snapshot.state.markedPaneId?paneOwner(snapshot.state.markedPaneId):undefined;
  const items:MenuAction[]=[
    {key:"l",label:translate("Swap with tab on the left", "与左标签交换"),disabled:index<=0,run:()=>command("swap_window",{windowId:tab.id,targetWindowId:native.windows[index-1]?.id})},
    {key:"r",label:translate("Swap with tab on the right", "与右标签交换"),disabled:index>=native.windows.length-1,run:()=>command("swap_window",{windowId:tab.id,targetWindowId:native.windows[index+1]?.id})},
    {key:"s",label:translate("Swap with the marked pane's tab", "与标记所在标签交换"),disabled:!marked||marked.id===tab.id,run:()=>command("swap_window",{windowId:tab.id,targetWindowId:marked?.id})},
    {key:"X",label:translate("Close tab and keep sessions", "关闭标签，保留会话"),run:()=>command("close_window",{windowId:tab.id})},
    {key:"R",label:translate("Reload session view", "重新加载会话视图"),run:async()=>{await Promise.all(allPanes(tab.root).map(p=>panes.get(p.id)).filter((p):p is AgentPane=>Boolean(p)).map(reloadPane));}},
    {key:"m",label:translate("Mark / Unmark active pane", "标记 / 取消标记活动分屏"),run:()=>command("mark_pane",{windowId:tab.id,paneId:tab.activePaneId})},
    {key:"n",label:translate("Rename tab", "重命名标签"),run:async()=>{const name=await textPrompt({title:translate("Rename tab", "重命名标签"),value:tabLabel(tab),validate:value=>!value.trim()?translate("Enter a name.", "请输入名称"):undefined});if(name!==undefined)await command("rename_window",{windowId:tab.id,name});}},
    {key:"w",label:translate("New tab after this one", "在此后新建标签"),run:()=>command("new_window",{windowId:tab.id,after:true})},
    {key:"W",label:translate("New tab at the end", "在末尾新建标签"),run:()=>command("new_window",{windowId:tab.id})},
    {key:"j",label:translate("Merge this tab into the previous tab", "合并整个标签到上个标签"),disabled:native.windows.length<2,run:()=>command("join_tab",{windowId:tab.id})},
  ];showMenu(items,x,y);
}
function showPaneMenu(pane:AgentPane,x?:number,y?:number,target?:HTMLElement):void{
  const owner=paneOwner(pane.state.id);if(!owner)return;const params={windowId:owner.id,paneId:pane.state.id},sourceSessionId=pane.state.sessionId;
  const selection=window.getSelection(),text=selection?.anchorNode&&pane.messages.contains(selection.anchorNode)?selection.toString():"",paragraph=target?.closest("p,pre,li,blockquote")?.textContent??"",link=target?.closest<HTMLAnchorElement>("a[href]")?.href;
  const items:MenuAction[]=[
    {key:"<",label:translate("Go to top of chat", "阅读聊天顶部"),run:()=>enterCopyMode(pane).perform("history-top")},
    {key:">",label:translate("Go to bottom of chat", "阅读聊天底部"),run:()=>enterCopyMode(pane).perform("history-bottom")},
    ...(text?[{key:"C-r",label:translate("Find selected text", "查找所选文字"),run:async()=>{const view=enterCopyMode(pane);view.model.find(text,-1);await view.perform("scroll-middle");}},{key:"C-y",label:translate("Insert selected text into composer", "所选文字放入输入框"),run:()=>putText(pane,text,sourceSessionId)},{key:"c",label:translate("Copy selected text", "复制所选文字"),run:async()=>{await window.sancho.copyText(text);}}]:[]),
    ...(paragraph?[{key:"l",label:translate("Copy paragraph", "复制所在段落"),run:async()=>{await window.sancho.copyText(paragraph);}}]:[]),
    ...(link?[{key:"C-h",label:translate("Insert link into composer", "链接放入输入框"),run:()=>putText(pane,link,sourceSessionId)},{key:"h",label:translate("Copy link", "复制链接"),run:async()=>{await window.sancho.copyText(link);}}]:[]),
    {key:"h",label:translate("Split side by side", "左右分屏"),run:()=>command("split_pane",{...params,direction:"columns"})},
    {key:"v",label:translate("Split top and bottom", "上下分屏"),run:()=>command("split_pane",{...params,direction:"rows"})},
    {key:"u",label:translate("Swap with previous pane", "与上一分屏交换"),disabled:allPanes(owner.root).length<2,run:()=>command("swap_pane",{...params,offset:-1})},
    {key:"d",label:translate("Swap with next pane", "与下一分屏交换"),disabled:allPanes(owner.root).length<2,run:()=>command("swap_pane",{...params,offset:1})},
    {key:"s",label:translate("Swap with marked pane", "与标记分屏交换"),disabled:!snapshot.state.markedPaneId||snapshot.state.markedPaneId===pane.state.id,run:()=>command("swap_pane",{...params,targetPaneId:snapshot.state.markedPaneId})},
    {key:"X",label:translate("Close pane and keep session", "关闭分屏，保留会话"),run:()=>command("kill_pane",params)},
    {key:"R",label:translate("Reload session view", "重新加载会话视图"),run:()=>reloadPane(pane)},
    {key:"m",label:translate("Mark / Unmark", "标记 / 取消标记"),run:()=>command("mark_pane",params)},
    {key:"z",label:translate("Zoom / Restore", "放大 / 还原"),run:()=>command("zoom_pane",params)},
  ];showMenu(items,x,y);
}
async function extendedShortcut(binding: ShortcutBinding): Promise<void> {
  const pane=activePane(),tab=workspace(),native=nativeWindow();if(!pane||!tab||!native)return;
  switch(binding.action){
    case"display-panes":displayPaneNumbers();return;
    case"select-window-prompt":case"move-window":{const input=await textPrompt({title:binding.action==="move-window"?translate("Move tab", "移动标签"):translate("Select tab", "选择标签"),label:translate(`Tab number (0–${native.windows.length-1})`, `标签编号（0–${native.windows.length-1}）`),value:String(native.windows.indexOf(tab)),validate:value=>!/^\d+$/.test(value)||Number(value)>=native.windows.length?translate("Enter an existing tab number.", "请输入现有标签编号"):undefined});if(input!==undefined)await command(binding.action==="move-window"?"move_window":"select_window",{index:Number(input)});return;}
    case"choose-session":await chooseSession();return;
    case"previous-session":case"next-session":case"last-session":{
      if(!sessions.length)return;const index=sessions.findIndex(session=>session.id===pane.state.sessionId),offset=binding.action==="previous-session"?-1:1;
      const id=binding.action==="last-session"?previousSessions.get(pane.state.id)??pane.state.lastSessionId:sessions[(index+offset+sessions.length)%sessions.length]?.id;
      const selected=sessions.find(session=>session.id===id);if(selected)await command("set_session",{sessionId:selected.id,cwd:selected.cwd});return;
    }
    case"rename-session":{if(!pane.opened)return;const source=pane.opened.session;const title=await textPrompt({title:translate(`Rename “${source.title}”`, `重命名「${source.title}」`),value:source.title,validate:value=>!value.trim()?translate("Enter a name.", "请输入名称"):Array.from(value.trim()).length>80?translate("Names can contain up to 80 characters.", "名称最多80个字符"):undefined});if(title!==undefined)await window.sancho.request("session/rename",{sessionId:source.id,title});return;}
    case"list-buffers":case"choose-buffer":await showBuffers(pane);return;
    case"paste-buffer":{const targetSessionId=pane.state.sessionId;const [buffer]=await window.sancho.desktopCommand("buffer_list")as CopyBuffer[];if(buffer)putText(pane,buffer.text,targetSessionId);else toast(translate("The copy buffer is empty. Select text in the chat or save it in copy mode.", "复制缓冲为空；在聊天中选择文字，或进入复制模式保存"));return;}
    case"delete-buffer":{const removed=await window.sancho.desktopCommand("buffer_remove");toast(removed?translate("Moved the latest copy buffer to Removed. It can be restored there.", "最近复制已移入“已移除”，可在复制缓冲恢复"):translate("There are no copy buffers to remove.", "没有可移除的复制缓冲"));return;}
    case"choose-client":{const windows=await window.sancho.desktopCommand("window_list")as Array<{id:string;label:string;detail:string}>;const selected=await pick({title:translate("Application windows", "应用窗口"),items:windows,multiple:true,actions:[...["d","D"].map(key=>({key,label:key==="d"?translate("Close current window and keep sessions", "关闭当前窗口，保留会话"):translate("Close marked windows and keep sessions", "关闭标记窗口，保留会话"),current:key==="d",close:true,run:async(ids:string[])=>{for(const target of [...ids].sort((a,b)=>Number(a!=="context")-Number(b!=="context")))await window.sancho.desktopCommand("window_action",{target,action:"close"});}})),...["z","Z"].map(key=>({key,label:key==="z"?translate("Minimize current window", "最小化当前窗口"):translate("Minimize marked windows", "最小化标记窗口"),current:key==="z",close:true,run:async(ids:string[])=>{for(const target of ids)await window.sancho.desktopCommand("window_action",{target,action:"minimize"});}}))]});if(selected?.[0])await window.sancho.desktopCommand("window_action",{target:selected[0],action:"focus"});return;}
    case"clock":showClock(pane);return;
    case"messages":await pick({title:translate("Notifications since launch", "本次打开以来的工作台通知"),items:notices.length?notices.map(item=>({id:item.id,label:item.message,detail:new Date(item.time).toLocaleString(language)})):[{id:"empty",label:translate("No notifications", "暂无通知"),disabled:true}],preview:id=>notices.find(item=>item.id===id)?.message??""});return;
    case"pane-info":await pick({title:translate("Current pane", "当前分屏"),items:[{id:"title",label:sessionDisplayTitle(pane.opened?.session),detail:translate(`Pane ${orderedPanes(tab).findIndex(value=>value.id===pane.state.id)}`, `分屏 ${orderedPanes(tab).findIndex(value=>value.id===pane.state.id)}`)},{id:"cwd",label:translate("Workspace folder", "工作目录"),detail:pane.state.cwd},{id:"status",label:translate("Run status", "运行状态"),detail:sessionDisplayPhase(pane.opened?.state.phase)},{id:"id",label:translate("Pane ID", "分屏标识"),detail:pane.state.id}],preview:id=>id==="id"?pane.state.id:pane.state.cwd});return;
    case"describe-key":{const key=await keyPrompt();if(key!==undefined){const action=resolveShortcut(key,parseKeyboardSettings(snapshot.state.keyboard));await pick({title:`${parseKeyboardSettings(snapshot.state.keyboard).prefix} → ${key}`,items:[{id:key||"empty",label:action?.label??translate("Unbound", "未绑定"),detail:action?shortcutActionId(action):translate("Set a binding in Keyboard Shortcuts.", "可在快捷键设置中绑定")}]});}return;}
    case"next-alert":case"previous-alert":{const offset=binding.action==="next-alert"?1:-1,index=native.windows.indexOf(tab);for(let n=1;n<=native.windows.length;n++){const next=native.windows[(index+offset*n+native.windows.length)%native.windows.length]!;if(allPanes(next.root).some(p=>panes.get(p.id)?.unread)){await command("select_window",{targetWindowId:next.id});return;}}toast(translate("No tabs with unread updates.", "没有未读更新的标签"));return;}
    case"restore-layout":{const values=await window.sancho.desktopCommand("snapshot_list")as Array<{name:string;updatedAt:string;tabs:number;panes:number}>;const selected=await pick({title:translate("Restore layout snapshot · Keeps current drafts and new panes", "恢复布局快照 · 当前草稿与新增分屏会保留"),items:values.map(value=>({id:value.name,label:new Date(value.updatedAt).toLocaleString(language),detail:translate(`Tabs: ${value.tabs} · Panes: ${value.panes}`, `${value.tabs}标签 · ${value.panes}分屏`)}))});if(selected?.[0])await command("restore_snapshot",{name:selected[0]});return;}
    case"window-menu":showWindowMenu(tab);return;
    case"pane-menu":showPaneMenu(pane);return;
    case"customize":await showKeyboardSettings();return;
    default:throw new Error(translate(`Unknown workbench action: ${binding.action}`, `未知工作台操作：${binding.action}`));
  }
}
async function showKeyboardSettings():Promise<void>{await showShortcutSettings(parseKeyboardSettings(snapshot.state.keyboard),async settings=>{await command("keyboard_settings",{settings});toast(translate("Keyboard shortcuts saved.", "快捷键设置已保存"));});focusWorkbench();}

async function executeCommand(line: string): Promise<void> {
  const parsed=parseWorkbenchCommand(line),{name,args,flags}=parsed,native=nativeWindow(),tab=workspace();if(!native||!tab)return;
  const origin={windowId:tab.id,paneId:tab.activePaneId},originPane=panes.get(origin.paneId),originSessionId=originPane?.state.sessionId;
  const direction=flags.L?"left":flags.R?"right":flags.U?"up":flags.D?"down":undefined;
  const check=(allowed:string,max=0,min=0)=>validateCommand(parsed,allowed,max,min);
  const target=()=>commandTarget(native,flags.t,tab);
  const text=(value:string|true|undefined)=>typeof value==="string"?value:undefined;
  const action=async(id:string)=>{const binding=shortcutBindings.find(binding=>shortcutActionId(binding)===id);if(!binding)throw new Error(translate(`Unknown shortcut action: ${id}`, `未知快捷键操作：${id}`));await dispatchShortcut(binding);};
  switch(name){
    case"split-window":check("thv");await command("split_pane",{...target(),direction:flags.h?"columns":"rows"});return;
    case"select-pane":check("tLRUDlmM");if(flags.m||flags.M){await command("mark_pane",{...target(),clear:Boolean(flags.M)});return;}if(direction||flags.l)await command("select_pane",{...target(),direction:direction??"last"});else await command("activate_pane",target());return;
    case"last-pane":check("t");await command("select_pane",{...target(),direction:"last"});return;
    case"resize-pane":check("tLRUDZE",1);if(flags.Z){await command("zoom_pane",target());return;}if(flags.E){await command("equalize_panes",target());return;}if(!direction)throw new Error(translate("resize-pane requires -L/-R/-U/-D, -Z, or -E.", "resize-pane 需要 -L/-R/-U/-D、-Z 或 -E。"));await command("resize_pane",{...target(),direction,amount:commandNumber(args[0],1,1,20)});return;
    case"select-window":check("t",1);await command("select_window",{targetWindowId:commandTarget(native,flags.t??args[0],tab).windowId});return;
    case"rename-window":check("t",1,1);await command("rename_window",{...target(),name:args[0]});return;
    case"new-window":check("an");{const result={...target(),after:Boolean(flags.a),...(typeof flags.n==="string"?{name:flags.n}:{})};await command("new_window",result);}return;
    case"next-window":case"previous-window":check("");await command("switch_window",{offset:name==="next-window"?1:-1});return;
    case"last-window":check("");await command("last_window");return;
    case"kill-window":check("t");await command("close_window",target());return;
    case"kill-pane":check("t");await command("kill_pane",target());return;
    case"break-pane":check("t");await command("break_pane",target());return;
    case"join-pane":case"swap-pane":{
      check(name==="join-pane"?"sth v".replaceAll(" ",""):"stUD");
      const source=commandTarget(native,flags.s,tab),destination=flags.t?target():undefined;
      await command(name==="join-pane"?"join_pane":"swap_pane",{...source,...(destination?{targetPaneId:destination.paneId}:{}),direction:flags.v?"rows":"columns",offset:flags.U?-1:1});return;
    }
    case"rotate-window":check("tDU");await command("rotate_panes",{...target(),reverse:Boolean(flags.U)});return;
    case"move-window":case"swap-window":check("st",1);{const source=commandTarget(native,flags.s,tab),destination=commandTarget(native,flags.t??args[0],tab);await command(name==="move-window"?"move_window":"swap_window",{...source,index:native.windows.findIndex(tab=>tab.id===destination.windowId),targetWindowId:destination.windowId});}return;
    case"select-layout":check("t",1,1);await command("select_layout",{...target(),layout:args[0]});return;
    case"next-layout":case"previous-layout":check("t");await command("select_layout",{...target(),offset:name==="next-layout"?1:-1});return;
    case"copy-mode":check("tu");{const value=target(),pane=panes.get(value.paneId);if(!pane)throw new Error(translate("The pane is closed.", "分屏已关闭。"));await command("activate_pane",value);const copy=enterCopyMode(pane);if(flags.u)await copy.perform("page-up");}return;
    case"set-option":{
      check("g",2,2);const settings=parseKeyboardSettings(snapshot.state.keyboard),key=args[0]!,value=args[1]!;
      if(key==="prefix")settings.prefix=value;
      else if(key==="prefix-timeout"||key==="repeat-time")settings[key==="prefix-timeout"?"prefixTimeout":"repeatTime"]=commandNumber(value,0,0,key==="repeat-time"?5000:60000);
      else if(key==="mode-keys"||key==="status-keys"){if(value!=="vi"&&value!=="emacs")throw new Error(translate("Key mode must be vi or emacs.", "键模式为 vi 或 emacs。"));settings[key==="mode-keys"?"modeKeys":"statusKeys"]=value;}
      else throw new Error(translate(`Unsupported workbench option: ${key}`, `不支持的工作台选项：${key}`));
      await command("keyboard_settings",{settings:validateKeyboardSettings(settings)});return;
    }
    case"bind-key":case"unbind-key":{
      check("T",name==="bind-key"?20:1,name==="bind-key"?2:1);const settings=parseKeyboardSettings(snapshot.state.keyboard),table=text(flags.T)??"prefix",key=args[0]!,value=name==="unbind-key"?"":args.slice(1).join(" ");
      if(table==="prefix"){
        const binding=shortcutBindings.find(binding=>shortcutActionId(binding)===value);
        const simple:Record<string,string>={"split-window -h":"split-columns","split-window -v":"split-rows","split-window":"split-rows","kill-pane":"close-pane","kill-window":"close-window","rotate-window":"rotate-panes","rotate-window -U":"rotate-panes-reverse","clock-mode":"clock","list-keys":"help","customize-mode":"customize","show-messages":"messages","refresh-client":"refresh","detach-client":"detach","save-layout":"save-layout","restore-layout":"restore-layout"};
        const resolved=name==="unbind-key"?"":binding?shortcutActionId(binding):simple[value]??value;
        Object.defineProperty(settings.bindings,key,{value:resolved,enumerable:true,configurable:true,writable:true});
      }else if(table==="copy-mode"||table==="copy-mode-vi"){
        const mode=table==="copy-mode"?"emacs":"vi";settings.copyBindings??={};settings.copyBindings[mode]??={};Object.defineProperty(settings.copyBindings[mode],key,{value,enumerable:true,configurable:true,writable:true});
      }else throw new Error(translate("Supported key tables: prefix, copy-mode, and copy-mode-vi. The desktop handles root bindings.", "支持的键表：prefix、copy-mode、copy-mode-vi。root 按键由图形界面负责。"));
      await command("keyboard_settings",{settings:validateKeyboardSettings(settings)});return;
    }
    case"show-options":check("g");{const settings=parseKeyboardSettings(snapshot.state.keyboard);await pick({title:translate("Current keyboard options", "当前键盘选项"),items:[{id:"prefix",label:`prefix ${settings.prefix}`},{id:"timeout",label:`prefix-timeout ${settings.prefixTimeout}`},{id:"repeat",label:`repeat-time ${settings.repeatTime}`},{id:"mode",label:`mode-keys ${settings.modeKeys}`},{id:"status",label:`status-keys ${settings.statusKeys}`} ]});}return;
    case"paste-buffer":case"show-buffer":case"delete-buffer":case"restore-buffer":case"rename-buffer":case"set-buffer":{
      check("bn",name==="set-buffer"?1:0,name==="set-buffer"?1:0);const values=await window.sancho.desktopCommand("buffer_list",{includeRemoved:name==="restore-buffer"})as CopyBuffer[],id=text(flags.b),buffer=id?values.find(value=>value.id===id||value.name===id):values[0];
      if(name==="set-buffer"){await window.sancho.desktopCommand("buffer_save",{...origin,expectedSessionId:originSessionId,text:args[0],...(id&&buffer?{id:buffer.id}:{}),...(text(flags.n)||id&&!buffer?{name:text(flags.n)??id}:{})});return;}
      if(!buffer)throw new Error(translate("The copy buffer was not found.", "复制缓冲不存在。"));
      if(name==="paste-buffer"){if(!originPane)throw new Error(translate("The original pane is closed.", "原分屏已关闭。"));putText(originPane,buffer.text,originSessionId);}
      else if(name==="show-buffer")await pick({title:buffer.name,items:[{id:buffer.id,label:buffer.name,detail:translate(`Characters: ${buffer.text.length}`, `${buffer.text.length}字`)}],preview:()=>buffer.text});
      else if(name==="rename-buffer"){if(!text(flags.n))throw new Error(translate("rename-buffer requires -n followed by a name.", "rename-buffer 需要 -n 名称。"));await window.sancho.desktopCommand("buffer_save",{id:buffer.id,text:buffer.text,name:flags.n});}
      else await window.sancho.desktopCommand(name==="restore-buffer"?"buffer_restore":"buffer_remove",{id:buffer.id});return;
    }
    case"restore-view":check("");await command("restore_view");return;
    case"save-layout":check("");await command("save_snapshot");toast(translate("Layout snapshot saved.", "布局快照已保存"));return;
    case"find-window":check("",1);await workspaceOverview(args[0]??"");return;
    case"rename-session":check("",1);if(args[0]){const id=activePane()?.state.sessionId;if(!id)throw new Error(translate("Open a session first.", "请先打开一个会话。"));await window.sancho.request("session/rename",{sessionId:id,title:args[0]});}else await action("rename-session");return;
    default:{
      check("");const routes:Record<string,string>={"list-keys":"help","customize-mode":"customize","display-panes":"display-panes","choose-tree":"choose-tree","list-windows":"choose-tree","list-panes":"choose-tree","choose-session":"choose-session","list-sessions":"choose-session","choose-client":"choose-client","next-session":"next-session","previous-session":"previous-session","last-session":"last-session","list-buffers":"list-buffers","choose-buffer":"choose-buffer","clock-mode":"clock","display-message":"pane-info","show-messages":"messages","refresh-client":"refresh","detach-client":"detach","suspend-client":"suspend","restore-layout":"restore-layout","send-prefix":"send-prefix"};await action(routes[name]??name);return;
    }
  }
}
function completeCommandInput(text:string,cursor:number):Array<{label:string;value:string;start:number;end:number}>{
  const prefix=text.slice(0,cursor),start=prefix.search(/\S+$/),from=start<0?cursor:start,token=prefix.slice(from);
  const names=workbenchCommandNames;
  const choices=prefix.trim().split(/\s+/).length<=1&&!/\s$/.test(prefix)?names.map(name=>({value:name,label:name})):nativeWindow()?.windows.flatMap((tab,index)=>[{value:`@${tab.id}`,label:`${index}: ${tabLabel(tab)}`},...orderedPanes(tab).map((pane,number)=>({value:`%${pane.id}`,label:`${index}.${number}: ${sessionDisplayTitle(panes.get(pane.id)?.opened?.session)}`}))])??[];
  return choices.filter(choice=>choice.value.startsWith(token)).map(choice=>({...choice,start:from,end:cursor}));
}

async function refreshProcesses(): Promise<void> {
  const sessionId = activePane()?.opened?.session.id;
  const list = $("processes-list"); list.replaceChildren();
  const empty = (text: string) => { const node = document.createElement("div"); node.className = "dialog-empty"; node.textContent = text; list.append(node); };
  if (!sessionId) { empty(translate("Open a session first.", "请先打开一个会话。")); return; }
  const result = await window.sancho.request("session/processes", { sessionId }) as { processes: { id: string; command: string; running: boolean; output: string }[] };
  if (!result.processes.length) empty(translate("No background processes.", "没有后台进程。"));
  for (const process of result.processes) {
    const row = document.createElement("section"), head = document.createElement("div"), title = document.createElement("strong"), state = document.createElement("span");
    const command = document.createElement("code"), output = document.createElement("pre"), stop = document.createElement("button");
    row.className = `process-row${process.running ? " running" : ""}`; head.className = "process-head";
    title.textContent = process.id;
    state.className = `dialog-pill ${process.running ? "ok" : "muted"}`; state.textContent = process.running ? translate("Running", "运行中") : translate("Finished", "已结束");
    command.className = "process-command"; command.textContent = process.command;
    output.className = "process-output"; output.textContent = process.output; output.hidden = !process.output;
    stop.type = "button"; stop.className = process.running ? "danger-button subtle small" : "ghost-button small";
    stop.textContent = process.running ? translate("Stop", "停止") : translate("Clear entry", "清理记录");
    stop.addEventListener("click", () => { stop.disabled = true; void window.sancho.request("session/processes/stop", { sessionId, processId: process.id }).then(refreshProcesses).catch(showError).finally(() => { stop.disabled = false; }); });
    head.append(state, title, stop);
    row.append(head, command, output); list.append(row);
  }
}

function installAppearance(): void {
  const dialog = $<HTMLDialogElement>("appearance-dialog");
  const options = [...dialog.querySelectorAll<HTMLButtonElement>("[data-appearance-option]")];
  const error = $("appearance-error");
  let saving = false;
  watchAppearance(window.sancho, ({ preference }) => {
    for (const option of options) option.setAttribute("aria-pressed", String(option.dataset.appearanceOption === preference));
  });
  $("appearance-button").addEventListener("click", () => {
    error.hidden = true;
    dialog.showModal();
  });
  for (const option of options) option.addEventListener("click", () => {
    if (saving || option.getAttribute("aria-pressed") === "true") return;
    saving = true;
    error.hidden = true;
    dialog.setAttribute("aria-busy", "true");
    void window.sancho.desktopCommand("appearance_set", { preference: option.dataset.appearanceOption }).catch(() => {
      error.textContent = translate("Could not save the appearance setting. Try again.", "无法保存外观设置，请重试。");
      error.hidden = false;
    }).finally(() => {
      saving = false;
      dialog.removeAttribute("aria-busy");
    });
  });
}

function installSessionSidebar(): void {
  const sidebar = $("session-sidebar");
  const toggle = $("sidebar-toggle");
  const storageKey = "sancho-session-sidebar-collapsed";
  document.documentElement.classList.toggle("mac-desktop", /Mac/.test(navigator.platform));
  function setCollapsed(collapsed: boolean): void {
    sidebar.hidden = collapsed;
    toggle.setAttribute("aria-expanded", String(!collapsed));
    const label = collapsed ? translate("Show sessions", "显示会话") : translate("Hide sessions", "隐藏会话");
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    const tabs = $("window-tabs");
    requestAnimationFrame(() => workspaceTabStrip.syncOnResize(tabs, tabs.querySelector<HTMLElement>(".workspace-tab.selected")));
  }
  try { setCollapsed(localStorage.getItem(storageKey) === "true"); }
  catch { setCollapsed(false); }
  toggle.addEventListener("click", () => {
    setCollapsed(!sidebar.hidden);
    try { localStorage.setItem(storageKey, String(sidebar.hidden)); }
    catch { /* The sidebar still works if Chromium cannot write local preferences. */ }
  });
}

async function start(): Promise<void> {
  installAppearance();
  installSessionSidebar();
  availableAgents = await window.sancho.request("workbench/agents").catch(() => []) as typeof availableAgents;
  installDialogFocus();
  setDialogErrorHandler(showError);
  configurePromptKeys({mode:()=>parseKeyboardSettings(snapshot?.state.keyboard).statusKeys,paste:async()=>((await window.sancho.desktopCommand("buffer_list")as CopyBuffer[])[0]?.text??""),error:showError});
  installPromptKeys($<HTMLInputElement>("command-input"),{history:[],complete:completeCommandInput});
  document.addEventListener("keydown", keyboard, true);
  window.addEventListener("blur", resetPrefix);
  document.addEventListener("compositionstart", () => { composing = true; resetPrefix(); });
  document.addEventListener("compositionend", () => { composing = false; syncKeyboardContext(); });
  document.addEventListener("pointerdown", resetPrefix, true);
  document.addEventListener("wheel",()=>resetPrefix(),{capture:true,passive:true});
  new MutationObserver(() => syncKeyboardContext()).observe(document.body, { attributes: true, attributeFilter: ["open","data-menu-keys"], subtree: true });
  $("help-button").addEventListener("click", showShortcutHelp);
  $("new-tab").addEventListener("click", () => run("new_window"));
  const windowTabs = $("window-tabs");
  windowTabs.addEventListener("scroll", () => workspaceTabStrip.handleScroll(windowTabs, windowTabs.querySelector<HTMLElement>(".workspace-tab.selected")), { passive: true });
  window.addEventListener("resize", () => workspaceTabStrip.syncOnResize(windowTabs, windowTabs.querySelector<HTMLElement>(".workspace-tab.selected")));
  windowTabs.addEventListener("wheel", event => { handleWorkspaceTabsWheel(event, windowTabs, offset => run("switch_window", { offset })); }, { passive: false });
  $("join-tab").addEventListener("click", () => run("join_pane"));
  $("restore-view").addEventListener("click", () => run("restore_view"));
  $("rename-tab-form").addEventListener("submit", event => {
    event.preventDefault(); const dialog = $<HTMLDialogElement>("rename-tab-dialog"), name = $<HTMLInputElement>("rename-tab-input").value.trim();
    if (name) { run("rename_window", { windowId: dialog.dataset.windowId, name }); dialog.close(); }
  });
  installCredentialSettings(() => activePane()?.opened?.session.cwd);
  $("processes-button").addEventListener("click", () => { $<HTMLDialogElement>("processes-dialog").showModal(); void refreshProcesses().catch(showError); });
  $("processes-refresh").addEventListener("click", () => void refreshProcesses().catch(showError));
  $("processes-stop-all").addEventListener("click", () => {
    const sessionId = activePane()?.opened?.session.id;
    if (sessionId) void window.sancho.request("session/processes/stop", { sessionId }).then(refreshProcesses).catch(showError);
  });
  document.querySelectorAll<HTMLElement>("[data-close]").forEach((button) => button.addEventListener("click", () => $<HTMLDialogElement>(button.dataset.close!).close()));
  $("new-task").addEventListener("click", () => void createSession().catch(showError));
  $("context-button").addEventListener("click", () => void window.sancho.desktopCommand("context_show").catch(showError));
  $("workspace-button").addEventListener("click", () => void createSession(true).catch(showError));
  $("auth-button").addEventListener("click", () => void openConnections().catch(showError));
  $("check-connection").addEventListener("click", () => void checkConnection().catch(showError));
  $("connection-provider").addEventListener("change", () => {
    keyError = undefined;
    $<HTMLInputElement>("connection-key").value = "";
    void loadConnectionModels();
  });
  $("connection-dialog").addEventListener("close", () => {
    if ($<HTMLDialogElement>("connection-dialog").open) return;
    connectionRevision++;
    connectionOpening++;
    defaultModelReadRevision++;
    connectionPane = undefined;
    connectionSessionId = undefined;
    $<HTMLInputElement>("connection-key").value = "";
  });
  $("connection-key-form").addEventListener("submit", (event) => { event.preventDefault(); void changeProviderKey(false); });
  $("connection-key").addEventListener("input", () => {
    if (!keyError) return;
    keyError = undefined;
    updateProviderActions();
  });
  $("connection-remove-key").addEventListener("click", () => void changeProviderKey(true));
  $("connection-use-model").addEventListener("click", () => void useConnectionModel());
  $("connection-set-default").addEventListener("click", () => void setNewSessionDefault());
  connectionModelSelect.addEventListener("change", () => {
    updateProviderActions();
    if (!connectionModelSelect.value) connectionModelInput.focus();
  });
  connectionModelInput.addEventListener("input", updateProviderActions);
  connectionEffort.addEventListener("change", () => {
    if (!connectionEffortSelection) return;
    connectionEffortSelection.value = connectionEffort.value;
    connectionEffortSelection.edited = true;
    updateProviderActions();
  });
  $("network-settings").addEventListener("click", () => run("network_settings"));
  $("account-login").addEventListener("click", () => {
    $<HTMLDialogElement>("connection-dialog").close();
    void login();
  });
  $("account-add").addEventListener("click", () => { $<HTMLDialogElement>("connection-dialog").close(); void login({ newAccount: true }); });
  $("connection-account").addEventListener("change", event => void selectChatGptAccount((event.currentTarget as HTMLSelectElement).value));
  $("account-logout").addEventListener("click", () => void logout());
  $("account-open-chatgpt").addEventListener("click", () => void window.sancho.openWebLink("https://chatgpt.com/").catch(showError));
  $("chatgpt-plan-welcome-usage").addEventListener("click", manageChatGptUsage);
  $("chatgpt-plan-welcome-dialog").addEventListener("close", () => void finishPlanWelcome().catch(showError));
  $("open-login").addEventListener("click", () => { if (loginUrl) void window.sancho.openExternal(loginUrl).catch(showError); });
  $("command-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $<HTMLInputElement>("command-input");
    const line = input.value;
    $<HTMLDialogElement>("command-dialog").close();
    void executeCommand(line).then(()=>{if(input.value===line&&!$<HTMLDialogElement>("command-dialog").open)input.value="";}).catch(showError);
  });
  window.sancho.onNotification(notification);
  window.sancho.onDesktopState(receiveLayout);
  try {
    const initial = await window.sancho.request("initialize") as { server: { version: string; runtimeId: string }; sessions: SessionSummary[]; auth: Record<string, unknown>; pendingApprovals?: WorkbenchApproval[]; sessionPermissions?: (SessionPermissions & { sessionId: string })[] };
    runtimeId = initial.server.runtimeId;
    $("app-version").textContent = `v${initial.server.version}`;
    sessions = initial.sessions;
    receiveLayout(await window.sancho.desktopState());
    authChanged(initial.auth);
    for (const approval of initial.pendingApprovals ?? []) if (!resolvedApprovals.has(approval.approvalId)) approvals.set(approval.approvalId, approval);
    for (const permission of initial.sessionPermissions ?? []) if (!sessionPermissions.has(permission.sessionId)) sessionPermissions.set(permission.sessionId, permission);
    showApprovals();
    for (const pending of await window.sancho.desktopCommand("context_ready") as Notification[]) notification(pending);
  } catch (error) { showError(error); }
}

void start();
