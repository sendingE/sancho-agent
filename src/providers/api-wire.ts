import { createHash, randomUUID } from "node:crypto";
import type { JsonObject, ProviderRequest, ProviderTurn, ToolCall } from "../core/types.js";
import { LocalCallbackError, ProviderError } from "../runtime/provider-error.js";

export type ApiProtocol = "responses" | "chat-completions" | "anthropic-messages" | "gemini";
type ReplayOptions = { routeId: string; special?: string };
type RequestOptions = ReplayOptions & { reasoningEffort?: string; maxOutputTokens?: number };
type TextDelta = ((delta: string) => void) | undefined;

type Content =
  | { type: "text"; text: string }
  | { type: "image"; url: string; detail?: string };
type HistoryCall = { id: string; name: string; rawArguments: string };
type HistoryResult = { id: string; content: Content[] };
type HistoryItem =
  | { role: "user" | "system"; content: Content[] }
  | { role: "assistant"; content: Content[]; calls: HistoryCall[]; native?: JsonObject }
  | { role: "tool"; results: HistoryResult[] };

const OMITTED_IMAGE = "[Image cannot be represented by this API.]";

export function apiRequestPath(protocol: ApiProtocol, model: string): string {
  switch (protocol) {
    case "responses": return "responses";
    case "chat-completions": return "chat/completions";
    case "anthropic-messages": return "messages";
    case "gemini": return `models/${encodeURIComponent(model.replace(/^models\//, ""))}:streamGenerateContent?alt=sse`;
  }
}

export function stripApiPrivateItems(input: JsonObject[]): JsonObject[] {
  return input.filter(item => !isReplayItem(item));
}

export function prepareApiRequest(
  protocol: ApiProtocol, model: string, request: ProviderRequest, options: RequestOptions,
): JsonObject {
  const history = projectHistory(request.input, protocol, options.routeId);
  switch (protocol) {
    case "responses":
      return {
        model, stream: true, store: false, instructions: request.instructions,
        input: responsesInput(history),
        ...(request.tools.length ? { tools: request.tools } : {}),
        ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
        ...(options.special === undefined || options.special === "openai" ? { include: ["reasoning.encrypted_content"] } : {}),
      };
    case "chat-completions":
      return {
        model, stream: true,
        messages: chatMessages(history, model, request, options),
        ...(request.tools.length ? { tools: request.tools.map(({ type, name, description, parameters }) => ({
          type, function: { name, description, parameters },
        })) } : {}),
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      };
    case "anthropic-messages":
      return {
        model, stream: true, max_tokens: options.maxOutputTokens ?? 8192,
        system: systemText(history, request.instructions),
        messages: anthropicMessages(history),
        ...(request.tools.length ? { tools: request.tools.map(({ name, description, parameters }) => ({
          name, description, input_schema: parameters,
        })) } : {}),
      };
    case "gemini":
      return {
        systemInstruction: { parts: [{ text: systemText(history, request.instructions) }] },
        contents: geminiContents(history, model),
        ...(request.tools.length ? { tools: [{ functionDeclarations: request.tools.map(({ name, description, parameters }) => ({
          name, description, parametersJsonSchema: parameters,
        })) }] } : {}),
      };
  }
}

