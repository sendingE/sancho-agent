import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, symlink, link, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readReplyImage } from "../src/context/reply-image.js";

const roots: string[] = [];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6eVQAAAAASUVORK5CYII=", "base64");
async function fixture() { const root = await mkdtemp(join(tmpdir(), "sancho-reply-image-")); roots.push(root); const workspace = join(root,"workspace"); await mkdir(workspace); return {root,workspace}; }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root,{recursive:true,force:true}))); });

describe("reply image previews", () => {
  it("reads workspace-relative, absolute and file URLs as original bytes without saving a clip", async () => {
    const {workspace} = await fixture(); const path = join(workspace,"示例 image.png"); await writeFile(path,png);
    for (const href of ["示例%20image.png",path,pathToFileURL(path).href]) {
      const preview = await readReplyImage(href,workspace);
      expect(preview).toEqual({url:`data:image/png;base64,${png.toString("base64")}`,mimeType:"image/png",name:"示例 image.png"});
    }
  });
  it("keeps the selected-root and regular-file boundary, including traversal, symlink and hardlink aliases", async () => {
    const {root,workspace} = await fixture(); const outside = join(root,"outside.png"); await writeFile(outside,png);
    await symlink(outside,join(workspace,"link.png")); await link(outside,join(workspace,"hard.png"));
    for (const href of [outside,"../outside.png","%2e%2e/outside.png","link.png","hard.png"]) await expect(readReplyImage(href,workspace)).rejects.toThrow();
    const home=join(workspace,"control"); await mkdir(home); await writeFile(join(home,"private.png"),png);
    await expect(readReplyImage("control/private.png",workspace,fetch,home)).rejects.toThrow("managed reference");
  });
  it("loads remote bytes without account headers/cookies and preserves MIME parameters correctly", async () => {
    const {workspace} = await fixture();
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(new Response(png,{headers:{"content-type":"image/png; charset=binary"}}));
    const preview=await readReplyImage("https://images.example.invalid/art",workspace,fetcher);
    expect(Buffer.from(preview.url.split(",")[1]!,"base64")).toEqual(png);
    expect(fetcher).toHaveBeenCalledWith("https://images.example.invalid/art",{redirect:"manual",credentials:"omit",referrerPolicy:"no-referrer",signal:expect.any(AbortSignal)});
    expect(preview.sourceHostname).toBe("images.example.invalid");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("reports HTTP, non-image, empty data and unsupported schemes without retrying automatically", async () => {
    const {workspace} = await fixture(); const fetcher=vi.fn<typeof fetch>();
    fetcher.mockResolvedValueOnce(new Response("missing",{status:404}));
    await expect(readReplyImage("https://images.example.invalid/x",workspace,fetcher)).rejects.toThrow("HTTP 404");
    fetcher.mockResolvedValueOnce(new Response("<html>not an image</html>",{headers:{"content-type":"text/html"}}));
    await expect(readReplyImage("https://images.example.invalid/x",workspace,fetcher)).rejects.toThrow("recognized image format");
    fetcher.mockResolvedValueOnce(new Response(null,{headers:{"content-type":"image/png"}}));
    await expect(readReplyImage("https://images.example.invalid/x",workspace,fetcher)).rejects.toThrow("content is empty");
    for(const href of ["javascript:alert(1)","sandbox:/mnt/data/private.png","data:text/html;base64,QQ=="]) await expect(readReplyImage(href,workspace,fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it("accepts inline image data and safe SVG files, leaving HTML interpretation to the isolated image decoder", async () => {
    const {workspace} = await fixture(); const href=`data:image/png;base64,${png.toString("base64")}`;
    expect((await readReplyImage(href,workspace)).url).toBe(href);
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>';
    await writeFile(join(workspace,"diagram.svg"),svg);
    expect((await readReplyImage("diagram.svg",workspace)).url).toBe(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
  });
});
