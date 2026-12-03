import { resolveSanchoHome } from "../auth/store.js";
import { CHATGPT_USAGE_URL } from "../auth/openai-sign-in.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { safeDiagnostic } from "../security/log-redaction.js";
import { forwardDiagnosticLines } from "../security/diagnostic-stream.js";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { open, realpath, rename, stat, unlink } from "node:fs/promises";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, screen, shell } from "electron";
import { readClipboardForTray, writeClipboardText, writeClipboardPng } from "./clipboard.js";
import type { ContextClip } from "../context/clip-store.js";
import { ContextFileDrags, contextExportName } from "./context-file-drag.js";
import type { UserImage } from "../runtime/types.js";
import type { JsonRpcFailure, JsonRpcNotification, JsonRpcResponse } from "../runtime-host/protocol.js";
import { teamPaneRequestMethod, teamPaneResultMethod } from "../runtime-host/team-pane-bridge.js";
import {
  activeWorkspaceWindow,
  activateWorkspaceWindow,
  clampRatio,
  closestSplit,
  createPane,
  createWorkspaceWindow,
  findNativeWindow,
  findPane,
  findWorkspaceWindow,
  listPanes,
  removePane,
  replacePane,
  validateLayoutDepth,
  type DesktopLayoutState,
  type NativeWindowBounds,
  type NativeWindowState,
  type PaneState,
  type LayoutNode,
  type SplitDirection,
  type WorkspaceWindowState,
} from "./layout-state.js";
import { DesktopLayoutStore } from "./layout-store.js";
import { DEFAULT_LANGUAGE, language, setLanguage, t, type DesktopLanguage } from "./i18n.js";
import { consolidateChatWindows, closeWorkbenchPane, closeWorkbenchTab, restoreWorkbenchView, restoreWorkbenchSnapshot, joinWorkbenchPane, switchPaneSession } from "./workbench-layout.js";
import { safeWebUrl } from "./web-link.js";
import { clearAdmittedDraft, type DraftSnapshot } from "./draft-state.js";
import { ShortcutController, parseKeyboardSettings, validateKeyboardSettings, canonicalKey, shortcutInputForKey, ownsCopyShortcut, type ShortcutInput } from "./shortcuts.js";
import { CopyBufferStore, type CopyBuffer } from "./copy-buffer-store.js";
import { RendererRecovery } from "./renderer-recovery.js";
import { activatePane, applyLayout, cycleLayout, orderedPanes, rotatePanes, selectPane, spreadPane, swapPanes, type LayoutName, type PaneDirection } from "./pane-layout.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appIconPath = join(__dirname, "renderer", "assets", "icon.png");
const runtimeRequestTimeout = 30_000;
const runtimeMethods = new Set([
  "context/list", "context/get", "context/image", "context/asset", "context/store_image", "context/save", "context/remove", "context/restore", "context/rename",
  "storage/preview", "storage/clean", "storage/configure",
  "backup/status", "backup/configure", "backup/list", "backup/inspect",
  "backup/preview", "backup/clean",
  "credentials/list", "credentials/save", "credentials/remove", "credentials/proxy", "credentials/revoke",
  "extensions/trust_status", "extensions/set_trust",
  "skills/list", "skills/get", "skills/set_enabled",
  "mcp/list", "mcp/save", "mcp/remove", "mcp/set_enabled", "mcp/set_tool_enabled", "mcp/test", "mcp/save_secret", "mcp/remove_secret",
  "session/permissions/get", "session/permissions/set_rules", "session/permissions/set_preset",
  "initialize",
  "auth/status", "auth/accounts", "auth/select_account", "auth/acknowledge_plan_usage",
  "auth/login",
  "auth/logout",
  "models/list", "providers/list", "providers/save_key", "providers/remove_key",
  "connection/check",
  "session/list",
  "session/create",
  "session/open",
  "session/title/generate",
  "session/rename",
  "session/reset",
  "session/image",
  "session/compact", "session/compact/cancel", "session/queue/resume",
  "config/get_default_model",
  "config/get_model_effort",
  "config/set_default_model",
  "config/set_model",
  "config/set_effort",
  "turn/start",
  "turn/steer",
  "turn/queue",
  "turn/cancel",
  "approval/respond",
  "session/permissions/revoke",
  "session/processes",
  "session/processes/stop",
  "session/processes/stop_background",
]);

class RuntimeClient {
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private child: ChildProcessWithoutNullStreams | undefined;
  private lines: ReadlineInterface | undefined;
  private disconnectReported = false;
  onNotification: ((message: JsonRpcNotification) => void) | undefined;

  recoveryIdentity(): object | undefined {
    const child = this.child;
    return child && !this.disconnectReported && child.exitCode === null && child.signalCode === null
      && !child.killed && child.stdin.writable ? child : undefined;
  }

