import { t } from "./i18n.js";
import { parseKeyboardSettings, type KeyboardSettings } from "./shortcuts.js";

export type SplitDirection = "columns" | "rows";

export interface PaneState {
  type: "pane";
  id: string;
  sessionId: string | null;
  lastSessionId?: string;
  cwd: string;
  draft: string;
  draftRevision?: string;
  scrollTop: number;
  contextClipIds?: string[];
  contextOriginalImageIds?: string[];
  /** An automatically-created replacement after closing the last view. */
  placeholder?: boolean;
  sessionViews?: Record<string, StoredPaneView>;
}

export interface StoredPaneView { draft: string; draftRevision?: string; scrollTop: number; contextClipIds?: string[]; contextOriginalImageIds?: string[] }

export interface SplitState {
  type: "split";
  id: string;
  direction: SplitDirection;
  ratio: number;
  first: LayoutNode;
  second: LayoutNode;
}

export type LayoutNode = PaneState | SplitState;

export interface WorkspaceWindowState {
  id: string;
  name: string;
  customName?: boolean;
  root: LayoutNode;
  activePaneId: string;
  zoomedPaneId: string | null;
  lastPaneId?: string;
  layoutName?: string;
  paneOrder?: string[];
}

export interface NativeWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface NativeWindowState {
  id: string;
  windows: WorkspaceWindowState[];
  activeWindowId: string;
  bounds?: NativeWindowBounds;
  lastWindowId?: string;
}

export interface DesktopLayoutState {
  version: 1;
  nativeWindows: NativeWindowState[];
  activeNativeWindowId: string;
  updatedAt: string;
  revision?: number;
  keyboard?: KeyboardSettings;
  markedPaneId?: string;
  contextTray?: { open: boolean; bounds?: NativeWindowBounds; pinned?: boolean };
  closedViews?: ClosedView[];
}

export interface ClosedView { id: string; kind: "pane" | "tab"; windowId: string; view: WorkspaceWindowState; closedAt: string }

export function createPane(cwd: string, sessionId: string | null = null): PaneState {
  return {
    type: "pane",
    id: crypto.randomUUID(),
    sessionId,
    cwd,
    draft: "",
    scrollTop: 0,
  };
}

export function createWorkspaceWindow(cwd: string, name?: string): WorkspaceWindowState {
  const pane = createPane(cwd);
  return {
    id: crypto.randomUUID(),
    name: name ?? "main",
    root: pane,
    activePaneId: pane.id,
    zoomedPaneId: null,
  };
}

export function createNativeWindow(cwd: string): NativeWindowState {
  const workspaceWindow = createWorkspaceWindow(cwd);
  return {
    id: crypto.randomUUID(),
    windows: [workspaceWindow],
    activeWindowId: workspaceWindow.id,
  };
}

export function createInitialDesktopState(cwd: string): DesktopLayoutState {
  const nativeWindow = createNativeWindow(cwd);
  return {
    version: 1,
    nativeWindows: [nativeWindow],
    activeNativeWindowId: nativeWindow.id,
    updatedAt: new Date().toISOString(),
  };
}

export function activeWorkspaceWindow(nativeWindow: NativeWindowState): WorkspaceWindowState {
  const workspaceWindow =
    nativeWindow.windows.find((candidate) => candidate.id === nativeWindow.activeWindowId) ??
    nativeWindow.windows[0];
  if (!workspaceWindow) throw new Error(`Native window ${nativeWindow.id} has no workspace windows.`);
  return workspaceWindow;
}
export function activateWorkspaceWindow(nativeWindow: NativeWindowState, id: string): void {
  if(!nativeWindow.windows.some(window=>window.id===id))throw new Error(t("The tab has closed.", "标签已关闭。"));
  if(nativeWindow.activeWindowId!==id){
    if(nativeWindow.windows.some(window=>window.id===nativeWindow.activeWindowId))nativeWindow.lastWindowId=nativeWindow.activeWindowId;
    nativeWindow.activeWindowId=id;
  }
}

