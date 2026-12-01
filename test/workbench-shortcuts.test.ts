import { expect, it } from "vitest";
import { ShortcutController, canonicalKey, parseKeyboardSettings, resolveShortcut, shortcutBindings } from "../src/desktop/shortcuts.js";
import { activatePane, adjacentPane, applyLayout, layoutNames, orderedPanes, paneRects, rotatePanes, selectPane, spreadPane, swapPanes } from "../src/desktop/pane-layout.js";
import { createInitialDesktopState, createPane, listPanes, parseDesktopLayoutState,replacePane } from "../src/desktop/layout-state.js";
const press = (key: string, extra = {}) => ({ type: "keyDown", key, ...extra });
it("captures even application quit/close chords after prefix without conflating modifiers", () => {
  const keyboard = new ShortcutController();
  keyboard.handle(press("b", { control: true }), 0);
  expect(keyboard.handle(press("Shift"), 1).armed).toBe(true);
  expect(keyboard.handle(press("X", { shift: true }), 2).action?.action).toBe("close-pane");
  for (const [key, extra, action] of [["C", { shift: true }, "customize"], ["D", { shift: true }, "choose-client"], ["z", { control: true }, "suspend"]] as const) {
    keyboard.handle(press("b", { control: true }), 3); expect(keyboard.handle(press(key, extra), 4).action?.action).toBe(action);
  }
  keyboard.handle(press("b", { control: true }), 5);
  const close = keyboard.handle(press("w", { meta: true }), 6);
  expect(close.consume).toBe(true); expect(close.action).toBeUndefined(); expect(close.unknown).toBe("Meta-w");
  keyboard.handle(press("b", { control: true }), 7);
  expect(keyboard.handle(press("q", { meta: true }), 8).consume).toBe(true);
});
it("repeat intercepts only repeatable bindings and releases ordinary input and menu chords immediately", () => {
  const keyboard = new ShortcutController();
  keyboard.handle(press("b", { control: true }), 0);
  expect(keyboard.handle(press("ArrowRight"), 1).action?.action).toBe("select-pane");
  expect(keyboard.handle(press("ArrowDown"), 300).action?.argument).toBe("down");
  expect(keyboard.handle(press("w", { meta: true }), 301).consume).toBe(false);
  expect(keyboard.handle(press("ArrowRight"), 302).consume).toBe(false);
  keyboard.handle(press("b", { control: true }), 1000); keyboard.handle(press("ArrowRight"), 1001);
  expect(keyboard.handle(press("ArrowRight"), 1502).consume).toBe(false);
});
it("supports no timeout, configured timeout, cancel, long-held prefix and composition reset", () => {
  const keyboard = new ShortcutController(); keyboard.handle(press("b", { control: true }), 0);
  expect(keyboard.handle(press("c"), 60_000).action?.action).toBe("new-window");
  keyboard.settings = parseKeyboardSettings({ prefixTimeout: 2000 }); keyboard.handle(press("b", { control: true }), 0);
  expect(keyboard.handle(press("c"), 2001).consume).toBe(false);
  keyboard.handle(press("b", { control: true }), 3000);
  expect(keyboard.handle(press("b", { control: true, isAutoRepeat: true }), 3001).armed).toBe(true);
  expect(keyboard.handle(press("b", { control: true }), 3002).action?.action).toBe("send-prefix");
  keyboard.handle(press("b", { control: true }), 4000); expect(keyboard.handle(press("Dead", { alt: true, code: "KeyN" }), 4001).consume).toBe(false);
  expect(keyboard.armed).toBe(false);
  keyboard.handle(press("b", { control: true }), 5000); expect(keyboard.handle(press("Escape"), 5001).consume).toBe(true); expect(keyboard.armed).toBe(false);
});
it("normalizes command Option codes without collapsing Control, Meta or shifted punctuation", () => {
  expect(canonicalKey(press("¡", { alt: true, code: "Digit1" }))).toBe("M-1");
  expect(canonicalKey(press("%", { shift: true, code: "Digit5" }))).toBe("%");
  expect(canonicalKey(press("ArrowRight", { alt: true }))).toBe("M-Right");
  expect(canonicalKey(press("ArrowRight", { shift: true }))).toBe("S-Right");
  expect(canonicalKey(press("w", { meta: true }))).toBe("Meta-w");
});
it("retains target arguments in configurable bindings and ignores invalid/inherited overrides", () => {
  const settings = parseKeyboardSettings({ bindings: { v: "select-layout:tiled", a: "select-window:2", c: "", bogus: "spawn-shell" } });
  expect(resolveShortcut("v", settings)?.argument).toBe("tiled"); expect(resolveShortcut("a", settings)?.argument).toBe("2");
  expect(resolveShortcut("c", settings)).toBeUndefined(); expect(settings.bindings.bogus).toBeUndefined();
  expect(resolveShortcut("constructor", settings)).toBeUndefined();
  expect(new Set(shortcutBindings.map(binding => binding.key)).size).toBe(shortcutBindings.length);
});
function fixture() {
  const state = createInitialDesktopState("/project"), window = state.nativeWindows[0]!.windows[0]!;
  const a = listPanes(window.root)[0]!, b = createPane("/project", "b"), c = createPane("/project", "c");
  a.sessionId = "a"; a.draft = "A draft"; a.draftRevision = "revision-a"; a.contextClipIds = ["image-a"]; a.contextOriginalImageIds = ["image-a"];
  b.sessionViews = { other: { draft: "other draft", scrollTop: 50 } };
  window.root = { type: "split", id: "rows", direction: "rows", ratio: .5, first: { type: "split", id: "cols", direction: "columns", ratio: .5, first: a, second: b }, second: c };
  window.activePaneId = a.id; return { state, window, a, b, c };
}
it("selects true T-layout neighbors, wraps only overlapping rows, and leaves a spanning edge alone", () => {
  const { window, a, b, c } = fixture();
  expect(adjacentPane(window, "right")?.id).toBe(b.id);
  expect(adjacentPane(window, "left")?.id).toBe(b.id);
  activatePane(window, c.id); expect(adjacentPane(window, "right")).toBeUndefined();
  selectPane(window, "up"); expect([a.id, b.id]).toContain(window.activePaneId);
});
it("uses the full tree while zoomed and keeps last/next pane history valid", () => {
  const { window, a, b } = fixture(); window.zoomedPaneId = a.id;
  selectPane(window, "right"); expect(window.activePaneId).toBe(b.id); expect(window.zoomedPaneId).toBeNull();
  selectPane(window, "last"); expect(window.activePaneId).toBe(a.id);
  selectPane(window, "next"); expect(window.activePaneId).toBe(b.id);
  selectPane(window, 99); expect(window.activePaneId).toBe(b.id);
});
it("all seven layouts preserve entire pane objects, valid active IDs and durable per-session data", () => {
  const { state, window, a, b, c } = fixture(); const original = [a, b, c];
  for (let i = 0; i < 14; i++) original.push(createPane("/project", `extra-${i}`));
  for (const p of original.slice(3)) window.root = { type: "split", id: crypto.randomUUID(), direction: "columns", ratio: .5, first: window.root, second: p };
  for (const name of layoutNames) {
    applyLayout(window, name); expect(orderedPanes(window)).toEqual(original);
    expect(new Set(listPanes(window.root).map(pane => pane.id))).toEqual(new Set(original.map(pane => pane.id)));
    for (const pane of listPanes(window.root)) expect(pane).toBe(original.find(item => item.id === pane.id));
    expect(parseDesktopLayoutState(state)?.nativeWindows[0]!.windows[0]!.root).toEqual(window.root);
    const area = paneRects(window.root).reduce((sum, r) => sum + r.width * r.height, 0); expect(area).toBeCloseTo(1);
  }
});
it("swap and rotate move identity with content while preserving focus and every attachment", () => {
  const { window, a, b, c } = fixture(); swapPanes(window, a.id, b.id); expect(listPanes(window.root)).toEqual([b, a, c]); expect(window.activePaneId).toBe(a.id);
  rotatePanes(window); expect(listPanes(window.root)).toEqual([c, b, a]); rotatePanes(window, true); expect(listPanes(window.root)).toEqual([b, a, c]);
  expect(listPanes(window.root).find(p => p.id === a.id)?.draftRevision).toBe("revision-a"); expect(a.contextOriginalImageIds).toEqual(["image-a"]);
});
it("large tiled layouts retain exact geometry through persisted parsing without depth or ratio drift",()=>{
  for(const count of [37,600]){
    const {state,window}=fixture();
    for(let i=3;i<count;i++)window.root={type:"split",id:crypto.randomUUID(),direction:"columns",ratio:.5,first:window.root,second:createPane("/project",`extra-${i}`)};
    applyLayout(window,"tiled");const before=paneRects(window.root).map(({pane,...rect})=>({id:pane.id,...rect})),parsed=parseDesktopLayoutState(state)!;
    expect(parsed).toBeDefined();expect(paneRects(parsed.nativeWindows[0]!.windows[0]!.root).map(({pane,...rect})=>({id:pane.id,...rect}))).toEqual(before);
  }
});
it("E spreads only the active logical parent rather than disturbing an unrelated split", () => {
  const { window, a } = fixture(); if (window.root.type !== "split") throw new Error(); window.root.ratio = .63;
  const bottom = window.root.second; if (window.root.first.type !== "split") throw new Error(); window.root.first.ratio = .3;
  spreadPane(window); expect(window.root.type === "split" && window.root.ratio).toBe(.63);
  expect(window.root.type === "split" && window.root.second).toBe(bottom);
  expect(paneRects(window.root).find(r => r.pane.id === a.id)?.width).toBe(.5);
});