  async start(defaultWorkspace: string): Promise<void> {
    if (this.child) return;
    this.disconnectReported = false;
    const hostPath = join(__dirname, "..", "runtime-host", "main.js");
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
    };
    const child = spawn(process.execPath, [hostPath, "--desktop-workbench", `--default-workspace=${defaultWorkspace}`], {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
    this.lines.on("line", (line) => this.handleLine(line));
    forwardDiagnosticLines(child.stderr, (line) => process.stderr.write(`[runtime] ${line}\n`));
    child.once("error", (error) => this.failAll(error));
    child.once("exit", (code, signal) => {
      this.child = undefined;
      this.lines?.close();
      this.lines = undefined;
      this.failAll(new Error(`Sancho Runtime Host exited (${signal ?? code ?? "unknown"}).`));
    });
  }

  request(method: string, params: unknown = {}): Promise<unknown> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error("Sancho Runtime Host is not running."));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Runtime request timed out: ${method}`));
      }, method === "models/list" || method === "connection/check" || method === "mcp/test" || method === "mcp/list" ? 60_000 : runtimeRequestTimeout);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      });
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      await this.request("shutdown");
    } catch {
      child.kill("SIGTERM");
    }
  }

  private handleLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      process.stderr.write(`[runtime] Ignored non-JSON output: ${safeDiagnostic(line)}\n`);
      return;
    }
    if (!value || typeof value !== "object") return;
    const message = value as Partial<JsonRpcResponse & JsonRpcNotification>;
    if (typeof message.method === "string" && !("id" in message)) {
      this.onNotification?.(message as JsonRpcNotification);
      return;
    }
    if (typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if ("error" in message && message.error) pending.reject(rpcError(message as JsonRpcFailure));
    else pending.resolve((message as { result?: unknown }).result);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.disconnectReported) {
      this.disconnectReported = true;
      this.onNotification?.({ jsonrpc: "2.0", method: "runtime/disconnected", params: { message: error.message } });
    }
  }
}

const runtime = new RuntimeClient();
const browserWindows = new Map<string, BrowserWindow>();
let contextWindow: BrowserWindow | undefined;
let contextDrag: { text: string; payload: unknown } | undefined;
let contextFileDrags: ContextFileDrags | undefined;
let contextFileGesture = 0, contextFileAttempt = 0, contextFileMouseDown = false;
const contextReady = new Set<string>();
const pendingContext = new Map<string, JsonRpcNotification[]>();
let layoutStore: DesktopLayoutStore | undefined;
let desktopState: DesktopLayoutState | undefined;
let languageChange: Promise<void> = Promise.resolve();
let languagePreparation: { id: string; pending: Map<string, () => void> } | undefined;
let saveTimer: NodeJS.Timeout | undefined;
let checkpointTimer: NodeJS.Timeout | undefined;
let quitting = false;
const copyBuffers = new CopyBufferStore();
let temporaryCopy:CopyBuffer|undefined;
let copyRevision=0;
interface KeyboardOwner { controller: ShortcutController; ready:boolean;blocked:boolean;copy:boolean;menuKeys:Set<string>;timer?:NodeJS.Timeout;prefixInput?:ShortcutInput;replay?:{key:string;until:number;phase:"keyDown"|"keyUp"} }
const keyboardOwners = new Map<string, KeyboardOwner>();

if (process.env.SANCHO_DESKTOP_SMOKE !== "1" && !app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  const state = desktopState;
  const nativeWindow = state?.nativeWindows.find((item) => item.id === state.activeNativeWindowId);
  if (nativeWindow) createBrowserWindow(nativeWindow);
});

app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.setIcon(appIconPath);
  const defaultWorkspace = app.getPath("documents");
  await runtime.start(defaultWorkspace);
  if (process.env.SANCHO_DESKTOP_SMOKE === "1") {
    try {
      await runtime.request("initialize");
      process.stdout.write("Sancho desktop smoke: Runtime Host initialized.\n");
      await runtime.stop();
      app.exit(0);
    } catch (error) {
      process.stderr.write(`Sancho desktop smoke test failed: ${formatError(error)}\n`);
      app.exit(1);
    }
    return;
  }

  layoutStore = new DesktopLayoutStore();
  setLanguage(await layoutStore.readLanguage().catch((error) => {
    process.stderr.write(`[language] ${formatError(error)}\n`);
    return undefined;
  }) ?? DEFAULT_LANGUAGE);
  desktopState = await layoutStore.read(defaultWorkspace);
  if (desktopState.nativeWindows.length > 1) {
    // Keep the complete pre-migration layout before folding native chat windows into tabs.
    await layoutStore.save(desktopState, { snapshot: true });
    desktopState = consolidateChatWindows(desktopState);
    await layoutStore.save(desktopState);
  }
  installIpcHandlers();
  installWorkbenchMenu();
  runtime.onNotification = (message) => {
    if (message.method === teamPaneRequestMethod) void attachTeamPane(message.params);
    else broadcastRuntimeNotification(message);
  };
  for (const nativeWindow of desktopState.nativeWindows) createBrowserWindow(nativeWindow);
  if (desktopState.contextTray?.open) openContextWindow();
  checkpointTimer = setInterval(() => void saveLayout(true).catch(reportLayoutError), 15 * 60 * 1000);
  checkpointTimer.unref();

  app.on("activate", () => {
    if (browserWindows.size > 0) {
      const current = browserWindows.get(requireDesktopState().activeNativeWindowId) ?? browserWindows.values().next().value;
      current?.show(); current?.focus(); return;
    }
    const state = requireDesktopState();
    for (const nativeWindow of state.nativeWindows) createBrowserWindow(nativeWindow);
  });
}).catch((error) => {
  process.stderr.write(`Sancho could not start: ${formatError(error)}\n`);
  if (process.env.SANCHO_DESKTOP_SMOKE !== "1") dialog.showErrorBox(t("Sancho startup failed", "Sancho 启动失败"), formatError(error));
  app.exit(1);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  if (saveTimer) clearTimeout(saveTimer);
  if (checkpointTimer) clearInterval(checkpointTimer);
  void saveLayout(true)
    .catch((error) => process.stderr.write(`[layout] ${formatError(error)}\n`))
    .finally(() => runtime.stop().finally(() => app.quit()));
});

function createBrowserWindow(nativeWindow: NativeWindowState): void {
  const existing = browserWindows.get(nativeWindow.id);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return;
  }
  const bounds = usableBounds(nativeWindow.bounds);
  const window = new BrowserWindow({
    icon: appIconPath,
    width: bounds?.width ?? 1380,
    height: bounds?.height ?? 900,
    ...(bounds?.x === undefined ? {} : { x: bounds.x }),
    ...(bounds?.y === undefined ? {} : { y: bounds.y }),
    minWidth: 920,
    minHeight: 640,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    backgroundColor: "#f4f1eb",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  browserWindows.set(nativeWindow.id, window);
  installShortcutCapture(window, nativeWindow.id);
  installRendererRecovery(window, nativeWindow.id);
  contextReady.delete(nativeWindow.id);
  window.once("ready-to-show", () => window.show());
  window.on("focus", () => {
    const state = requireDesktopState();
    state.activeNativeWindowId = nativeWindow.id;
    commitLayout();
  });
  const rememberBounds = () => {
    if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
    nativeWindow.bounds = window.getBounds();
    commitLayout();
  };
  window.on("move", rememberBounds);
  window.on("resize", rememberBounds);
  window.on("closed", () => { browserWindows.delete(nativeWindow.id); contextReady.delete(nativeWindow.id); pendingContext.delete(nativeWindow.id); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("context-menu",(_event,params)=>{
    if(!params.isEditable)return;
    Menu.buildFromTemplate([
      { role: "undo", label: t("Undo", "撤销") },
      { role: "redo", label: t("Redo", "重做") },
      { type: "separator" },
      { role: "cut", label: t("Cut", "剪切") },
      { role: "copy", label: t("Copy", "复制") },
      { role: "paste", label: t("Paste", "粘贴") },
      { type: "separator" },
      { role: "selectAll", label: t("Select All", "全选") },
    ]).popup({ window });
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2) process.stderr.write(`[renderer] ${safeDiagnostic(message)}\n`);
  });
  void loadWorkbenchRenderer(window, nativeWindow.id);
}

function loadWorkbenchRenderer(window: BrowserWindow, id: string): Promise<void> {
  contextReady.delete(id);
  return window.loadFile(join(__dirname, "renderer", "index.html"), { query: { sanchoWindowId: id, lang: language } });
}

function installRendererRecovery(window: BrowserWindow, id: string): void {
  const contents = window.webContents;
  const current = () => !quitting && !window.isDestroyed() && !contents.isDestroyed() && browserWindows.get(id) === window;
  const recovery = new RendererRecovery({
    runtime: () => runtime.recoveryIdentity(),
    current,
    reload: () => loadWorkbenchRenderer(window, id),
    fallback: async state => {
      if (!current()) return false;
      const canRetry = state === "retry";
      const { response } = await dialog.showMessageBox(window, {
        type: "warning",
        message: t("The Sancho workbench could not recover.", "Sancho 工作台未能恢复。"),
        detail: state === "runtime-gone"
          ? t("The original runtime is no longer available. Restart Sancho when ready. Tasks are not restarted automatically.", "原运行服务已不可用。准备好后请重启 Sancho；任务不会自动重新执行。")
          : t("Only the view can be reloaded here. This does not send your draft or run a task again.", "这里只能重新加载界面，不会发送草稿或重新执行任务。"),
        buttons: canRetry ? [t("Dismiss", "关闭提示"), t("Reload workbench", "重新加载工作台")] : [t("Dismiss", "关闭提示")],
        defaultId: 0, cancelId: 0, noLink: true,
      });
      return canRetry && response === 1;
    },
  });
  contents.on("render-process-gone", (_event, details) => {
    // An intentional language switch may already be replacing the renderer.
    // Capture the child before waiting, so the crash cannot recover to a new Host.
    const owner = runtime.recoveryIdentity();
    void languageChange.then(() => {
      if (!current() || !contents.isCrashed()) return;
      return recovery.recover(details.reason, owner);
    }).catch(() => { process.stderr.write("[desktop] Workbench recovery could not be shown.\n"); });
  });
}

function loadContextRenderer(window: BrowserWindow): Promise<void> {
  window.setTitle(t("Sancho Context Tray", "Sancho 暂存区"));
  return window.loadFile(join(__dirname, "renderer", "context-tray.html"), { query: { lang: language } });
}

async function prepareLanguageChange(id: string): Promise<void> {
  const pending = new Map<string, () => void>();
  languagePreparation = { id, pending };
  let deadline: NodeJS.Timeout | undefined;
  try {
    const acknowledgements: Promise<void>[] = [];
    for (const [windowId, window] of browserWindows) {
      if (window.isDestroyed() || !contextReady.has(windowId)) continue;
      const contents = window.webContents;
      acknowledgements.push(new Promise<void>((resolve) => {
        const acknowledge = () => {
          pending.delete(windowId);
          contents.off("destroyed", acknowledge);
          contents.off("render-process-gone", acknowledge);
          contents.off("did-start-loading", acknowledge);
          resolve();
        };
        pending.set(windowId, acknowledge);
        contents.once("destroyed", acknowledge);
        contents.once("render-process-gone", acknowledge);
        contents.once("did-start-loading", acknowledge);
      }));
      contents.send("sancho:notification", { method: "desktop/prepare_language_change", params: { id } });
    }
    if (!acknowledgements.length) return;
    await Promise.race([
      Promise.all(acknowledgements),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(t(
          "The workbench is still processing input. Try switching languages again.",
          "工作台仍在处理输入，请稍后再次切换语言。",
        ))), runtimeRequestTimeout + 5_000);
        deadline.unref();
      }),
    ]);
  } finally {
    if (deadline) clearTimeout(deadline);
    for (const acknowledge of pending.values()) acknowledge();
    languagePreparation = undefined;
  }
}

function cancelLanguageChange(id: string): void {
  for (const window of browserWindows.values()) {
    if (!window.isDestroyed()) window.webContents.send("sancho:notification", { method: "desktop/cancel_language_change", params: { id } });
  }
}

function chooseLanguage(next: DesktopLanguage): void {
  // Keep the radio indicator on the current language until saving succeeds.
  installWorkbenchMenu();
  languageChange = languageChange.then(async () => {
    if (next === language || quitting) return;
    const id = randomUUID();
    try {
      await prepareLanguageChange(id);
      if (quitting) { cancelLanguageChange(id); return; }
      await layoutStore!.saveLanguage(next);
    } catch (error) {
      cancelLanguageChange(id);
      dialog.showErrorBox(t("Could not change the interface language", "无法切换界面语言"), formatError(error));
      return;
    }
    setLanguage(next);
    if (quitting) return;
    installWorkbenchMenu();

    const windows = [...browserWindows].filter(([, window]) => !window.isDestroyed());
    const tray = contextWindow;
    const loads = windows.map(([id, window]) => loadWorkbenchRenderer(window, id).catch((error) => {
      if (!window.isDestroyed()) throw error;
    }));
    if (tray && !tray.isDestroyed()) {
      contextFileMouseDown = false;
      ++contextFileGesture;
      loads.push(loadContextRenderer(tray).catch((error) => {
        if (!tray.isDestroyed()) throw error;
      }));
    }
    const failed = (await Promise.allSettled(loads)).find((result) => result.status === "rejected");
    if (failed) {
      cancelLanguageChange(id);
      dialog.showErrorBox(t("Could not reload Sancho’s interface", "无法重新加载 Sancho 界面"), formatError(failed.reason));
    }
  }).catch((error) => {
    process.stderr.write(`[language] ${formatError(error)}\n`);
  });
}

function localizeNativeRoleMenus(menu: Menu): void {
  const labels: Readonly<Record<string, readonly [string, string]>> = {
    about: ["About Sancho", "关于 Sancho"],
    services: ["Services", "服务"],
    hide: ["Hide Sancho", "隐藏 Sancho"],
    hideothers: ["Hide Others", "隐藏其他应用"],
    unhide: ["Show All", "显示全部"],
    quit: ["Quit Sancho", "退出 Sancho"],
    undo: ["Undo", "撤销"],
    redo: ["Redo", "重做"],
    cut: ["Cut", "剪切"],
    copy: ["Copy", "复制"],
    paste: ["Paste", "粘贴"],
    pasteandmatchstyle: ["Paste and Match Style", "粘贴并匹配样式"],
    delete: ["Delete", "删除"],
    selectall: ["Select All", "全选"],
    Substitutions: ["Substitutions", "替换"],
    showsubstitutions: ["Show Substitutions", "显示替换面板"],
    togglesmartquotes: ["Smart Quotes", "智能引号"],
    togglesmartdashes: ["Smart Dashes", "智能破折号"],
    toggletextreplacement: ["Text Replacement", "文本替换"],
    Speech: ["Speech", "语音"],
    startspeaking: ["Start Speaking", "开始朗读"],
    stopspeaking: ["Stop Speaking", "停止朗读"],
    minimize: ["Minimize", "最小化"],
    zoom: ["Zoom", "缩放"],
    front: ["Bring All to Front", "全部置于前台"],
    close: ["Close", "关闭"],
  };
  const visit = (nativeMenu: Menu) => {
    for (const item of nativeMenu.items) {
      const label = labels[item.role?.toLowerCase() || item.label];
      if (label) item.label = t(...label);
      if (item.submenu) visit(item.submenu);
    }
  };
  for (const item of menu.items) {
    if (item.submenu && ["appmenu", "editmenu", "windowmenu"].includes(item.role?.toLowerCase() ?? "")) visit(item.submenu);
  }
}

function installWorkbenchMenu(): void {
  const command = (name: string, params: unknown = {}) => {
    const native = requireDesktopState().nativeWindows[0]!;
    createBrowserWindow(native);
    const message: JsonRpcNotification = { jsonrpc: "2.0", method: "desktop/command", params: { command: name, params } };
    if (contextReady.has(native.id)) browserWindows.get(native.id)?.webContents.send("sancho:notification", message);
    else pendingContext.set(native.id, [...pendingContext.get(native.id) ?? [], message]);
  };
  const menu = Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const, label: "Sancho" }] : []),
    { label: t("File", "文件"), submenu: [
      { label: t("New Tab", "新建标签"), accelerator: "CmdOrCtrl+T", click: () => command("new_window") },
      { label: t("Close Tab", "关闭标签"), accelerator: "CmdOrCtrl+W", click: () => {
        if (contextWindow?.isFocused()) contextWindow.webContents.send("sancho:notification", { method: "desktop/command", params: { command: "close_window" } });
        else command("close_window");
      } },
      { label: t("Reopen Closed View", "恢复关闭的视图"), accelerator: "CmdOrCtrl+Shift+T", click: () => command("restore_view") },
      { type: "separator" },
      { label: t("Context Tray", "资料暂存区"), accelerator: "CmdOrCtrl+Shift+K", click: () => openContextWindow() },
      { role: "close", label: t("Close Window", "关闭窗口"), accelerator: "CmdOrCtrl+Shift+W" },
      ...(process.platform !== "darwin" ? [{ role: "quit" as const, label: t("Quit Sancho", "退出 Sancho") }] : []),
    ] },
    { role: "editMenu", label: t("Edit", "编辑") },
    { label: t("View", "视图"), submenu: [
      { label: t("Split Left and Right", "左右分屏"), accelerator: "CmdOrCtrl+\\", click: () => command("split_pane", { direction: "columns" }) },
      { label: t("Split Top and Bottom", "上下分屏"), click: () => command("split_pane", { direction: "rows" }) },
      { label: t("Zoom or Restore Pane", "放大 / 还原分屏"), click: () => command("zoom_pane") },
      { role: "togglefullscreen", label: t("Full Screen", "全屏") },
    ] },
    { role: "windowMenu", label: t("Window", "窗口") },
    { id: "language", label: t("Language", "语言"), submenu: [
      { id: "language-en", type: "radio", label: "English", checked: language === "en", click: () => chooseLanguage("en") },
      { id: "language-zh-CN", type: "radio", label: "简体中文", checked: language === "zh-CN", click: () => chooseLanguage("zh-CN") },
    ] },
    { label: t("Help", "帮助"), submenu: [{ label: t("Workbench Shortcuts", "工作台快捷键"), click: () => {
      const native = requireDesktopState().nativeWindows[0]!; createBrowserWindow(native);
      browserWindows.get(native.id)?.webContents.send("sancho:notification", { method: "desktop/show_help" });
    } }] },
  ]);
  localizeNativeRoleMenus(menu);
  Menu.setApplicationMenu(menu);
}

function installIpcHandlers(): void {
  ipcMain.on("sancho:sync-diagnostic", (event, value: unknown) => {
    nativeWindowIdFor(event.sender);
    if (!value || typeof value !== "object") return;
    const { code, sequence, buffered } = value as Record<string, unknown>;
    if (typeof code !== "string" || !["start", "ready", "old", "foreign_runtime", "gap", "overflow", "reread", "failed", "disconnected"].includes(code)) return;
    const fields: Record<string, unknown> = { code };
    for (const [key, number] of Object.entries({ sequence, buffered })) if (typeof number === "number" && Number.isSafeInteger(number) && number >= 0) fields[key] = number;
    process.stderr.write(`[session-sync] ${JSON.stringify(fields)}\n`);
  });
  ipcMain.on("sancho:keyboard-context", (event, value: unknown) => {
    const id = nativeWindowIdFor(event.sender), owner = keyboardOwners.get(id);
    if (!owner || !value || typeof value !== "object") return;
    const flags = value as { ready?: unknown; blocked?: unknown; copy?: unknown; cancel?: unknown; menuKeys?: unknown };
    owner.ready = flags.ready === true; owner.blocked = flags.blocked === true; owner.copy = flags.copy === true;
    owner.menuKeys = new Set(Array.isArray(flags.menuKeys) ? flags.menuKeys.filter((key): key is string => typeof key === "string" && key.length <= 64).slice(0,300) : []);
    if (!owner.ready || owner.blocked || flags.cancel === true) resetKeyboard(id);
    else event.sender.setIgnoreMenuShortcuts(owner.controller.armed);
  });
  ipcMain.handle("sancho:request", (event, method: unknown, params: unknown) => {
    if (event.sender === contextWindow?.webContents) {
      if (typeof method !== "string" || !method.startsWith("context/")) throw new Error(t("Unsupported context window request.", "暂存区不支持此请求。"));
    } else nativeWindowIdFor(event.sender);
    if (typeof method !== "string" || !runtimeMethods.has(method)) throw new Error(t("Unsupported runtime method.", "运行服务不支持此操作。"));
    return runtime.request(method, params);
  });
  ipcMain.handle("sancho:desktop-state", (event) => {
    const nativeWindowId = nativeWindowIdFor(event.sender);
    return { state: requireDesktopState(), nativeWindowId };
  });
  ipcMain.handle("sancho:desktop-command", (event, command: unknown, params: unknown) => {
    if (typeof command !== "string") throw new Error(t("Invalid desktop command.", "无效的桌面命令。"));
    const contextSender = event.sender === contextWindow?.webContents;
    if (!contextSender) nativeWindowIdFor(event.sender);
    if (command === "context_show") { openContextWindow(); return { ok: true }; }
    if (command === "context_hide" && contextSender) { contextWindow?.close(); return { ok: true }; }
    if (command === "context_paste" && contextSender) {
      return readClipboardForTray().then(content => {
        if (!content) throw new Error(t("The clipboard has no text or image to save.", "剪贴板中没有可保存的文字或图片。"));
        return runtime.request("context/save", content.kind === "image"
          ? { kind: "image", title: t("Clipboard Image.png", "剪贴板图片.png"), mimeType: "image/png", base64: content.png.toString("base64") }
          : { kind: "text", text: content.text });
      });
    }
    if (command === "context_attach" || command === "context_source") return contextDesktopCommand(command, params);
    if (command === "context_media") return contextMediaCommand(event.sender, params);
    if (command === "context_preferences") {
      const state = requireDesktopState(); state.contextTray ??= { open: false };
      const values = objectParams(params);
      if (typeof values.pinned === "boolean") { state.contextTray.pinned = values.pinned; contextWindow?.setAlwaysOnTop(values.pinned); scheduleLayoutSave(); }
      return { pinned: state.contextTray.pinned === true };
    }
    if (command === "context_ready" && !contextSender) {
      const id = nativeWindowIdFor(event.sender); contextReady.add(id);
      const pending = pendingContext.get(id) ?? []; pendingContext.delete(id); return pending;
    }
    if (command === "language_ready" && !contextSender) {
      const preparation = languagePreparation;
      if (preparation && preparation.id === objectParams(params).id) preparation.pending.get(nativeWindowIdFor(event.sender))?.();
      return { ok: true };
    }
    if (contextSender) throw new Error(t("Unsupported context window command.", "暂存区不支持此命令。"));
    return runDesktopCommand(nativeWindowIdFor(event.sender), command, params);
  });
  ipcMain.on("sancho:context-drag", (event, payload: unknown) => {
    if (event.sender !== contextWindow?.webContents) nativeWindowIdFor(event.sender);
    if (!payload || typeof payload !== "object") return;
    const value = payload as { dragId?: unknown; clipId?: unknown };
    contextDrag = { text: typeof value.clipId === "string" ? `sancho-clip://${value.clipId}` : typeof value.dragId === "string" ? `sancho-drag://${value.dragId}` : "", payload };
  });
  ipcMain.handle("sancho:context-drag-read", (event, text: unknown) => {
    if (event.sender !== contextWindow?.webContents) nativeWindowIdFor(event.sender);
    return typeof text === "string" && contextDrag?.text === text ? contextDrag.payload : null;
  });
  ipcMain.handle("sancho:context-file-drag", async (event, id: unknown) => {
    if (event.sender !== contextWindow?.webContents) throw new Error(t("Files can only be dragged from the Context Tray.", "只能从资料暂存区拖出文件。"));
    if (typeof id !== "string") throw new Error(t("Select an item to drag.", "请选择需要拖动的资料。"));
    const gesture = contextFileGesture, attempt = ++contextFileAttempt;
    const sameOperation = () => !event.sender.isDestroyed() && contextWindow?.webContents === event.sender && contextWindow.isVisible()
      && gesture === contextFileGesture && attempt === contextFileAttempt;
    const current = () => contextFileMouseDown && sameOperation();
    let enteringNative = false;
    if (!current()) return { started: false };
    try {
      const media = await readContextMedia({ id });
      if (!current()) return { started: false };
      contextFileDrags ??= new ContextFileDrags(app.getPath("temp"), { home: resolveSanchoHome() });
      let entry = await contextFileDrags.prepare(id, media.title, media.mime, media.bytes);
      if (!current()) return { started: false };
      let icon = media.image ? nativeImage.createFromBuffer(media.bytes) : nativeImage.createEmpty();
      if (icon.isEmpty()) icon = await app.getFileIcon(entry.file, { size: "normal" });
      else {
        const size = icon.getSize(), scale = Math.min(1, 96 / Math.max(size.width, size.height));
        icon = icon.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) });
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!current()) return { started: false };
      if (icon.isEmpty()) throw new Error(t("Could not create a drag preview. Use Export Original instead.", "无法创建拖放预览，请使用“导出原件”。"));
      // Renew immediately before handing the intermediate file to the OS.
      entry = await contextFileDrags.prepare(id, media.title, media.mime, media.bytes);
      if (!current()) return { started: false };
      contextFileMouseDown = false;
      enteringNative = true;
      event.sender.startDrag({ file: entry.file, icon });
      return { started: true };
    } catch (error) {
      if (!(enteringNative ? sameOperation() : current())) return { started: false };
      throw error;
    }
  });
  ipcMain.handle("sancho:context-file-drag-read", (event, paths: unknown) => {
    if (event.sender !== contextWindow?.webContents) nativeWindowIdFor(event.sender);
    return contextFileDrags?.resolveFiles(paths) ?? null;
  });
  ipcMain.handle("sancho:select-workspace", async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: t("Choose a workspace", "选择工作区"),
      properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
    };
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  ipcMain.handle("sancho:open-external", async (_event, value: unknown) => {
    if (typeof value !== "string") throw new Error(t("Invalid external URL.", "无效的外部链接。"));
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "auth.openai.com") {
      throw new Error(t("Only the OpenAI sign-in page can be opened externally.", "只能在外部打开 OpenAI 登录页面。"));
    }
    await shell.openExternal(url.toString());
    return true;
  });
  ipcMain.handle("sancho:open-web-link", async (event, value: unknown) => {
    const url = typeof value === "string" ? safeWebUrl(value) : undefined;
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!url || !owner) throw new Error(t("Unsupported web link.", "不支持的网页链接。"));
    const { response } = await dialog.showMessageBox(owner, { type: "question", message: t("Open this link in your browser?", "在浏览器中打开此链接？"),
      detail: t(`${url}\n\nThis link came from the conversation. Check the destination address before opening it.`, `${url}\n\n链接来自对话内容，请确认目标地址。`), buttons: [t("Cancel", "取消"), t("Open", "打开")], defaultId: 0, cancelId: 0, noLink: true });
    if (response === 1) await shell.openExternal(url);
  });
  ipcMain.handle("sancho:open-chatgpt-usage", async (event) => {
    nativeWindowIdFor(event.sender);
    await shell.openExternal(CHATGPT_USAGE_URL);
  });
  ipcMain.handle("sancho:copy-text", async (event, value: unknown) => {
    if (event.sender !== contextWindow?.webContents) nativeWindowIdFor(event.sender);
    if (typeof value !== "string" || value.length < 1 || value.length > 2_000_000) return false;
    // Ordinary GUI copies retain only the current in-memory clipboard item.
    // Durable buffering is an explicit action in the copy-mode/chooser UI.
    const revision=++copyRevision;const now=new Date().toISOString();temporaryCopy={id:crypto.randomUUID(),text:value,name:t("Latest Copy (Temporary)", "最近普通复制（临时）"),createdAt:now,updatedAt:now,temporary:true};
    return writeClipboardText(value, () => revision === copyRevision);
  });
}