export function findNativeWindow(state: DesktopLayoutState, id: string): NativeWindowState | undefined {
  return state.nativeWindows.find((candidate) => candidate.id === id);
}

export function findWorkspaceWindow(
  nativeWindow: NativeWindowState,
  id: string,
): WorkspaceWindowState | undefined {
  return nativeWindow.windows.find((candidate) => candidate.id === id);
}

export function findPane(node: LayoutNode, paneId: string): PaneState | undefined {
  if (node.type === "pane") return node.id === paneId ? node : undefined;
  return findPane(node.first, paneId) ?? findPane(node.second, paneId);
}

export function listPanes(node: LayoutNode): PaneState[] {
  return node.type === "pane" ? [node] : [...listPanes(node.first), ...listPanes(node.second)];
}

/** Bound recursive work before changing live state; a balanced layout supports far more panes. */
export const maximumLayoutDepth=512;
export function validateLayoutDepth(root:LayoutNode):void{
  const pending:Array<[LayoutNode,number]>=[[root,0]];while(pending.length){const[node,depth]=pending.pop()!;if(depth>maximumLayoutDepth)throw new Error(t("The pane layout is too deeply nested. Choose a tiled layout before splitting another pane. Your existing content was kept.", "分屏层级过深，请先选择平铺布局后继续分屏；现有内容已保留。"));if(node.type==="split")pending.push([node.first,depth+1],[node.second,depth+1]);}
}
export function replacePane(node: LayoutNode, paneId: string, replacement: LayoutNode): LayoutNode {
  const replace=(node:LayoutNode):LayoutNode=>node.type==="pane"?(node.id===paneId?replacement:node):{...node,first:replace(node.first),second:replace(node.second)};
  const result=replace(node);validateLayoutDepth(result);return result;
}

export function removePane(node: LayoutNode, paneId: string): { root: LayoutNode | null; pane?: PaneState } {
  if (node.type === "pane") return node.id === paneId ? { root: null, pane: node } : { root: node };
  const fromFirst = removePane(node.first, paneId);
  if (fromFirst.pane) {
    return { root: fromFirst.root ? { ...node, first: fromFirst.root } : node.second, pane: fromFirst.pane };
  }
  const fromSecond = removePane(node.second, paneId);
  if (fromSecond.pane) {
    return { root: fromSecond.root ? { ...node, second: fromSecond.root } : node.first, pane: fromSecond.pane };
  }
  return { root: node };
}

export function closestSplit(
  node: LayoutNode,
  paneId: string,
  direction: SplitDirection,
): SplitState | undefined {
  if (node.type === "pane") return undefined;
  const branch = findPane(node.first, paneId) ? node.first : findPane(node.second, paneId) ? node.second : undefined;
  if (!branch) return undefined;
  return closestSplit(branch, paneId, direction) ?? (node.direction === direction ? node : undefined);
}

