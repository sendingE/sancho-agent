import { t } from "./i18n.js";
import { findPane, listPanes, type LayoutNode, type PaneState, type SplitDirection, type WorkspaceWindowState } from "./layout-state.js";

export type PaneDirection = "left" | "right" | "up" | "down";
export const layoutNames = ["even-horizontal", "even-vertical", "main-horizontal", "main-vertical", "tiled", "main-horizontal-mirrored", "main-vertical-mirrored"] as const;
export type LayoutName = typeof layoutNames[number];
export interface PaneRect { pane: PaneState; x: number; y: number; width: number; height: number }
/** Pane numbers are independent of mirrored layouts and geometric swap positions. */
export function orderedPanes(window: WorkspaceWindowState): PaneState[] {
  const all = listPanes(window.root), byId = new Map(all.map(pane => [pane.id, pane]));
  const ids = [...new Set([...(window.paneOrder ?? []), ...all.map(pane => pane.id)])];
  return ids.flatMap(id => { const pane = byId.get(id); return pane ? [pane] : []; });
}
export function paneRects(node: LayoutNode, x = 0, y = 0, width = 1, height = 1): PaneRect[] {
  if (node.type === "pane") return [{ pane: node, x, y, width, height }];
  return node.direction === "columns"
    ? [...paneRects(node.first, x, y, width * node.ratio, height), ...paneRects(node.second, x + width * node.ratio, y, width * (1 - node.ratio), height)]
    : [...paneRects(node.first, x, y, width, height * node.ratio), ...paneRects(node.second, x, y + height * node.ratio, width, height * (1 - node.ratio))];
}
/** Use shared edges and positive orthogonal overlap; center-distance alone jumps diagonally. */
export function adjacentPane(window: WorkspaceWindowState, direction: PaneDirection, wrap = true, originId=window.activePaneId): PaneState | undefined {
  const rects = paneRects(window.root), current = rects.find(rect => rect.pane.id === originId);
  if (!current) return undefined;
  const horizontal = direction === "left" || direction === "right", forward = direction === "right" || direction === "down";
  const start = (r: PaneRect) => horizontal ? r.x : r.y;
  const size = (r: PaneRect) => horizontal ? r.width : r.height;
  const cross = (r: PaneRect) => horizontal ? r.y : r.x;
  const crossSize = (r: PaneRect) => horizontal ? r.height : r.width;
  const edge = start(current) + (forward ? size(current) : 0);
  const boundary = forward ? 1 : 0, epsilon = 1e-8;
  const candidates = rects.filter(rect => {
    if (rect === current) return false;
    const overlap = Math.min(cross(current) + crossSize(current), cross(rect) + crossSize(rect)) - Math.max(cross(current), cross(rect));
    if (overlap <= epsilon) return false;
    const targetEdge = start(rect) + (forward ? 0 : size(rect));
    return Math.abs(targetEdge - edge) < epsilon || (wrap && Math.abs(edge - boundary) < epsilon && Math.abs(targetEdge - (1 - boundary)) < epsilon);
  });
  const center = cross(current) + crossSize(current) / 2;
  candidates.sort((a, b) => {
    const contains = (r: PaneRect) => center >= cross(r) - epsilon && center < cross(r) + crossSize(r) - epsilon;
    return Number(contains(b)) - Number(contains(a)) || Math.abs(cross(a) + crossSize(a) / 2 - center) - Math.abs(cross(b) + crossSize(b) / 2 - center);
  });
  return candidates[0]?.pane;
}
export function activatePane(window: WorkspaceWindowState, paneId: string, keepZoom = false): void {
  if (!findPane(window.root, paneId)) throw new Error(t("This pane has closed.", "这个分屏已经关闭。"));
  if (paneId !== window.activePaneId) window.lastPaneId = window.activePaneId;
  window.activePaneId = paneId;
  if (!keepZoom) window.zoomedPaneId = null;
}
export function selectPane(window: WorkspaceWindowState, target: PaneDirection | "next" | "previous" | "last" | number, originId=window.activePaneId): void {
  const panes = orderedPanes(window), index = Math.max(0, panes.findIndex(pane => pane.id === originId));
  const next = typeof target === "number" ? panes[target] : target === "last" ? panes.find(pane => pane.id === window.lastPaneId)
    : target === "next" || target === "previous" ? panes[(index + (target === "next" ? 1 : -1) + panes.length) % panes.length]
    : adjacentPane(window, target,true,originId);
  if (next) activatePane(window, next.id);
}
function split(direction: SplitDirection, first: LayoutNode, second: LayoutNode, ratio = 0.5): LayoutNode {
  return { type: "split", id: crypto.randomUUID(), direction, first, second, ratio };
}
function stripe(panes: PaneState[], direction: SplitDirection): LayoutNode {
  if (!panes.length) throw new Error(t("The layout has no panes.", "布局没有分屏。"));
  if (panes.length === 1) return panes[0]!;
  const middle = Math.floor(panes.length / 2);
  return split(direction, stripe(panes.slice(0, middle), direction), stripe(panes.slice(middle), direction), middle / panes.length);
}
export function applyLayout(window: WorkspaceWindowState, layout: LayoutName): void {
  if (!layoutNames.includes(layout)) throw new Error(t("Unknown layout.", "未知布局。"));
  const panes = orderedPanes(window); window.paneOrder = panes.map(pane => pane.id);
  if (panes.length < 2) { window.layoutName = layout; return; }
  if (layout === "even-horizontal" || layout === "even-vertical") window.root = stripe(panes, layout === "even-horizontal" ? "columns" : "rows");
  else if (layout === "tiled") {
    const columns = Math.ceil(Math.sqrt(panes.length)), groups: LayoutNode[] = [];
    for (let i = 0; i < panes.length; i += columns) groups.push(stripe(panes.slice(i, i + columns), "columns"));
    const combine = (items: LayoutNode[]): LayoutNode => {
      if(items.length===1)return items[0]!;
      const mid=Math.floor(items.length/2);return split("rows",combine(items.slice(0,mid)),combine(items.slice(mid)),mid/items.length);
    };
    window.root = combine(groups);
  } else {
    const horizontal = layout.startsWith("main-horizontal"), mirrored = layout.endsWith("mirrored");
    const main = panes[0]!, others = stripe(panes.slice(1), horizontal ? "columns" : "rows");
    window.root = split(horizontal ? "rows" : "columns", mirrored ? others : main, mirrored ? main : others);
  }
  window.layoutName = layout; window.zoomedPaneId = null;
}
export function cycleLayout(window: WorkspaceWindowState, offset = 1): void {
  const index = window.layoutName ? layoutNames.indexOf(window.layoutName as LayoutName) : -1;
  applyLayout(window, layoutNames[(index + offset + layoutNames.length) % layoutNames.length]!);
}
export function equalizeLayout(node: LayoutNode): void {
  if (node.type === "pane") return;
  const weight = (child: LayoutNode, direction: SplitDirection): number => child.type === "pane" ? 1
    : child.direction === direction ? weight(child.first, direction) + weight(child.second, direction) : Math.max(weight(child.first, direction), weight(child.second, direction));
  const first = weight(node.first, node.direction), second = weight(node.second, node.direction);
  node.ratio = first / (first + second); equalizeLayout(node.first); equalizeLayout(node.second);
}
/** Spread the active pane's logical parent, flattening only same-axis binary cells. */
export function spreadPane(window: WorkspaceWindowState,originId=window.activePaneId): void {
  const path: Array<Extract<LayoutNode, { type: "split" }>> = [];
  const visit = (node: LayoutNode): boolean => {
    if (node.type === "pane") return node.id === originId;
    path.push(node); if (visit(node.first) || visit(node.second)) return true; path.pop(); return false;
  };
  if (!visit(window.root) || !path.length) return;
  let index = path.length - 1;
  const direction = path[index]!.direction;
  while (index > 0 && path[index - 1]!.direction === direction) index--;
  const target = path[index]!;
  const cells = (node: LayoutNode): LayoutNode[] => node.type === "split" && node.direction === direction ? [...cells(node.first), ...cells(node.second)] : [node];
  const balance = (nodes: LayoutNode[]): LayoutNode => {
    if (nodes.length === 1) return nodes[0]!;
    const mid = Math.floor(nodes.length / 2);
    return split(direction, balance(nodes.slice(0, mid)), balance(nodes.slice(mid)), mid / nodes.length);
  };
  const replacement = balance(cells(target));
  const replace = (node: LayoutNode): LayoutNode => node.id === target.id ? replacement : node.type === "pane" ? node
    : { ...node, first: replace(node.first), second: replace(node.second) };
  window.root = replace(window.root); window.zoomedPaneId = null;
}
function replaceLeaves(node: LayoutNode, replacements: PaneState[], cursor = { index: 0 }): LayoutNode {
  return node.type === "pane" ? replacements[cursor.index++]! : { ...node, first: replaceLeaves(node.first, replacements, cursor), second: replaceLeaves(node.second, replacements, cursor) };
}
export function swapPanes(window: WorkspaceWindowState, first: string, second: string): void {
  const panes = listPanes(window.root), a = panes.findIndex(pane => pane.id === first), b = panes.findIndex(pane => pane.id === second);
  if (a < 0 || b < 0) throw new Error(t("A pane selected for swapping has closed.", "要交换的分屏已关闭。"));
  [panes[a], panes[b]] = [panes[b]!, panes[a]!]; window.root = replaceLeaves(window.root, panes); window.zoomedPaneId = null;
}
export function rotatePanes(window: WorkspaceWindowState, reverse = false): void {
  const panes = listPanes(window.root); if (panes.length < 2) return;
  if (reverse) panes.push(panes.shift()!); else panes.unshift(panes.pop()!);
  window.root = replaceLeaves(window.root, panes); window.zoomedPaneId = null;
}