function installShortcutCapture(window: BrowserWindow, id: string): void {
  const owner: KeyboardOwner = {
    controller: new ShortcutController(parseKeyboardSettings(requireDesktopState().keyboard)), ready: false, blocked: false, copy: false, menuKeys: new Set(),
  };
  keyboardOwners.set(id, owner);
  window.webContents.on("before-input-event", (event, input) => {
    if (!owner.ready || input.isComposing || input.key === "Dead" || input.key === "Process") {
      if (owner.controller.armed || owner.controller.repeating) resetKeyboard(id);
      window.webContents.setIgnoreMenuShortcuts(false); return;
    }
    if (owner.blocked) {
      if (owner.controller.armed || owner.controller.repeating) resetKeyboard(id);
      // A modal owns only its declared editing/navigation chords. All other
      // ordinary application shortcuts keep their normal dialog behavior.
      window.webContents.setIgnoreMenuShortcuts(owner.menuKeys.has("*")||owner.menuKeys.has(canonicalKey(input))); return;
    }
    if(owner.replay){const{code,...plain}=input;if(owner.replay.until>=Date.now()&&canonicalKey(plain)===owner.replay.key&&input.type===owner.replay.phase){if(input.type==="keyUp")delete owner.replay;else owner.replay.phase="keyUp";window.webContents.setIgnoreMenuShortcuts(false);return;}if(owner.replay.until<Date.now()||input.type==="keyDown")delete owner.replay;}
    const wasArmed = owner.controller.armed, result = owner.controller.handle(input);
    if(!wasArmed&&result.armed)owner.prefixInput={...input};
    if (result.consume) event.preventDefault();
    window.webContents.setIgnoreMenuShortcuts(owner.controller.armed || owner.copy&&ownsCopyShortcut(input,owner.controller.settings));
    if (!owner.controller.armed && owner.timer) { clearTimeout(owner.timer); delete owner.timer; }
    if (!wasArmed && owner.controller.armed && owner.controller.settings.prefixTimeout > 0) {
      owner.timer = setTimeout(() => resetKeyboard(id,false), owner.controller.settings.prefixTimeout);
    }
    if (result.consume || wasArmed !== result.armed) window.webContents.send("sancho:notification", { method: "desktop/shortcut", params: { ...result, nativeWindowId: id } });
  });
  window.on("blur", () => resetKeyboard(id));
  window.on("focus",()=>window.webContents.setIgnoreMenuShortcuts(false));
  window.on("hide", () => resetKeyboard(id));
  window.on("closed", () => { if (owner.timer) clearTimeout(owner.timer); keyboardOwners.delete(id); });
  const invalidateRenderer = () => {
    contextReady.delete(id);
    owner.ready = false;
    owner.copy = false;
    resetKeyboard(id);
  };
  window.webContents.on("did-start-loading", invalidateRenderer);
  window.webContents.on("render-process-gone", invalidateRenderer);
}
function resetKeyboard(id: string,cancelPending=true): void {
  const owner = keyboardOwners.get(id), window = browserWindows.get(id);
  if (!owner) return;
  if (owner.timer) { clearTimeout(owner.timer); delete owner.timer; }
  const result = owner.controller.reset(cancelPending);
  if(cancelPending){delete owner.prefixInput;delete owner.replay;}
  if (window && !window.isDestroyed()) {
    window.webContents.setIgnoreMenuShortcuts(false);
    try{window.webContents.send("sancho:notification", { method: "desktop/shortcut", params: { ...result, nativeWindowId: id } });}catch{/* A gone renderer cannot receive UI state; the native menu guard is already released. */}
  }
}