export function parseDesktopLayoutState(value: unknown): DesktopLayoutState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const state = value as Partial<DesktopLayoutState>;
  if (state.version !== 1 || !Array.isArray(state.nativeWindows) || typeof state.activeNativeWindowId !== "string") {
    return undefined;
  }
  const nativeWindows = state.nativeWindows.map(parseNativeWindow).filter((item): item is NativeWindowState => Boolean(item));
  if (nativeWindows.length === 0 || nativeWindows.length !== state.nativeWindows.length) return undefined;
  const ids = new Set<string>();
  const unique = (id: string): boolean => {
    if (!id || ids.has(id)) return false;
    ids.add(id);
    return true;
  };
  const uniqueTree = (node: LayoutNode): boolean => unique(node.id) && (node.type === "pane" || (uniqueTree(node.first) && uniqueTree(node.second)));
  if (!nativeWindows.every((native) => unique(native.id) && native.windows.every((window) => unique(window.id) && uniqueTree(window.root)))) return undefined;
  const activeNativeWindowId = nativeWindows.some((item) => item.id === state.activeNativeWindowId)
    ? state.activeNativeWindowId
    : nativeWindows[0]?.id;
  if (!activeNativeWindowId) return undefined;
  const closedViews: ClosedView[] = [];
  if (state.closedViews !== undefined) {
    if (!Array.isArray(state.closedViews)) return undefined;
    for (const value of state.closedViews) {
      const view = parseWorkspaceWindow(value?.view);
      if (!view || typeof value.id !== "string" || !["pane", "tab"].includes(value.kind) || typeof value.windowId !== "string" || typeof value.closedAt !== "string") return undefined;
      const seen = new Set<string>([view.id]);
      const valid = (node: LayoutNode): boolean => {
        if (seen.has(node.id)) return false; seen.add(node.id);
        return node.type === "pane" || (valid(node.first) && valid(node.second));
      };
      if (!valid(view.root)) return undefined;
      closedViews.push({ id: value.id, kind: value.kind, windowId: value.windowId, view, closedAt: value.closedAt });
    }
  }
  return {
    version: 1,
    nativeWindows,
    activeNativeWindowId,
    ...(typeof state.revision === "number" && Number.isSafeInteger(state.revision) && state.revision >= 0 ? { revision: state.revision } : {}),
    ...(state.keyboard ? { keyboard: parseKeyboardSettings(state.keyboard) } : {}),
    ...(typeof state.markedPaneId === "string" && nativeWindows.some(n => n.windows.some(w => Boolean(findPane(w.root, state.markedPaneId!)) )) ? { markedPaneId: state.markedPaneId } : {}),
    ...(closedViews.length ? { closedViews } : {}),
    ...(state.contextTray && typeof state.contextTray === "object" ? { contextTray: {
      open: state.contextTray.open === true,
      ...(typeof state.contextTray.pinned === "boolean" ? { pinned: state.contextTray.pinned } : {}),
      ...(state.contextTray.bounds && Number.isFinite(state.contextTray.bounds.width) && Number.isFinite(state.contextTray.bounds.height)
        ? { bounds: { width: state.contextTray.bounds.width, height: state.contextTray.bounds.height,
          ...(Number.isFinite(state.contextTray.bounds.x) ? { x: state.contextTray.bounds.x! } : {}),
          ...(Number.isFinite(state.contextTray.bounds.y) ? { y: state.contextTray.bounds.y! } : {}) } } : {}),
    } } : {}),
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : new Date().toISOString(),
  };
}

function parseNativeWindow(value: unknown): NativeWindowState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Partial<NativeWindowState>;
  if (typeof item.id !== "string" || !Array.isArray(item.windows) || typeof item.activeWindowId !== "string") {
    return undefined;
  }
  const windows = item.windows.map(parseWorkspaceWindow).filter((window): window is WorkspaceWindowState => Boolean(window));
  if (windows.length === 0 || windows.length !== item.windows.length) return undefined;
  const activeWindowId = windows.some((window) => window.id === item.activeWindowId)
    ? item.activeWindowId
    : windows[0]?.id;
  if (!activeWindowId) return undefined;
  const bounds = parseBounds(item.bounds);
  return { id: item.id, windows, activeWindowId, ...(bounds ? { bounds } : {}), ...(typeof item.lastWindowId === "string" && windows.some(w => w.id === item.lastWindowId) ? { lastWindowId: item.lastWindowId } : {}) };
}

function parseWorkspaceWindow(value: unknown): WorkspaceWindowState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Partial<WorkspaceWindowState>;
  const root = parseLayoutNode(item.root);
  if (!root || typeof item.id !== "string" || typeof item.name !== "string" || typeof item.activePaneId !== "string") {
    return undefined;
  }
  const panes = listPanes(root);
  const activePaneId = panes.some((pane) => pane.id === item.activePaneId) ? item.activePaneId : panes[0]?.id;
  if (!activePaneId) return undefined;
  const zoomedPaneId =
    typeof item.zoomedPaneId === "string" && panes.some((pane) => pane.id === item.zoomedPaneId)
      ? item.zoomedPaneId
      : null;
  return { id: item.id, name: item.name, ...(item.customName === true ? { customName: true } : {}), root, activePaneId, zoomedPaneId,
    ...(typeof item.lastPaneId === "string" && panes.some(p => p.id === item.lastPaneId) ? { lastPaneId: item.lastPaneId } : {}),
    ...(typeof item.layoutName === "string" ? { layoutName: item.layoutName } : {}),
    ...(Array.isArray(item.paneOrder) ? { paneOrder: [...new Set([...item.paneOrder.filter(id => typeof id === "string" && panes.some(p => p.id === id)), ...panes.map(p => p.id)])] } : {}) };
}