function record(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function records(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.flatMap(value => {
    const item = record(value);
    return item ? [item] : [];
  }) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function contentOf(value: unknown): Content[] {
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  return records(value).flatMap((part): Content[] => {
    if (["input_text", "output_text", "text"].includes(String(part.type)) && typeof part.text === "string") {
      return [{ type: "text", text: part.text }];
    }
    if (part.type === "refusal" && typeof part.refusal === "string") return [{ type: "text", text: part.refusal }];
    if (part.type === "input_image" && typeof part.image_url === "string") {
      if (part.image_url.startsWith("sancho-asset://")) throw new Error("The image was not prepared before the provider request.");
      return [{
        type: "image", url: part.image_url,
        ...(typeof part.detail === "string" && part.detail !== "original" ? { detail: part.detail } : {}),
      }];
    }
    return [];
  });
}

function visibleText(content: Content[]): string {
  return content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
}

function projectHistory(input: JsonObject[], protocol: ApiProtocol, routeId: string): HistoryItem[] {
  const history: HistoryItem[] = [];
  let assistant: Extract<HistoryItem, { role: "assistant" }> | undefined;
  let assistantSealed = false;
  let rawAssistant: JsonObject[] = [];
  let results: HistoryResult[] = [];

  function flushAssistant(): void {
    if (!assistant) return;
    // Keep completed pairs together even if the preceding assistant output was partly compacted.
    // An interrupted call with no persisted result must never be replayed as a new request to run it.
    const outputById = new Map(results.map(result => [result.id, result]));
    const calls = assistant.calls.filter(call => outputById.has(call.id));
    const native = calls.length === assistant.calls.length ? assistant.native : undefined;
    if (assistant.content.length || calls.length) history.push({
      role: "assistant", content: assistant.content, calls, ...(native ? { native } : {}),
    });
    const paired = calls.map(call => outputById.get(call.id)!);
    if (paired.length) history.push({ role: "tool", results: paired });
    assistant = undefined;
    assistantSealed = false;
    rawAssistant = [];
    results = [];
  }

  for (const item of input) {
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const id = text(item.call_id);
      if (assistant && id && !results.some(result => result.id === id)) results.push({ id, content: contentOf(item.output) });
      continue;
    }
    if (item.type === "reasoning") {
      const native = readReplayItem(item, protocol, routeId, rawAssistant);
      if (assistant && native) assistant.native = native;
      if (assistant && isReplayItem(item)) assistantSealed = true;
      continue;
    }
    if (item.role === "assistant" || item.type === "function_call" || item.type === "custom_tool_call") {
      if (results.length || assistantSealed) flushAssistant();
      assistant ??= { role: "assistant", content: [], calls: [] };
      rawAssistant.push(item);
      if (item.role === "assistant") {
        assistant.content.push(...contentOf(item.content));
      } else if (typeof item.call_id === "string" && typeof item.name === "string"
        && !assistant.calls.some(call => call.id === item.call_id)) {
        assistant.calls.push({ id: item.call_id, name: item.name, rawArguments: item.type === "custom_tool_call"
          ? JSON.stringify({ input: text(item.input) }) : text(item.arguments) || "{}" });
      }
      continue;
    }
    if (["user", "system", "developer"].includes(String(item.role))) {
      flushAssistant();
      const content = contentOf(item.content);
      if (content.length) history.push({ role: item.role === "user" ? "user" : "system", content });
    }
  }
  flushAssistant();
  return history;
}

function isReplayItem(item: JsonObject): boolean {
  return item.type === "reasoning" && record(item.sanchoApiReplay) !== undefined;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function historyFingerprint(items: JsonObject[]): string {
  return digest(JSON.stringify(items.map(item => item.type === "function_call"
    ? [item.type, item.call_id, item.name, item.arguments] : [item.role, contentOf(item.content)])));
}

function replayItem(protocol: ApiProtocol, routeId: string, items: JsonObject[], native: JsonObject): JsonObject {
  const value = JSON.stringify(native);
  return {
    type: "reasoning",
    sanchoApiReplay: { protocol, routeId, historyHash: historyFingerprint(items), valueHash: digest(value) },
    // Known reasoning summaries already participate in journal redaction and are omitted from compaction input.
    summary: [{ type: "summary_text", text: value }],
  };
}

function readReplayItem(item: JsonObject, protocol: ApiProtocol, routeId: string, items: JsonObject[]): JsonObject | undefined {
  const metadata = record(item.sanchoApiReplay);
  if (!metadata || metadata.protocol !== protocol || metadata.routeId !== routeId
    || metadata.historyHash !== historyFingerprint(items)) return undefined;
  const value = text(records(item.summary)[0]?.text);
  if (!value || metadata.valueHash !== digest(value)) return undefined;
  try { return record(JSON.parse(value)); } catch { return undefined; }
}

function internalCallId(): string {
  // Do not let upstream call IDs or per-response tool positions collide across the journal.
  return `call_${randomUUID().replaceAll("-", "")}`;
}

function wireCallId(id: string): string {
  return /^[a-zA-Z0-9_-]{1,40}$/.test(id) ? id : `call_${digest(id).slice(0, 32)}`;
}

function argumentsObject(value: string): JsonObject {
  try { return record(JSON.parse(value)) ?? {}; } catch { return {}; }
}

function systemText(history: HistoryItem[], instructions: string): string {
  return [instructions, ...history.flatMap(item => item.role === "system" ? [visibleText(item.content)] : [])]
    .filter(Boolean).join("\n\n");
}

function responsesContent(content: Content[], role: string): JsonObject[] {
  return content.map(part => part.type === "text"
    ? { type: role === "assistant" ? "output_text" : "input_text", text: part.text,
      ...(role === "assistant" ? { annotations: [] } : {}) }
    : { type: "input_image", image_url: part.url, ...(part.detail ? { detail: part.detail } : {}) });
}

function responsesInput(history: HistoryItem[]): JsonObject[] {
  const ids = new Map<string, string>();
  return history.flatMap((item): JsonObject[] => {
    if (item.role === "assistant") {
      const entries = records(item.native?.entries);
      const nativeCalls = entries.filter(entry => entry.type === "function_call");
      if (entries.length && item.calls.length === nativeCalls.length) {
        item.calls.forEach((call, index) => ids.set(call.id, text(nativeCalls[index]?.call_id) || wireCallId(call.id)));
        return entries;
      }
      return [
        ...(item.content.length ? [{ role: "assistant", content: responsesContent(item.content, "assistant") }] : []),
        ...item.calls.map(call => ({ type: "function_call", call_id: wireCallId(call.id), name: call.name, arguments: call.rawArguments })),
      ];
    }
    if (item.role === "tool") return item.results.map(result => ({
      type: "function_call_output", call_id: ids.get(result.id) ?? wireCallId(result.id),
      output: result.content.some(part => part.type === "image") ? responsesContent(result.content, "user") : visibleText(result.content),
    }));
    const role = item.role === "system" ? "developer" : "user";
    return [{ role, content: responsesContent(item.content, role) }];
  });
}

function chatContent(content: Content[]): string | JsonObject[] {
  if (content.every(part => part.type === "text")) return visibleText(content);
  return content.map(part => part.type === "text" ? { type: "text", text: part.text }
    : { type: "image_url", image_url: { url: part.url, ...(part.detail ? { detail: part.detail } : {}) } });
}

function chatMessages(history: HistoryItem[], model: string, request: ProviderRequest, options: RequestOptions): JsonObject[] {
  const { special, reasoningEffort } = options;
  const messages: JsonObject[] = request.instructions ? [{ role: "system", content: request.instructions }] : [];
  const ids = new Map<string, string>();
  for (const item of history) {
    if (item.role === "assistant") {
      const preserveReasoning = (special === "deepseek" && reasoningEffort !== "none") || special === "kimi" || special === "xiaomi";
      const reasoning = typeof item.native?.reasoning === "string" ? item.native.reasoning : undefined;
      // These routes require the field in specific histories. Foreign reasoning
      // cannot be replayed, so include an empty string in the outgoing copy only.
      const requiresReasoningField = (special === "deepseek" && request.tools.length > 0)
        || (special === "kimi" && /^kimi-k3(?:[.-]|$)/i.test(model))
        || (special === "xiaomi" && /^mimo-v2\.6(?:[.-]|$)/i.test(model) && item.calls.length > 0);
      const routerDetails = special === "openrouter" ? records(item.native?.details) : [];
      const nativeIds = Array.isArray(item.native?.callIds) && item.native.callIds.length === item.calls.length
        ? item.native.callIds : [];
      messages.push({
        role: "assistant", content: visibleText(item.content) || (special === "deepseek" ? "" : null),
        ...(item.calls.length ? { tool_calls: item.calls.map((call, index) => {
          const id = text(nativeIds[index]) || wireCallId(call.id);
          ids.set(call.id, id);
          return { id, type: "function", function: { name: call.name, arguments: call.rawArguments } };
        }) } : {}),
        ...(preserveReasoning && (reasoning !== undefined || requiresReasoningField) ? { reasoning_content: reasoning ?? "" } : {}),
        ...(routerDetails.length ? { reasoning_details: routerDetails }
          : special === "openrouter" && reasoning !== undefined ? { reasoning } : {}),
      });
    } else if (item.role === "tool") {
      const images: Content[] = [];
      for (const result of item.results) {
        const resultImages = result.content.filter(part => part.type === "image");
        messages.push({ role: "tool", tool_call_id: ids.get(result.id) ?? wireCallId(result.id),
          content: visibleText(result.content) + (resultImages.length ? "\n[Images follow the tool results.]" : "") });
        images.push(...resultImages);
      }
      if (images.length) messages.push({ role: "user", content: chatContent(images) });
    } else {
      messages.push({ role: item.role, content: item.role === "system" ? visibleText(item.content) : chatContent(item.content) });
    }
  }
  return messages;
}

function inlineImage(url: string): { mimeType: string; data: string } | undefined {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=]+)$/.exec(url);
  return match?.[1] && match[2] ? { mimeType: match[1], data: match[2] } : undefined;
}

