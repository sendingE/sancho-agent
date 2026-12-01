import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeHost, type RuntimeHostProvider } from "../src/runtime-host/host.js";
import type { ProviderRequest } from "../src/core/types.js";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import type { AgentJournalRecord } from "../src/runtime/types.js";

const roots: string[] = [], hosts: RuntimeHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.shutdown()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const final = () => ({ text: "Synthetic response", toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic response" }] }] });
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error("Local title condition timed out");
}
async function fixture(hold = false) {
  const root = await mkdtemp(join(tmpdir(), "sancho-local-title-")); roots.push(root);
  const home = join(root, "home"), cwd = join(root, "workspace"); await mkdir(cwd);
  const calls: ProviderRequest[] = [], events: Array<{ method: string; params: any }> = [], creations: string[] = [];
  let release: (() => void) | undefined;
  const providerFactory = (options: { model: string }): RuntimeHostProvider => {
    creations.push(options.model);
    let model = options.model;
    return { get model() { return model; }, setModel(value) { model = value; }, setReasoningEffort() {},
      async listModels() { return { models: [] }; }, async respond(request) {
        calls.push(request);
        if (hold) await new Promise<void>((resolve, reject) => { release = resolve; request.signal?.addEventListener("abort", () => reject(new Error("Synthetic stop")), { once: true }); });
        return final();
      } };
  };
  const createHost = () => { const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: cwd, providerFactory, emit: (method, params) => events.push({ method, params }) }); hosts.push(host); return host; };
  const host = createHost(), id = ((await host.request("session/create", { cwd })) as any).session.id as string;
  const journal = new FileEventJournal({ sessionId: id, directory: join(home, "sessions") });
  const send = async (message: string, extra = {}) => {
    const n = events.filter(event => event.method === "turn/completed").length;
    await host.request("turn/start", { sessionId: id, message, ...extra });
    if (!hold) await until(() => events.filter(event => event.method === "turn/completed").length > n);
  };
  const opened = async () => await host.request("session/open", { sessionId: id }) as any;
  return { root, home, cwd, host, id, journal, calls, creations, events, createHost, send, opened, release: () => release?.() };
}

it("saves and publishes the first local title without waiting for a response or creating a naming provider", async () => {
  const f = await fixture(true);
  await f.send("  First local\n  topic  ");
  await until(() => f.calls.length === 1 && f.events.some(event => event.method === "session/title_updated"));
  expect(f.events.some(event => event.method === "turn/completed")).toBe(false);
  expect((await f.opened()).session.title).toBe("First local topic");
  const first = (await f.journal.read()).find(record => record.type === "run_started")!;
  expect(first.details.sessionTitle).toEqual({ source: "first_user_message", title: "First local topic" });
  expect(f.calls[0]?.input).not.toEqual(expect.arrayContaining([expect.objectContaining({ sessionTitle: expect.anything() })]));
  expect(JSON.stringify(f.calls[0]?.input)).not.toContain("first_user_message");
  for (let i = 0; i < 3; i++) expect(await f.host.request("session/title/generate", { sessionId: f.id })).toEqual({ scheduled: false });
  expect(f.creations).toHaveLength(1); expect(f.calls).toHaveLength(1);
  await f.host.request("session/rename", { sessionId: f.id, title: "Manual while response is pending" });
  f.release(); await until(() => f.events.some(event => event.method === "turn/completed"));
  expect((await f.opened()).session.title).toBe("Manual while response is pending");
});

it("keeps the first title across later input, reopening, model changes and legacy naming requests", async () => {
  const f = await fixture(); await f.send("Keep this first topic"); await f.send("Do not rename from the second message");
  await f.host.request("config/set_model", { sessionId: f.id, model: "another-fixture" });
  expect((await f.opened()).session.title).toBe("Keep this first topic");
  await f.host.shutdown(); const before = await readFile(f.journal.filePath, "utf8");
  const second = f.createHost(); expect((await second.request("session/open", { sessionId: f.id }) as any).session.title).toBe("Keep this first topic");
  expect(await readFile(f.journal.filePath, "utf8")).toBe(before);
  const creations = f.creations.length;
  await second.request("session/title/generate", { sessionId: f.id });
  expect(f.creations).toHaveLength(creations); expect(f.calls).toHaveLength(2);
  expect((await f.journal.read()).filter(record => record.details.sessionTitle)).toHaveLength(1);
  expect((await f.journal.read()).some(record => record.type === "session_title_generation")).toBe(false);
});

it.each(["image", "text"])("keeps an attachment-only first %s input default even after later text", async kind => {
  const f = await fixture();
  const clip: any = kind === "text" ? await f.host.request("context/save", { kind, text: "Attached text must not become the session title" })
    : await f.host.request("context/save", { kind, title: "Image filename must not become the title.png", mimeType: "image/png", base64: (await readFile("build/icon.png")).toString("base64") });
  await f.send("", { contextClipIds: [clip.id] });
  expect((await f.opened()).session).toMatchObject({ title: "New session", titleIsDefault: true });
  await f.send("Later text cannot replace the attachment-only default");
  expect((await f.opened()).session).toMatchObject({ title: "New session", titleIsDefault: true });
  expect((await f.journal.read()).find(record => record.type === "run_started")?.details.sessionTitle).toEqual({ source: "first_user_message", title: null });
  expect(f.events.filter(event => event.method === "session/title_updated")).toHaveLength(0);
  expect(f.calls).toHaveLength(2);
});

