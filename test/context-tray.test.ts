import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipStore } from "../src/context/clip-store.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { estimateItemsTokens } from "../src/runtime/context-budget.js";
import { redactJournalRecord } from "../src/runtime/journal-redaction.js";

const roots: string[] = [];
async function temporary() { const root = await mkdtemp(join(tmpdir(), "sancho-context-test-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWMwyL/2HwAEvQJ14R2QyAAAAABJRU5ErkJggg==";

it("applies existing journal redaction to new image names while preserving asset identities", () => {
  const image = { assetId: "a".repeat(64), clipId: "clip-one", bytes: 67, mimeType: "image/png", name: "api_key=fixture-private-value" };
  const record = { version: 1 as const, id: "r", sessionId: "s", timestamp: new Date().toISOString(), type: "run_started" as const, details: { runId: "run", message: "图片", images: [image] } };
  const saved = redactJournalRecord(record);
  expect(JSON.stringify(saved)).not.toContain("fixture-private-value");
  expect((saved.details.images as any[])[0].assetId).toBe(image.assetId);
  expect(image.name).toContain("fixture-private-value");
});

it("preserves selected whitespace, source and shared content through reload, remove and undo", async () => {
  const root = await temporary(), first = new ClipStore(root), text = "  function hello() {\n    return '你好 🧠';\n  }\n";
  const clip = await first.save({ kind: "text", text, source: { sessionId: "session-a", messageId: "message-a", workspace: root } });
  const second = new ClipStore(root);
  expect((await second.get(clip.id)).text).toBe(text);
  expect((await second.list())[0]?.source?.messageId).toBe("message-a");
  await second.remove(clip.id); expect(await first.list()).toEqual([]);
  expect((await first.get(clip.id)).text).toBe(text);
  await first.remove(clip.id, true); expect((await second.list())[0]?.id).toBe(clip.id);
});

it("renames card labels without changing originals/source and keeps removed cards discoverable after restart", async () => {
  const root = await temporary(), store = new ClipStore(root);
  const clip = await store.save({ kind: "text", text: "  原文\n", source: { sessionId: "source-a" } });
  await store.rename(clip.id, "  新标题  "); await store.remove(clip.id);
  const reloaded = new ClipStore(root); expect(await reloaded.list()).toEqual([]);
  expect((await reloaded.list(true))[0]).toMatchObject({ title: "新标题", text: "  原文\n", source: { sessionId: "source-a" }, removedAt: expect.any(String) });
  await expect(reloaded.rename(clip.id, "   ")).rejects.toThrow("Enter a name for the Context Tray item");
  await reloaded.remove(clip.id, true); expect((await reloaded.list())[0]?.title).toBe("新标题");
});

it("persists image originals once and resolves a sent image after removing its tray card", async () => {
  const root = await temporary(), store = new ClipStore(root);
  const a = await store.save({ kind: "image", title: "a.png", base64, mimeType: "image/png" });
  await store.save({ kind: "image", title: "b.png", base64, mimeType: "image/png" });
  expect(await readdir(join(root, "context-tray", "assets"))).toHaveLength(1);
  await store.remove(a.id);
  const resolved = await new ClipStore(root).materialize([{ role: "user", content: [{ type: "input_image", image_url: `sancho-asset://${a.image!.assetId}`, sanchoImage: a.image }] }]);
  expect(resolved[0]?.content).toEqual([{ type: "input_image", image_url: `data:image/png;base64,${base64}`, detail: "high" }]);
  expect(JSON.stringify(resolved)).not.toContain("sanchoImage");
  const input = [{ role: "user", content: [{ type: "input_image", image_url: `sancho-asset://${a.image!.assetId}`, sanchoImage: a.image }] }];
  expect(estimateItemsTokens(input)).toBeLessThan(1000);
  expect(estimateItemsTokens([{ ...input[0], content: [{ ...input[0]!.content[0], sanchoImage: { ...a.image, bytes: 20_000_000 } }] }])).toBe(estimateItemsTokens(input));
});

it("serializes concurrent saves and keeps a corrupt index visible as a failure", async () => {
  const root = await temporary(), store = new ClipStore(root);
  await Promise.all(Array.from({ length: 8 }, (_, n) => new ClipStore(root).save({ kind: "text", text: `clip ${n}` })));
  expect(await store.list()).toHaveLength(8);
  await writeFile(store.indexPath, "broken JSON");
  await expect(store.save({ kind: "text", text: "not committed" })).rejects.toThrow();
  expect(await readFile(store.indexPath, "utf8")).toBe("broken JSON");
});

it("retains image input while a queued message is recovered in a new controller", async () => {
  const root = await temporary(), journal = new FileEventJournal({ sessionId: "context-session", directory: root });
  const store = new ClipStore(root), clip = await store.save({ kind: "image", title: "one.png", base64, mimeType: "image/png" });
  const controller = new SessionController({ sessionId: "context-session", cwd: root, journal });
  await controller.admitInput({ text: "", delivery: "follow_up", images: [clip.image!] });
  const recovered = new SessionController({ sessionId: "context-session", cwd: root, journal: new FileEventJournal({ sessionId: "context-session", directory: root }) });
  await recovered.initialize(); expect(recovered.pendingInputs()[0]?.images).toEqual([clip.image]);
  await recovered.beginNextFollowUp("run-one");
  expect(JSON.stringify(recovered.history())).toContain(`sancho-asset://${clip.image!.assetId}`);
  expect(JSON.stringify(recovered.history())).not.toContain(base64);
  await expect(recovered.admitInput({ text: "", delivery: "follow_up", images: [{ ...clip.image!, assetId: "f".repeat(64) }], messageId: recovered.snapshot().userInputs[0]!.id })).rejects.toThrow("different content");
});

it("sends a real saved image and text quote through Host into a mock Provider, and restores history", async () => {
  const root = await temporary(), workspace = join(root, "workspace"); await mkdir(workspace);
  const requests: unknown[] = [], notifications: Array<{ method: string; params: any }> = [];
  const factory = () => ({ model: "context-test-model", reasoningEffort: undefined,
    setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [], authority: "bundled_fallback" as const, fetchedAt: Date.now(), stale: true }; },
    getContextLimits: async () => ({ source: "configured" as const, contextWindow: 1_000_000, identity: "fixture" }),
    async respond(request: unknown) { requests.push(structuredClone(request)); return { text: "资料已收到。", toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "资料已收到。" }] }] }; },
  });
  const host = new RuntimeHost({ homeDirectory: root, defaultWorkspace: workspace, emit: (method, params) => notifications.push({ method, params }), providerFactory: factory });
  const opened = await host.request("session/create", { cwd: workspace }) as any;
  const text = await host.request("context/save", { kind: "text", text: "  保留这段原文\n", source: { sessionId: opened.session.id, workspace } }) as any;
  const image = await host.request("context/save", { kind: "image", base64, mimeType: "image/png", title: "fixture.png" }) as any;
  await host.request("turn/start", { sessionId: opened.session.id, message: "参考资料", contextClipIds: [text.id, image.id], contextOriginalImageIds: [image.id] });
  for (let i = 0; i < 100 && !notifications.some(n => n.method === "turn/completed"); i++) await new Promise(r => setTimeout(r, 10));
  expect(notifications.some(n => n.method === "turn/completed")).toBe(true);
  const input = (requests[0] as any).input;
  expect(JSON.stringify(input)).toContain("保留这段原文");
  expect(JSON.stringify(input)).toContain(`data:image/png;base64,${base64}`);
  expect(JSON.stringify(input)).not.toContain("sancho-asset://");
  expect(JSON.stringify(input)).not.toContain("sanchoImage");
  expect(input.flatMap((item: any) => item.content ?? []).find((block: any) => block.type === "input_image").detail).toBe("auto"); // Unknown-model original mode never invents original-detail support.
  await host.request("context/remove", { id: image.id }); await host.shutdown();
  const restored = new RuntimeHost({ homeDirectory: root, defaultWorkspace: workspace, emit() {}, providerFactory: factory });
  const loaded = await restored.request("session/open", { sessionId: opened.session.id, cwd: workspace }) as any;
  expect(loaded.transcript.find((item: any) => item.kind === "user").images[0].assetId).toBe(image.image.assetId);
  expect(loaded.transcript.find((item: any) => item.kind === "user").images[0].sendOriginal).toBe(true);
  expect((await restored.request("context/image", { id: image.id }) as any).url).toBe(`data:image/png;base64,${base64}`);
  await restored.shutdown();
});

