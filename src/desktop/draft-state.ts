import type { DesktopLayoutState, LayoutNode, PaneState, StoredPaneView } from "./layout-state.js";
import { parseComposerCommand } from "./composer-command.js";

export interface DraftSnapshot { draft: string; draftRevision?: string; contextClipIds: string[]; contextOriginalImageIds: string[] }
export function matchesDraft(view: StoredPaneView, snapshot: DraftSnapshot): boolean {
  return view.draft === snapshot.draft && view.draftRevision === snapshot.draftRevision && JSON.stringify(view.contextClipIds ?? []) === JSON.stringify(snapshot.contextClipIds)
    && JSON.stringify(view.contextOriginalImageIds ?? []) === JSON.stringify(snapshot.contextOriginalImageIds);
}
function panes(node: LayoutNode): PaneState[] { return node.type === "pane" ? [node] : [...panes(node.first), ...panes(node.second)]; }
/** Admission owns its original view even after switching sessions or closing it. */
export function clearAdmittedDraft(state: DesktopLayoutState, paneId: string, sessionId: string, snapshot: DraftSnapshot): boolean {
  const views = [...state.nativeWindows.flatMap(native => native.windows), ...(state.closedViews ?? []).map(closed => closed.view)];
  const pane = views.flatMap(view => panes(view.root)).find(pane => pane.id === paneId);
  const view = pane?.sessionId === sessionId ? pane : pane?.sessionViews?.[sessionId];
  if (!view || !matchesDraft(view, snapshot)) return false;
  view.draft = "";
  if (!parseComposerCommand(snapshot.draft)) { view.contextClipIds = []; view.contextOriginalImageIds = []; }
  view.draftRevision = crypto.randomUUID();
  return true;
}