function anthropicContent(content: Content[]): JsonObject[] {
  return content.map(part => {
    if (part.type === "text") return { type: "text", text: part.text };
    const data = inlineImage(part.url);
    if (data) return { type: "image", source: { type: "base64", media_type: data.mimeType, data: data.data } };
    if (/^https?:\/\//i.test(part.url)) return { type: "image", source: { type: "url", url: part.url } };
    return { type: "text", text: OMITTED_IMAGE };
  });
}

function isErrorResult(content: Content[]): boolean {
  try { return record(JSON.parse(visibleText(content)))?.ok === false; } catch { return false; }
}

function anthropicMessages(history: HistoryItem[]): JsonObject[] {
  const ids = new Map<string, string>();
  const messages: { role: string; content: JsonObject[] }[] = [];
  function add(role: string, content: JsonObject[]): void {
    if (!content.length) return;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else messages.push({ role, content });
  }
  for (const item of history) {
    if (item.role === "assistant") {
      const blocks = records(item.native?.blocks);
      const calls = blocks.filter(block => block.type === "tool_use");
      if (blocks.length && calls.length === item.calls.length) {
        item.calls.forEach((call, index) => ids.set(call.id, text(calls[index]?.id) || wireCallId(call.id)));
        add("assistant", blocks);
      } else {
        add("assistant", [...anthropicContent(item.content), ...item.calls.map(call => ({
          type: "tool_use", id: wireCallId(call.id), name: call.name, input: argumentsObject(call.rawArguments),
        }))]);
      }
    } else if (item.role === "tool") {
      const trailingImages: JsonObject[] = [];
      const results = item.results.map(result => {
        const error = isErrorResult(result.content);
        const content = anthropicContent(result.content);
        if (error) trailingImages.push(...content.filter(part => part.type === "image"));
        const acceptedContent = error ? content.filter(part => part.type !== "image") : content;
        return { type: "tool_result", tool_use_id: ids.get(result.id) ?? wireCallId(result.id),
          content: acceptedContent.length ? acceptedContent : [{ type: "text", text: "[No tool output.]" }],
          ...(error ? { is_error: true } : {}) };
      });
      add("user", [...results, ...trailingImages]);
    } else if (item.role === "user") {
      add("user", anthropicContent(item.content));
    }
  }
  return messages;
}

function geminiParts(content: Content[]): JsonObject[] {
  return content.map(part => {
    if (part.type === "text") return { text: part.text };
    const data = inlineImage(part.url);
    return data ? { inlineData: data } : { text: OMITTED_IMAGE };
  });
}

function geminiContents(history: HistoryItem[], model: string): JsonObject[] {
  const requiresSignature = /^(?:models\/)?gemini-(?:[3-9]|[1-9]\d+)(?:[.-]|$)/i.test(model);
  const contents: { role: string; parts: JsonObject[] }[] = [];
  const calls = new Map<string, { name: string; id?: string }>();
  function add(role: string, parts: JsonObject[]): void {
    if (!parts.length) return;
    const previous = contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else contents.push({ role, parts });
  }
  for (const item of history) {
    if (item.role === "assistant") {
      const parts = records(item.native?.parts);
      const nativeCalls = parts.flatMap(part => {
        const call = record(part.functionCall);
        return call ? [call] : [];
      });
      if (parts.length && nativeCalls.length === item.calls.length) {
        item.calls.forEach((call, index) => {
          const nativeId = text(nativeCalls[index]?.id);
          calls.set(call.id, { name: call.name, ...(nativeId ? { id: nativeId } : {}) });
        });
        add("model", parts);
      } else {
        add("model", [...geminiParts(item.content), ...item.calls.map((call, index) => {
          const id = wireCallId(call.id);
          calls.set(call.id, { id, name: call.name });
          return {
            functionCall: { id, name: call.name, args: argumentsObject(call.rawArguments) },
            // Google documents this marker for unsigned tool history imported from a different model.
            ...(requiresSignature && index === 0 ? { thoughtSignature: "skip_thought_signature_validator" } : {}),
          };
        })]);
      }
    } else if (item.role === "tool") {
      const responses = item.results.flatMap(result => {
        const call = calls.get(result.id);
        if (!call) return [];
        const content = visibleText(result.content);
        return [{ functionResponse: { ...call, response: { output: content } } }];
      });
      const images = item.results.flatMap(result => geminiParts(result.content.filter(part => part.type === "image")));
      add("user", [...responses, ...images]);
    } else if (item.role === "user") {
      add("user", geminiParts(item.content));
    }
  }
  return contents;
}

type Reply = {
  text: string;
  responseId?: string;
  usage?: JsonObject;
  calls: { name: string; rawArguments: string }[];
  native?: JsonObject;
};

export async function readApiStream(
  protocol: ApiProtocol, body: ReadableStream<Uint8Array>, onTextDelta: TextDelta, options: ReplayOptions,
): Promise<ProviderTurn> {
  const events = sseEvents(body);
  const reply = await (async () => {
    switch (protocol) {
      case "responses": return readResponses(events, onTextDelta);
      case "chat-completions": return readChatCompletions(events, onTextDelta, options.special);
      case "anthropic-messages": return readAnthropic(events, onTextDelta);
      case "gemini": return readGemini(events, onTextDelta);
    }
  })();
  const toolCalls: ToolCall[] = reply.calls.map(call => {
    const parsed = parseArguments(call.rawArguments);
    return { callId: internalCallId(), name: call.name, rawArguments: call.rawArguments, ...parsed };
  });
  const outputItems: JsonObject[] = [
    ...(reply.text ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply.text, annotations: [] }] }] : []),
    ...toolCalls.map(call => ({ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments })),
  ];
  if (reply.native && outputItems.length) {
    outputItems.push(replayItem(protocol, options.routeId, outputItems, reply.native));
  }
  return {
    status: "completed", text: reply.text, outputItems, toolCalls,
    ...(reply.responseId ? { responseId: reply.responseId } : {}),
    ...(reply.usage ? { usage: reply.usage } : {}),
  };
}