function parseLayoutNode(value: unknown, depth = 0): LayoutNode | undefined {
  if (depth > maximumLayoutDepth) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Partial<LayoutNode>;
  if (item.type === "pane") {
    if (typeof item.id !== "string" || typeof item.cwd !== "string") return undefined;
    const entries: Array<[string, StoredPaneView]> = [];
    if (item.sessionViews !== undefined) {
      if (!item.sessionViews || typeof item.sessionViews !== "object" || Array.isArray(item.sessionViews)) return undefined;
      for (const [id, view] of Object.entries(item.sessionViews)) {
        if (!/^[A-Za-z0-9_-]+$/.test(id) || !view || typeof view.draft !== "string" || !Number.isFinite(view.scrollTop)) return undefined;
        entries.push([id, { draft: view.draft, ...(typeof view.draftRevision === "string" ? { draftRevision: view.draftRevision } : {}), scrollTop: Math.max(0, view.scrollTop), ...(Array.isArray(view.contextClipIds) ? { contextClipIds: view.contextClipIds.filter(clip => typeof clip === "string" && /^[A-Za-z0-9_-]+$/.test(clip)) } : {}),
          ...(Array.isArray(view.contextOriginalImageIds) ? { contextOriginalImageIds: view.contextOriginalImageIds.filter(clip => typeof clip === "string" && /^[A-Za-z0-9_-]+$/.test(clip)) } : {}) }]);
      }
    }
    return {
      type: "pane",
      id: item.id,
      sessionId: typeof item.sessionId === "string" ? item.sessionId : null,
      ...(typeof item.lastSessionId==="string"?{lastSessionId:item.lastSessionId}:{}),
      cwd: item.cwd,
      draft: typeof item.draft === "string" ? item.draft : "",
      ...(typeof item.draftRevision === "string" ? { draftRevision: item.draftRevision } : {}),
      ...(item.placeholder === true ? { placeholder: true } : {}),
      ...(entries.length ? { sessionViews: Object.fromEntries(entries) } : {}),
      ...(Array.isArray(item.contextClipIds) ? { contextClipIds: item.contextClipIds.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id)) } : {}),
      ...(Array.isArray(item.contextOriginalImageIds) ? { contextOriginalImageIds: item.contextOriginalImageIds.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id)) } : {}),
      scrollTop: finiteNumber(item.scrollTop, 0),
    };
  }
  if (item.type !== "split") return undefined;
  const first = parseLayoutNode(item.first, depth + 1);
  const second = parseLayoutNode(item.second, depth + 1);
  if (
    !first ||
    !second ||
    typeof item.id !== "string" ||
    (item.direction !== "columns" && item.direction !== "rows")
  ) {
    return undefined;
  }
  return {
    type: "split",
    id: item.id,
    direction: item.direction,
    ratio: clampRatio(finiteNumber(item.ratio, 0.5)),
    first,
    second,
  };
}

function parseBounds(value: unknown): NativeWindowBounds | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const bounds = value as Partial<NativeWindowBounds>;
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return undefined;
  const width = Math.max(820, Number(bounds.width));
  const height = Math.max(600, Number(bounds.height));
  return {
    width,
    height,
    ...(Number.isFinite(bounds.x) ? { x: Number(bounds.x) } : {}),
    ...(Number.isFinite(bounds.y) ? { y: Number(bounds.y) } : {}),
  };
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function clampRatio(value: number): number {
  return Math.min(0.82, Math.max(0.18, value));
}
