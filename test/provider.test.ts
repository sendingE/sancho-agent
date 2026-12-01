import { describe, expect, it } from "vitest";
import { consumeResponseStream, parseSseJson } from "../src/providers/responses-stream.js";

describe("Responses SSE parsers", () => {
  it("parses events split across arbitrary chunks and CRLF frames", async () => {
    const source = [
      'data: {"type":"one","value":1}\r\n\r\n',
      'data: {"type":"two","value":2}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const events = [];
    for await (const event of parseSseJson(chunkedStream(source, [7, 19, 41]))) events.push(event);
    expect(events).toEqual([
      { type: "one", value: 1 },
      { type: "two", value: 2 },
    ]);
  });

  it("returns streamed text, replayable output items, and function calls", async () => {
    const events = [
      { type: "response.created", response: { id: "response-1" } },
      { type: "response.output_text.delta", delta: "I will " },
      { type: "response.output_text.delta", delta: "inspect." },
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          id: "fc_item_1",
          call_id: "call_1",
          name: "read_file",
          arguments: '{"path":"README.md"}',
        },
      },
      {
        type: "response.completed",
        response: { id: "response-1", status: "completed", usage: { input_tokens: 10 }, output: [] },
      },
    ];
    const stream = chunkedStream(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), [11, 73]);
    const deltas: string[] = [];

    const turn = await consumeResponseStream(stream, (delta) => deltas.push(delta));

    expect(deltas.join("")).toBe("I will inspect.");
    expect(turn.responseId).toBe("response-1");
    expect(turn.toolCalls).toEqual([
      expect.objectContaining({ callId: "call_1", name: "read_file", arguments: { path: "README.md" } }),
    ]);
    expect(turn.outputItems).toHaveLength(1);
    expect(turn.usage).toEqual({ input_tokens: 10 });
  });

});

function chunkedStream(source: string, cutPoints: number[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const points = [...cutPoints, source.length].filter((point, index, array) => point > 0 && point <= source.length && point > (array[index - 1] ?? 0));
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      const point = points.shift();
      if (point === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(source.slice(offset, point)));
      offset = point;
      if (offset >= source.length) controller.close();
    },
  });
}