function parseArguments(raw: string): Pick<ToolCall, "arguments" | "parseError"> {
  try {
    const args = record(JSON.parse(raw));
    if (args) return { arguments: args };
  } catch { /* An invalid tool proposal may be reported to the model, but cannot execute. */ }
  return { arguments: {}, parseError: "Tool arguments must be a valid JSON object." };
}

function emitText(delta: string, onTextDelta: TextDelta): void {
  if (!delta) return;
  try { onTextDelta?.(delta); } catch (error) { throw new LocalCallbackError(error); }
}

function incomplete(reason: string): ProviderError {
  return new ProviderError("The provider did not complete its response.", { incompleteReason: reason });
}

function missingTerminal(): ProviderError {
  return new ProviderError("The provider stream ended before a terminal event.", { network: true });
}

function invalidEvent(): ProviderError {
  return new ProviderError("The provider sent an invalid stream event.", { code: "invalid_request" });
}

function eventFailure(value: unknown): ProviderError {
  const error = record(value);
  const code = safeErrorFact(error?.code || error?.status);
  const type = safeErrorFact(error?.type);
  const status = typeof error?.code === "number" ? error.code : undefined;
  // Do not show raw stream messages, which may include a key or request credentials.
  return new ProviderError("The provider reported an error during streaming.", {
    ...(code ? { code } : {}), ...(type ? { type } : {}), ...(status === undefined ? {} : { status }),
  });
}

