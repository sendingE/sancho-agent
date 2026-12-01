import type { JsonObject, ProviderTurn, ToolCall } from "../core/types.js";
import { LocalCallbackError, ProviderError, type ProviderErrorFacts } from "../runtime/provider-error.js";

export async function consumeResponseStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta?: (delta: string) => void,
): Promise<ProviderTurn> {
  const outputItems: JsonObject[] = [];
  const toolCalls: ToolCall[] = [];
  let text = "";
  let responseId: string | undefined;
  let usage: JsonObject | undefined;
  let terminalEventSeen = false;

  for await (const event of parseSseJson(body)) {
    const eventType = typeof event.type === "string" ? event.type : "";
    if (eventType === "response.created") {
      const response = asObject(event.response);
      if (typeof response?.id === "string") responseId = response.id;
    } else if (eventType === "response.output_text.delta" && typeof event.delta === "string") {
      text += event.delta;
      try { onTextDelta?.(event.delta); } catch (error) { throw new LocalCallbackError(error); }
    } else if (eventType === "response.output_item.done") {
      const item = asObject(event.item);
      if (!item) continue;
      addOutputItem(outputItems, item);
      const call = toolCallFromItem(item);
      if (call) toolCalls.push(call);
    } else if (eventType === "response.completed") {
      terminalEventSeen = true;
      const response = asObject(event.response);
      if (response?.status !== undefined && response.status !== "completed") {
        throw new Error("ChatGPT Codex completed event contained a non-completed response.");
      }
      if (typeof response?.id === "string") responseId = response.id;
      if (asObject(response?.usage)) usage = asObject(response?.usage);
      for (const item of objectArray(response?.output)) {
        addOutputItem(outputItems, item);
        const call = toolCallFromItem(item);
        if (call && !toolCalls.some((existing) => existing.callId === call.callId)) toolCalls.push(call);
      }
      if (!text) text = extractOutputText(outputItems);
      break; // The protocol terminal event, not TCP EOF, establishes completion.
    } else if (eventType === "response.incomplete") {
      terminalEventSeen = true;
      const response = asObject(event.response);
      const details = asObject(response?.incomplete_details);
      const reason = typeof details?.reason === "string" ? details.reason : "unknown reason";
      throw new ProviderError(`ChatGPT Codex response was incomplete: ${reason}.`, { incompleteReason: reason });
    } else if (eventType === "response.failed") {
      terminalEventSeen = true;
      const response = asObject(event.response);
      const error = asObject(response?.error);
      throw new ProviderError(
        `ChatGPT Codex response failed: ${typeof error?.message === "string" ? error.message : "unknown error"}.`,
        errorFacts(error),
      );
    } else if (eventType === "error") {
      terminalEventSeen = true;
      const error = asObject(event.error) ?? event;
      throw new ProviderError(`ChatGPT Codex stream error: ${String(error.message ?? error.code ?? "unknown error")}.`, errorFacts(error));
    }
  }

  if (!terminalEventSeen) throw new Error("ChatGPT Codex stream ended before a terminal event.");
  return {
    status: "completed",
    outputItems,
    toolCalls,
    text,
    ...(responseId ? { responseId } : {}),
    ...(usage ? { usage } : {}),
  };
}

export async function* parseSseJson(body: ReadableStream<Uint8Array>): AsyncGenerator<JsonObject> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = takeSseFrames(buffer);
      buffer = parsed.remainder;
      for (const frame of parsed.frames) {
        const event = parseSseFrame(frame);
        if (event) yield event;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const event = parseSseFrame(buffer);
      if (event) yield event;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function takeSseFrames(buffer: string): { frames: string[]; remainder: string } {
  const frames: string[] = [];
  let start = 0;
  const separator = /\r?\n\r?\n/g;
  for (let match = separator.exec(buffer); match; match = separator.exec(buffer)) {
    frames.push(buffer.slice(start, match.index));
    start = match.index + match[0].length;
  }
  return { frames, remainder: buffer.slice(start) };
}

function parseSseFrame(frame: string): JsonObject | undefined {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
    .trim();
  if (!data || data === "[DONE]") return undefined;
  try {
    const parsed: unknown = JSON.parse(data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("event is not an object");
    }
    return parsed as JsonObject;
  } catch (error) {
    throw new Error(`Invalid JSON in ChatGPT Codex SSE event: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function toolCallFromItem(item: JsonObject): ToolCall | undefined {
  if (item.type !== "function_call") return undefined;
  if (typeof item.call_id !== "string" || typeof item.name !== "string") return undefined;
  const rawArguments = typeof item.arguments === "string" ? item.arguments : "{}";
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("arguments must be a JSON object");
    }
    return {
      callId: item.call_id,
      ...(typeof item.id === "string" ? { itemId: item.id } : {}),
      name: item.name,
      arguments: parsed as JsonObject,
      rawArguments,
    };
  } catch (error) {
    return {
      callId: item.call_id,
      ...(typeof item.id === "string" ? { itemId: item.id } : {}),
      name: item.name,
      arguments: {},
      rawArguments,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

function addOutputItem(items: JsonObject[], item: JsonObject): void {
  const key = `${String(item.type ?? "")}:${String(item.id ?? item.call_id ?? "")}`;
  if (!items.some((existing) => `${String(existing.type ?? "")}:${String(existing.id ?? existing.call_id ?? "")}` === key)) {
    items.push(item);
  }
}

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(asObject).filter((item): item is JsonObject => Boolean(item)) : [];
}

function extractOutputText(items: JsonObject[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const content of item.content) {
      const block = asObject(content);
      if (block?.type === "output_text" && typeof block.text === "string") parts.push(block.text);
      else if (block?.type === "refusal" && typeof block.refusal === "string") parts.push(block.refusal);
    }
  }
  return parts.join("");
}

function errorFacts(error?: JsonObject): ProviderErrorFacts {
  return { ...(typeof error?.code === "string" ? { code: error.code } : {}),
    ...(typeof error?.type === "string" ? { type: error.type } : {}) };
}