it("rejects invalid or model-incompatible image input before admission while retaining saved originals", async () => {
  const root = await temporary(), workspace = join(root, "workspace"); await mkdir(workspace);
  let calls = 0, supports = false;
  const host = new RuntimeHost({ homeDirectory: root, defaultWorkspace: workspace, emit() {}, providerFactory: () => ({
    model: "fixture", reasoningEffort: undefined, setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [], authority: "bundled_fallback" as const, fetchedAt: 0, stale: true }; },
    getContextLimits: async () => ({ source: "configured" as const, contextWindow: 100000, identity: "fixture", inputModalities: supports ? ["text", "image"] : ["text"] }),
    async respond() { calls++; return { text: "ok", toolCalls: [], outputItems: [] }; },
  }) });
  try {
    const opened = await host.request("session/create", { cwd: workspace }) as any;
    const valid = await host.request("context/save", { kind: "image", base64, title: "valid.png" }) as any;
    await expect(host.request("turn/start", { sessionId: opened.session.id, contextClipIds: [valid.id] })).rejects.toThrow("does not support images");
    supports = true;
    const invalid = await host.request("context/save", { kind: "image", base64: Buffer.from("broken pixels").toString("base64"), title: "invalid.png" }) as any;
    await expect(host.request("turn/queue", { sessionId: opened.session.id, contextClipIds: [invalid.id] })).rejects.toThrow("The original was kept");
    expect(calls).toBe(0); expect((await host.request("context/list", {}) as any[])).toHaveLength(2);
    const loaded = await host.request("session/open", { sessionId: opened.session.id }) as any;
    expect(loaded.transcript.some((item: any) => item.kind === "user")).toBe(false);
  } finally { await host.shutdown(); }
});
