import { mkdtemp, readFile, writeFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createInitialDesktopState, createPane, replacePane, removePane, listPanes, parseDesktopLayoutState } from "../src/desktop/layout-state.js";
import { DesktopLayoutStore } from "../src/desktop/layout-store.js";

const temporary: string[] = [];
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }); });

describe("desktop recovery", () => {
  it("collapses a removed branch without losing sibling sessions or drafts", () => {
    const original = createPane("/workspace", "session-1");
    original.draft = "unfinished prompt";
    original.scrollTop = 310;
    const second = createPane("/workspace", "session-2");
    const nested = createPane("/workspace", "session-3");
    const tree = replacePane(original, original.id, {
      type: "split", id: "split-1", ratio: 0.6, direction: "columns", first: original,
      second: { type: "split", id: "split-2", direction: "rows", ratio: 0.5, first: second, second: nested },
    });
    const removed = removePane(tree, second.id);
    expect(listPanes(removed.root!)).toEqual([original, nested]);
    expect(removed.pane?.sessionId).toBe("session-2");
    expect(removePane(removed.root!, nested.id).root).toEqual(original);
  });

  it("atomically persists the latest layout and falls back to a valid snapshot", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-layout-test-"));
    temporary.push(directory);
    const store = new DesktopLayoutStore(directory);
    const state = createInitialDesktopState("/workspace");
    const tab = state.nativeWindows[0]!.windows[0]!;
    const pane = listPanes(tab.root)[0]!;
    pane.sessionId = "durable-session";
    pane.draft = "pending text";
    pane.scrollTop = 410;
    await store.save(state, { snapshot: true });
    const loaded = await new DesktopLayoutStore(directory).read("/fallback");
    expect(loaded.nativeWindows).toEqual(state.nativeWindows);
    expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
    await writeFile(store.filePath, "{truncated");
    const recovered = await store.read("/fallback");
    expect(recovered.nativeWindows).toEqual(state.nativeWindows);
    expect(await readdir(store.snapshotsDirectory)).toHaveLength(1);
    const second = structuredClone(state);
    second.nativeWindows[0]!.windows[0]!.name = "latest";
    await Promise.all([store.save(state), store.save(second)]);
    expect(JSON.parse(await readFile(store.filePath, "utf8")).nativeWindows[0].windows[0].name).toBe("latest");
  });

  it("rejects invalid layouts and repairs stale focus IDs", () => {
    expect(parseDesktopLayoutState({ version: 1, nativeWindows: [] })).toBeUndefined();
    const state = createInitialDesktopState("/workspace");
    state.nativeWindows[0]!.windows[0]!.activePaneId = "missing";
    const parsed = parseDesktopLayoutState(state)!;
    expect(parsed.nativeWindows[0]!.windows[0]!.activePaneId).toBe(listPanes(state.nativeWindows[0]!.windows[0]!.root)[0]!.id);
    state.nativeWindows.push(structuredClone(state.nativeWindows[0]!));
    expect(parseDesktopLayoutState(state)).toBeUndefined();
  });
});
