import { t } from "../i18n.js";
import type { ClipSource } from "../../context/clip-store.js";
import type { ReplyImagePreview } from "../../context/reply-image.js";
import { contextError, contextNotice, saveContextPayload, writeContextDrag } from "./context.js";
import { openImageViewer } from "./image-viewer.js";
import type { UserImage } from "../../runtime/types.js";
import { safeWebUrl } from "../web-link.js";

/** One view cache prevents a streamed Markdown re-render from downloading the same image again. */
export class ReplyImages {
  private readonly requests = new Map<string, Promise<ReplyImagePreview>>();
  constructor(private readonly source: () => ClipSource) {}
  clear(): void { this.requests.clear(); }

  create(href: string, alt: string, messageScope: string): HTMLElement {
    const source = this.source();
    const cacheKey = `${messageScope}\0${href}`;
    const remote = /^https?:/i.test(href);
    const frame = document.createElement("span"); frame.className = "reply-image";
    if (remote) { frame.classList.add("reply-image-remote"); frame.dataset.state = "pending"; }
    const image = document.createElement("img"); image.className = "reply-image-preview context-message-image";
    image.alt = alt || t("Assistant image", "AI 回复图片"); image.hidden = true; image.draggable = false;
    const status = document.createElement("span"); status.className = "reply-image-status"; status.setAttribute("role", "status");
    const origin = document.createElement("span"); origin.className = "reply-image-source";
    if (remote) {
      const url = safeWebUrl(href);
      origin.textContent = url ? new URL(url).hostname : t("Invalid image address", "无效的图片地址");
      status.textContent = alt || t("External image", "外部图片");
    }
    const actions = document.createElement("span"); actions.className = "reply-image-actions";
    const loadButton = document.createElement("button"); loadButton.type = "button"; loadButton.className = "reply-image-load"; loadButton.textContent = t("Load image", "加载图片"); loadButton.hidden = !remote;
    const save = document.createElement("button"); save.type = "button"; save.className = "reply-image-save"; save.textContent = t("＋ Save to Context Tray", "＋ 存到暂存区"); save.disabled = true;
    save.hidden = remote;
    const retry = document.createElement("button"); retry.type = "button"; retry.className = "reply-image-retry"; retry.textContent = t("Reload", "重新加载"); retry.hidden = true;
    actions.append(loadButton, save, retry); frame.append(image, status); if (remote) frame.append(origin); frame.append(actions);
    let loading = false;
    let snapshot: { title: string; base64: string; mimeType: string; width: number; height: number } | undefined;
    const payload = () => ({ kind: "image", imageData: snapshot!, source: { ...source,
      ...(frame.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ? { messageId: frame.closest<HTMLElement>("[data-message-id]")!.dataset.messageId! } : {}) } });
    const load = async () => {
      if (loading) return;
      loading = true; frame.dataset.state = "loading"; loadButton.hidden = true;
      status.textContent = t("Loading image…", "图片加载中…"); retry.hidden = true; save.disabled = true; image.hidden = true; image.draggable = false; snapshot = undefined;
      try {
        if (!source.sessionId) throw new Error(t("The session is still loading. Reopen it and try again.", "会话尚未就绪，请重新打开后加载图片。"));
        let request = this.requests.get(cacheKey);
        if (!request) {
          request = window.sancho.request("session/image", { sessionId: source.sessionId, href }) as Promise<ReplyImagePreview>;
          this.requests.set(cacheKey, request);
        }
        const preview = await request;
        image.src = preview.url; await image.decode();
        snapshot = { title: alt || preview.name, base64: preview.url.slice(preview.url.indexOf(",") + 1), mimeType: preview.mimeType,
          width: image.naturalWidth, height: image.naturalHeight };
        image.hidden = false; image.draggable = true; save.disabled = false; status.textContent = alt;
        if (remote && preview.sourceHostname) origin.textContent = preview.sourceHostname;
        save.hidden = false; frame.dataset.state = "loaded";
        frame.dispatchEvent(new CustomEvent("sancho-image-loaded", { bubbles: true }));
      } catch (error) {
        frame.dataset.state = "failed";
        status.textContent = t(`Could not load the image: ${error instanceof Error ? error.message : String(error)}`, `图片加载失败：${error instanceof Error ? error.message : String(error)}`); retry.hidden = false;
      } finally { loading = false; }
    };
    loadButton.addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); void load(); });
    retry.addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); this.requests.delete(cacheKey); void load(); });
    save.addEventListener("click", event => {
      event.preventDefault(); event.stopPropagation();
      if (!snapshot) return;
      save.disabled = true;
      void saveContextPayload(payload()).then(() => { contextNotice(t("Image saved to Context Tray", "图片已保存到暂存区")); return window.sancho.desktopCommand("context_show"); })
        .catch(contextError).finally(() => { save.disabled = false; });
    });
    image.addEventListener("dragstart", event => { if (snapshot) writeContextDrag(event, payload()); else event.preventDefault(); });
    image.tabIndex = 0; image.title = t("Click to view the original. Drag to save or reuse.", "点击查看原图；拖动可保存或复用");
    const preview = () => { if (snapshot) { const pixels = snapshot; openImageViewer({ title: pixels.title, url: image.src,
      resolveImage: () => window.sancho.request("context/store_image", pixels) as Promise<UserImage> }); } };
    image.addEventListener("click", preview); image.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); preview(); } });
    // A cached preview is already local. Permission to fetch is scoped to this
    // message and URL, and is never persisted across reopening the view.
    if (!remote || this.requests.has(cacheKey)) void load();
    return frame;
  }
}
