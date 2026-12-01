import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { composerCommands, parseComposerCommand } from "../src/desktop/composer-command.js";
import { clearAdmittedDraft, matchesDraft } from "../src/desktop/draft-state.js";
import { t as translate } from "../src/desktop/i18n.js";
import { createInitialDesktopState } from "../src/desktop/layout-state.js";
import { queuesComposerInput } from "../src/desktop/renderer/activity.js";

// Execute the actual renderer callbacks, so a parser-only test cannot hide missed IPC wiring.
function sourceFile(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
}
function findNode<T extends ts.Node>(root: ts.Node, predicate: (node: ts.Node) => node is T): T {
  let found: T | undefined;
  const visit = (node: ts.Node) => { if (predicate(node)) found = node; else if (!found) ts.forEachChild(node, visit); };
  visit(root);
  if (!found) throw new Error("Product callback not found");
  return found;
}
function transpile(source: string): string {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText;
}
function actionSource(name: string): string {
  const ast = sourceFile("../src/desktop/renderer/renderer.ts");
  const pane = findNode(ast, (node): node is ts.NewExpression => ts.isNewExpression(node) && node.expression.getText(ast) === "AgentPane");
  const action = findNode(pane.arguments![1]!, (node): node is ts.PropertyAssignment => ts.isPropertyAssignment(node) && node.name.getText(ast) === name);
  return action.initializer.getText(ast);
}
function harness() {
  const state = { id: "origin-pane", sessionId: "origin-session" };
  const pane: any = { state, synchronized: true, opened: { session: { id: state.sessionId }, config: { model: "fixture-model" }, state: { activeRunId: null, phase: "idle" } } };
  const other = { state: { id: "other-pane", sessionId: "other-session" } };
  const request = vi.fn(async (_method: string, _params: unknown) => ({ stopped: 2 }));
  const openConnections = vi.fn(async () => undefined), refreshProviderConnections = vi.fn(async () => undefined);
  const showError = vi.fn(), contextNotice = vi.fn();
  const ast = sourceFile("../src/desktop/renderer/renderer.ts");
  const connectionFunctions = ast.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && ["activeProvider", "isChatGpt", "providerReady"].includes(node.name?.text ?? ""));
  const ctx = vm.createContext({ state, pane, panes: new Map([[state.id, pane], [other.state.id, other]]), loggedIn: true,
    accountProvider: "chatgpt", accountProviderKnown: true, providerConnections: [], openConnections, refreshProviderConnections,
    showError, contextNotice, translate, parseComposerCommand, queuesComposerInput, window: { sancho: { request } }, activePane: () => other });
  const callbacks = `this.submit = ${actionSource("submit")}; this.stop = ${actionSource("stop")};`;
  vm.runInContext(transpile([...connectionFunctions.map(node => node.getText(ast)), callbacks].join("\n")), ctx);
  return { ctx, pane, other, request, openConnections, refreshProviderConnections, showError, contextNotice,
    submit: ctx.submit as (text: string, ids?: string[], originals?: string[]) => Promise<void>, stop: ctx.stop as () => Promise<void> };
}