it("uses only typed text with references and shortens after redaction without breaking emoji", async () => {
  const f = await fixture(), clip: any = await f.host.request("context/save", { kind: "text", text: "ATTACHMENT_BODY_UNRELATED_TO_TITLE" });
  const message = "👩‍💻".repeat(50) + " api_key=synthetic-private-value";
  await f.send(message, { contextClipIds: [clip.id] });
  expect((await f.opened()).session.title).toBe("👩‍💻".repeat(41) + "…");
  expect(JSON.stringify((await f.journal.read()).find(record => record.type === "run_started")?.details.sessionTitle)).not.toContain("synthetic-private-value");
  const second: any = await f.host.request("session/create", { cwd: f.cwd });
  await f.host.request("turn/start", { sessionId: second.session.id, message: "api_key=" + "s".repeat(70) });
  await until(async () => (await f.host.request("session/open", { sessionId: second.session.id }) as any).session.title.includes("REDACTED"));
  expect((await f.host.request("session/open", { sessionId: second.session.id }) as any).session.title).toBe("api_key=[REDACTED]");
});

it("does not include expanded reference text in a short typed title or change the model input", async () => {
  const f = await fixture(), clip: any = await f.host.request("context/save", { kind: "text", text: "ATTACHMENT_BODY_UNRELATED_TO_TITLE" });
  await f.send("Typed topic", { contextClipIds: [clip.id] });
  expect((await f.opened()).session.title).toBe("Typed topic");
  expect(JSON.stringify(f.calls[0]?.input)).toContain("ATTACHMENT_BODY_UNRELATED_TO_TITLE");
  expect(JSON.stringify(f.calls[0]?.input)).not.toContain("sessionTitle");
});

it("does not choose a second title when the saved first queued input is cancelled", async () => {
  const journal = new MemoryEventJournal("cancelled-first"), controller = new SessionController({ journal, sessionId: journal.sessionId, cwd: "/fixture" });
  const first = await controller.admitInput({ text: "First saved topic", delivery: "follow_up" });
  await controller.cancelInput(first.messageId);
  await controller.beginRun("later", "Later input must not rename");
  const titles = (await journal.read()).filter(record => record.details.sessionTitle);
  expect(titles).toHaveLength(1);
  expect(titles[0]?.details.sessionTitle).toEqual({ source: "first_user_message", title: "First saved topic" });
});

it("preserves a manual name saved before the first input and after a local name", async () => {
  const f = await fixture(); await f.host.request("session/rename", { sessionId: f.id, title: "Manual before input" });
  await f.send("First text"); expect((await f.opened()).session.title).toBe("Manual before input");
  await f.host.request("session/rename", { sessionId: f.id, title: "Manual after input" });
  await f.send("Second text"); expect((await f.opened()).session.title).toBe("Manual after input");
  expect(f.calls).toHaveLength(2); expect(f.events.filter(event => event.method === "session/title_updated").map(event => event.params.title)).toEqual(["Manual before input", "Manual after input"]);
});

it("does not broadcast a newer local name over another Host's prior manual name", async () => {
  const f = await fixture(), b = f.createHost(); await b.request("session/open", { sessionId: f.id });
  await b.request("session/rename", { sessionId: f.id, title: "Cross Host manual" });
  await f.send("First input must respect the saved manual name");
  await f.host.shutdown(); await b.shutdown();
  expect(f.events.filter(event => event.method === "session/title_updated").map(event => event.params.title)).toEqual(["Cross Host manual"]);
  expect((await f.createHost().request("session/open", { sessionId: f.id }) as any).session.title).toBe("Cross Host manual");
});

it("keeps the true first input when two Hosts both opened an initially empty session", async () => {
  const f = await fixture(), b = f.createHost(); await b.request("session/open", { sessionId: f.id });
  await f.send("Actual first title");
  const count = f.events.filter(event => event.method === "turn/completed").length;
  await b.request("turn/start", { sessionId: f.id, message: "Stale Host second input" });
  await until(() => f.events.filter(event => event.method === "turn/completed").length > count);
  await f.host.shutdown(); await b.shutdown();
  expect((await f.journal.read()).filter(record => record.details.sessionTitle)).toHaveLength(1);
  expect(f.events.filter(event => event.method === "session/title_updated").every(event => event.params.title === "Actual first title")).toBe(true);
});