function runDesktopCommand(nativeWindowId: string, command: string, params: unknown): unknown {
  const values = objectParams(params);
  if(Object.hasOwn(values,"shortcutGeneration")){
    const owner=keyboardOwners.get(nativeWindowId),window=browserWindows.get(nativeWindowId);
    if(!owner||owner.controller.generation!==values.shortcutGeneration||!window?.isFocused()||owner.blocked)return{...desktopResult(nativeWindowId),keyboardCanceled:true};
  }
  const state = requireDesktopState();
  const nativeWindow = requiredNativeWindow(state, nativeWindowId);
  const workspaceWindow = requiredWorkspaceWindow(nativeWindow, optionalString(values.windowId));
  const paneId = optionalString(values.paneId) ?? workspaceWindow.activePaneId;

  switch (command) {
    case "send_prefix":{
      const owner=keyboardOwners.get(nativeWindowId),window=browserWindows.get(nativeWindowId);
      if(!owner||!window||window.isDestroyed())throw new Error(t("The target window has closed.", "目标窗口已关闭。"));
      const input=owner.prefixInput&&canonicalKey(owner.prefixInput)===owner.controller.settings.prefix?owner.prefixInput:shortcutInputForKey(owner.controller.settings.prefix);
      const {code,...plain}=input;owner.replay={key:canonicalKey(plain),until:Date.now()+500,phase:"keyDown"};
      const names:Record<string,string>={ArrowLeft:"Left",ArrowRight:"Right",ArrowUp:"Up",ArrowDown:"Down"," ":"Space",Escape:"Escape",Backspace:"Backspace",Delete:"Delete"};
      const modifiers:Array<"control"|"alt"|"meta"|"shift">=[];if(input.control)modifiers.push("control");if(input.alt)modifiers.push("alt");if(input.meta)modifiers.push("meta");if(input.shift)modifiers.push("shift");
      const keyCode=names[input.key]??input.key;window.webContents.setIgnoreMenuShortcuts(false);
      window.webContents.sendInputEvent({type:"keyDown",keyCode,modifiers});
      if(!input.control&&!input.alt&&!input.meta&&(input.key===" "||Array.from(input.key).length===1))window.webContents.sendInputEvent({type:"char",keyCode:input.key,modifiers});
      window.webContents.sendInputEvent({type:"keyUp",keyCode,modifiers});return{ok:true};
    }
    case "buffer_list": {
      const includeRemoved = values.includeRemoved === true;
      return copyBuffers.list(includeRemoved).then((buffers) => {
        if (!temporaryCopy || (temporaryCopy.removedAt && !includeRemoved)) return buffers;
        return [{ ...temporaryCopy, name: t("Latest Copy (Temporary)", "最近普通复制（临时）") }, ...buffers];
      });
    }
    case "buffer_save": {
      if (typeof values.text !== "string") throw new Error(t("The copy buffer only accepts text.", "复制内容须为文字。"));
      let text = values.text;const source = requirePane(workspaceWindow, paneId).sessionId,appendTemporary=values.append===true&&temporaryCopy&&!temporaryCopy.removedAt;
      if(appendTemporary)text=temporaryCopy!.text+text;
      if(Object.hasOwn(values,"expectedSessionId")&&values.expectedSessionId!==source)throw new Error(t("The source session changed. The text was not saved to the new session.", "复制来源会话已切换，未保存到新会话。"));
      const revision=++copyRevision,temporaryId=temporaryCopy?.id;
      const temporary=typeof values.id==="string"&&values.id===temporaryCopy?.id;
      return copyBuffers.save(text, { ...(optionalString(values.id)&&!temporary ? { id: String(values.id) } : {}), ...(optionalString(values.name) ? { name: String(values.name) } : {}), append: values.append === true&&!appendTemporary,
        ...(!values.id&&source ? { sourceSessionId: source } : {}) }).then(async buffer => { let copied=false;if(revision===copyRevision){if(temporaryCopy?.id===temporaryId)temporaryCopy=undefined;copied=await writeClipboardText(buffer.text, () => revision === copyRevision);} return { ...buffer, copied }; });
    }
    case "buffer_remove": {
      const id=values.id===undefined?undefined:requiredString(values.id,"id");
      if(temporaryCopy&&!temporaryCopy.removedAt&&(id===temporaryCopy.id||id===undefined)){temporaryCopy.removedAt=new Date().toISOString();return true;}
      return copyBuffers.remove(id);
    }
    case "buffer_restore": {const id=requiredString(values.id,"id");if(temporaryCopy?.id===id){delete temporaryCopy.removedAt;return;}return copyBuffers.restore(id);}
    case "network_settings":
      if (process.platform !== "darwin") throw new Error(t("Check your HTTP/HTTPS proxy in system settings.", "请在系统设置中检查 HTTP/HTTPS 代理。"));
      return shell.openExternal("x-apple.systempreferences:com.apple.Network-Settings.extension").then(() => desktopResult(nativeWindowId));
    case "activate_pane":
      requirePane(workspaceWindow, paneId);
      activatePane(workspaceWindow, paneId);activateWorkspaceWindow(nativeWindow,workspaceWindow.id);
      commitLayout();
      return desktopResult(nativeWindowId);
    case "new_session": {
      const cwd = values.cwd;
      if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error(t("Choose a workspace folder.", "请选择工作区文件夹。"));
      const source = requirePane(workspaceWindow, paneId);
      const sourceCwd = source.cwd;
      const window = browserWindows.get(nativeWindowId);
      const activeSource = () => {
        const native = requiredNativeWindow(requireDesktopState(), nativeWindowId);
        const tab = activeWorkspaceWindow(native);
        if (quitting || !window || window.isDestroyed() || browserWindows.get(nativeWindowId) !== window
          || tab.id !== workspaceWindow.id || tab.activePaneId !== paneId || findPane(tab.root, paneId) !== source
          || source.sessionId !== values.expectedSessionId || source.cwd !== values.expectedCwd) {
          throw new Error(t("The original pane or session changed. Open New session again.", "原分屏或会话已切换。请重新打开「新建会话」。"));
        }
        return native;
      };
      activeSource();
      return (async () => {
        let selected: string;
        try {
          selected = await realpath(cwd);
          if (!(await stat(selected)).isDirectory()) throw new Error("not a directory");
        } catch {
          throw new Error(t(`Workspace folder is unavailable: ${cwd}`, `工作区文件夹无法访问：${cwd}`));
        }
        const current = cwd === sourceCwd ? selected : await realpath(sourceCwd).catch(() => undefined);
        const native = activeSource();
        if (selected === current) switchPaneSession(source, null, selected);
        else {
          const tab = createWorkspaceWindow(selected, String(native.windows.length));
          native.windows.push(tab);
          activateWorkspaceWindow(native, tab.id);
        }
        commitLayout();
        return desktopResult(nativeWindowId);
      })();
    }
    case "set_session": {
      const pane = requirePane(workspaceWindow, paneId);
      switchPaneSession(pane, nullableString(values.sessionId), optionalString(values.cwd), values.initializing === true);
      commitLayout();
      return desktopResult(nativeWindowId);
    }
    case "open_session": {
      const sessionId = requiredString(values.sessionId, "sessionId");
      const target = nativeWindow.windows.find(tab => listPanes(tab.root).some(pane => pane.sessionId === sessionId));
      if (target) { activateWorkspaceWindow(nativeWindow,target.id); activatePane(target,listPanes(target.root).find(pane => pane.sessionId === sessionId)!.id); }
      else if (values.preserveView === true) {
        const next = createWorkspaceWindow(optionalString(values.cwd) ?? requirePane(workspaceWindow, paneId).cwd);
        if (next.root.type === "pane") next.root.sessionId = sessionId;
        nativeWindow.windows.push(next); activateWorkspaceWindow(nativeWindow,next.id);
      } else switchPaneSession(requirePane(workspaceWindow, paneId), sessionId, optionalString(values.cwd));
      commitLayout(); return desktopResult(nativeWindowId);
    }
    case "set_pane_view": {
      const pane = requirePane(workspaceWindow, paneId);
      if (typeof values.draft === "string") pane.draft = values.draft.slice(0, 100_000);
      if (typeof values.draftRevision === "string") pane.draftRevision = values.draftRevision;
      if (Array.isArray(values.contextClipIds)) pane.contextClipIds = values.contextClipIds.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id));
      if (Array.isArray(values.contextOriginalImageIds)) pane.contextOriginalImageIds = values.contextOriginalImageIds.filter((id): id is string => typeof id === "string" && Boolean(pane.contextClipIds?.includes(id)));
      if (pane.draft.length || pane.contextClipIds?.length) delete pane.placeholder;
      if (typeof values.scrollTop === "number" && Number.isFinite(values.scrollTop)) {
        pane.scrollTop = Math.max(0, values.scrollTop);
      }
      scheduleLayoutSave();
      return { ok: true };
    }
    case "clear_admitted_draft": {
      const sessionId = requiredString(values.sessionId, "sessionId");
      if (typeof values.draft !== "string" || !Array.isArray(values.contextClipIds) || !values.contextClipIds.every(id => typeof id === "string")
        || !Array.isArray(values.contextOriginalImageIds) || !values.contextOriginalImageIds.every(id => typeof id === "string")) throw new Error(t("Invalid draft snapshot.", "无效的输入草稿快照。"));
      const cleared = clearAdmittedDraft(state, paneId, sessionId, values as unknown as DraftSnapshot);
      if (cleared) commitLayout(); return { cleared, ...desktopResult(nativeWindowId) };
    }
    case "split_pane": {
      const pane = requirePane(workspaceWindow, paneId);
      const direction = requiredDirection(values.direction);
      const nextPane = createPane(pane.cwd);
      splitWorkbenchPane(workspaceWindow, pane, nextPane, direction, true);
      commitLayout();
      return { ...desktopResult(nativeWindowId), paneId: nextPane.id };
    }
    case "new_window": {
      const nextWindow = createWorkspaceWindow(requirePane(workspaceWindow, paneId).cwd, String(nativeWindow.windows.length));
      if(typeof values.name==="string"&&values.name.trim()){nextWindow.name=values.name.slice(0,80);nextWindow.customName=true;}
      if(values.after===true)nativeWindow.windows.splice(nativeWindow.windows.indexOf(workspaceWindow)+1,0,nextWindow);else nativeWindow.windows.push(nextWindow);
      activateWorkspaceWindow(nativeWindow,nextWindow.id);
      commitLayout();
      return { ...desktopResult(nativeWindowId), windowId: nextWindow.id, paneId: nextWindow.activePaneId };
    }
    case "close_window":
      closeWorkbenchTab(state, nativeWindow, workspaceWindow);
      commitLayout();
      return desktopResult(nativeWindowId);
    case "close_views":{
      if(!Array.isArray(values.targets))throw new Error(t("Invalid view list.", "无效的视图列表。"));
      const targets=values.targets.map(value=>{const target=objectParams(value),window=requiredWorkspaceWindow(nativeWindow,requiredString(target.windowId,"windowId")),id=Object.hasOwn(target,"paneId")?requiredString(target.paneId,"paneId"):undefined;if(id)requirePane(window,id);return{window,paneId:id};});
      const whole=new Set(targets.filter(t=>!t.paneId).map(t=>t.window.id)),closed=new Set<string>();
      for(const target of targets){if(target.paneId&&whole.has(target.window.id))continue;const key=target.paneId??target.window.id;if(closed.has(key))continue;closed.add(key);if(target.paneId)closeWorkbenchPane(state,target.window,target.paneId);else closeWorkbenchTab(state,nativeWindow,target.window);}
      commitLayout();return desktopResult(nativeWindowId);
    }
    case "restore_view":
      restoreWorkbenchView(state, nativeWindow);
      commitLayout();
      return desktopResult(nativeWindowId);
    case "switch_window": {
      const offset = numberValue(values.offset, 1);
      const currentIndex = Math.max(0, nativeWindow.windows.findIndex((item) => item.id === nativeWindow.activeWindowId));
      const nextIndex = modulo(currentIndex + offset, nativeWindow.windows.length);
      activateWorkspaceWindow(nativeWindow,nativeWindow.windows[nextIndex]!.id);
      commitLayout();
      return desktopResult(nativeWindowId);
    }
    case "select_window": {
      const index = Math.trunc(numberValue(values.index, -1));
      const selected = typeof values.targetWindowId==="string" ? nativeWindow.windows.find(tab=>tab.id===values.targetWindowId) : nativeWindow.windows[index];
      if (!selected) throw new Error(t(`Window ${index} does not exist.`, `窗口 ${index} 不存在。`));
      activateWorkspaceWindow(nativeWindow,selected.id);
      commitLayout();
      return desktopResult(nativeWindowId);
    }
    case "rename_window": {
      const name = requiredString(values.name, "name").slice(0, 80);
      workspaceWindow.name = name;
      workspaceWindow.customName = true;
      commitLayout();
      return desktopResult(nativeWindowId);
    }
    case "select_pane": {
      const index = values.index;
      const target = typeof index === "number" ? Math.trunc(index) : requiredString(values.direction, "direction");
      if (typeof target !== "number" && !["left", "right", "up", "down", "next", "previous", "last"].includes(target)) throw new Error(t("Invalid pane direction.", "无效的分屏方向。"));
      requirePane(workspaceWindow,paneId);
      selectPane(workspaceWindow, target as PaneDirection | "next" | "previous" | "last" | number,paneId);
      activateWorkspaceWindow(nativeWindow,workspaceWindow.id);
      commitLayout(); return desktopResult(nativeWindowId);
    }
    case "last_window": {
      const previous = nativeWindow.windows.find(tab => tab.id === nativeWindow.lastWindowId);
      if (previous) activateWorkspaceWindow(nativeWindow,previous.id);
      commitLayout(); return desktopResult(nativeWindowId);
    }
    case "select_layout": {
      if (values.layout === undefined) cycleLayout(workspaceWindow, numberValue(values.offset, 1));
      else applyLayout(workspaceWindow, requiredString(values.layout, "layout") as LayoutName);
      commitLayout(); return desktopResult(nativeWindowId);
    }
    case "equalize_panes":
      requirePane(workspaceWindow,paneId);spreadPane(workspaceWindow,paneId); commitLayout(); return desktopResult(nativeWindowId);
    case "swap_pane": {
      const panes = listPanes(workspaceWindow.root), current = panes.findIndex(p => p.id === paneId);
      const target = optionalString(values.targetPaneId) ?? panes[modulo(current + numberValue(values.offset, 1), panes.length)]!.id;
      const otherWindow=nativeWindow.windows.find(tab=>Boolean(findPane(tab.root,target)));
      if(otherWindow&&otherWindow!==workspaceWindow){
        const from=requirePane(workspaceWindow,paneId),to=requirePane(otherWindow,target),firstOrder=orderedPanes(workspaceWindow).map(p=>p.id),secondOrder=orderedPanes(otherWindow).map(p=>p.id);
        workspaceWindow.root=replacePane(workspaceWindow.root,from.id,to);otherWindow.root=replacePane(otherWindow.root,to.id,from);
        workspaceWindow.paneOrder=firstOrder.map(id=>id===from.id?to.id:id);otherWindow.paneOrder=secondOrder.map(id=>id===to.id?from.id:id);
        if(workspaceWindow.activePaneId===from.id)workspaceWindow.activePaneId=to.id;if(otherWindow.activePaneId===to.id)otherWindow.activePaneId=from.id;
        workspaceWindow.zoomedPaneId=null;otherWindow.zoomedPaneId=null;commitLayout();return desktopResult(nativeWindowId);
      }
      swapPanes(workspaceWindow, paneId, target); commitLayout(); return desktopResult(nativeWindowId);
    }
    case "rotate_panes":
      rotatePanes(workspaceWindow, values.reverse === true); commitLayout(); return desktopResult(nativeWindowId);
    case "mark_pane":
      if (values.clear === true || state.markedPaneId === paneId) delete state.markedPaneId;
      else { requirePane(workspaceWindow, paneId); state.markedPaneId = paneId; }
      commitLayout(); return desktopResult(nativeWindowId);
    case "move_window": {
      const index = typeof values.targetWindowId==="string"?nativeWindow.windows.findIndex(tab=>tab.id===values.targetWindowId):Math.trunc(numberValue(values.index, -1));
      if (index < 0 || index >= nativeWindow.windows.length) throw new Error(t("That tab number does not exist.", "标签编号不存在。"));
      nativeWindow.windows.splice(nativeWindow.windows.indexOf(workspaceWindow), 1); nativeWindow.windows.splice(index, 0, workspaceWindow);
      commitLayout(); return desktopResult(nativeWindowId);
    }
    case "swap_window":{
      const index=typeof values.targetWindowId==="string"?nativeWindow.windows.findIndex(tab=>tab.id===values.targetWindowId):Math.trunc(numberValue(values.index,-1)),source=nativeWindow.windows.indexOf(workspaceWindow);
      if(index<0||index>=nativeWindow.windows.length)throw new Error(t("The target tab does not exist.", "目标标签不存在。"));
      [nativeWindow.windows[source],nativeWindow.windows[index]]=[nativeWindow.windows[index]!,workspaceWindow];commitLayout();return desktopResult(nativeWindowId);
    }
    case "window_list": {
      const visibility = (window: BrowserWindow) => window.isVisible() ? t("Visible", "可见") : t("Hidden", "已收起");
      const windows = [...browserWindows].filter(([, window]) => !window.isDestroyed()).map(([id, window]) => ({
        id,
        label: t("Sancho Workbench", "Sancho 主工作台"),
        detail: window.isMinimized() ? t("Minimized", "已最小化") : visibility(window),
      }));
      if (contextWindow && !contextWindow.isDestroyed()) {
        windows.push({ id: "context", label: t("Context Tray", "资料暂存区"), detail: visibility(contextWindow) });
      }
      return windows;
    }
    case "window_action":{
      const id=requiredString(values.target,"target"),window=id==="context"?contextWindow:browserWindows.get(id);
      if(!window||window.isDestroyed())throw new Error(t("The application window has closed.", "应用窗口已关闭。"));
      if(values.action==="minimize")window.minimize();else if(values.action==="close")window.close();else{window.show();if(window.isMinimized())window.restore();window.focus();}return{ok:true};
    }
    case "reload_keyboard_settings":{
      const previous=state.keyboard;return layoutStore!.readKeyboardSettings().then(settings=>{
        if(requireDesktopState()!==state||state.keyboard!==previous)throw new Error(t("Keyboard settings changed while being loaded. The newer settings were kept. Try again.", "读取期间键盘设置已更新，保留了较新的配置，请重试。"));
        state.keyboard=settings;for(const[id,owner]of keyboardOwners){owner.controller.settings=settings;resetKeyboard(id);}commitLayout();return saveLayout(false).then(()=>desktopResult(nativeWindowId));
      });
    }
    case "keyboard_settings": {
      const settings = validateKeyboardSettings(values.settings);
      state.keyboard = settings;
      for (const [id, owner] of keyboardOwners) { owner.controller.settings = settings; resetKeyboard(id); }
      commitLayout(); return saveLayout(false).then(()=>desktopResult(nativeWindowId));
    }
    case "minimize":
      resetKeyboard(nativeWindowId); browserWindows.get(nativeWindowId)?.minimize(); return { ok: true };
    case "zoom_pane":
      requirePane(workspaceWindow, paneId);
      {const restore=workspaceWindow.zoomedPaneId===paneId;activatePane(workspaceWindow,paneId,true);activateWorkspaceWindow(nativeWindow,workspaceWindow.id);workspaceWindow.zoomedPaneId=restore?null:paneId;}
      commitLayout();
      return desktopResult(nativeWindowId);
    case "resize_pane": {
      const direction = requiredResizeDirection(values.direction);
      const splitDirection: SplitDirection = direction === "left" || direction === "right" ? "columns" : "rows";
      const split = closestSplit(workspaceWindow.root, paneId, splitDirection);
      if (!split) return desktopResult(nativeWindowId);
      const amount = Math.max(0.05, Math.min(20, Math.abs(numberValue(values.amount, 2)))) / 100;
      split.ratio = clampRatio(split.ratio + (direction === "right" || direction === "down" ? amount : -amount));
      commitLayout();
      return desktopResult(nativeWindowId);
    }
    case "set_split_ratio": {
      const splitId = requiredString(values.splitId, "splitId");
      const split = findSplit(workspaceWindow.root, splitId);
      if (!split) throw new Error(t("Split does not exist.", "分屏分隔条不存在。"));
      split.ratio = clampRatio(numberValue(values.ratio, split.ratio));
      commitLayout();
      return desktopResult(nativeWindowId);
    }
    case "kill_pane":
      closeWorkbenchPane(state, workspaceWindow, paneId);
      commitLayout();
      return desktopResult(nativeWindowId);
    case "break_pane":
      return breakPane(nativeWindow, workspaceWindow, paneId);
    case "join_pane":
      {
        const marked=state.markedPaneId!==paneId?state.markedPaneId:undefined;
        const previous=nativeWindow.windows[nativeWindow.windows.indexOf(workspaceWindow)>0?nativeWindow.windows.indexOf(workspaceWindow)-1:1];
        const destinationId=optionalString(values.targetPaneId)??marked??previous?.activePaneId;
        if(!destinationId)throw new Error(t("Choose a target pane or open another tab.", "请指定目标分屏，或先打开另一个标签。"));
        const destination=nativeWindow.windows.find(tab=>Boolean(findPane(tab.root,destinationId)));if(!destination)throw new Error(t("The target pane has closed.", "目标分屏已关闭。"));
        joinWorkbenchPane(nativeWindow,workspaceWindow,paneId,destination,destinationId,values.direction==="rows"?"rows":"columns");
        commitLayout();return desktopResult(nativeWindowId);
      }
    case "join_tab":return joinDetachedPane(nativeWindow,workspaceWindow);
    case "detach":
      if(process.platform==="darwin")browserWindows.get(nativeWindowId)?.close();else browserWindows.get(nativeWindowId)?.hide();
      return { ok: true };
    case "save_snapshot":
      return saveLayout(true).then(() => ({ ok: true }));
    case "snapshot_list":return layoutStore!.listSnapshots();
    case "restore_snapshot":{
      const name=requiredString(values.name,"name");
      return layoutStore!.readSnapshot(name).then(async saved=>{
        await saveLayout(true);
        desktopState=restoreWorkbenchSnapshot(requireDesktopState(),saved);commitLayout();
        await saveLayout(false);return desktopResult(nativeWindowId);
      });
    }
    default:
      throw new Error(t(`Unsupported desktop command: ${command}`, `不支持的桌面命令：${command}`));
  }
}

