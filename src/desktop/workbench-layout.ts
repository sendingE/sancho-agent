import { t } from "./i18n.js";
import { randomUUID } from "node:crypto";
import { createPane, createWorkspaceWindow, activateWorkspaceWindow, findPane, listPanes, removePane, replacePane,
  type DesktopLayoutState, type NativeWindowState, type WorkspaceWindowState } from "./layout-state.js";
import type { PaneState } from "./layout-state.js";
import type { LayoutNode } from "./layout-state.js";

/** Drafts and attachments belong to a session within a pane, including when it is not selected. */
export function switchPaneSession(pane: PaneState, sessionId: string | null, cwd?: string, initializing = false): void {
  if (pane.sessionId !== sessionId && !initializing) {
    if(pane.sessionId)pane.lastSessionId=pane.sessionId;
    if (pane.sessionId) pane.sessionViews = { ...pane.sessionViews, [pane.sessionId]: { draft: pane.draft, ...(pane.draftRevision ? { draftRevision: pane.draftRevision } : {}), scrollTop: pane.scrollTop, contextClipIds: [...pane.contextClipIds ?? []], contextOriginalImageIds: [...pane.contextOriginalImageIds ?? []] } };
    const saved = sessionId && pane.sessionViews && Object.hasOwn(pane.sessionViews, sessionId) ? pane.sessionViews[sessionId] : undefined;
    pane.draft = saved?.draft ?? ""; pane.scrollTop = saved?.scrollTop ?? 0; pane.contextClipIds = [...saved?.contextClipIds ?? []];
    pane.contextOriginalImageIds = [...saved?.contextOriginalImageIds ?? []];
    if (saved?.draftRevision) pane.draftRevision = saved.draftRevision; else delete pane.draftRevision;
  }
  pane.sessionId = sessionId; if (cwd) pane.cwd = cwd;
  if (!initializing) delete pane.placeholder;
}

/** Fold historical native chat windows into tabs without replacing any pane data. */
export function consolidateChatWindows(original: DesktopLayoutState): DesktopLayoutState {
  const state = structuredClone(original);
  const primary = state.nativeWindows.find(window => window.id === state.activeNativeWindowId) ?? state.nativeWindows[0]!;
  primary.windows.push(...state.nativeWindows.filter(window => window.id !== primary.id).flatMap(window => window.windows));
  state.nativeWindows = [primary]; state.activeNativeWindowId = primary.id;
  return state;
}

export function closeWorkbenchPane(state: DesktopLayoutState, window: WorkspaceWindowState, paneId: string): void {
  const removed = removePane(window.root, paneId);
  if (!removed.pane) throw new Error(t("This pane has closed.", "这个分屏已经关闭。"));
  (state.closedViews ??= []).push({ id: randomUUID(), kind: "pane", windowId: window.id, closedAt: new Date().toISOString(),
    view: { id: randomUUID(), name: window.name, ...(window.customName ? { customName: true } : {}), root: structuredClone(removed.pane), activePaneId: removed.pane.id, zoomedPaneId: null } });
  window.root = removed.root ?? { ...createPane(removed.pane.cwd), placeholder: true };
  window.activePaneId = listPanes(window.root)[0]!.id; window.zoomedPaneId = null;
}

export function closeWorkbenchTab(state: DesktopLayoutState, native: NativeWindowState, window: WorkspaceWindowState): void {
  const index = native.windows.indexOf(window);
  (state.closedViews ??= []).push({ id: randomUUID(), kind: "tab", windowId: window.id, view: structuredClone(window), closedAt: new Date().toISOString() });
  native.windows.splice(index, 1);
  if (!native.windows.length) {
    const replacement = createWorkspaceWindow(listPanes(window.root)[0]!.cwd);
    if (replacement.root.type === "pane") replacement.root.placeholder = true;
    native.windows.push(replacement);
  }
  if (native.activeWindowId === window.id) native.activeWindowId = native.windows[Math.min(Math.max(index, 0), native.windows.length - 1)]!.id;
}