it("round-trips more than 32 repeated splits, and rejects an unpersistable split without changing the original tree",()=>{
 const state=createInitialDesktopState("/work"),tab=state.nativeWindows[0]!.windows[0]!;let root=tab.root;
 for(let i=0;i<40;i++)root={type:"split",id:`deep-${i}`,direction:i%2?"columns":"rows",ratio:.5,first:root,second:createPane("/work")};
 tab.root=root;expect(parseDesktopLayoutState(state)).toBeDefined();
 const leaf=listPanes(root)[0]!;for(let i=40;i<512;i++)root={type:"split",id:`deep-${i}`,direction:"columns",ratio:.5,first:root,second:createPane("/work")};
 const before=JSON.stringify(root);expect(()=>replacePane(root,leaf.id,{type:"split",id:"overflow",direction:"rows",ratio:.5,first:leaf,second:createPane("/work")})).toThrow("too deeply nested");expect(JSON.stringify(root)).toBe(before);
});

it("explicit navigation origins do not replace the previously active pane history",()=>{
 const state=createInitialDesktopState("/work"),tab=state.nativeWindows[0]!.windows[0]!,a=listPanes(tab.root)[0]!,b=createPane("/work"),c=createPane("/work");tab.root={type:"split",id:"ab",direction:"columns",ratio:1/3,first:a,second:{type:"split",id:"bc",direction:"columns",ratio:.5,first:b,second:c}};
 selectPane(tab,"right",b.id);expect(tab.activePaneId).toBe(c.id);expect(tab.lastPaneId).toBe(a.id);
});

