import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialDesktopState, createNativeWindow, createPane, listPanes, parseDesktopLayoutState } from "../src/desktop/layout-state.js";
import { consolidateChatWindows, closeWorkbenchPane, closeWorkbenchTab, restoreWorkbenchView, restoreWorkbenchSnapshot, joinWorkbenchPane, switchPaneSession } from "../src/desktop/workbench-layout.js";
import { DesktopLayoutStore } from "../src/desktop/layout-store.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

it("restores snapshot geometry without overwriting later drafts, session switches or extra panes",()=>{
  const saved=createInitialDesktopState("/project"),tab=saved.nativeWindows[0]!.windows[0]!,a=listPanes(tab.root)[0]!;a.draft="old";a.sessionId="old-session";
  const b=createPane("/project","snapshot-only");b.draft="saved B";tab.root={type:"split",id:"old-split",direction:"rows",ratio:.6,first:a,second:b};
  const current=structuredClone(saved),live=current.nativeWindows[0]!.windows[0]!,liveA=listPanes(live.root)[0]!;switchPaneSession(liveA,"new-session");liveA.draft="new draft";liveA.draftRevision="new-revision";liveA.contextClipIds=["new-image"];
  const c=createPane("/project","new-work");c.draft="new C";live.root={type:"split",id:"live-split",direction:"columns",ratio:.5,first:liveA,second:c};
  current.keyboard={prefix:"C-a",prefixTimeout:0,repeatTime:750,modeKeys:"emacs",bindings:{}};
  const restored=restoreWorkbenchSnapshot(current,saved),all=restored.nativeWindows[0]!.windows.flatMap(w=>listPanes(w.root));
  expect(all.map(p=>p.id).sort()).toEqual([a.id,b.id,c.id].sort());expect(all.find(p=>p.id===a.id)).toEqual(liveA);expect(all.find(p=>p.id===c.id)?.draft).toBe("new C");
  expect(restored.keyboard?.prefix).toBe("C-a");expect(parseDesktopLayoutState(restored)).toBeDefined();expect(listPanes(current.nativeWindows[0]!.windows[0]!.root)).toEqual([liveA,c]);
});
it("restores only missing panes when a closed view partially overlaps a restored snapshot",()=>{
  const state=createInitialDesktopState("/project"),native=state.nativeWindows[0]!,tab=native.windows[0]!,a=listPanes(tab.root)[0]!,b=createPane("/project","b");
  tab.root={type:"split",id:"old",direction:"columns",ratio:.5,first:a,second:b};closeWorkbenchTab(state,native,tab);
  native.windows=[{...structuredClone(tab),root:structuredClone(a),activePaneId:a.id}];native.activeWindowId=tab.id;
  restoreWorkbenchView(state,native);const ids=native.windows.flatMap(window=>listPanes(window.root).map(pane=>pane.id));
  expect(ids.sort()).toEqual([a.id,b.id].sort());expect(new Set(native.windows.map(window=>window.id)).size).toBe(native.windows.length);expect(parseDesktopLayoutState(state)).toBeDefined();
});
it("join moves exactly one pane with its draft identity and leaves source siblings intact",()=>{
  const state=createInitialDesktopState("/project"),native=state.nativeWindows[0]!,target=native.windows[0]!,a=listPanes(target.root)[0]!;
  const source=structuredClone(target);source.id=crypto.randomUUID();const b=createPane("/project","b"),c=createPane("/project","c");c.draft="C draft";c.draftRevision="C revision";c.contextClipIds=["image-c"];
  source.root={type:"split",id:"source-split",direction:"columns",ratio:.5,first:b,second:c};source.activePaneId=c.id;native.windows.push(source);native.activeWindowId=source.id;
  joinWorkbenchPane(native,source,c.id,target,a.id);expect(listPanes(source.root)).toEqual([b]);expect(listPanes(target.root)).toEqual([a,c]);expect(listPanes(target.root)[1]).toBe(c);
  expect(target.activePaneId).toBe(c.id);expect(native.windows).toHaveLength(2);expect(parseDesktopLayoutState(state)).toBeDefined();
  const before=structuredClone(state);expect(()=>joinWorkbenchPane(native,target,c.id,target,c.id)).toThrow("different target pane");expect(state).toEqual(before);
  joinWorkbenchPane(native,source,b.id,target,c.id,"rows");expect(native.windows).toHaveLength(1);expect(new Set(listPanes(target.root).map(p=>p.id))).toEqual(new Set([a.id,b.id,c.id]));
});

