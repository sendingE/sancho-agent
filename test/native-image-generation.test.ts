import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipStore } from "../src/context/clip-store.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { estimateItemsTokens } from "../src/runtime/context-budget.js";
import { prepareSummaryInput } from "../src/runtime/summary-input.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";

const roots: string[] = [];
async function temporary() { const root = await mkdtemp(join(tmpdir(), "sancho-imagegen-test-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWMwyL/2HwAEvQJ14R2QyAAAAABJRU5ErkJggg==";
const generation = { prompt: "一朵花", sessionId: "imagegen-session", callId: "gen-one", turnId: "turn-one" };

it("routes the image tool through normal permissions without an extra prompt, respects restricted/network rules, and ends on failure", async () => {
  const cwd = await temporary(), permissions = new SessionPermissionPolicy(generation.sessionId, cwd), approve = vi.fn().mockResolvedValue(true);
  permissions.setPreset("auto-edit");
  const backend = vi.fn().mockRejectedValue(new Error("fixture generation failure"));
  const tools = new BuiltinTools({ homeDirectory: cwd, permissions, imageGeneration: backend });
  const call = { callId: generation.callId, name: "generate_image", arguments: { prompt: generation.prompt }, rawArguments: JSON.stringify({ prompt: generation.prompt }) };
  const executor = (restricted = false) => new ToolExecutor({ tools, permissionPolicy: permissions, sessionId: generation.sessionId, context: { cwd, approve }, ...(restricted ? { securityProfile: "restricted" as const } : {}) });
  const result = (await executor().execute([call])).results[0]!;
  expect(result).toMatchObject({ ok: false, terminal: true }); expect(backend).toHaveBeenCalledTimes(1); expect(approve).not.toHaveBeenCalled();
  expect((await executor(true).execute([call])).results[0]!.output).toContain("restricted_profile"); expect(backend).toHaveBeenCalledTimes(1);
  permissions.setRules({ version: 1, rules: [{ id: "block", resource: "tool_network", target: "https://chatgpt.com", action: "deny" }] });
  expect((await executor().execute([call])).results[0]!.output).toContain("configured_deny"); expect(backend).toHaveBeenCalledTimes(1);
  expect(new BuiltinTools({ homeDirectory: cwd }).definitions().some(tool => tool.name === "generate_image")).toBe(false);
});

it("connects model Tool Call -> native provider -> original asset -> persisted transcript -> visual follow-up, with no auto retry after failure", async () => {
  const root = await temporary(), selected = join(root, "workspace"); await mkdir(selected); const cwd = await realpath(selected);
  const notices: Array<{ method: string; params: any }> = [], requests: any[] = []; let fail = false, generations = 0, calls = 0;
  const host = new RuntimeHost({ homeDirectory: root, defaultWorkspace: cwd, emit: (method, params) => notices.push({ method, params }), providerFactory: () => ({
    model: "image-fixture", reasoningEffort: undefined, setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] } as any; },
    getContextLimits: async () => ({ source: "configured" as const, contextWindow: 1_000_000, identity: "fixture" }),
    async generateImage() { generations++; if (fail) throw new Error("fixture failure"); return { base64, mimeType: "image/png" }; },
    async respond(request) {
      calls++; requests.push(structuredClone(request));
      if (calls === 2) return { text: "图片已生成。", toolCalls: [], outputItems: [{ role: "assistant", content: [{ type: "output_text", text: "图片已生成。" }] }] };
      const call = { callId: `image-call-${calls}`, name: "generate_image", arguments: { prompt: "一朵花" }, rawArguments: '{"prompt":"一朵花"}' };
      expect(request.tools.some(tool => tool.name === "generate_image")).toBe(true);
      return { text: "", toolCalls: [call], outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }] };
    },
  }) });
  try {
    const session = await host.request("session/create", { cwd }) as any;
    await host.request("session/permissions/set_preset", { sessionId: session.session.id, preset: "auto-edit" });
    const wait = async (count: number) => { for (let i = 0; i < 250 && notices.filter(n => ["turn/completed", "turn/failed"].includes(n.method)).length < count; i++) await new Promise(r => setTimeout(r, 5)); };
    await host.request("turn/start", { sessionId: session.session.id, message: "生成一朵花" }); await wait(1);
    expect(generations).toBe(1); expect(calls).toBe(2); expect(notices.some(n => n.method === "approval/requested")).toBe(false);
    const followup = requests[1].input.find((item: any) => item.type === "function_call_output");
    expect(followup.output.some((part: any) => part.image_url === `data:image/png;base64,${base64}`)).toBe(true);
    const opened = await host.request("session/open", { sessionId: session.session.id, cwd }) as any;
    expect(opened.transcript.find((item: any) => item.id === "generated-image-call-1").images).toHaveLength(1);
    expect(await host.request("context/list")).toEqual([]);
    fail = true; await host.request("turn/start", { sessionId: session.session.id, message: "再生成一张" }); await wait(2);
    expect(generations).toBe(2); expect(calls).toBe(3);
    const failed = await host.request("session/open", { sessionId: session.session.id, cwd }) as any;
    expect(failed.transcript.find((item: any) => item.id === "generated-image-call-3")).toMatchObject({ kind: "notice", text: expect.stringContaining("stopped without retrying") });
  } finally { await host.shutdown(); }
});