it.each(["manual", "generated", "fallback", "failed"])("preserves a legacy %s title without backfilling or a naming call", async source => {
  const f = await fixture(); await f.host.shutdown();
  const records: AgentJournalRecord[] = await f.journal.read();
  records.push({ version: 1, id: "old-input", sessionId: f.id, timestamp: "2026-11-01T00:00:00.000Z", type: "run_started", details: { message: "Original legacy fallback" } });
  records.push({ version: 1, id: "old-end", sessionId: f.id, timestamp: "2026-11-01T00:00:01.000Z", type: "run_completed", details: {} });
  if (source !== "fallback") records.push({ version: 1, id: "old-title", sessionId: f.id, timestamp: "2026-11-01T00:00:02.000Z", type: source === "manual" ? "session_title_updated" : "session_title_generation", details: source === "failed" ? { status: "failed" } : { title: "Preserved legacy title", ...(source === "manual" ? { source: "user" } : { status: "completed" }) } });
  const original = records.map(record => JSON.stringify(record)).join("\n") + "\n"; await writeFile(f.journal.filePath, original);
  const reopened = f.createHost(); const title = ["fallback", "failed"].includes(source) ? "Original legacy fallback" : "Preserved legacy title";
  expect((await reopened.request("session/open", { sessionId: f.id }) as any).session.title).toBe(title);
  await reopened.request("session/title/generate", { sessionId: f.id });
  expect(await readFile(f.journal.filePath, "utf8")).toBe(original); expect(f.calls).toHaveLength(0);
});

it("does not rename after a synthetic account switch or create an auxiliary provider request", async () => {
  const f = await fixture(); await f.send("Account-independent local title");
  // The clean release baseline and the pending connection-owner refactor use
  // different credential owners. Both paths stay fully synthetic.
  const host = f.host as any, official = host.connections?.official ?? host.authStore;
  const login = host.connections?.official ?? host.oauth;
  let account = "fixture-account-a";
  vi.spyOn(official, "read").mockImplementation(async () => ({ signedIn: true, planAccess: true, accountId: account, expiresAt: Date.now() + 60_000, email: "fixture@example.invalid" }));
  vi.spyOn(login, "login").mockImplementation(async () => { account = "fixture-account-b"; return {}; });
  await f.host.request("auth/login", { newAccount: true });
  await until(() => f.events.some(event => event.method === "auth/changed" && event.params.accountId === account));
  const events = f.events.filter(event => event.method === "session/title_updated").length;
  await f.host.request("session/title/generate", { sessionId: f.id }); await f.send("Message on the new synthetic account");
  expect((await f.opened()).session.title).toBe("Account-independent local title");
  expect(f.events.filter(event => event.method === "session/title_updated")).toHaveLength(events);
  expect(f.calls).toHaveLength(2);
});

it("starts a fresh local title only after an explicit history reset", async () => {
  const f = await fixture(); await f.send("Before explicit reset");
  await f.host.request("session/reset", { sessionId: f.id });
  expect((await f.opened()).session).toMatchObject({ title: "New session", titleIsDefault: true });
  await f.send("After explicit reset");
  expect((await f.opened()).session.title).toBe("After explicit reset");
  expect((await f.journal.read()).filter(record => record.details.sessionTitle)).toHaveLength(1);
  expect(f.calls).toHaveLength(2);
});

it("saves a queued first input's title before that input runs", async () => {
  const f = await fixture();
  await f.host.request("turn/queue", { sessionId: f.id, message: "Saved queued topic" });
  expect((await f.opened()).session.title).toBe("Saved queued topic");
  expect(f.calls).toHaveLength(0);
});

it("has no independent title write that could fail after input acknowledgement", async () => {
  class NoTitleWriteJournal extends MemoryEventJournal {
    override async append(record: AgentJournalRecord) {
      if (record.type.startsWith("session_title_")) throw new Error("A separate title write must never be attempted");
      await super.append(record);
    }
  }
  const journal = new NoTitleWriteJournal("atomic-input"), controller = new SessionController({ journal, sessionId: journal.sessionId, cwd: "/fixture" });
  await controller.beginRun("run", "Atomic local title");
  expect((await journal.read()).find(record => record.type === "run_started")?.details.sessionTitle).toEqual({ source: "first_user_message", title: "Atomic local title" });
  expect(controller.snapshot().conversation).toEqual([{ role: "user", content: [{ type: "input_text", text: "Atomic local title" }] }]);
});

it("never exposes a title when the first input append failed", async () => {
  class FailedInputJournal extends MemoryEventJournal {
    override async append(record: AgentJournalRecord) { if (record.type === "run_started") throw new Error("Synthetic disk failure"); await super.append(record); }
  }
  const journal = new FailedInputJournal("failed-input"), controller = new SessionController({ journal, sessionId: journal.sessionId, cwd: "/fixture" });
  await expect(controller.beginRun("run", "Unsaved title")).rejects.toMatchObject({ info: { code: "journal_write_failed", eventType: "run_started" } });
  expect((await journal.read()).some(record => record.details.sessionTitle)).toBe(false);
  expect(controller.snapshot().conversation).toEqual([]);
});