it("describes the same custom-prefix behavior the controller executes, including overrides",()=>{
 const settings=parseKeyboardSettings({prefix:"C-a"}),controller=new ShortcutController(settings);expect(resolveShortcut("C-a",settings)?.action).toBe("send-prefix");controller.handle(press("a",{control:true}),0);expect(controller.handle(press("a",{control:true}),1).action?.action).toBe("send-prefix");
 const overridden=parseKeyboardSettings({prefix:"C-a",bindings:{"C-a":"new-window"}});expect(resolveShortcut("C-a",overridden)?.action).toBe("new-window");
 expect(parseKeyboardSettings({prefix:"Escape"}).prefix).toBe("C-b");
});

it("provides an effective route for every pinned tmux default prefix and copy key, without claiming terminal semantics",async()=>{
 const{readFileSync}=await import("node:fs"),{effectiveCopyBindings}=await import("../src/desktop/copy-bindings.js");
 const defaults=JSON.parse(readFileSync(new URL("../docs/artifacts/tmux-shortcuts/default-bindings.json",import.meta.url),"utf8"))as Array<{table:string;key:string}>;
 const normalized=(key:string)=>key.replace(/^"(.*)"$/,"$1").replace(/^\\(?=.)/,"");
 const prefixes=defaults.filter(row=>row.table==="prefix");expect(prefixes).toHaveLength(87);for(const row of prefixes)expect(resolveShortcut(normalized(row.key),parseKeyboardSettings({})),row.key).toBeDefined();
 const copies=defaults.filter(row=>row.table.startsWith("copy-mode"));expect(copies).toHaveLength(161);for(const row of copies)expect(effectiveCopyBindings(row.table==="copy-mode"?"emacs":"vi")[normalized(row.key)],`${row.table} ${row.key}`).toBeDefined();
});