function breakPane(
  sourceNativeWindow: NativeWindowState,
  sourceWindow: WorkspaceWindowState,
  paneId: string,
): unknown {
  if (sourceWindow.root.type === "pane") return desktopResult(sourceNativeWindow.id);
  const removed = removePane(sourceWindow.root, paneId);
  if (!removed.pane) throw new Error(t("Pane does not exist.", "分屏不存在。"));
  sourceWindow.root = removed.root ?? createPane(removed.pane.cwd);
  sourceWindow.activePaneId = listPanes(sourceWindow.root)[0]?.id ?? sourceWindow.activePaneId;
  sourceWindow.zoomedPaneId = null;

  const detachedWorkspace: WorkspaceWindowState = {
    id: randomUUID(),
    name: sourceWindow.name,
    ...(sourceWindow.customName ? { customName: true } : {}),
    root: removed.pane,
    activePaneId: removed.pane.id,
    zoomedPaneId: null,
  };
  sourceNativeWindow.windows.push(detachedWorkspace);
  activateWorkspaceWindow(sourceNativeWindow,detachedWorkspace.id);
  commitLayout();
  return desktopResult(sourceNativeWindow.id);
}

function joinDetachedPane(sourceNativeWindow: NativeWindowState, sourceWindow: WorkspaceWindowState): unknown {
  if (sourceNativeWindow.windows.length < 2) return desktopResult(sourceNativeWindow.id);
  const index = sourceNativeWindow.windows.indexOf(sourceWindow);
  const targetWindow = sourceNativeWindow.windows[index > 0 ? index - 1 : 1]!;
  const joined:LayoutNode = {
    type: "split",
    id: randomUUID(),
    direction: "columns",
    ratio: 0.5,
    first: targetWindow.root,
    second: sourceWindow.root,
  };
  validateLayoutDepth(joined);targetWindow.root=joined;
  targetWindow.paneOrder = [...orderedPanes(targetWindow).map(p => p.id).filter(id => !findPane(sourceWindow.root, id)), ...orderedPanes(sourceWindow).map(p => p.id)];
  targetWindow.activePaneId = findPane(sourceWindow.root, sourceWindow.activePaneId)?.id ?? listPanes(sourceWindow.root)[0]!.id;
  targetWindow.zoomedPaneId = null;
  sourceNativeWindow.windows = sourceNativeWindow.windows.filter(window => window.id !== sourceWindow.id);
  activateWorkspaceWindow(sourceNativeWindow,targetWindow.id);
  commitLayout();
  return desktopResult(sourceNativeWindow.id);
}