function safeErrorFact(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z_][a-z0-9_]{0,79}$/i.test(value) ? value : undefined;
}

type SseEvent = JsonObject | "done";
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = parseFrame(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (frame !== undefined) yield frame;
      }
    }
    const tail = parseFrame(buffer + decoder.decode());
    if (tail !== undefined) yield tail;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function parseFrame(frame: string): SseEvent | undefined {
  const rows = frame.split(/\r?\n/);
  const data = rows.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n").trim();
  if (!data) return undefined;
  if (data === "[DONE]") return "done";
  let result: JsonObject | undefined;
  try { result = record(JSON.parse(data)); } catch { /* Provider response did not contain JSON. */ }
  if (!result) throw invalidEvent();
  const name = rows.find(line => line.startsWith("event:"))?.slice(6).trim();
  return name && result.type === undefined ? { ...result, type: name } : result;
}

function responsesReplayEntries(items: JsonObject[]): JsonObject[] {
  return items.flatMap((item): JsonObject[] => {
    if (item.type === "reasoning") return [{
      type: "reasoning", ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.encrypted_content === "string" ? { encrypted_content: item.encrypted_content } : {}),
      summary: records(item.summary).flatMap(part => part.type === "summary_text" && typeof part.text === "string"
        ? [{ type: "summary_text", text: part.text }] : []),
    }];
    if (item.type === "message" && item.role === "assistant") return [{
      type: "message", role: "assistant", ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.phase === "string" ? { phase: item.phase } : {}),
      content: responsesContent(contentOf(item.content), "assistant"),
    }];
    if (item.type === "function_call") return [{
      type: "function_call", call_id: text(item.call_id), name: text(item.name), arguments: text(item.arguments),
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.namespace === "string" ? { namespace: item.namespace } : {}),
    }];
    return [];
  });
}

