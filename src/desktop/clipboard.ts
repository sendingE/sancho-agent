import { clipboard, ClipboardItem, nativeImage } from "electron";

// Main-process helpers only. Fixed MIME keys never come from a renderer object.
let writes: Promise<void> = Promise.resolve();
function write(operation: () => Promise<void>, currentCopy: () => boolean): Promise<boolean> {
  const current = writes.then(async () => { if (!currentCopy()) return false; await operation(); return true; });
  writes = current.then(() => {}, () => {}); // A failed copy must not block a later copy.
  return current;
}
export function writeClipboardText(text: string, currentCopy = () => true): Promise<boolean> {
  return write(() => clipboard.writeText(text), currentCopy);
}
export function writeClipboardPng(bytes: Buffer, currentCopy = () => true): Promise<boolean> {
  return write(() => clipboard.write([new ClipboardItem({
    "image/png": new Blob([new Uint8Array(bytes)], { type: "image/png" }),
  })]), currentCopy);
}

/** Enumerate once, then save the bytes actually read. getType reads the OS at
 * that moment; Electron does not promise an atomic clipboard-byte snapshot. */
export async function readClipboardForTray(): Promise<{ kind: "image"; png: Buffer } | { kind: "text"; text: string } | undefined> {
  await writes;
  const items = await clipboard.read();
  for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
    for (const item of items) {
      if (!item.types.includes(mime)) continue;
      const blob = await item.getType(mime);
      if (!("arrayBuffer" in blob)) continue;
      const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
      if (!image.isEmpty()) return { kind: "image", png: image.toPNG() };
    }
  }
  for (const item of items) {
    if (!item.types.includes("text/plain")) continue;
    const blob = await item.getType("text/plain");
    if (!("text" in blob)) continue;
    const text = await blob.text();
    if (text.trim()) return { kind: "text", text };
  }
  return undefined;
}