function commitLayout(): void {
  const state = requireDesktopState();
  state.revision = (state.revision ?? 0) + 1;
  for (const native of state.nativeWindows) {
    if (!native.windows.some(tab => tab.id === native.lastWindowId)) delete native.lastWindowId;
    for (const tab of native.windows) {
      if (!findPane(tab.root, tab.activePaneId)) tab.activePaneId = orderedPanes(tab)[0]!.id;
      if (tab.lastPaneId && !findPane(tab.root, tab.lastPaneId)) delete tab.lastPaneId;
      if (tab.zoomedPaneId && !findPane(tab.root, tab.zoomedPaneId)) tab.zoomedPaneId = null;
      if (tab.paneOrder) tab.paneOrder = orderedPanes(tab).map(p => p.id);
    }
  }
  if (state.markedPaneId && !state.nativeWindows.some(n => n.windows.some(tab => Boolean(findPane(tab.root, state.markedPaneId!))))) delete state.markedPaneId;
  state.updatedAt = new Date().toISOString();
  broadcastDesktopState();
  scheduleLayoutSave();
}

function scheduleLayoutSave(): void {
  const state = requireDesktopState();
  state.updatedAt = new Date().toISOString();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    void saveLayout(false).catch(reportLayoutError);
  }, 180);
}