it("does not announce or journal an image as saved when original persistence fails", async () => {
  const root = await temporary(), cwd = join(root, "workspace"); await mkdir(cwd);
  const save = vi.spyOn(ClipStore.prototype, "storeImage").mockRejectedValueOnce(new Error("fixture asset disk failure"));
  let terminal: string | undefined, requests = 0;
  const host = new RuntimeHost({ homeDirectory: root, defaultWorkspace: cwd, emit: method => { if (["turn/completed", "turn/failed"].includes(method)) terminal = method; }, providerFactory: () => ({
    model: "image-fixture", reasoningEffort: undefined, setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] } as any; },
    getContextLimits: async () => ({ source: "configured" as const, contextWindow: 1_000_000, identity: "fixture" }),
    async generateImage() { return { base64, mimeType: "image/png" }; },
    async respond() { requests++; const call = { callId: "save-failure", name: "generate_image", arguments: { prompt: "花" }, rawArguments: '{"prompt":"花"}' }; return { text: "", toolCalls: [call], outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }] }; },
  }) });
  try {
    const session = await host.request("session/create", { cwd }) as any;
    await host.request("session/permissions/set_preset", { sessionId: session.session.id, preset: "auto-edit" });
    await host.request("turn/start", { sessionId: session.session.id, message: "生成花" });
    for (let i = 0; i < 200 && !terminal; i++) await new Promise(r => setTimeout(r, 5));
    expect(terminal).toBe("turn/completed"); expect(requests).toBe(1); expect(save).toHaveBeenCalledTimes(1);
    const opened = await host.request("session/open", { sessionId: session.session.id, cwd }) as any;
    expect(opened.transcript.some((item: any) => item.images?.length)).toBe(false);
    expect(opened.transcript.find((item: any) => item.kind === "notice").text).toContain("fixture asset disk failure");
  } finally { save.mockRestore(); await host.shutdown(); }
});

