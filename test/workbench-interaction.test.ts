import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { RuntimeHost, type RuntimeHostProvider } from "../src/runtime-host/host.js";
import type { ProviderRequest } from "../src/core/types.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { redactJournalRecord } from "../src/runtime/journal-redaction.js";
import { cleanJournal, strictJournal } from "../src/storage/journal-cleanup.js";

const fixtures: { host: RuntimeHost; root: string }[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) { await fixture.host.shutdown(); await rm(fixture.root, { recursive: true, force: true }); } });
const turn = (text: string) => ({ text, toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
async function fixture(failTitle = false, gateFirst = false, gateTitle = false, ignoreTitleAbort=false) {
  const root = await mkdtemp(join(tmpdir(), "sancho-p07-")), home = join(root, "home"), cwd = join(root, "workspace"); await mkdir(cwd);
  let releaseNormal: (() => void) | undefined,releaseTitle:(()=>void)|undefined;
  const calls: ProviderRequest[] = [], events: { method: string; params: any }[] = [];
  const factory = (): RuntimeHostProvider => ({ model: "fixture", reasoningEffort: undefined, setModel() {}, setReasoningEffort() {}, async listModels() { throw new Error("unused"); },
    async respond(request, onDelta) { calls.push(structuredClone({ ...request, signal: undefined }) as ProviderRequest);
      if (request.sessionId.startsWith("title-")) { if (gateTitle) await new Promise<void>((resolve, reject) => {releaseTitle=resolve;if(!ignoreTitleAbort)request.signal?.addEventListener("abort", () => reject(new Error("title cancelled")), { once: true }); }); if (failTitle) throw new Error("title offline"); return turn("资料复用工作台"); }
      if (gateFirst && calls.filter(c => !c.sessionId.startsWith("title-")).length === 1) await new Promise<void>(resolve => { releaseNormal = resolve; });
      onDelta?.("完成"); return turn("完成"); } });
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: cwd, providerFactory: factory, emit: (method, params) => events.push({ method, params }) }); fixtures.push({ host, root });
  const opened: any = await host.request("session/create", { cwd }), id: string = opened.session.id;
  const journal = new FileEventJournal({ sessionId: id, directory: join(home, "sessions") });
  return { root, home, cwd, host, id, calls, events, journal, factory, releaseNormal: () => releaseNormal?.(),releaseTitle:()=>releaseTitle?.() };
}
async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error("condition timed out"); }
async function send(f: Awaited<ReturnType<typeof fixture>>, params: Record<string, unknown> = {}) {
  const count = f.events.filter(e => e.method === "session/updated").length;
  await f.host.request("turn/start", { sessionId: f.id, message: "请参考资料", ...params });
  await until(() => f.events.filter(e => e.method === "session/updated").length > count);
}

it("new manually typed citation syntax stays visible and is never inferred as a link", async () => {
  const f = await fixture(); const clip: any = await f.host.request("context/save", { kind: "text", text: "用户可能手写的内容" });
  const text = `[引用资料：${clip.title}]\n${clip.text}`; await send(f, { message: text });
  const opened: any = await f.host.request("session/open", { sessionId: f.id });
  expect(opened.transcript.find((i: any) => i.kind === "user").presentation).toEqual({ text, contextClipIds: [] });
});

it("a damaged library cannot hide readable legacy conversation history", async () => {
  const f = await fixture(); const clip: any = await f.host.request("context/save", { kind: "text", text: "历史原文" });
  const text = `[引用资料：${clip.title}]\n${clip.text}`;
  await f.journal.append({ version: 1, id: "legacy", sessionId: f.id, timestamp: new Date().toISOString(), type: "run_started", details: { message: text } });
  await writeFile(join(f.home, "context-tray", "index.json"), JSON.stringify({ version: 999, clips: [] }));
  const opened: any = await f.host.request("session/open", { sessionId: f.id });
  expect(opened.transcript.find((i: any) => i.kind === "user").text).toBe(text);
  expect(opened.transcript.find((i: any) => i.id === "legacy-reference-unavailable").text).toContain("保留原始消息");
});

it("stores a link presentation at the same admission boundary while sending the complete text", async () => {
  const f = await fixture(); const clip: any = await f.host.request("context/save", { kind: "text", text: "原文全部保留", source: { sessionId: f.id } });
  await send(f, { message: "使用这个资料", contextClipIds: [clip.id] });
  const opened: any = await f.host.request("session/open", { sessionId: f.id }); const user = opened.transcript.find((i: any) => i.kind === "user");
  expect(user.text).toContain(`[Context reference: ${clip.title}; source session ${f.id}]\n原文全部保留`); expect(user.presentation).toEqual({ text: "使用这个资料", contextClipIds: [clip.id] });
  expect(JSON.stringify(f.calls[0]?.input)).toContain("原文全部保留"); expect(JSON.stringify(f.calls[0]?.input)).not.toContain("contextClipIds");
  expect((await f.journal.read()).find(r => r.type === "run_started")?.details.presentation).toEqual(user.presentation);
  await f.host.request("context/rename", { id: clip.id, title: "改名后资料" });
  expect((await f.host.request("session/open", { sessionId: f.id }) as any).transcript.find((i: any) => i.kind === "user").presentation).toEqual(user.presentation);
});