async function saveLayout(snapshot: boolean): Promise<void> {
  const store = layoutStore;
  const state = desktopState;
  if (!store || !state) return;
  await store.save(state, { snapshot });
}

function reportLayoutError(error: unknown): void {
  const details = formatError(error);
  const message = t(`Layout could not be saved: ${details}`, `无法保存布局：${details}`);
  process.stderr.write(`[layout] ${message}\n`);
  broadcastRuntimeNotification({ jsonrpc: "2.0", method: "desktop/error", params: { message } });
}

function splitWorkbenchPane(tab: WorkspaceWindowState, source: PaneState, next: PaneState, direction: SplitDirection, focusNew: boolean): void {
  const order = orderedPanes(tab).map(pane => pane.id);
  order.splice(order.indexOf(source.id) + 1, 0, next.id);
  tab.root = replacePane(tab.root, source.id, {
    type: "split", id: randomUUID(), direction, ratio: 0.5, first: source, second: next,
  });
  tab.paneOrder = order;
  if (focusNew) {
    tab.lastPaneId = source.id;
    tab.activePaneId = next.id;
  }
  if (focusNew || tab.zoomedPaneId === source.id) tab.zoomedPaneId = null;
}

async function attachTeamPane(params: unknown): Promise<void> {
  const values = objectParams(params);
  const requestId = optionalString(values.requestId);
  if (!requestId || !/^[0-9a-f-]{36}$/.test(requestId)) return;
  let attached = false;
  let failure: string | undefined;
  try {
    const parentSessionId = requiredString(values.parentSessionId, "parentSessionId");
    const childSessionId = requiredString(values.childSessionId, "childSessionId");
    const cwd = requiredString(values.cwd, "cwd");
    const direction = requiredDirection(values.direction);
    if (childSessionId === parentSessionId || !/^[0-9a-f-]{36}$/.test(childSessionId)) throw new Error("Invalid team pane identity.");
    const candidates = () => requireDesktopState().nativeWindows.flatMap(native => {
      const browser = browserWindows.get(native.id);
      if (!browser || browser.isDestroyed() || browser.webContents.isCrashed()) return [];
      return native.windows.flatMap(tab => listPanes(tab.root).map(pane => ({ browser, tab, pane })));
    });
    const initial = candidates();
    const matches = initial.filter(item => item.pane.sessionId === parentSessionId);
    const origin = matches.length === 1 ? matches[0] : undefined;
    if (quitting || !origin || initial.some(item => item.pane.sessionId === childSessionId)) {
      throw new Error("The parent session must have exactly one open pane.");
    }
    const originCwd = origin.pane.cwd;
    if (await realpath(originCwd) !== cwd) throw new Error("The parent pane has a different workspace.");
    const before = candidates();
    if (quitting || before.some(item => item.pane.sessionId === childSessionId)
        || before.filter(item => item.pane.sessionId === parentSessionId).length !== 1
        || !before.some(item => item.browser === origin.browser && item.tab === origin.tab
          && item.pane === origin.pane && item.pane.sessionId === parentSessionId && item.pane.cwd === originCwd)) {
      throw new Error("The parent pane changed while preparing the team pane.");
    }
    const next = createPane(cwd, childSessionId);
    splitWorkbenchPane(origin.tab, origin.pane, next, direction, false);
    commitLayout();
    await saveLayout(false);
    const saved = candidates();
    if (quitting || !saved.some(item => item.pane === next && item.pane.sessionId === childSessionId && item.pane.cwd === cwd && item.tab === origin.tab)
        || !saved.some(item => item.pane === origin.pane && item.pane.sessionId === parentSessionId && item.pane.cwd === originCwd && item.tab === origin.tab)) {
      throw new Error("The team pane or its parent closed before the assignment could start.");
    }
    attached = true;
  } catch (error) {
    failure = formatError(error);
  }
  await runtime.request(teamPaneResultMethod, { requestId, attached, ...(failure ? { message: failure } : {}) }).catch(() => undefined);
}

function broadcastRuntimeNotification(message: JsonRpcNotification): void {
  for (const window of browserWindows.values()) {
    if (!window.isDestroyed()) window.webContents.send("sancho:notification", message);
  }
  if (contextWindow && !contextWindow.isDestroyed() && ["context/changed", "runtime/disconnected"].includes(message.method)) contextWindow.webContents.send("sancho:notification", message);
}