it("keeps each session's independent draft, attachments and scroll when the same pane switches conversations", () => {
  const pane = createPane("/project", "session-a"); pane.draft = "first draft"; pane.contextClipIds = ["clip-a"]; pane.contextOriginalImageIds = ["clip-a"]; pane.scrollTop = 245;
  switchPaneSession(pane, "session-b"); expect(pane.draft).toBe(""); expect(pane.contextClipIds).toEqual([]); expect(pane.scrollTop).toBe(0);
  pane.draft = "second draft"; pane.contextClipIds = ["clip-b"]; pane.scrollTop = 140;
  switchPaneSession(pane, "session-a"); expect(pane.draft).toBe("first draft"); expect(pane.contextClipIds).toEqual(["clip-a"]); expect(pane.scrollTop).toBe(245);
  expect(pane.contextOriginalImageIds).toEqual(["clip-a"]);
  switchPaneSession(pane, "session-b"); expect(pane.draft).toBe("second draft"); expect(pane.contextClipIds).toEqual(["clip-b"]);
  expect(parseDesktopLayoutState({ ...createInitialDesktopState("/project"), nativeWindows: [{ id: "native", windows: [{ id: "tab", name: "tab", root: pane, activePaneId: pane.id, zoomedPaneId: null }], activeWindowId: "tab" }] })?.nativeWindows[0]!.windows[0]!.root).toEqual(pane);
});

it("folds historical native windows into tabs without changing their pane data, active view, tray bounds, or original state", () => {
  const state = createInitialDesktopState("/project-a"), second = createNativeWindow("/project-b");
  const pane = listPanes(second.windows[0]!.root)[0]!; pane.sessionId = "session-b"; pane.draft = "  unfinished\n"; pane.contextClipIds = ["clip-b"]; pane.scrollTop = 304;
  state.nativeWindows.push(second); state.activeNativeWindowId = second.id; second.bounds = { x: 40, y: 50, width: 1200, height: 800 };
  state.contextTray = { open: true, bounds: { x: 600, y: 50, width: 360, height: 550 } };
  const original = structuredClone(state), next = consolidateChatWindows(state);
  expect(next.nativeWindows).toHaveLength(1); expect(next.activeNativeWindowId).toBe(second.id);
  expect(next.nativeWindows[0]!.windows[0]!.root).toEqual(pane); expect(next.nativeWindows[0]!.windows).toHaveLength(2);
  expect(next.nativeWindows[0]!.bounds).toEqual(second.bounds); expect(next.contextTray).toEqual(state.contextTray);
  expect(state).toEqual(original); expect(parseDesktopLayoutState(next)).toEqual(next);
});

it("restores a closed pane and attachments without rolling back edits made in the surviving sibling", () => {
  const state = createInitialDesktopState("/project"), native = state.nativeWindows[0]!, window = native.windows[0]!;
  const a = listPanes(window.root)[0]!, b = createPane("/project", "sibling"); a.draft = "selected text"; a.contextClipIds = ["clip-a"];
  window.root = { type: "split", id: "split", ratio: 0.6, direction: "rows", first: a, second: b };
  closeWorkbenchPane(state, window, a.id); b.draft = "edited after closing the other pane";
  restoreWorkbenchView(state, native);
  expect(listPanes(window.root).find(pane => pane.id === a.id)).toEqual(a);
  expect(listPanes(window.root).find(pane => pane.id === b.id)?.draft).toBe(b.draft);
  expect(state.closedViews).toEqual([]); expect(window.activePaneId).toBe(a.id);
});