describe("S01 desktop /stop", () => {
  it("registers the exact local command and preserves compaction aliases", () => {
    expect(composerCommands.find(command => command.name === "stop")?.description).toContain("后台程序");
    expect(parseComposerCommand(" /stop \n")).toEqual({ name: "stop", arguments: "" });
    expect(parseComposerCommand("/stop all")).toEqual({ name: "stop", arguments: "all" });
    expect(parseComposerCommand("/stop\nall")).toEqual({ name: "stop", arguments: "all" });
    expect(parseComposerCommand("/stopwatch")).toBeUndefined();
    expect(parseComposerCommand("/stop-process all")).toBeUndefined();
    expect(parseComposerCommand("/compact 保留路径")).toEqual({ name: "compaction", focus: "保留路径" });
    expect(parseComposerCommand("/compaction 保留结论")).toEqual({ name: "compaction", focus: "保留结论" });
  });

  it.each(["idle", "sampling", "compacting", "stopping", "paused"])("dispatches background-only RPC in %s without cancelling or changing the turn", async phase => {
    const h = harness();
    if (phase !== "idle") h.pane.opened.state.activeRunId = "active-turn";
    h.pane.opened.state.phase = phase;
    if (phase === "compacting") h.pane.opened.state.activeCompactionId = "compaction";
    if (phase === "stopping") h.pane.opened.activity = { phase: "stopping" };
    if (phase === "paused") h.pane.opened.state.queuePaused = true;
    const before = structuredClone(h.pane.opened);
    await h.submit("/stop", ["unused-attachment"], ["unused-attachment"]);
    expect(h.request).toHaveBeenCalledExactlyOnceWith("session/processes/stop_background", { sessionId: "origin-session" });
    expect(h.pane.opened).toEqual(before);
    expect(h.contextNotice.mock.calls).toEqual([
      ["Checking this session's background processes…"],
      ["Stopped 2 background processes. The current conversation will continue."],
    ]);
  });

  it("works after logout without requesting login or sending attachments to a model", async () => {
    const h = harness(); h.ctx.loggedIn = false;
    await h.submit("/stop", ["pending-image"], ["pending-image"]);
    expect(h.openConnections).not.toHaveBeenCalled();
    expect(h.request).toHaveBeenCalledExactlyOnceWith("session/processes/stop_background", { sessionId: "origin-session" });
  });

  it("reports an empty registry without claiming a turn was stopped", async () => {
    const h = harness(); h.request.mockResolvedValueOnce({ stopped: 0 });
    await h.submit("/stop");
    expect(h.contextNotice.mock.calls).toEqual([
      ["Checking this session's background processes…"],
      ["This session has no registered background processes to stop."],
    ]);
  });

  it("rejects arguments locally, even when logged out", async () => {
    const h = harness(); h.ctx.loggedIn = false;
    await expect(h.submit("/stop all")).rejects.toThrow("takes no arguments");
    expect(h.request).not.toHaveBeenCalled(); expect(h.openConnections).not.toHaveBeenCalled();
    expect(h.showError).toHaveBeenCalledOnce();
  });

  it.each(["unopened", "removed", "replaced", "syncing"])("does not create or target a session from an %s pane", async condition => {
    const h = harness();
    if (condition === "unopened") { h.pane.opened = undefined; h.pane.state.sessionId = null; }
    if (condition === "removed") h.ctx.panes.delete(h.pane.state.id);
    if (condition === "replaced") h.ctx.panes.set(h.pane.state.id, { ...h.pane });
    if (condition === "syncing") h.pane.synchronized = false;
    await expect(h.submit("/stop")).rejects.toThrow("still syncing");
    expect(h.request).not.toHaveBeenCalled(); expect(h.openConnections).not.toHaveBeenCalled();
  });

  it("uses the originating pane after synchronization resumes", async () => {
    const h = harness(); h.pane.synchronized = false;
    await expect(h.submit("/stop")).rejects.toThrow("still syncing");
    h.pane.synchronized = true; await h.submit("/stop");
    expect(h.request).toHaveBeenCalledExactlyOnceWith("session/processes/stop_background", { sessionId: "origin-session" });
  });

  it("waits for the RPC and propagates failures so the form retains the unaccepted draft", async () => {
    const h = harness(); const failure = new Error("fixture kill failed");
    let reject!: (error: Error) => void;
    h.request.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const accepted = vi.fn(), task = h.submit("/stop").then(accepted);
    expect(accepted).not.toHaveBeenCalled();
    expect(h.contextNotice).toHaveBeenCalledExactlyOnceWith("Checking this session's background processes…");
    reject(failure); await expect(task).rejects.toBe(failure);
    expect(accepted).not.toHaveBeenCalled(); expect(h.showError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(h.contextNotice).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing stop button on turn/cancel", async () => {
    const h = harness(); h.pane.opened.state.activeRunId = "active-turn";
    await h.stop();
    expect(h.request).toHaveBeenCalledExactlyOnceWith("turn/cancel", { sessionId: "origin-session", runId: "active-turn" });
  });

  it("preserves ordinary input, active steering, paused queue, and compaction routing", async () => {
    const h = harness(); await h.submit("/stopwatch");
    expect(h.request.mock.calls.at(-1)).toEqual(["turn/start", { sessionId: "origin-session", runId: null, message: "/stopwatch", contextClipIds: [], contextOriginalImageIds: [] }]);
    h.pane.opened.state.activeRunId = "active-turn"; await h.submit("continue");
    expect(h.request.mock.calls.at(-1)?.[0]).toBe("turn/steer");
    h.pane.opened.state.queuePaused = true; await h.submit("later");
    expect(h.request.mock.calls.at(-1)?.[0]).toBe("turn/queue");
    await h.submit("/compact 保留待办");
    expect(h.request.mock.calls.at(-1)).toEqual(["session/compact", { sessionId: "origin-session", focus: "保留待办" }]);
  });

  it("requires a configured ChatGPT connection for ordinary or compaction requests on that route", async () => {
    const h = harness(); h.ctx.loggedIn = false;
    await expect(h.submit("hi")).rejects.toThrow("Connect a model provider");
    await expect(h.submit("/compact")).rejects.toThrow("Connect a model provider");
    expect(h.openConnections).toHaveBeenCalledTimes(2); expect(h.request).not.toHaveBeenCalled();
  });

  it("allows an API provider with a saved key when signed out of ChatGPT", async () => {
    const h = harness(); h.ctx.loggedIn = false;
    h.ctx.providerConnections = [{ id: "kimi", configured: true }];
    h.pane.opened.config = { provider: "kimi" };
    await h.submit("hi");
    expect(h.request).toHaveBeenCalledExactlyOnceWith("turn/start", { sessionId: "origin-session", runId: null, message: "hi", contextClipIds: [], contextOriginalImageIds: [] });
    expect(h.openConnections).not.toHaveBeenCalled();
  });

  it("clears accepted command text but keeps live attachment references and later user edits", () => {
    const ast = sourceFile("../src/desktop/renderer/pane.ts");
    const method = findNode(ast, (node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText(ast) === "clearAcceptedDraft");
    const ctx = vm.createContext({ matchesDraft, parseComposerCommand });
    vm.runInContext(transpile(`this.clear = function ${method.getText(ast)};`), ctx);
    const snapshot = { draft: "/stop", draftRevision: "old", contextClipIds: ["image"], contextOriginalImageIds: ["image"] };
    const pane = { state: { sessionId: "session", draftRevision: "old", scrollTop: 0 }, prompt: { value: "/stop" },
      contextComposer: { ids: ["image"], originalImageIds: ["image"], replace: vi.fn() }, markDraftChanged: vi.fn(), persist: vi.fn(), update: vi.fn() };
    expect(ctx.clear.call(pane, "session", snapshot)).toBe(true);
    expect(pane.prompt.value).toBe(""); expect(pane.contextComposer.replace).not.toHaveBeenCalled();
    pane.prompt.value = "new draft";
    expect(ctx.clear.call(pane, "session", snapshot)).toBe(false); expect(pane.prompt.value).toBe("new draft");
  });

  it("preserves unused references when accepted command clearing runs through persisted desktop state", () => {
    const state = createInitialDesktopState("/fixture"), pane = state.nativeWindows[0]!.windows[0]!.root;
    if (pane.type !== "pane") throw new Error("fixture root");
    pane.sessionId = "session"; pane.draft = "/stop"; pane.draftRevision = "old";
    pane.contextClipIds = ["image"]; pane.contextOriginalImageIds = ["image"];
    expect(clearAdmittedDraft(state, pane.id, "session", { draft: "/stop", draftRevision: "old", contextClipIds: ["image"], contextOriginalImageIds: ["image"] })).toBe(true);
    expect(pane.draft).toBe(""); expect(pane.contextClipIds).toEqual(["image"]); expect(pane.contextOriginalImageIds).toEqual(["image"]);
  });

  it("keeps the composer enabled during active work while preserving existing A02/A07 submission gates", () => {
    const ast = sourceFile("../src/desktop/renderer/pane.ts");
    const update = findNode(ast, (node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText(ast) === "update");
    const assignment = findNode(update, (node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && node.left.getText(ast) === "this.send.disabled");
    const AgentPane = { languageChangePending: false };
    const ctx = vm.createContext({ AgentPane }); vm.runInContext(transpile(`this.disabled = function () { return ${assignment.right.getText(ast)}; };`), ctx);
    const pane = { synchronized: true, submitting: false, opened: { state: { activeRunId: "active-turn", phase: "sampling" } }, prompt: { value: "/stop" }, contextComposer: { ids: ["pending-image"] } };
    expect(ctx.disabled.call(pane)).toBe(false); pane.synchronized = false; expect(ctx.disabled.call(pane)).toBe(true);
    pane.synchronized = true; expect(ctx.disabled.call(pane)).toBe(false);
    AgentPane.languageChangePending = true; expect(ctx.disabled.call(pane)).toBe(true);
    AgentPane.languageChangePending = false;
    Object.assign(pane.opened.state, { persistenceError: { message: "fixture journal failure" } });
    expect(ctx.disabled.call(pane)).toBe(true);
  });

  it("allows the new background RPC through Main without replacing old process-stop methods", () => {
    const ast = sourceFile("../src/desktop/main.ts");
    const methods = findNode(ast, (node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && node.name.getText(ast) === "runtimeMethods");
    const ctx = vm.createContext({}); vm.runInContext(`this.methods = ${methods.initializer!.getText(ast)};`, ctx);
    expect([...ctx.methods]).toContain("session/processes/stop_background");
    expect([...ctx.methods]).toContain("session/processes/stop"); expect([...ctx.methods]).toContain("turn/cancel");
    expect(ctx.methods.has("session/processes/stop_everything")).toBe(false);
  });
});
