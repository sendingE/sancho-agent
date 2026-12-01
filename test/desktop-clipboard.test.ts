import { beforeEach, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), writeText: vi.fn(), decode: vi.fn() }));
vi.mock("electron", () => ({
  clipboard: api,
  ClipboardItem: class { constructor(readonly items: Record<string, Blob>) {} },
  nativeImage: { createFromBuffer: api.decode },
}));
import { readClipboardForTray, writeClipboardText, writeClipboardPng } from "../src/desktop/clipboard.js";
const item = (values: Record<string, string | Buffer>) => ({ types: Object.keys(values), getType: async (type: string) => new Blob([new Uint8Array(Buffer.from(values[type]!))], { type }) });
beforeEach(() => {
  vi.resetAllMocks(); api.read.mockResolvedValue([]); api.write.mockResolvedValue(undefined); api.writeText.mockResolvedValue(undefined);
  api.decode.mockImplementation((bytes: Buffer) => ({ isEmpty: () => bytes.toString() === "invalid", toPNG: () => Buffer.from("decoded png") }));
});

it("enumerates once and prefers images over text without trimming the saved text", async () => {
  api.read.mockResolvedValue([item({ "text/plain": "text first" }), item({ "image/png": Buffer.from("image") })]);
  expect(await readClipboardForTray()).toEqual({ kind: "image", png: Buffer.from("decoded png") });
  expect(api.read).toHaveBeenCalledTimes(1);
  api.read.mockResolvedValue([item({ "text/plain": "  原文\n🐕\n" })]);
  expect(await readClipboardForTray()).toEqual({ kind: "text", text: "  原文\n🐕\n" });
});

it("falls back from an empty decoded image to text and ignores unsupported clipboard data", async () => {
  api.read.mockResolvedValue([item({ "image/jpeg": "invalid", "text/plain": "fallback" })]);
  expect(await readClipboardForTray()).toEqual({ kind: "text", text: "fallback" });
  api.read.mockResolvedValue([item({ "text/html": "<b>HTML only</b>", "text/plain": " \n" })]);
  expect(await readClipboardForTray()).toBeUndefined();
});

it("reports async read failures without returning a successful empty save", async () => {
  api.read.mockRejectedValue(new Error("clipboard read failed"));
  await expect(readClipboardForTray()).rejects.toThrow("clipboard read failed");
});

it("propagates a changed or unreadable clipboard payload without automatically reading again", async () => {
  api.read.mockResolvedValue([{ types: ["image/png"], getType: async () => { throw new Error("clipboard changed"); } }]);
  await expect(readClipboardForTray()).rejects.toThrow("clipboard changed");
  expect(api.read).toHaveBeenCalledOnce();
});

it("awaits and serializes writes so a slower earlier copy cannot overwrite a newer copy", async () => {
  let complete!: () => void;
  api.writeText.mockImplementationOnce(() => new Promise<void>(done => { complete = done; }));
  const first = writeClipboardText("first"), second = writeClipboardText("second");
  await vi.waitFor(() => expect(api.writeText).toHaveBeenCalledTimes(1));
  expect(api.writeText).toHaveBeenNthCalledWith(1, "first");
  complete(); await Promise.all([first, second]);
  expect(api.writeText).toHaveBeenNthCalledWith(2, "second");
});

it("lets the caller observe a rejected write and allows the following copy", async () => {
  api.writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
  await expect(writeClipboardText("first")).rejects.toThrow("clipboard unavailable");
  await expect(writeClipboardText("second")).resolves.toBe(true);
});

it("does not commit an earlier delayed copy once a newer copy has taken its place", async () => {
  let revision = 1;
  const earlier = writeClipboardPng(Buffer.from("earlier PNG"), () => revision === 1);
  revision = 2;
  const newer = writeClipboardText("newer text", () => revision === 2);
  expect(await earlier).toBe(false); expect(await newer).toBe(true);
  expect(api.write).not.toHaveBeenCalled(); expect(api.writeText).toHaveBeenCalledWith("newer text");
});

it("waits for pending copies before reading and writes only a fixed PNG MIME key", async () => {
  let complete!: () => void;
  api.write.mockImplementationOnce(() => new Promise<void>(done => { complete = done; }));
  const png = Buffer.from([1, 2, 3]), writing = writeClipboardPng(png), reading = readClipboardForTray();
  await vi.waitFor(() => expect(api.write).toHaveBeenCalledTimes(1));
  expect(api.read).not.toHaveBeenCalled();
  const entries = api.write.mock.calls[0]![0];
  expect(Object.keys(entries[0].items)).toEqual(["image/png"]);
  expect(Buffer.from(await entries[0].items["image/png"].arrayBuffer())).toEqual(png);
  complete(); await Promise.all([writing, reading]); expect(api.read).toHaveBeenCalledOnce();
});
