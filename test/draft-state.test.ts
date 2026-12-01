import { expect, it } from "vitest";
import { clearAdmittedDraft, type DraftSnapshot } from "../src/desktop/draft-state.js";
import { createInitialDesktopState, listPanes } from "../src/desktop/layout-state.js";
import { switchPaneSession, closeWorkbenchTab, restoreWorkbenchView } from "../src/desktop/workbench-layout.js";
const input: DraftSnapshot = { draft: "  发送的原文\n", contextClipIds: ["image-a"], contextOriginalImageIds: ["image-a"] };
it("clears only matching admitted input in its inactive session and leaves the selected draft intact", () => {
  const state = createInitialDesktopState("/work"), pane = listPanes(state.nativeWindows[0]!.windows[0]!.root)[0]!;
  pane.sessionId = "a"; Object.assign(pane, structuredClone(input));
  switchPaneSession(pane, "b"); pane.draft = "新会话草稿";
  expect(clearAdmittedDraft(state, pane.id, "a", input)).toBe(true);
  expect(pane.draft).toBe("新会话草稿"); switchPaneSession(pane, "a"); expect(pane.draft).toBe(""); expect(pane.contextClipIds).toEqual([]); expect(pane.contextOriginalImageIds).toEqual([]);
});
it("clears an accepted snapshot in a closed view while preserving subsequent edits and changed attachments", () => {
  const state = createInitialDesktopState("/work"), native = state.nativeWindows[0]!, tab = native.windows[0]!, pane = listPanes(tab.root)[0]!;
  pane.sessionId = "a"; Object.assign(pane, structuredClone(input)); closeWorkbenchTab(state, native, tab);
  expect(clearAdmittedDraft(state, pane.id, "a", input)).toBe(true); restoreWorkbenchView(state, native);
  const restored = listPanes(native.windows[0]!.root)[0]!; expect(restored.draft).toBe(""); Object.assign(restored, structuredClone(input));
  restored.draft = "后来编辑"; expect(clearAdmittedDraft(state, pane.id, "a", input)).toBe(false); expect(restored.draft).toBe("后来编辑");
  restored.draft = input.draft; restored.contextClipIds = ["another"]; expect(clearAdmittedDraft(state, pane.id, "a", input)).toBe(false);
  expect(clearAdmittedDraft(state, "missing", "a", input)).toBe(false);
});

it("preserves the same words restored as a new user action after the pending snapshot", () => {
  const state = createInitialDesktopState("/work"), pane = listPanes(state.nativeWindows[0]!.windows[0]!.root)[0]!;
  pane.sessionId = "a"; Object.assign(pane, structuredClone(input), { draftRevision: "new-action" });
  expect(clearAdmittedDraft(state, pane.id, "a", { ...input, draftRevision: "old-action" })).toBe(false);
  expect(pane.draft).toBe(input.draft);
});

it("clears a completed maintenance command in a closed view without consuming its unused image references", () => {
  const state = createInitialDesktopState("/work"), native = state.nativeWindows[0]!, tab = native.windows[0]!, pane = listPanes(tab.root)[0]!;
  const command = { ...input, draft: "/compaction 保留文件路径", draftRevision: "command" };
  pane.sessionId = "a"; Object.assign(pane, structuredClone(command)); closeWorkbenchTab(state, native, tab);
  expect(clearAdmittedDraft(state, pane.id, "a", command)).toBe(true); restoreWorkbenchView(state, native);
  const restored = listPanes(native.windows[0]!.root)[0]!;
  expect(restored.draft).toBe(""); expect(restored.contextClipIds).toEqual(input.contextClipIds); expect(restored.contextOriginalImageIds).toEqual(input.contextOriginalImageIds);
});
