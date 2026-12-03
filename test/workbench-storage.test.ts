import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it } from "vitest";
import { ClipStore } from "../src/context/clip-store.js";
import { StorageMaintenance } from "../src/storage/maintenance.js";
import { ToolOutputStore } from "../src/storage/tool-output.js";
import { ExternalSessionStore, type QueuedExternalInput } from "../src/workbench/external-store.js";

it.each(["valid", "corrupt", "missing"] as const)(
  "keeps Workbench attachment originals during native storage cleanup with a %s record",
  async (state) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-workbench-storage-")));
    try {
      const home = join(root, "home");
      const workspace = join(root, "workspace");
      const temporaryRoot = join(root, "tmp");
      await Promise.all([mkdir(home), mkdir(workspace), mkdir(temporaryRoot)]);
      const clips = new ClipStore(home);
      const store = new ExternalSessionStore(home);
      const id = `workbench-${randomUUID()}`;
      const now = Date.now();
      const createdAt = new Date(now - 40 * 86_400_000).toISOString();
      const images = await Promise.all(["#fc3e53", "#59bc7c", "#61a9f8"].map(async background => ({
        base64: (await sharp({ create: { width: 1, height: 1, channels: 3, background } }).png().toBuffer()).toString("base64"),
        mimeType: "image/png",
      })));
      const card = await clips.save({ ...images[0]!, kind: "image" });
      await clips.remove(card.id);
      const [queuedImage, activeImage] = await Promise.all([clips.storeImage(images[1]!), clips.storeImage(images[2]!)]);
      const queued: QueuedExternalInput = { id: "queued", text: "Queued", images: [queuedImage], presentation: { text: "Queued", contextClipIds: [] } };
      const active: QueuedExternalInput = { id: "active", text: "Active", images: [activeImage], presentation: { text: "Active", contextClipIds: [] } };
      await store.write({
        version: 1, id, agent: "pi", executable: "/fixture/pi", cwd: workspace, title: "Pi Agent",
        createdAt, updatedAt: createdAt, phase: "idle", paused: false, pending: [queued], active,
        transcript: [{ id: "history", kind: "user", timestamp: createdAt, images: [card.image!] }],
      });
      const recordPath = join(store.directory, `${id}.json`);
      if (state === "corrupt") await writeFile(recordPath, "incomplete JSON");
      if (state === "missing") await unlink(recordPath);
      const previousRecord = state === "missing" ? undefined : await readFile(recordPath, "utf8");

      const output = new ToolOutputStore(home, "native-session");
      const native = await output.write(randomUUID(), "old disposable native output", 28, false, false);
      const metadataPath = native.path.replace(/\.txt$/, ".json");
      const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as { createdAt: string };
      await writeFile(metadataPath, JSON.stringify({ ...metadata, createdAt }));

      const maintenance = new StorageMaintenance(home, { temporaryRoot, now: () => now });
      const result = await maintenance.automatic();
      expect(result?.failed).toEqual([]);
      expect(result?.removed.some(file => file.path === native.path)).toBe(true);
      if (previousRecord === undefined) await expect(access(recordPath)).rejects.toHaveProperty("code", "ENOENT");
      else expect(await readFile(recordPath, "utf8")).toBe(previousRecord);

      const reloaded = new ClipStore(home);
      for (const [index, image] of [card.image!, queuedImage, activeImage].entries()) {
        await expect(reloaded.imageUrl(image)).resolves.toBe(`data:image/png;base64,${images[index]!.base64}`);
      }
      expect(await reloaded.list()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