function openContextWindow(): void {
  const state = requireDesktopState();
  state.contextTray ??= { open: true };
  state.contextTray.open = true;
  if (contextWindow && !contextWindow.isDestroyed()) { contextWindow.show(); contextWindow.focus(); scheduleLayoutSave(); return; }
  const saved = state.contextTray.bounds;
  const area = screen.getDisplayMatching(saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
    ? { x: saved.x!, y: saved.y!, width: saved.width, height: saved.height } : screen.getPrimaryDisplay().workArea).workArea;
  const width = Math.min(area.width, Math.max(300, saved?.width ?? 370)), height = Math.min(area.height, Math.max(350, saved?.height ?? 590));
  contextWindow = new BrowserWindow({ width, height, minWidth: 300, minHeight: 350,
    x: Math.max(area.x, Math.min(saved?.x ?? area.x + area.width - width - 24, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(saved?.y ?? area.y + 90, area.y + area.height - height)),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default", backgroundColor: "#f7f5f1", show: false, alwaysOnTop: state.contextTray.pinned === true,
    webPreferences: { preload: join(__dirname, "context-preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const window = contextWindow;
  const cancelFileGesture = () => { contextFileMouseDown = false; ++contextFileGesture; };
  window.webContents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseDown") { ++contextFileGesture; contextFileMouseDown = mouse.button === "left"; }
    else if (mouse.type === "mouseUp") cancelFileGesture();
  });
  window.webContents.on("before-input-event", (_event, input) => { if (input.type === "keyDown" && input.key === "Escape") cancelFileGesture(); });
  window.on("blur", cancelFileGesture); window.on("hide", cancelFileGesture); window.on("closed", cancelFileGesture);
  window.once("ready-to-show", () => window.show());
  const remember = () => { if (!window.isDestroyed() && !window.isMinimized()) { state.contextTray = { ...state.contextTray, open: window.isVisible(), bounds: window.getBounds() }; scheduleLayoutSave(); } };
  window.on("move", remember); window.on("resize", remember);
  window.on("show", remember); window.on("hide", remember);
  window.on("close", event => { if (!quitting) { event.preventDefault(); window.hide(); state.contextTray = { ...state.contextTray, open: false, bounds: window.getBounds() }; scheduleLayoutSave(); } });
  window.on("closed", () => { contextWindow = undefined; });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  void loadContextRenderer(window);
  scheduleLayoutSave();
}

async function contextDesktopCommand(command: string, params: unknown): Promise<unknown> {
  const values = objectParams(params), id = typeof values.id === "string" ? values.id : "";
  if (!id) throw new Error(t("Select an item.", "请选择资料。"));
  const state = requireDesktopState();
  const native = state.nativeWindows.find(item => item.id === state.activeNativeWindowId) ?? state.nativeWindows[0];
  if (!native) throw new Error(t("Open a chat window first.", "请先打开聊天窗口。"));
  const originalTab = activeWorkspaceWindow(native), originalPane = requirePane(originalTab, originalTab.activePaneId);
  const binding = { tabId: originalTab.id, paneId: originalPane.id, sessionId: originalPane.sessionId };
  const clip = await runtime.request("context/get", { id }) as { source?: { sessionId?: string; workspace?: string; messageId?: string }; text?: string };
  if (command === "context_attach") {
    const currentTab = activeWorkspaceWindow(native), currentPane = requirePane(currentTab, currentTab.activePaneId);
    if (currentTab.id !== binding.tabId || currentPane.id !== binding.paneId || currentPane.sessionId !== binding.sessionId) throw new Error(t("The target session changed. The item is still in the Context Tray. Add it to the intended session again.", "目标会话已切换，资料保留在暂存区；请重新放入目标会话。"));
  }
  createBrowserWindow(native);
  const window = browserWindows.get(native.id)!;
  if (command === "context_source") {
    if (!clip.source?.sessionId && values.sourceFallback && typeof values.sourceFallback === "object") clip.source = values.sourceFallback as NonNullable<typeof clip.source>;
    if (!clip.source?.sessionId || !clip.source.workspace) throw new Error(t("This item has no source session.", "这条资料没有会话来源。"));
    runDesktopCommand(native.id, "open_session", { sessionId: clip.source.sessionId, cwd: clip.source.workspace, preserveView: true });
  }
  const active = activeWorkspaceWindow(native);
  const pane = requirePane(active, active.activePaneId);
  if (command === "context_attach") { pane.contextClipIds = [...new Set([...pane.contextClipIds ?? [], id])]; commitLayout(); }
  const message: JsonRpcNotification = { jsonrpc: "2.0", method: command === "context_attach" ? "context/attach" : "context/source", params: { id, paneId: active.activePaneId, contextClipIds: pane.contextClipIds, source: clip.source, text: clip.text } };
  if (contextReady.has(native.id)) window.webContents.send("sancho:notification", message);
  else pendingContext.set(native.id, [...pendingContext.get(native.id) ?? [], message]);
  window.show(); window.focus();
  return { ok: true };
}

async function readContextMedia(values: Record<string, unknown>): Promise<{ bytes: Buffer; mime: string; title: string; image?: UserImage; text?: string }> {
  const clip = typeof values.id === "string" ? await runtime.request("context/get", { id: values.id }) as ContextClip : undefined;
  const image = clip?.image ?? values.image as UserImage | undefined;
  const title = clip?.title ?? image?.name ?? t("Context Item", "资料");
  if (image) {
    const data = await runtime.request("context/asset", { image }) as { url: string };
    return { bytes: Buffer.from(data.url.slice(data.url.indexOf(",") + 1), "base64"), mime: image.mimeType, title, image };
  }
  if (clip?.text !== undefined) return { bytes: Buffer.from(clip.text, "utf8"), mime: "text/plain", title, text: clip.text };
  throw new Error(t("Select a valid text or image item.", "请选择有效的图文资料。"));
}
async function contextMediaCommand(sender: Electron.WebContents, params: unknown): Promise<{ saved?: boolean; copied?: boolean }> {
  const values = objectParams(params), owner = BrowserWindow.fromWebContents(sender);
  if (!owner) throw new Error(t("The Context Tray has closed.", "资料窗口已关闭。"));
  if (values.action !== "copy" && values.action !== "export") throw new Error(t("Invalid Context Tray action.", "无效的资料操作。"));
  const revision = values.action === "copy" ? ++copyRevision : undefined;
  const { bytes, mime, title, image, text } = await readContextMedia(values);
  if (values.action === "copy") {
    if (revision !== copyRevision) return { copied: false };
    if (image) {
      const pixels = nativeImage.createFromBuffer(bytes);
      if (pixels.isEmpty()) throw new Error(t("The system could not copy this image. You can export the original.", "系统无法复制这张图片；可以导出原件。"));
      return { copied: await writeClipboardPng(pixels.toPNG(), () => revision === copyRevision) };
    }
    return { copied: await writeClipboardText(text!, () => revision === copyRevision) };
  }
  const { name, extension } = contextExportName(title, mime);
  const result = await dialog.showSaveDialog(owner, { title: t("Export Original", "导出保存的原件"), defaultPath: name, filters: [{ name: t("Original File", "原始资料"), extensions: mime === "image/jpeg" ? ["jpg", "jpeg"] : [extension] }] });
  if (result.canceled || !result.filePath) return { saved: false };
  const temporary = join(dirname(result.filePath), `.sancho-export-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await rename(temporary, result.filePath);
  } finally { await unlink(temporary).catch(() => undefined); }
  return { saved: true };
}

function broadcastDesktopState(): void {
  const state = requireDesktopState();
  for (const [nativeWindowId, window] of browserWindows) {
    if (!window.isDestroyed()) {
      window.webContents.send("sancho:desktop-state-changed", { state, nativeWindowId });
    }
  }
}

function desktopResult(nativeWindowId: string): { state: DesktopLayoutState; nativeWindowId: string } {
  return { state: requireDesktopState(), nativeWindowId };
}

function nativeWindowIdFor(webContents: Electron.WebContents): string {
  const browserWindow = BrowserWindow.fromWebContents(webContents);
  if (!browserWindow) throw new Error(t("Desktop window not found.", "找不到桌面窗口。"));
  for (const [id, candidate] of browserWindows) if (candidate === browserWindow) return id;
  throw new Error(t("Desktop window is not registered.", "桌面窗口尚未登记。"));
}

function requireDesktopState(): DesktopLayoutState {
  if (!desktopState) throw new Error(t("Desktop layout is not ready.", "桌面布局尚未就绪。"));
  return desktopState;
}

function requiredNativeWindow(state: DesktopLayoutState, id: string): NativeWindowState {
  const nativeWindow = findNativeWindow(state, id);
  if (!nativeWindow) throw new Error(t("Native window no longer exists.", "原生窗口已关闭。"));
  return nativeWindow;
}

function requiredWorkspaceWindow(nativeWindow: NativeWindowState, id?: string): WorkspaceWindowState {
  const workspaceWindow = id ? findWorkspaceWindow(nativeWindow, id) : activeWorkspaceWindow(nativeWindow);
  if (!workspaceWindow) throw new Error(t("Window does not exist.", "窗口不存在。"));
  return workspaceWindow;
}

function requirePane(workspaceWindow: WorkspaceWindowState, paneId: string): PaneState {
  const pane = findPane(workspaceWindow.root, paneId);
  if (!pane) throw new Error(t("Pane does not exist.", "分屏不存在。"));
  return pane;
}

function findSplit(
  node: WorkspaceWindowState["root"],
  splitId: string,
): Extract<WorkspaceWindowState["root"], { type: "split" }> | undefined {
  if (node.type === "pane") return undefined;
  if (node.id === splitId) return node;
  return findSplit(node.first, splitId) ?? findSplit(node.second, splitId);
}

function usableBounds(bounds: NativeWindowBounds | undefined): NativeWindowBounds | undefined {
  if (!bounds || bounds.x === undefined || bounds.y === undefined) return bounds;
  const proposed = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  const visible = screen.getAllDisplays().some((display) => rectanglesIntersect(proposed, display.workArea));
  return visible ? bounds : undefined;
}

function rectanglesIntersect(left: NativeWindowBounds & { x: number; y: number }, right: Electron.Rectangle): boolean {
  return !(
    left.x + left.width < right.x ||
    right.x + right.width < left.x ||
    left.y + left.height < right.y ||
    right.y + right.height < left.y
  );
}

function requiredDirection(value: unknown): SplitDirection {
  if (value === "columns" || value === "rows") return value;
  throw new Error(t("direction must be columns or rows.", "分屏方向需为左右或上下。"));
}

function requiredResizeDirection(value: unknown): "left" | "right" | "up" | "down" {
  if (value === "left" || value === "right" || value === "up" || value === "down") return value;
  throw new Error(t("Invalid resize direction.", "无效的尺寸调整方向。"));
}

function objectParams(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(t(`${name} is required.`, `缺少必填参数 ${name}。`));
  return value.trim();
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function modulo(value: number, length: number): number {
  return ((value % length) + length) % length;
}

function rpcError(response: JsonRpcFailure): Error {
  const error = new Error(response.error.message);
  error.name = "RuntimeError";
  return error;
}

function formatError(error: unknown): string {
  return safeDiagnostic(error);
}