it("projects only exact legacy citation suffixes without changing old records", async () => {
  const f = await fixture(); const clip: any = await f.host.request("context/save", { kind: "text", text: "历史完整原文", source: { sessionId: f.id } });
  const block = `[引用资料：${clip.title}；来源会话 ${f.id}]\n${clip.text}`;
  await f.journal.append({ version: 1, id: "legacy", sessionId: f.id, timestamp: new Date().toISOString(), type: "run_started", details: { message: `请参考\n\n${block}` } });
  const path = join(f.home, "sessions", `${f.id}.jsonl`), before = await readFile(path, "utf8");
  const opened: any = await f.host.request("session/open", { sessionId: f.id });
  expect(opened.transcript.find((i: any) => i.kind === "user").presentation).toEqual({ text: "请参考", contextClipIds: [clip.id], originalText: `请参考\n\n${block}` });
  expect(await readFile(path, "utf8")).toBe(before);
  await f.host.request("context/rename", { id: clip.id, title: "changed" });
  expect((await f.host.request("session/open", { sessionId: f.id }) as any).transcript.find((i: any) => i.kind === "user").presentation).toBeUndefined();
});

it("preserves presentation for steering, queued input and journal replay", async () => {
  const f = await fixture(false, true); const clip: any = await f.host.request("context/save", { kind: "text", text: "排队完整原文" });
  const admission: any = await f.host.request("turn/start", { sessionId: f.id, message: "开始" });
  await until(() => f.calls.length === 1);
  await f.host.request("turn/steer", { sessionId: f.id, runId: admission.runId, message: "补充", contextClipIds: [clip.id] });
  await f.host.request("turn/queue", { sessionId: f.id, message: "下一轮", contextClipIds: [clip.id] });
  f.releaseNormal(); await until(() => f.events.some(e => e.method === "session/updated"));
  const records = await f.journal.read();
  expect(records.filter(r => r.type === "input_admitted").map(r => (r.details.input as any).presentation)).toEqual([
    { text: "补充", contextClipIds: [clip.id] }, { text: "下一轮", contextClipIds: [clip.id] },
  ]);
  const opened: any = await f.host.request("session/open", { sessionId: f.id });
  expect(opened.transcript.filter((i: any) => i.presentation?.contextClipIds.length).map((i: any) => i.presentation.text)).toEqual(["补充", "下一轮"]);
  expect(f.events.filter(e => e.method === "input/admitted").map(e => e.params.presentation.text)).toEqual(["补充", "下一轮"]);
  await f.host.shutdown(); const replay = new RuntimeHost({ homeDirectory: f.home, defaultWorkspace: f.cwd, providerFactory: f.factory, emit() {} }); fixtures.push({ host: replay, root: f.root });
  expect((await replay.request("session/open", { sessionId: f.id }) as any).transcript.filter((i: any) => i.presentation?.contextClipIds.length).map((i: any) => i.presentation.text)).toEqual(["补充", "下一轮"]); await replay.shutdown();
});

it("display metadata uses the existing journal text redaction boundary", () => {
  const record: any = { version: 1, id: "r", sessionId: "s", timestamp: new Date().toISOString(), type: "run_started", details: { message: "password=fake-secret", presentation: { text: "password=fake-secret", originalText: "password=fake-secret", contextClipIds: ["clip-identity"] } } };
  const saved = redactJournalRecord(record); expect(JSON.stringify(saved)).not.toContain("fake-secret"); expect((saved.details.presentation as any).contextClipIds).toEqual(["clip-identity"]);
  record.type = "input_admitted"; record.details = { input: { text: "password=fake-secret", presentation: record.details.presentation } };
  expect(JSON.stringify(redactJournalRecord(record))).not.toContain("fake-secret");
});

it("title and saved-image records remain readable by storage scanning and are never cleanup candidates", () => {
  const text = [
    { version: 1, id: "title", sessionId: "s", timestamp: "2020-01-01T00:00:00.000Z", type: "session_title_generation", details: { status: "completed", title: "保留标题" } },
    { version:1,id:"manual",sessionId:"s",timestamp:"2020-01-01T00:00:00.000Z",type:"session_title_updated",details:{title:"手动标题",source:"user"}},
    { version: 1, id: "image", sessionId: "s", timestamp: "2020-01-01T00:00:00.000Z", type: "generated_image_saved", details: { image: { assetId: "original-image" } } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n";
  expect(strictJournal(text, "s")).toHaveLength(3);
  expect(cleanJournal(text, "s", Date.now())).toEqual({ text, removed: 0 });
});
