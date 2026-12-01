import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SettingsStore } from "../src/config/settings-store.js";
import { ConnectedApiProvider } from "../src/providers/connected-provider.js";
import { ProviderKeyStore } from "../src/providers/provider-key-store.js";
import { apiProviderPresets } from "../src/providers/provider-presets.js";
import { RuntimeHost } from "../src/runtime-host/host.js";

const firstModel = apiProviderPresets.qwen.defaultModel;
const secondModel = apiProviderPresets.anthropic.defaultModel;
const thinkingModel = apiProviderPresets.deepseek.defaultModel;

function sse(events: Array<Record<string, unknown> | "[DONE]">): Response {
  return new Response(events.map((event) => `data: ${event === "[DONE]" ? event : JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

it("fills missing API limits without expanding the account catalog or carrying a long-context choice to another model", async () => {
  const fetchModels = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
    { id: "gpt-6.2-sol", context_window: 500_000, max_output_tokens: 65_536 },
  ] }));
  const provider = new ConnectedApiProvider(
    "openai", "gpt-6.2-sol", async () => ({ key: "fixture-only-key", identity: "fixture-account" }), {}, fetchModels,
  );
  expect((await provider.listModels()).models.map(model => model.id)).toEqual(["gpt-6.2-sol"]);
  const standard = await provider.getContextLimits();
  expect(standard).toMatchObject({
    source: "account_live", contextWindow: 500_000, maxInputTokens: 922_000, maxOutputTokens: 65_536,
    standardPriceInputLimit: 272_000,
  });
  provider.setLongContext(true);
  const full = await provider.getContextLimits();
  expect(full).not.toHaveProperty("standardPriceInputLimit");
  expect(full.identity).not.toBe(standard.identity);
  provider.setLongContext(false);
  expect((await provider.getContextLimits()).identity).toBe(standard.identity);
  provider.setLongContext(true);
  provider.setModel("gpt-6.1-terra");
  expect(provider.longContext).toBe(false);
  expect(await provider.getContextLimits()).toMatchObject({ source: "bundled", contextWindow: 1_050_000, standardPriceInputLimit: 272_000 });
  expect(fetchModels).toHaveBeenCalledTimes(1);
});

it("keeps the local tool result across protocol switching and restart without running the tool twice", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-provider-replay-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const nativeFileRead = process.platform === "darwin";
  const fileMarker = "VERIFY_CROSS_PROTOCOL_381";
  // Outside macOS the production sandbox refuses execution. The provider
  // adapters should preserve that real tool result just as they preserve a read.
  const resultText = nativeFileRead ? fileMarker : "Other platforms refuse execution without falling back to host commands";
  await mkdir(workspace);
  await writeFile(join(workspace, "README.md"), `Persisted tool result: ${fileMarker}`);
  const keys = new ProviderKeyStore(home, { get: async () => Buffer.alloc(32, 42) });
  const settings = new SettingsStore(home);
  const events: Array<{ method: string; value: any }> = [];
  const sent: Array<{ url: string; headers: Headers; body: any }> = [];
  const apiFetch: typeof fetch = vi.fn(async (input, init) => {
    const url = String(input);
    if (init?.method !== "POST") {
      if (url === apiProviderPresets.deepseek.modelsUrl) return Response.json({ data: [{ id: thinkingModel }] });
      expect(url).toBe(apiProviderPresets.anthropic.modelsUrl);
      return Response.json({ data: [{ id: secondModel, display_name: "Claude fixture" }], has_more: false });
    }
    const body = JSON.parse(String(init.body));
    const headers = new Headers(init.headers);
    sent.push({ url, headers, body });
    if (url === apiProviderPresets.qwen.inferenceUrl) {
      const toolMessage = body.messages.find((message: { role: string }) => message.role === "tool");
      return toolMessage
        ? sse([{ choices: [{ delta: { content: "The local tool returned a result." }, finish_reason: "stop" }] }, "[DONE]"])
        : sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "old_c0", type: "function",
            function: { name: "read_file", arguments: '{"path":"README.md"}' } }] }, finish_reason: "tool_calls" }] }, "[DONE]"]);
    }
    if (url === apiProviderPresets.deepseek.inferenceUrl) {
      return sse([{ choices: [{ delta: { content: "The original tool result is still here." }, finish_reason: "stop" }] }, "[DONE]"]);
    }
    expect(url).toBe(apiProviderPresets.anthropic.inferenceUrl);
    return sse([
      { type: "message_start", message: { id: "claude-message", usage: { input_tokens: 50, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The prior file result is available." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ]);
  });
  const makeHost = () => new RuntimeHost({
    homeDirectory: home, defaultWorkspace: workspace, settingsStore: settings, providerKeys: keys, apiFetch,
    emit: (method, value) => { events.push({ method, value }); },
  });
  let host = makeHost();
  try {
    await host.request("providers/save_key", { provider: "qwen", key: "fixture-only-qwen" });
    await host.request("providers/save_key", { provider: "anthropic", key: "fixture-only-anthropic" });
    await host.request("providers/save_key", { provider: "deepseek", key: "fixture-only-deepseek" });
    await settings.setModel(firstModel, "qwen");
    const opened = await host.request("session/create", { cwd: workspace }) as { session: { id: string } };
    const sessionId = opened.session.id;
    const snapshot = async () => await host.request("session/open", { sessionId }) as any;
    const complete = async (runId: string) => {
      await vi.waitFor(() => {
        const terminal = events.find(event => event.value?.runId === runId && /^turn\/(completed|failed|aborted)$/.test(event.method));
        expect(terminal).toBeDefined();
        expect(terminal?.method, JSON.stringify(terminal?.value)).toBe("turn/completed");
      }, { timeout: 5000 });
    };
    const first = await host.request("turn/start", { sessionId, message: "Read README.md." }) as { runId: string };
    await vi.waitFor(async () => {
      const requests = events.filter(item => item.method === "approval/requested" && item.value.sessionId === sessionId);
      for (const { value } of requests.splice(0, 1)) {
        events.splice(events.findIndex(item => item.value === value), 1);
        await host.request("approval/respond", { approvalId: value.approvalId, choice: "once" });
      }
      expect(sent).toHaveLength(2);
    }, { timeout: 5000 });
    await complete(first.runId);
    const firstToolResult = sent[1]?.body.messages.find((message: { role: string }) => message.role === "tool");
    expect(firstToolResult).toBeDefined();
    expect(JSON.parse(firstToolResult.content)).toMatchObject({ ok: nativeFileRead, output: expect.stringContaining(resultText) });
    const prior = (await snapshot()).state.conversation;
    const journalPath = join(home, "sessions", `${sessionId}.jsonl`);
    const beforeSwitch = await readFile(journalPath, "utf8");
    expect(await host.request("config/set_model", { sessionId, provider: "anthropic", model: secondModel }))
      .toMatchObject({ provider: "anthropic", model: secondModel, historyReset: false });
    expect((await snapshot()).state.conversation).toEqual(prior);
    expect(await readFile(journalPath, "utf8")).toBe(beforeSwitch);
    await host.shutdown();
    host = makeHost();
    expect((await snapshot()).config).toMatchObject({ provider: "anthropic", model: secondModel });
    const next = await host.request("turn/start", { sessionId, message: "What did the file say?" }) as { runId: string };
    await complete(next.runId);
    expect(sent).toHaveLength(3);
    const messages = sent[2]?.body.messages;
    const call = messages.flatMap((message: any) => message.content).find((part: any) => part.type === "tool_use");
    const result = messages.flatMap((message: any) => message.content).find((part: any) => part.type === "tool_result");
    expect(call).toMatchObject({ name: "read_file", input: { path: "README.md" } });
    expect(result.tool_use_id).toBe(call.id);
    expect(result.is_error === true).toBe(!nativeFileRead);
    expect(JSON.stringify(result.content)).toContain(resultText);
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer fixture-only-qwen");
    expect(sent[2]?.headers.get("x-api-key")).toBe("fixture-only-anthropic");
    expect(sent[2]?.headers.has("authorization")).toBe(false);

    const beforeThinkingSwitch = await readFile(journalPath, "utf8");
    await host.request("config/set_model", { sessionId, provider: "deepseek", model: thinkingModel });
    expect(await readFile(journalPath, "utf8")).toBe(beforeThinkingSwitch);
    const continued = await host.request("turn/start", { sessionId, message: "Continue with the file result." }) as { runId: string };
    await complete(continued.runId);
    expect(sent).toHaveLength(4);
    const thinkingRequest = sent[3]?.body;
    expect(thinkingRequest.thinking?.type).not.toBe("disabled");
    expect(thinkingRequest.reasoning_effort).not.toBe("none");
    expect(thinkingRequest.tools.length).toBeGreaterThan(0);
    const assistants = thinkingRequest.messages.filter((message: any) => message.role === "assistant");
    expect(assistants.length).toBeGreaterThan(1);
    expect(assistants.every((message: any) => message.reasoning_content === "")).toBe(true);
    const foreignCall = thinkingRequest.messages.find((message: any) => message.role === "assistant" && message.tool_calls?.length);
    expect(foreignCall.reasoning_content).toBe("");
    expect(thinkingRequest.messages).toContainEqual(expect.objectContaining({
      role: "tool", tool_call_id: foreignCall.tool_calls[0].id, content: expect.stringContaining(resultText),
    }));

    const after = await readFile(journalPath, "utf8");
    expect(after.startsWith(beforeSwitch)).toBe(true);
    expect(after.split("\n").filter((line) => line && JSON.parse(line).type === "tool_execution_started")).toHaveLength(1);
    expect(after).not.toContain("fixture-only");
    expect(await readFile(join(home, "model-provider-keys.json"), "utf8")).not.toContain("fixture-only");
  } finally {
    await host.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

it("does not reuse another API key during the same turn", async () => {
  let credential = { key: "fixture-before", identity: "version-before" };
  const requestFetch = vi.fn<typeof fetch>(async (_input, init) => {
    expect(init?.method).toBe("POST");
    return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"]);
  });
  const provider = new ConnectedApiProvider("qwen", firstModel, async () => credential, {}, requestFetch);
  const signal = new AbortController().signal;
  const input = { instructions: "", tools: [], input: [{ role: "user", content: "Read the old tool result." }], sessionId: "fixture" };
  await expect(provider.respond({ ...input, signal })).resolves.toMatchObject({ text: "ok" });
  credential = { key: "fixture-after", identity: "version-after" };
  await expect(provider.respond({ ...input, signal })).rejects.toThrow("API key changed during this turn");
  expect(requestFetch).toHaveBeenCalledTimes(1);
  await expect(provider.respond({ ...input, signal: new AbortController().signal })).resolves.toMatchObject({ text: "ok" });
  expect(new Headers(requestFetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe("Bearer fixture-after");
});