async function readResponses(events: AsyncIterable<SseEvent>, onTextDelta: TextDelta): Promise<Reply> {
  let streamed = "";
  let responseId = "";
  const items = new Map<string | number, JsonObject>();
  const pending = new Set<string | number>();
  function identity(event: JsonObject, item: JsonObject): string | number {
    return text(item.id) || text(item.call_id) || (typeof event.output_index === "number" ? event.output_index : items.size);
  }
  for await (const event of events) {
    if (event === "done") break;
    if (event.type === "response.created") responseId = text(record(event.response)?.id);
    if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
      const delta = text(event.delta);
      streamed += delta;
      emitText(delta, onTextDelta);
    }
    const item = record(event.item);
    if (event.type === "response.output_item.added" && item?.type === "function_call") pending.add(identity(event, item));
    if (event.type === "response.output_item.done" && item) {
      const key = identity(event, item);
      items.set(key, item);
      pending.delete(key);
    }
    if (event.type === "error") throw eventFailure(event.error ?? event);
    const response = record(event.response);
    if (event.type === "response.failed") throw eventFailure(response?.error);
    if (event.type === "response.incomplete" || event.type === "response.cancelled") {
      throw incomplete(text(record(response?.incomplete_details)?.reason) || text(event.type));
    }
    if (event.type !== "response.completed") continue;
    if (response?.status !== undefined && response.status !== "completed") throw incomplete(text(response.status));
    const full = records(response?.output);
    for (const final of full) pending.delete(identity(event, final));
    if (pending.size) throw incomplete("unfinished_tool_call");
    const finalItems = full.length ? full : [...items.values()];
    const calls: Reply["calls"] = [];
    const callIds = new Set<string>();
    for (const final of finalItems.filter(item => item.type === "function_call")) {
      const id = text(final.call_id);
      if (!id || callIds.has(id) || !text(final.name) || typeof final.arguments !== "string"
        || (final.status !== undefined && final.status !== "completed")) throw invalidEvent();
      callIds.add(id);
      calls.push({ name: text(final.name), rawArguments: final.arguments });
    }
    const answer = finalItems.filter(item => item.type === "message" && item.role === "assistant")
      .map(item => visibleText(contentOf(item.content))).join("");
    if (!streamed) emitText(answer, onTextDelta);
    const entries = responsesReplayEntries(finalItems);
    const id = text(response?.id) || responseId;
    const usage = record(response?.usage);
    return {
      text: answer || streamed, calls, ...(id ? { responseId: id } : {}),
      ...(usage ? { usage } : {}),
      ...(entries.length && (!streamed || answer) ? { native: { entries } } : {}),
    };
  }
  throw missingTerminal();
}

type ChatCall = { id: string; name: string; rawArguments: string };
function rememberRouterReasoning(details: JsonObject[], changes: unknown): void {
  for (const change of records(changes)) {
    const field = change.type === "reasoning.text" ? "text"
      : change.type === "reasoning.summary" ? "summary"
      : change.type === "reasoning.encrypted" ? "data" : undefined;
    if (!field) continue;
    const previous = details.at(-1);
    const fragment = text(change[field]);
    if (previous && previous.type === change.type && field !== "data" && ["id", "index", "format"].every(key =>
      change[key] == null || previous[key] == null || change[key] === previous[key])) {
      previous[field] = text(previous[field]) + fragment;
      for (const key of ["id", "index", "format", "signature"]) previous[key] ??= change[key];
    } else {
      details.push({
        type: change.type, [field]: fragment,
        ...(change.id === null || typeof change.id === "string" ? { id: change.id } : {}),
        ...(typeof change.index === "number" ? { index: change.index } : {}),
        ...(typeof change.format === "string" ? { format: change.format } : {}),
        ...(change.signature === null || typeof change.signature === "string" ? { signature: change.signature } : {}),
      });
    }
  }
}

