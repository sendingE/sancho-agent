import { describe, expect, it, vi } from "vitest";
import type { JsonObject, ProviderRequest } from "../src/core/types.js";
import { apiRequestPath, prepareApiRequest, readApiStream, stripApiPrivateItems } from "../src/providers/api-wire.js";
import { redactJournalRecord } from "../src/runtime/journal-redaction.js";

const image = "data:image/png;base64,aW1hZ2U=";
const tool: ProviderRequest["tools"][number] = {
  type: "function", name: "read_file", description: "Read a file", strict: false,
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const request = (input: JsonObject[]): ProviderRequest => ({ instructions: "Help with the task.", input, sessionId: "fixture", tools: [tool] });
const result = (id: string): JsonObject => ({ type: "function_call_output", call_id: id, output: '{"ok":true,"output":"A result"}' });

function stream(...events: (JsonObject | "done")[]): ReadableStream<Uint8Array> {
  const wire = new TextEncoder().encode(events.map(event => `data: ${event === "done" ? "[DONE]" : JSON.stringify(event)}\r\n\r\n`).join(""));
  return new ReadableStream({ start(controller) {
    for (let index = 0; index < wire.length; index += 17) controller.enqueue(wire.slice(index, index + 17));
    controller.close();
  } });
}

describe("API request projections", () => {
  it("translates old tool pairs, keeps images in order, and leaves the durable history alone", () => {
    const oldId = "call_a|fc_011";
    const stored = [
      { role: "user", content: [{ type: "input_text", text: "Check this" }, { type: "input_image", image_url: image }] },
      { type: "reasoning", encrypted_content: "old-subscription-reasoning" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will check." }] },
      { type: "function_call", name: "read_file", call_id: oldId, arguments: '{"path":"README.md"}' },
      result(oldId),
    ];
    const before = structuredClone(stored);
    const messages = request(stored);
    const chat = prepareApiRequest("chat-completions", "chat", messages, { routeId: "other" });
    const anthropic = prepareApiRequest("anthropic-messages", "claude", messages, { routeId: "other" });
    const gemini = prepareApiRequest("gemini", "gemini-3.8-flash", messages, { routeId: "other" });
    const responses = prepareApiRequest("responses", "gpt", messages, { routeId: "other" });
    const id = expect.stringMatching(/^call_[a-z0-9]{32}$/);

    expect(chat.messages).toMatchObject([
      { role: "system" },
      { role: "user", content: [{ type: "text", text: "Check this" }, { type: "image_url", image_url: { url: image } }] },
      { role: "assistant", content: "I will check.", tool_calls: [{ id, function: { name: "read_file", arguments: '{"path":"README.md"}' } }] },
      { role: "tool", tool_call_id: id, content: '{"ok":true,"output":"A result"}' },
    ]);
    expect(anthropic.messages).toMatchObject([
      { role: "user", content: [{ type: "text" }, { type: "image", source: { type: "base64", media_type: "image/png" } }] },
      { role: "assistant", content: [{ type: "text" }, { type: "tool_use", id, input: { path: "README.md" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id }] },
    ]);
    expect(gemini.contents).toMatchObject([
      { role: "user", parts: [{ text: "Check this" }, { inlineData: { mimeType: "image/png" } }] },
      { role: "model", parts: [{ text: "I will check." }, {
        functionCall: { id, args: { path: "README.md" } }, thoughtSignature: "skip_thought_signature_validator",
      }] },
      { role: "user", parts: [{ functionResponse: { id, name: "read_file" } }] },
    ]);
    expect(responses.input).toMatchObject([
      { role: "user" },
      { role: "assistant" },
      { type: "function_call", call_id: id, name: "read_file" },
      { type: "function_call_output", call_id: id },
    ]);
    expect(JSON.stringify([chat, anthropic, gemini, responses])).not.toContain("old-subscription-reasoning");
    expect(stored).toEqual(before);
  });

  it("puts parallel function responses in call order before media", () => {
    const response = prepareApiRequest("gemini", "gemini-3.8-flash", request([
      { role: "user", content: "Check." },
      { type: "function_call", call_id: "left", name: "read_file", arguments: "{}" },
      { type: "function_call", call_id: "right", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "right", output: [{ type: "input_image", image_url: image }] },
      result("left"),
    ]), { routeId: "gemini" });
    expect(response.contents).toMatchObject([
      { role: "user" },
      { role: "model", parts: [
        { functionCall: { id: "left" }, thoughtSignature: "skip_thought_signature_validator" },
        { functionCall: { id: "right" } },
      ] },
      { role: "user", parts: [
        { functionResponse: { id: "left" } }, { functionResponse: { id: "right" } }, { inlineData: expect.any(Object) },
      ] },
    ]);
  });

  it.each([
    { special: "deepseek", model: "deepseek-v4-pro", plain: true, toolCall: true, tools: [tool] },
    { special: "deepseek", model: "deepseek-v4-pro", plain: false, toolCall: false, tools: [] },
    { special: "deepseek", model: "deepseek-v4-pro", plain: false, toolCall: false, tools: [tool], reasoningEffort: "none" },
    { special: "kimi", model: "kimi-k3.1-pro", plain: true, toolCall: true, tools: [] },
    { special: "xiaomi", model: "mimo-v2.6-pro", plain: false, toolCall: true, tools: [tool] },
    { special: "qwen", model: "qwen4-max", plain: false, toolCall: false, tools: [tool] },
  ])("projects empty reasoning fields only when required by $special with $tools.length available tools",
    ({ special, model, plain, toolCall, tools, reasoningEffort }) => {
      const stored = [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: [{ type: "output_text", text: "Earlier answer" }] },
        { role: "user", content: "Read a file" },
        { type: "function_call", call_id: "old-call", name: "read_file", arguments: '{"path":"README.md"}' },
        result("old-call"),
      ];
      const snapshot = structuredClone(stored);
      const wire = prepareApiRequest("chat-completions", model, { ...request(stored), tools }, { routeId: "new-route", special, ...(reasoningEffort ? { reasoningEffort } : {}) });
      const messages = wire.messages as JsonObject[];
      const assistants = messages.filter(message => message.role === "assistant");
      expect(assistants.map(message => message.reasoning_content)).toEqual([
        plain ? "" : undefined, toolCall ? "" : undefined,
      ]);
      expect(assistants[1]?.tool_calls).toMatchObject([{ id: "old-call", function: { name: "read_file", arguments: '{"path":"README.md"}' } }]);
      expect(messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "old-call", content: '{"ok":true,"output":"A result"}' });
      expect(wire).not.toHaveProperty("thinking");
      if (reasoningEffort) expect(wire.reasoning_effort).toBe(reasoningEffort);
      expect(stored).toEqual(snapshot);
    });
});

describe("API stream adapters", () => {
  it("retains native Responses items for their original route and uses fresh journal IDs", async () => {
    const onText = vi.fn();
    const finish = () => stream(
      { type: "response.output_text.delta", delta: "好的" },
      { type: "response.completed", response: { id: "response-id", status: "completed", output: [
        { type: "reasoning", id: "rs_demo", summary: [], encrypted_content: "response-proof" },
        { type: "message", id: "msg_demo", role: "assistant", content: [{ type: "output_text", text: "好的" }] },
        { type: "function_call", id: "fc_demo", call_id: "call_native", name: "read_file", arguments: "{}" },
      ] } },
    );
    const first = await readApiStream("responses", finish(), onText, { routeId: "route-a" });
    expect(first).toMatchObject({ status: "completed", text: "好的", responseId: "response-id", toolCalls: [{ name: "read_file" }] });
    expect(onText).toHaveBeenCalledExactlyOnceWith("好的");
    const second = await readApiStream("responses", finish(), undefined, { routeId: "route-a" });
    const id = first.toolCalls[0]!.callId;
    expect(second.toolCalls[0]!.callId).not.toBe(id);
    const replay = request([...first.outputItems, result(id)]);
    const current = prepareApiRequest("responses", "gpt", replay, { routeId: "route-a" });
    const other = prepareApiRequest("responses", "gpt", replay, { routeId: "route-b" });
    expect(current.input).toMatchObject([
      { type: "reasoning", encrypted_content: "response-proof" },
      { type: "message", id: "msg_demo" },
      { type: "function_call", id: "fc_demo", call_id: "call_native" },
      { type: "function_call_output", call_id: "call_native" },
    ]);
    expect(other.input).toMatchObject([
      { role: "assistant" },
      { type: "function_call", call_id: id },
      { type: "function_call_output", call_id: id },
    ]);
    expect(stripApiPrivateItems(first.outputItems)).toHaveLength(2);
    expect(JSON.stringify(other)).not.toContain("response-proof");
  });

  it("decodes Chat chunks, preserves same-route vendor reasoning, and parses final usage", async () => {
    const reply = await readApiStream("chat-completions", stream(
      { id: "reply", choices: [{ index: 0, delta: { reasoning_content: "private thought", tool_calls: [
        { index: 0, id: "call_vendor", function: { name: "read_file", arguments: '{"path":' } },
      ] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } },
      "done",
    ), undefined, { routeId: "deepseek", special: "deepseek" });
    expect(reply).toMatchObject({ status: "completed", usage: { input_tokens: 9, output_tokens: 4 },
      toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] });
    const id = reply.toolCalls[0]!.callId;
    const input = request([{ role: "user", content: "Check." }, ...reply.outputItems, result(id)]);
    const same = prepareApiRequest("chat-completions", "deepseek", input, { routeId: "deepseek", special: "deepseek" });
    const other = prepareApiRequest("chat-completions", "kimi-k3", input, { routeId: "kimi", special: "kimi" });
    expect(same.messages).toMatchObject([
      { role: "system" }, { role: "user" },
      { role: "assistant", reasoning_content: "private thought", tool_calls: [{ id: "call_vendor" }] },
      { tool_call_id: "call_vendor" },
    ]);
    expect(other.messages).toMatchObject([
      { role: "system" }, { role: "user" },
      { role: "assistant", reasoning_content: "", tool_calls: [{ id }] }, { tool_call_id: id },
    ]);
    expect(JSON.stringify(other)).not.toContain("private thought");
  });

  it("redacts private reasoning in the journal and drops a changed native sidecar during replay", async () => {
    const reply = await readApiStream("chat-completions", stream(
      { choices: [{ delta: { content: "Answered.", reasoning_content: "Authorization: Bearer fixture-secret" }, finish_reason: "stop" }] },
      "done",
    ), undefined, { routeId: "kimi", special: "kimi" });
    const journal = redactJournalRecord({
      version: 1, id: "fake", sessionId: "fake", timestamp: new Date(0).toISOString(),
      type: "assistant_turn", details: { outputItems: reply.outputItems },
    });
    expect(JSON.stringify(journal)).not.toContain("fixture-secret");
    const replay = prepareApiRequest("chat-completions", "kimi-k3", request(journal.details.outputItems as JsonObject[]),
      { routeId: "kimi", special: "kimi" });
    expect(replay.messages).toMatchObject([
      { role: "system" }, { role: "assistant", content: "Answered.", reasoning_content: "" },
    ]);
  });

  it("replays OpenRouter reasoning details intact only to the same route", async () => {
    const format = "anthropic-claude-v1";
    const reply = await readApiStream("chat-completions", stream(
      { choices: [{ delta: {
        reasoning_details: [{ type: "reasoning.text", index: 0, format, id: "thought", text: "first " }],
        reasoning: "redundant plaintext",
      } }] },
      { choices: [{ delta: { reasoning_details: [
        { type: "reasoning.text", index: 0, id: "thought", text: "second", signature: "router-proof" },
        { type: "reasoning.encrypted", index: 1, format, data: "router-encrypted" },
      ], tool_calls: [{ index: 0, id: "router-call", function: { name: "read_file", arguments: "{}" } }] },
      finish_reason: "tool_calls" }] },
    ), undefined, { routeId: "router-claude", special: "openrouter" });
    const id = reply.toolCalls[0]!.callId;
    const input = request([{ role: "user", content: "Check." }, ...reply.outputItems, result(id)]);
    const same = prepareApiRequest("chat-completions", "anthropic/claude", input, { routeId: "router-claude", special: "openrouter" });
    expect(same.messages).toMatchObject([
      { role: "system" }, { role: "user" }, {
        role: "assistant", reasoning_details: [
          { type: "reasoning.text", format, text: "first second", signature: "router-proof" },
          { type: "reasoning.encrypted", format, data: "router-encrypted" },
        ], tool_calls: [{ id: "router-call" }],
      }, { tool_call_id: "router-call" },
    ]);
    expect(JSON.stringify(same)).not.toContain("redundant plaintext");
    const different = prepareApiRequest("chat-completions", "google/gemini", input,
      { routeId: "router-gemini", special: "openrouter" });
    expect(JSON.stringify(different)).not.toMatch(/router-proof|router-encrypted|reasoning_details/);
  });

  it("keeps Anthropic tool IDs and signed blocks only for the original route", async () => {
    const reply = await readApiStream("anthropic-messages", stream(
      { type: "message_start", message: { id: "reply", usage: { input_tokens: 8, cache_read_input_tokens: 2 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Reasoned silently." } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "anthropic-proof" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_vendor", name: "read_file", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ), undefined, { routeId: "anthropic" });
    expect(reply.usage).toEqual({ input_tokens: 10, output_tokens: 3, total_tokens: 13 });
    const id = reply.toolCalls[0]!.callId;
    const input = request([{ role: "user", content: "Check." }, ...reply.outputItems, result(id)]);
    const same = prepareApiRequest("anthropic-messages", "claude", input, { routeId: "anthropic" });
    const other = prepareApiRequest("anthropic-messages", "claude", input, { routeId: "another-account" });
    expect(same.messages).toMatchObject([
      { role: "user" },
      { content: [{ type: "thinking", signature: "anthropic-proof" }, { type: "tool_use", id: "toolu_vendor", input: { path: "README.md" } }] },
      { content: [{ type: "tool_result", tool_use_id: "toolu_vendor" }] },
    ]);
    expect(other.messages).toMatchObject([
      { role: "user" },
      { content: [{ type: "tool_use", id, input: { path: "README.md" } }] },
      { content: [{ type: "tool_result", tool_use_id: id }] },
    ]);
    expect(JSON.stringify(other)).not.toContain("anthropic-proof");
  });

  it("replays Gemini's native part order and matches tool response IDs", async () => {
    const onText = vi.fn();
    const reply = await readApiStream("gemini", stream(
      { candidates: [{ index: 0, content: { parts: [{ text: "hidden", thought: true }, { text: "Checking." }] } }] },
      { candidates: [{ index: 0, content: { parts: [
        { functionCall: { id: "g-native", name: "read_file", args: { path: "README.md" } }, thoughtSignature: "gemini-proof" },
      ] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 15 } },
    ), onText, { routeId: "gemini" });
    expect(apiRequestPath("gemini", "models/gemini-3.8-flash")).toBe("models/gemini-3.8-flash:streamGenerateContent?alt=sse");
    expect(onText).toHaveBeenCalledExactlyOnceWith("Checking.");
    expect(reply.usage).toEqual({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
    const id = reply.toolCalls[0]!.callId;
    const input = request([{ role: "user", content: "Please check." }, ...reply.outputItems, result(id)]);
    const body = prepareApiRequest("gemini", "gemini-3.8-flash", input, { routeId: "gemini" });
    expect(body.contents).toMatchObject([
      { role: "user" },
      { parts: [
        { text: "hidden", thought: true },
        { text: "Checking." },
        { functionCall: { id: "g-native" }, thoughtSignature: "gemini-proof" },
      ] },
      { parts: [{ functionResponse: { id: "g-native", name: "read_file" } }] },
    ]);
  });

  it("does not return tool proposals merely because a truncated stream reached EOF", async () => {
    const invoke = (protocol: Parameters<typeof readApiStream>[0], ...events: JsonObject[]) =>
      readApiStream(protocol, stream(...events), undefined, { routeId: "broken" });
    await expect(invoke("responses", { type: "response.output_item.done", item: {
      type: "function_call", call_id: "interrupted", name: "read_file", arguments: "{}",
    } })).rejects.toThrow("before a terminal event");
    await expect(invoke("chat-completions", { choices: [{ delta: { tool_calls: [
      { index: 0, id: "interrupted", function: { name: "read_file", arguments: "{}" } },
    ] } }] })).rejects.toThrow("before a terminal event");
    await expect(invoke("anthropic-messages", { type: "message_delta", delta: { stop_reason: "tool_use" } }))
      .rejects.toThrow("before a terminal event");
    await expect(invoke("gemini", { candidates: [{ content: { parts: [{ functionCall: { name: "read_file" } }] } }] }))
      .rejects.toThrow("before a terminal event");
  });
});
