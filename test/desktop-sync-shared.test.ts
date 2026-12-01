import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { syncPoint } from "../src/runtime-host/session-sync.js";
import { SessionSynchronizer } from "../src/desktop/session-sync.js";
function functions(names: string[]) {
  const source = readFileSync(new URL("../src/desktop/renderer/renderer.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("renderer.ts", source, ts.ScriptTarget.Latest, true);
  return ts.transpileModule(ast.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text ?? "")).map(n => n.getText(ast)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText;
}
it("A07 shared sidebar snapshot/title also reject old or foreign Runtime updates", () => {
  const upsert = vi.fn(), ctx = vm.createContext({ syncPoint, runtimeId: "runtime", summaryVersions: new Map(), approvalVersions: new Map(), synchronizers: new Map(), panes: new Map(), generatedTitles: new Map(), sessions: [], upsert, preferredTitle: (v: unknown) => v, requestTitle: vi.fn(), showApprovals: vi.fn(), updateControls: vi.fn(), renderWorkspaceTabs: vi.fn() });
  vm.runInContext(functions(["acceptVersion", "acceptApprovalVersion", "notification"]), ctx);
  const emit = (sequence: number, runtimeId = "runtime") => ctx.notification({ method: "session/updated", params: { session: { id: "a", title: String(sequence) }, sync: { runtimeId, sequence, snapshot: 1 } } });
  emit(10); emit(9); emit(11, "previous");
  ctx.notification({ method: "session/title_updated", params: { sessionId: "a", title: "old", sync: { runtimeId: "runtime", sequence: 8, snapshot: 2 } } });
  expect(upsert).toHaveBeenCalledTimes(1); expect(upsert).toHaveBeenCalledWith({ id: "a", title: "10" });
});
it("A07 remembers approvals resolved before initialize completes so its stale list cannot revive badges", () => {
  const resolvedApprovals = new Set();
  const ctx = vm.createContext({ syncPoint, runtimeId: undefined, resolvedApprovals, summaryVersions: new Map(), approvalVersions: new Map(), synchronizers: new Map(), showApprovals: vi.fn() });
  vm.runInContext(functions(["acceptVersion", "acceptApprovalVersion", "notification"]), ctx);
  ctx.notification({ method: "approval/resolved", params: { sessionId: "unopened", approvalId: "resolved", sync: { runtimeId: "runtime", sequence: 2, snapshot: 0 } } });
  expect(resolvedApprovals.has("resolved")).toBe(true);
});
it("A07 installs completed session snapshots without starting auxiliary naming", async () => {
  const requestTitle = vi.fn();
  const pane: any = { state: { id: "pane", sessionId: "a" }, setApprovals: vi.fn(), apply(value: unknown) { this.opened = value; } };
  const synchronizers = new Map();
  const ctx = vm.createContext({ syncPoint, runtimeId: "runtime", summaryVersions: new Map(), approvalVersions: new Map(), synchronizers, approvals: new Map(), sessionPermissions: new Map(), panes: new Map([["pane", pane]]), paneOwner: () => ({ root: pane.state }), allPanes: (root: unknown) => [root], generatedTitles: new Map(), sessions: [], upsert: vi.fn(), preferredTitle: (v: unknown) => v, requestTitle, showApprovals: vi.fn(), updateControls: vi.fn(), renderWorkspaceTabs: vi.fn() });
  vm.runInContext(functions(["acceptVersion", "acceptApprovalVersion", "installSessionSnapshot", "notification"]), ctx);
  const sync = new SessionSynchronizer({ runtimeId: () => "runtime", snapshot: value => ctx.installSessionSnapshot(pane, value), event: () => {}, status: () => {} });
  synchronizers.set("pane", sync);
  await sync.connect("a", async () => ({ session: { id: "a" }, sync: { runtimeId: "runtime", sequence: 0, snapshot: 1 } }));
  const completed = { method: "session/updated", params: { session: { id: "a", title: "user prompt", active: false }, sync: { runtimeId: "runtime", sequence: 8, snapshot: 2 } } };
  ctx.notification(completed); ctx.notification(completed);
  expect(pane.opened.session.active).toBe(false); expect(pane.opened.session.title).toBe("user prompt"); expect(requestTitle).not.toHaveBeenCalled();
});
it("A07 new-session identity save failure becomes visible and never starts a Runtime request", async () => {
  const errors: unknown[] = [], state: string[] = [], pane = { state: { id: "pane", sessionId: null, cwd: "/fixture" }, loading: false, setSyncStatus: (value: string) => state.push(value) };
  const request = vi.fn(), ctx = vm.createContext({ crypto, attachments: new WeakMap(), panes: new Map([["pane", pane]]), command: async () => { throw new Error("fixture layout save failed"); }, showError: (e: unknown) => errors.push(e), paneOwner: () => ({ id: "tab", root: pane.state }), allPanes: (root: unknown) => [root], window: { sancho: { request } } });
  vm.runInContext(functions(["attach"]), ctx);
  await ctx.attach(pane, null, "tab");
  expect(state).toEqual(["syncing", "failed"]); expect(pane.loading).toBe(false); expect(request).not.toHaveBeenCalled(); expect(errors).toHaveLength(1);
});