async function readChatCompletions(
  events: AsyncIterable<SseEvent>, onTextDelta: TextDelta, special?: string,
): Promise<Reply> {
  let answer = "";
  let reasoning = "";
  let responseId = "";
  let finish = "";
  let usage: JsonObject | undefined;
  const calls = new Map<number, ChatCall>();
  const details: JsonObject[] = [];
  for await (const event of events) {
    if (event === "done") break;
    if (event.error) throw eventFailure(event.error);
    responseId ||= text(event.id);
    const counters = record(event.usage);
    if (counters) usage = commonUsage(counters.prompt_tokens, counters.completion_tokens, counters.total_tokens);
    const choice = records(event.choices).find(item => item.index === undefined || item.index === 0);
    if (!choice) continue;
    if (finish) throw invalidEvent();
    const delta = record(choice.delta);
    if (delta) {
      const content = text(delta.content);
      answer += content;
      emitText(content, onTextDelta);
      reasoning += special === "openrouter" ? text(delta.reasoning) || text(delta.reasoning_content) : text(delta.reasoning_content);
      if (special === "openrouter") rememberRouterReasoning(details, delta.reasoning_details);
      for (const item of records(delta.tool_calls)) {
        const index = item.index;
        if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw invalidEvent();
        const call = calls.get(index) ?? { id: "", name: "", rawArguments: "" };
        const id = text(item.id);
        if (id && call.id && call.id !== id) throw invalidEvent();
        call.id ||= id;
        const data = record(item.function);
        call.name += text(data?.name);
        call.rawArguments += text(data?.arguments);
        calls.set(index, call);
      }
    }
    finish = text(choice.finish_reason);
  }
  if (!finish) throw missingTerminal();
  if (finish !== "stop" && finish !== "tool_calls") throw incomplete(finish);
  const orderedCalls = [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call);
  if ((finish === "tool_calls") !== (orderedCalls.length > 0)
    || orderedCalls.some(call => !call.id || !call.name || !call.rawArguments)
    || new Set(orderedCalls.map(call => call.id)).size !== orderedCalls.length) throw incomplete("unfinished_tool_call");
  const keepReasoning = reasoning && (special === "deepseek" || special === "kimi" || special === "xiaomi" || special === "openrouter");
  const native = orderedCalls.length || keepReasoning || details.length ? {
    callIds: orderedCalls.map(call => call.id), ...(keepReasoning && !details.length ? { reasoning } : {}),
    ...(details.length ? { details } : {}),
  } : undefined;
  return {
    text: answer, calls: orderedCalls,
    ...(responseId ? { responseId } : {}), ...(usage ? { usage } : {}),
    ...(native ? { native } : {}),
  };
}

async function readAnthropic(events: AsyncIterable<SseEvent>, onTextDelta: TextDelta): Promise<Reply> {
  let answer = "";
  let responseId = "";
  let finish = "";
  let usage: JsonObject = {};
  const blocks = new Map<number, JsonObject>();
  const pending = new Map<number, { block: JsonObject; arguments?: string }>();
  for await (const event of events) {
    if (event === "done") break;
    if (event.type === "error") throw eventFailure(event.error ?? event);
    if (event.type === "message_start") {
      const message = record(event.message);
      responseId = text(message?.id);
      usage = { ...usage, ...record(message?.usage) };
    } else if (event.type === "message_delta") {
      finish = text(record(event.delta)?.stop_reason);
      usage = { ...usage, ...record(event.usage) };
    } else if (event.type === "content_block_start") {
      const block = record(event.content_block);
      if (!block || typeof event.index !== "number" || pending.has(event.index) || blocks.has(event.index)) throw invalidEvent();
      pending.set(event.index, { block: { ...block } });
      if (block.type === "text") {
        answer += text(block.text);
        emitText(text(block.text), onTextDelta);
      }
    } else if (event.type === "content_block_delta") {
      const state = typeof event.index === "number" ? pending.get(event.index) : undefined;
      if (!state) throw invalidEvent();
      const delta = record(event.delta);
      if (delta?.type === "text_delta" && state.block.type === "text") {
        const content = text(delta.text);
        state.block.text = text(state.block.text) + content;
        answer += content;
        emitText(content, onTextDelta);
      } else if (delta?.type === "thinking_delta" && state.block.type === "thinking") {
        state.block.thinking = text(state.block.thinking) + text(delta.thinking);
      } else if (delta?.type === "signature_delta" && state.block.type === "thinking") {
        state.block.signature = text(state.block.signature) + text(delta.signature);
      } else if (delta?.type === "input_json_delta" && state.block.type === "tool_use") {
        state.arguments = (state.arguments ?? "") + text(delta.partial_json);
      }
    } else if (event.type === "content_block_stop") {
      if (typeof event.index !== "number") throw invalidEvent();
      const state = pending.get(event.index);
      if (!state) throw invalidEvent();
      // Keep original invalid arguments for tool validation, but do not replay malformed native blocks.
      if (state.arguments !== undefined) {
        const args = parseArguments(state.arguments);
        state.block.input = args.arguments;
        if (args.parseError) state.block.invalidArguments = state.arguments;
      }
      pending.delete(event.index);
      blocks.set(event.index, state.block);
    } else if (event.type === "message_stop") {
      if (!finish || pending.size) throw incomplete("unfinished_message");
      if (!["end_turn", "tool_use", "stop_sequence"].includes(finish)) throw incomplete(finish);
      const ordered = [...blocks.entries()].sort(([left], [right]) => left - right).map(([, block]) => block);
      const tools = ordered.filter(block => block.type === "tool_use");
      if ((finish === "tool_use") !== (tools.length > 0)
        || tools.some(block => !text(block.id) || !text(block.name) || !record(block.input))
        || new Set(tools.map(block => block.id)).size !== tools.length) throw incomplete("unfinished_tool_call");
      const calls = tools.map(block => ({ name: text(block.name),
        rawArguments: typeof block.invalidArguments === "string" ? block.invalidArguments : JSON.stringify(block.input) }));
      const nativeBlocks = anthropicReplayBlocks(ordered);
      const totalInput = typeof usage.input_tokens === "number"
        ? usage.input_tokens + numberOrZero(usage.cache_read_input_tokens) + numberOrZero(usage.cache_creation_input_tokens) : undefined;
      return { text: answer, calls, ...(responseId ? { responseId } : {}),
        usage: commonUsage(totalInput, usage.output_tokens),
        ...(nativeBlocks ? { native: { blocks: nativeBlocks } } : {}) };
    }
  }
  throw missingTerminal();
}