it("does not spend an image request when the selected model explicitly cannot receive image results", async () => {
  const root = await temporary(), cwd = join(root, "workspace"); await mkdir(cwd);
  let terminal = false, generations = 0;
  const host = new RuntimeHost({ homeDirectory: root, defaultWorkspace: cwd, emit: method => { if (method === "turn/completed") terminal = true; }, providerFactory: () => ({
    model: "text-only", reasoningEffort: undefined, setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] } as any; },
    getContextLimits: async () => ({ source: "configured" as const, contextWindow: 100000, identity: "fixture", inputModalities: ["text"] }),
    async generateImage() { generations++; return { base64, mimeType: "image/png" }; },
    async respond() { const call = { callId: "unsupported", name: "generate_image", arguments: { prompt: "花" }, rawArguments: '{"prompt":"花"}' }; return { text: "", toolCalls: [call], outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }] }; },
  }) });
  try {
    const session = await host.request("session/create", { cwd }) as any;
    await host.request("session/permissions/set_preset", { sessionId: session.session.id, preset: "auto-edit" });
    await host.request("turn/start", { sessionId: session.session.id, message: "生成花" });
    for (let i = 0; i < 200 && !terminal; i++) await new Promise(r => setTimeout(r, 5));
    expect(terminal).toBe(true); expect(generations).toBe(0);
    const opened = await host.request("session/open", { sessionId: session.session.id, cwd }) as any;
    expect(opened.transcript.find((item: any) => item.kind === "notice").text).toContain("No request was sent to the image service");
  } finally { await host.shutdown(); }
});

it("keeps generated originals independently of explicit tray cards, replays image tool outputs, and omits pixels only in summary copies", async () => {
  const root = await temporary(), selected = join(root, "workspace"); await mkdir(selected); const workspace = await realpath(selected);
  const store = new ClipStore(root), image = await store.storeImage({ base64, mimeType: "image/png", title: "生成图片.png" });
  expect(await store.list()).toEqual([]);
  const journal = new FileEventJournal({ sessionId: "imagegen-session", directory: join(root, "sessions") });
  const controller = new SessionController({ sessionId: "imagegen-session", cwd: workspace, journal });
  const call = { callId: "gen-one", name: "generate_image", arguments: { prompt: "一朵花" }, rawArguments: '{"prompt":"一朵花"}' };
  await controller.initialize(); await controller.appendUserMessage("生成一朵花");
  await controller.recordAssistantTurn({ text: "", toolCalls: [call], outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }] });
  await controller.planToolBatch([call], false); await controller.recordToolStarted(call);
  await controller.recordToolResult(call, { ok: true, output: "图片已生成。", images: [image] });
  const recovered = new SessionController({ sessionId: "imagegen-session", cwd: workspace, journal }); await recovered.initialize();
  const history = recovered.history(), wire = await store.materialize(history);
  expect(JSON.stringify(history)).toContain(`sancho-asset://${image.assetId}`);
  expect(JSON.stringify(history)).not.toContain(base64);
  expect(JSON.stringify(wire)).toContain(`data:image/png;base64,${base64}`);
  expect(JSON.stringify(wire)).not.toContain("sanchoImage");
  expect(estimateItemsTokens(history)).toBeLessThan(1000);
  const summary = prepareSummaryInput(history);
  expect(summary.preparation.replacedMediaBlocks).toBe(1);
  expect(JSON.stringify(summary.groups)).toContain("image omitted for summarization");
  expect(JSON.stringify(recovered.history())).toContain(`sancho-asset://${image.assetId}`);
  const disk = await readFile(join(root, "sessions", "imagegen-session.jsonl"), "utf8");
  expect(disk).not.toContain(base64); expect(disk).toContain(image.assetId);
  const host = new RuntimeHost({ homeDirectory: root, defaultWorkspace: workspace, emit() {} });
  try {
    const opened = await host.request("session/open", { sessionId: "imagegen-session", cwd: workspace }) as any;
    const generated = opened.transcript.find((item: any) => item.id === "generated-gen-one");
    expect(generated).toMatchObject({ kind: "assistant", text: "", images: [image] });
    const clip = await host.request("context/save", { kind: "image", image, source: { sessionId: "imagegen-session", messageId: generated.id, workspace } }) as any;
    expect(clip.source.messageId).toBe("generated-gen-one"); expect(clip.image.assetId).toBe(image.assetId);
    await host.request("context/remove", { id: clip.id });
    expect(await store.imageUrl(image)).toBe(`data:image/png;base64,${base64}`);
  } finally { await host.shutdown(); }
});