export function restoreWorkbenchView(state: DesktopLayoutState, native: NativeWindowState): WorkspaceWindowState | undefined {
  const closed = state.closedViews?.at(-1); if (!closed) return undefined;
  const restored = structuredClone(closed.view);
  const openPanes=new Map(native.windows.flatMap(window=>listPanes(window.root)).map(pane=>[pane.id,pane]));
  const renamed=new Map<string,string>();
  const missing=(node:LayoutNode):LayoutNode|null=>{
    if(node.type==="pane"){const open=openPanes.get(node.id);if(!open)return node;if(JSON.stringify(open)===JSON.stringify(node))return null;const id=randomUUID();renamed.set(node.id,id);return{...node,id};}
    const first=missing(node.first),second=missing(node.second);return first&&second?{...node,id:randomUUID(),first,second}:first??second;
  };
  const remaining=missing(restored.root);
  if(!remaining){state.closedViews!.pop();const alreadyOpen=native.windows.find(window=>Boolean(findPane(window.root,restored.activePaneId)))??native.windows[0]!;activateWorkspaceWindow(native,alreadyOpen.id);return alreadyOpen;}
  restored.root=remaining;
  restored.activePaneId=renamed.get(restored.activePaneId)??restored.activePaneId;
  if(restored.lastPaneId)restored.lastPaneId=renamed.get(restored.lastPaneId)??restored.lastPaneId;
  if(restored.zoomedPaneId)restored.zoomedPaneId=renamed.get(restored.zoomedPaneId)??restored.zoomedPaneId;
  if(restored.paneOrder)restored.paneOrder=restored.paneOrder.map(id=>renamed.get(id)??id);
  if(!findPane(remaining,restored.activePaneId))restored.activePaneId=listPanes(remaining)[0]!.id;
  if(native.windows.some(window=>window.id===restored.id))restored.id=randomUUID();
  const target = closed.kind === "pane" ? native.windows.find(window => window.id === closed.windowId) : undefined;
  if (target) {
    if (target.root.type === "pane" && target.root.placeholder) target.root = restored.root;
    else target.root = replacePane(target.root, target.activePaneId, { type: "split", id: randomUUID(), direction: "columns", ratio: 0.5,
      first: findPane(target.root, target.activePaneId)!, second: restored.root });
    state.closedViews!.pop();
    target.lastPaneId=target.activePaneId;target.activePaneId = restored.activePaneId; target.zoomedPaneId = null; activateWorkspaceWindow(native,target.id);
    return target;
  }
  state.closedViews!.pop();
  // Replace the untouched empty view created after closing the final tab.
  const placeholder = native.windows.findIndex(window => window.root.type === "pane" && window.root.placeholder);
  if (placeholder >= 0) native.windows.splice(placeholder, 1, restored); else native.windows.push(restored);
  activateWorkspaceWindow(native,restored.id);
  return restored;
}

/** Restore geometry, retaining current pane contents and every additional open view. */
export function restoreWorkbenchSnapshot(current: DesktopLayoutState, saved: DesktopLayoutState): DesktopLayoutState {
  const next=structuredClone(current),native=next.nativeWindows[0]!,snapshot=consolidateChatWindows(saved).nativeWindows[0]!;
  const live=new Map((next.closedViews??[]).flatMap(closed=>listPanes(closed.view.root)).map(p=>[p.id,p]));
  for(const pane of next.nativeWindows.flatMap(n=>n.windows).flatMap(w=>listPanes(w.root)))live.set(pane.id,pane);
  const used=new Set<string>();
  const restore=(node:LayoutNode):LayoutNode=>{
    if(node.type==="pane"){used.add(node.id);return structuredClone(live.get(node.id)??node);}
    return{...node,first:restore(node.first),second:restore(node.second)};
  };
  const restored=snapshot.windows.map(tab=>({...structuredClone(tab),root:restore(tab.root)}));
  const onlyUnused=(node:LayoutNode):LayoutNode|null=>{
    if(node.type==="pane")return used.has(node.id)?null:node;
    const first=onlyUnused(node.first),second=onlyUnused(node.second);return first&&second?{...node,id:randomUUID(),first,second}:first??second;
  };
  for(const tab of next.nativeWindows.flatMap(n=>n.windows)){
    const root=onlyUnused(tab.root);if(!root)continue;
    restored.push({...tab,id:restored.some(t=>t.id===tab.id)?randomUUID():tab.id,root,
      activePaneId:findPane(root,tab.activePaneId)?.id??listPanes(root)[0]!.id,zoomedPaneId:null});
  }
  native.windows=restored;activateWorkspaceWindow(native,restored.some(t=>t.id===snapshot.activeWindowId)?snapshot.activeWindowId:restored[0]!.id);
  next.nativeWindows=[native];next.activeNativeWindowId=native.id;return next;
}

/** Move one complete pane, leaving its siblings in place. Validate before mutating either tree. */
export function joinWorkbenchPane(native: NativeWindowState, source: WorkspaceWindowState, paneId: string, target: WorkspaceWindowState, targetPaneId: string, direction: "columns" | "rows" = "columns"): void {
  const pane=findPane(source.root,paneId),destination=findPane(target.root,targetPaneId);
  if(!pane||!destination||!native.windows.includes(source)||!native.windows.includes(target))throw new Error(t("A pane selected for merging has closed.", "要合并的分屏已关闭。"));
  if(pane.id===destination.id)throw new Error(t("Choose a different target pane.", "请选择另一个目标分屏。"));
  const sourceOrder=source.paneOrder??listPanes(source.root).map(p=>p.id),targetOrder=target.paneOrder??listPanes(target.root).map(p=>p.id);
  const removed=removePane(source.root,pane.id);
  const joined=replacePane(source===target?removed.root!:target.root,destination.id,{type:"split",id:randomUUID(),direction,ratio:.5,first:destination,second:pane});
  if(removed.root){source.root=removed.root;source.activePaneId=findPane(removed.root,source.activePaneId)?.id??listPanes(removed.root)[0]!.id;source.zoomedPaneId=null;source.paneOrder=sourceOrder.filter(id=>id!==pane.id);}
  else native.windows=native.windows.filter(window=>window!==source);
  target.root=joined;
  target.paneOrder=targetOrder.filter(id=>id!==pane.id);target.paneOrder.splice(target.paneOrder.indexOf(destination.id)+1,0,pane.id);
  target.lastPaneId=target.activePaneId;target.activePaneId=pane.id;target.zoomedPaneId=null;
  activateWorkspaceWindow(native,target.id);
}