function anthropicReplayBlocks(blocks: JsonObject[]): JsonObject[] | undefined {
  if (blocks.some(block => block.invalidArguments !== undefined)) return undefined;
  return blocks.flatMap((block): JsonObject[] => {
    if (block.type === "text") return [{ type: "text", text: text(block.text) }];
    if (block.type === "thinking" && text(block.signature)) return [{
      type: "thinking", thinking: text(block.thinking), signature: text(block.signature),
    }];
    if (block.type === "redacted_thinking" && text(block.data)) return [{ type: "redacted_thinking", data: text(block.data) }];
    if (block.type === "tool_use") return [{ type: "tool_use", id: block.id, name: block.name, input: block.input }];
    return [];
  });
}

async function readGemini(events: AsyncIterable<SseEvent>, onTextDelta: TextDelta): Promise<Reply> {
  let answer = "";
  let responseId = "";
  let finish = "";
  let usage: JsonObject | undefined;
  const parts: JsonObject[] = [];
  const calls: Reply["calls"] = [];
  const ids = new Set<string>();
  for await (const event of events) {
    if (event === "done") break;
    if (event.error) throw eventFailure(event.error);
    if (record(event.promptFeedback)?.blockReason) throw incomplete("prompt_blocked");
    responseId ||= text(event.responseId);
    const counters = record(event.usageMetadata);
    if (counters) {
      const output = numberOrZero(counters.candidatesTokenCount) + numberOrZero(counters.thoughtsTokenCount);
      usage = commonUsage(counters.promptTokenCount, output, counters.totalTokenCount);
    }
    const candidate = records(event.candidates).find(item => item.index === undefined || item.index === 0);
    if (!candidate) continue;
    for (const part of records(record(candidate.content)?.parts)) {
      const signature = text(part.thoughtSignature);
      if (typeof part.text === "string") {
        parts.push({ text: part.text, ...(part.thought === true ? { thought: true } : {}),
          ...(signature ? { thoughtSignature: signature } : {}) });
        if (part.thought !== true) {
          answer += part.text;
          emitText(part.text, onTextDelta);
        }
      }
      const call = record(part.functionCall);
      if (call) {
        const mapped = { name: text(call.name), args: record(call.args) ?? {}, ...(text(call.id) ? { id: text(call.id) } : {}) };
        if (!mapped.name || call.partialArgs !== undefined || call.willContinue === true || (mapped.id && ids.has(mapped.id))) throw invalidEvent();
        if (mapped.id) ids.add(mapped.id);
        calls.push({ name: mapped.name, rawArguments: JSON.stringify(mapped.args) });
        parts.push({ functionCall: mapped, ...(signature ? { thoughtSignature: signature } : {}) });
      }
    }
    finish ||= text(candidate.finishReason);
  }
  if (!finish || finish === "FINISH_REASON_UNSPECIFIED") throw missingTerminal();
  if (finish !== "STOP") throw incomplete(finish);
  return {
    text: answer, calls, ...(responseId ? { responseId } : {}), ...(usage ? { usage } : {}),
    ...(parts.length ? { native: { parts } } : {}),
  };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function commonUsage(input: unknown, output: unknown, total?: unknown): JsonObject {
  const inputTokens = numberOrZero(input);
  const outputTokens = numberOrZero(output);
  return { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: numberOrZero(total) || inputTokens + outputTokens };
}
