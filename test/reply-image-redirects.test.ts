import { afterEach, expect, it, vi } from "vitest";
import { readReplyImage } from "../src/context/reply-image.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6eVQAAAAASUVORK5CYII=", "base64");
const image = () => new Response(png, { headers: { "content-type": "image/png" } });
afterEach(() => vi.useRealTimers());

it("validates a relative same-origin hop and uses the final response name and hostname", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "../final/picture.png" } })).mockResolvedValueOnce(image());
  const preview = await readReplyImage("https://images.example.invalid/start/image", "/unused", fetcher);
  expect(fetcher.mock.calls.map(call => call[0])).toEqual(["https://images.example.invalid/start/image", "https://images.example.invalid/final/picture.png"]);
  expect(preview).toMatchObject({ sourceHostname: "images.example.invalid", name: "picture.png" });
});

it.each([301, 302, 303, 307, 308])("follows an allowed cross-origin %s hop without another permission request or account headers", async status => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status, headers: { location: "http://final.example.invalid/picture.png" } })).mockResolvedValueOnce(image());
  const preview = await readReplyImage("https://original.example.invalid/image", "/unused", fetcher);
  expect(preview.sourceHostname).toBe("final.example.invalid"); expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [, init] of fetcher.mock.calls) {
    expect(init).toMatchObject({ redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(init?.headers).toBeUndefined();
  }
  expect(fetcher.mock.calls[0]![1]!.signal).toBe(fetcher.mock.calls[1]![1]!.signal);
});

it.each(["javascript:alert(1)", "data:image/png;base64,QQ==", "file:///private/image.png", "https://user:pass@blocked.example.invalid/image.png"])("never requests an invalid redirect target: %s", async location => {
  const cancel = vi.fn(), response = new Response(new ReadableStream({ cancel }), { status: 302, headers: { location } });
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
  await expect(readReplyImage("https://original.example.invalid/image", "/unused", fetcher)).rejects.toThrow("redirected to an invalid URL");
  expect(fetcher).toHaveBeenCalledTimes(1); expect(cancel).toHaveBeenCalledOnce();
});

it.each([false, true])("preserves fetch's 20-redirect boundary; exceeds=%s", async exceeds => {
  let count = 0;
  const fetcher = vi.fn<typeof fetch>(async () => ++count <= (exceeds ? 21 : 20) ? new Response(null, { status: 302, headers: { location: `/hop-${count}` } }) : image());
  const request = readReplyImage("https://images.example.invalid/start", "/unused", fetcher);
  if (exceeds) await expect(request).rejects.toThrow("exceeded 20 redirects"); else expect((await request).sourceHostname).toBe("images.example.invalid");
  expect(fetcher).toHaveBeenCalledTimes(21);
});

it("validates the resolved target length before requesting a long relative redirect", async () => {
  const initial = `https://images.example.invalid/${"a".repeat(6000)}/start.png`;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { location: "b".repeat(6000) } }));
  await expect(readReplyImage(initial, "/unused", fetcher)).rejects.toThrow("redirected to an invalid URL");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("keeps one 15-second header deadline across hops", async () => {
  vi.useFakeTimers(); let count = 0;
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    if (++count === 1) { await new Promise(resolve => setTimeout(resolve, 10_000)); return new Response(null, { status: 302, headers: { location: "/next" } }); }
    return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
  });
  const assertion = expect(readReplyImage("https://images.example.invalid/start", "/unused", fetcher)).rejects.toThrow("Connection timed out");
  await vi.advanceTimersByTimeAsync(15_000); await assertion;
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("clears the header deadline before reading the final image body", async () => {
  vi.useFakeTimers(); let body!: ReadableStreamDefaultController<Uint8Array>;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({ start(controller) { body = controller; } }), { headers: { "content-type": "image/png" } }));
  const request = readReplyImage("https://images.example.invalid/picture.png", "/unused", fetcher);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  body.enqueue(png); body.close(); expect((await request).mimeType).toBe("image/png");
});