it("replaces only untouched placeholders and preserves subsequent work when restoring the final closed tab", () => {
  const state = createInitialDesktopState("/project"), native = state.nativeWindows[0]!, original = native.windows[0]!;
  listPanes(original.root)[0]!.draft = "keep this";
  closeWorkbenchTab(state, native, original); expect(native.windows[0]!.root.type === "pane" && native.windows[0]!.root.placeholder).toBe(true);
  restoreWorkbenchView(state, native); expect(native.windows).toEqual([original]);
  closeWorkbenchTab(state, native, native.windows[0]!);
  const replacement = listPanes(native.windows[0]!.root)[0]!; replacement.draft = "new work"; delete replacement.placeholder;
  restoreWorkbenchView(state, native);
  expect(native.windows).toHaveLength(2); expect(listPanes(native.windows[0]!.root)[0]!.draft).toBe("new work");
  expect(listPanes(native.windows[1]!.root)[0]!.draft).toBe("keep this");
});

it("persists recoverable closed views, applies existing draft redaction, and rejects corrupt recovered structures", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-closed-view-")); roots.push(root);
  const state = createInitialDesktopState("/project"), native = state.nativeWindows[0]!;
  const original = listPanes(native.windows[0]!.root)[0]!;
  original.draft = "api_key=fixture-private-value";
  original.sessionViews = { "inactive-session": { draft: "api_key=fixture-inactive-value", scrollTop: 25 } };
  closeWorkbenchTab(state, native, native.windows[0]!);
  const store = new DesktopLayoutStore(root); await store.save(state);
  expect(await readFile(store.filePath, "utf8")).not.toContain("fixture-private-value");
  expect(await readFile(store.filePath, "utf8")).not.toContain("fixture-inactive-value");
  const loaded = await new DesktopLayoutStore(root).read("/fallback"); expect(loaded.closedViews).toHaveLength(1);
  restoreWorkbenchView(loaded, loaded.nativeWindows[0]!); expect(listPanes(loaded.nativeWindows[0]!.windows[0]!.root)[0]!.draft).toContain("[REDACTED]");
  state.closedViews![0]!.view.root = { type: "split", id: "bad-split", direction: "rows", ratio: 0.5, first: createPane("/a"), second: createPane("/b") };
  if (state.closedViews![0]!.view.root.type === "split") state.closedViews![0]!.view.root.second.id = state.closedViews![0]!.view.root.first.id;
  expect(parseDesktopLayoutState(state)).toBeUndefined();
});

it("restoring an older snapshot uses the latest closed session draft, and never consumes a conflicting closed draft",()=>{
 const state=createInitialDesktopState("/work"),native=state.nativeWindows[0]!,tab=native.windows[0]!,pane=listPanes(tab.root)[0]!;
 pane.sessionId="session-a";pane.draft="A draft";const saved=structuredClone(state);
 switchPaneSession(pane,"session-b");pane.draft="B newer draft";pane.contextClipIds=["image-b"];closeWorkbenchPane(state,tab,pane.id);
 const restored=restoreWorkbenchSnapshot(state,saved),n=restored.nativeWindows[0]!,p=listPanes(n.windows[0]!.root)[0]!;
 expect(p.sessionId).toBe("session-b");expect(p.draft).toBe("B newer draft");expect(p.sessionViews?.["session-a"]?.draft).toBe("A draft");
 p.draft="B changed after restoring";restoreWorkbenchView(restored,n);
 const drafts=n.windows.flatMap(w=>listPanes(w.root));expect(drafts.some(p=>p.draft==="B newer draft")).toBe(true);expect(drafts.some(p=>p.draft==="B changed after restoring")).toBe(true);
 expect(parseDesktopLayoutState(restored)).toBeDefined();
});

it("reloads only valid saved keyboard settings and never silently replaces an invalid file",async()=>{
 const{writeFile}=await import("node:fs/promises");const root=await mkdtemp(join(tmpdir(),"sancho-keyboard-reload-"));roots.push(root);const store=new DesktopLayoutStore(root),state=createInitialDesktopState("/w");await store.save(state);
 const raw=JSON.parse(await readFile(store.filePath,"utf8"));raw.keyboard={prefix:"C-a",repeatTime:700};await writeFile(store.filePath,JSON.stringify(raw));expect(await store.readKeyboardSettings()).toMatchObject({prefix:"C-a",repeatTime:700});
 raw.keyboard.prefix="Escape";const invalid=JSON.stringify(raw);await writeFile(store.filePath,invalid);await expect(store.readKeyboardSettings()).rejects.toThrow("Esc is reserved for canceling");expect(await readFile(store.filePath,"utf8")).toBe(invalid);
});
