import { t } from "../i18n.js";
import type { ContextClip, ClipSource } from "../../context/clip-store.js";
import type { PaneState } from "../layout-state.js";
import type { UserImage } from "../../runtime/types.js";
import { openImageViewer } from "./image-viewer.js";

export const CONTEXT_MIME = "application/x-sancho-context";
interface ImageSnapshot { title: string; base64: string; mimeType: string; width: number; height: number }
interface DragPayload { clipId?: string; dragId?: string; kind?: string; text?: string; image?: UserImage; imageData?: ImageSnapshot; source?: ClipSource }
export function contextNotice(text: string): void {
  let toast = document.getElementById("context-notice");
  if (!toast) { toast = document.createElement("div"); toast.id = "context-notice"; toast.setAttribute("role", "status"); document.body.append(toast); }
  toast.textContent = text; toast.hidden = false;
  setTimeout(() => { if (toast?.textContent === text) toast.hidden = true; }, 4500);
}
export function contextError(error: unknown): void { contextNotice(error instanceof Error ? error.message : String(error)); }
export function writeContextDrag(event: DragEvent, payload: DragPayload): void {
  if (!event.dataTransfer) return;
  payload = { ...payload, ...(!payload.clipId ? { dragId: crypto.randomUUID() } : {}) };
  const text = payload.clipId ? `sancho-clip://${payload.clipId}` : `sancho-drag://${payload.dragId}`;
  // Original reply bytes stay in Main's short-lived drag snapshot, not the OS drag payload.
  event.dataTransfer.setData(CONTEXT_MIME, JSON.stringify(payload.imageData ? { dragId: payload.dragId } : payload));
  event.dataTransfer.setData("text/plain", text);
  event.dataTransfer.effectAllowed = "copy";
  window.sancho.contextDrag(payload);
}
export function writeContextFileDrag(event: DragEvent, clipId: string): void {
  event.preventDefault();
  void window.sancho.contextFileDrag(clipId).catch(contextError);
}
export async function readContextDrag(event: DragEvent): Promise<DragPayload | undefined> {
  const value = event.dataTransfer?.getData(CONTEXT_MIME), text = event.dataTransfer?.getData("text/plain") ?? "";
  const files = [...event.dataTransfer?.files ?? []];
  try { if (value) {
    const payload = JSON.parse(value) as DragPayload;
    if (!payload.clipId && payload.dragId && !payload.kind && !payload.text && !payload.image) {
      const saved = await window.sancho.contextDragRead(`sancho-drag://${payload.dragId}`);
      if (saved && typeof saved === "object") return saved as DragPayload;
    } else return payload;
  } } catch { /* Standard text remains available. */ }
  if (text.startsWith("sancho-clip://")) return { clipId: text.slice("sancho-clip://".length) };
  if (text.startsWith("sancho-drag://")) {
    const saved = await window.sancho.contextDragRead(text);
    if (saved && typeof saved === "object") return saved as DragPayload;
    throw new Error(t("The drag reference expired. Drag the item again or use Save to Context Tray.", "拖放引用已失效，请重新拖动或点击暂存。"));
  }
  if (files.length) {
    const saved = await window.sancho.contextFileDragRead(files);
    return saved && typeof saved === "object" ? saved as DragPayload : undefined;
  }
  if (text) return { kind: "text", text };
  return undefined;
}
export async function saveContextPayload(payload: DragPayload): Promise<ContextClip> {
  if (payload.clipId) {
    const clip = await window.sancho.request("context/get", { id: payload.clipId }) as ContextClip;
    if (clip.removedAt) await window.sancho.request("context/restore", { id: clip.id });
    return clip;
  }
  if (payload.imageData) return await window.sancho.request("context/save", { kind: "image", ...payload.imageData, source: payload.source }) as ContextClip;
  return await window.sancho.request("context/save", payload) as ContextClip;
}
export async function importContextImage(file: File, source: ClipSource = {}): Promise<ContextClip> {
  if (!file.type.startsWith("image/")) throw new Error(t("Choose an image.", "请选择图片资料。"));
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error(t("Could not read the image. The original is unchanged.", "图片读取失败，原文件未改动。"))); reader.readAsDataURL(file);
  });
  const image = new Image();
  await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error(t("The system could not preview this image.", "系统无法预览这张图片。"))); image.src = dataUrl; });
  return await window.sancho.request("context/save", { kind: "image", title: file.name || t("Pasted image", "粘贴图片"), mimeType: file.type,
    base64: dataUrl.slice(dataUrl.indexOf(",") + 1), width: image.naturalWidth, height: image.naturalHeight, source }) as ContextClip;
}
export function imageElement(image: UserImage, source: ClipSource): HTMLElement {
  const figure = document.createElement("figure"); figure.className = "context-image-block";
  const element = document.createElement("img"); element.className = "context-message-image"; element.alt = image.name; element.draggable = true;
  void window.sancho.request("context/asset", { image }).then(value => { element.src = (value as { url: string }).url; }).catch(error => { element.alt = t(`Could not read the image: ${String(error)}`, `图片读取失败：${String(error)}`); });
  element.addEventListener("dragstart", event => writeContextDrag(event, image.clipId ? { clipId: image.clipId } : { kind: "image", image, source }));
  element.tabIndex = 0; element.title = t("Click to view the original. Drag to save or reuse.", "点击查看原图；拖动可保存或复用");
  const preview = () => openImageViewer({ title: image.name, image, url: window.sancho.request("context/asset", { image }).then(value => (value as { url: string }).url) });
  element.addEventListener("click", preview); element.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); preview(); } });
  figure.append(element);
  if (!image.clipId) {
    const save = document.createElement("button"); save.type = "button"; save.className = "context-image-save"; save.textContent = t("＋ Save to Context Tray", "＋ 存到暂存区");
    save.addEventListener("click", () => { save.disabled = true;
      void saveContextPayload({ kind: "image", image, source }).then(() => { contextNotice(t("Saved to Context Tray", "已保存到暂存区")); return window.sancho.desktopCommand("context_show"); }).catch(contextError).finally(() => { save.disabled = false; });
    }); figure.append(save);
  }
  if (image.clipId) { const origin = document.createElement("button"); origin.type = "button"; origin.className = "context-image-source"; origin.textContent = t("↗ Image Source", "↗ 图片来源");
    origin.addEventListener("click", () => void window.sancho.desktopCommand("context_source", { id: image.clipId, sourceFallback: source }).catch(contextError)); figure.append(origin); }
  return figure;
}

export function installContextCapture(messages: HTMLElement, source: () => ClipSource): () => void {
  const menu = document.createElement("button"); menu.type = "button"; menu.className = "context-selection-save"; menu.textContent = t("＋ Save to Context Tray", "＋ 存到暂存区"); menu.hidden = true; document.body.append(menu);
  let selected: DragPayload | undefined;
  const capture = () => {
    const selection = window.getSelection();
    if (!selection?.anchorNode || !selection.focusNode || !messages.contains(selection.anchorNode) || !messages.contains(selection.focusNode) || !selection.toString().trim()) { menu.hidden = true; return; }
    const anchor = selection.anchorNode.nodeType === Node.ELEMENT_NODE ? selection.anchorNode as HTMLElement : selection.anchorNode.parentElement;
    const row = anchor?.closest<HTMLElement>("[data-message-id]");
    selected = { kind: "text", text: selection.toString(), source: { ...source(), ...(row?.dataset.messageId ? { messageId: row.dataset.messageId } : {}) } };
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 145))}px`; menu.style.top = `${Math.max(8, rect.top - 36)}px`; menu.hidden = false;
  };
  const drag = (event: DragEvent) => {
    if ((event.target as Element).closest(".context-message-image")) return;
    capture(); if (selected && !menu.hidden) { writeContextDrag(event, selected); menu.hidden = true; }
  };
  menu.addEventListener("mousedown", event => event.preventDefault());
  menu.addEventListener("click", () => { if (!selected) return; const payload = structuredClone(selected);
    void saveContextPayload(payload).then(() => { menu.hidden = true; contextNotice(t("Saved to Context Tray", "已保存到暂存区")); return window.sancho.desktopCommand("context_show"); }).catch(contextError); });
  messages.addEventListener("mouseup", capture); messages.addEventListener("dragstart", drag);
  const dismiss = (event: MouseEvent) => { if (event.target !== menu && !messages.contains(event.target as Node)) menu.hidden = true; };
  document.addEventListener("mousedown", dismiss);
  return () => { messages.removeEventListener("mouseup", capture); messages.removeEventListener("dragstart", drag); document.removeEventListener("mousedown", dismiss); menu.remove(); };
}

export class ContextComposer {
  readonly references = document.createElement("div");
  private generation = 0;
  private disposed = false;
  constructor(readonly state: PaneState, readonly form: HTMLFormElement, readonly prompt: HTMLTextAreaElement,
    private readonly changed: () => void, private readonly source: () => ClipSource, readonly dropTarget: HTMLElement = form) {
    this.references.className = "context-references"; form.prepend(this.references);
    const add = document.createElement("button"); add.type = "button"; add.className = "context-import-image"; add.textContent = t("＋ Image", "＋ 图片"); add.title = t("Import an image and add it to the message", "导入图片并放入输入框");
    const picker = document.createElement("input"); picker.type = "file"; picker.accept = "image/*"; picker.multiple = true; picker.hidden = true;
    add.addEventListener("click", () => picker.click());
    picker.addEventListener("change", () => { const files = [...picker.files ?? []]; picker.value = ""; void this.import(files).catch(contextError); });
    form.querySelector(".composer-bottom")?.prepend(add, picker);
    dropTarget.addEventListener("dragover", event => { if (event.dataTransfer && [...event.dataTransfer.types].some(type => [CONTEXT_MIME, "text/plain", "Files"].includes(type))) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; dropTarget.classList.add("context-drop-active"); } });
    dropTarget.addEventListener("dragleave", event => { if (!dropTarget.contains(event.relatedTarget as Node)) dropTarget.classList.remove("context-drop-active"); });
    dropTarget.addEventListener("drop", event => {
      event.preventDefault(); dropTarget.classList.remove("context-drop-active");
      const sessionId = this.state.sessionId;
      const source = structuredClone(this.source());
      const files = [...event.dataTransfer?.files ?? []];
      const operation = readContextDrag(event).then(async payload => {
        if (payload?.clipId) await this.attach(payload.clipId, sessionId);
        else if (payload?.kind === "image") { const clip = await saveContextPayload(payload); await this.attach(clip.id, sessionId); }
        else if (payload?.text) { const clip = await saveContextPayload(payload); await this.attach(clip.id, sessionId); }
        else if (files.length) await this.import(files, sessionId, source);
      });
      void operation.catch(contextError);
    });
    prompt.addEventListener("paste", event => { const files = [...event.clipboardData?.files ?? []].filter(file => file.type.startsWith("image/")); if (files.length) { event.preventDefault(); void this.import(files).catch(contextError); } });
    void this.render();
  }
  get ids(): string[] { return [...this.state.contextClipIds ?? []]; }
  get originalImageIds(): string[] { return [...this.state.contextOriginalImageIds ?? []].filter(id => this.ids.includes(id)); }
  async attach(id: string, sessionId = this.state.sessionId): Promise<void> {
    await window.sancho.request("context/get", { id });
    if (this.state.sessionId !== sessionId || this.disposed) { contextNotice(t("The session changed or the view closed. The item is still in the Context Tray. Add it again in the intended session.", "会话已切换或视图已关闭，资料保留在暂存区；请在目标会话重新放入。")); return; }
    this.state.contextClipIds = [...new Set([...this.ids, id])]; this.changed(); await this.render(); this.prompt.focus();
  }
  async import(files: File[], sessionId = this.state.sessionId, source = structuredClone(this.source())): Promise<void> {
    for (const file of files) { const clip = await importContextImage(file, source); await this.attach(clip.id, sessionId); }
  }
  dispose(): void { this.disposed = true; ++this.generation; }
  clear(): void { this.state.contextClipIds = []; this.state.contextOriginalImageIds = []; this.changed(); void this.render(); }
  restore(ids: string[], originals: string[] = []): void { const previous = this.originalImageIds; this.state.contextClipIds = [...new Set([...ids, ...this.ids])]; this.state.contextOriginalImageIds = [...new Set([...originals, ...previous])]; this.changed(); void this.render(); }
  replace(ids: string[], notify = true, originals = this.originalImageIds): void {
    this.state.contextClipIds = [...new Set(ids)]; this.state.contextOriginalImageIds = [...new Set(originals)].filter(id => this.ids.includes(id));
    if (notify) this.changed(); void this.render(); if (notify) this.prompt.focus();
  }
  async render(): Promise<void> {
    const generation = ++this.generation;
    const ids = this.ids;
    const entries = await Promise.all(ids.map(async id => { try { return await window.sancho.request("context/get", { id }) as ContextClip; } catch { return undefined; } }));
    if (generation !== this.generation) return;
    this.references.replaceChildren(); this.references.hidden = !ids.length;
    entries.forEach((clip, index) => {
      const row = document.createElement("details"); row.className = "context-reference";
      const summary = document.createElement("summary"); summary.textContent = `${clip?.kind === "image" ? "▧" : "❞"} ${clip?.title ?? t("Could not load the item. Remove it and retry.", "资料读取失败，请移除后重试")}`;
      const remove = document.createElement("button"); remove.type = "button"; remove.textContent = "×"; remove.setAttribute("aria-label", t("Remove reference from this message", "移除本条消息引用"));
      remove.addEventListener("click", event => { event.preventDefault(); const next = this.ids; next.splice(index, 1); this.state.contextClipIds = next; this.changed(); void this.render(); });
      summary.append(remove); row.append(summary);
      if (clip) {
        if (clip.image) {
          row.append(imageElement(clip.image, clip.source ?? {}));
          const mode = document.createElement("button"); mode.type = "button"; mode.className = "context-image-mode";
          const label = () => { const original = this.originalImageIds.includes(clip.id); mode.textContent = original ? t("Original", "原件发送") : t("Optimized", "适配发送");
            mode.title = original ? t("Send the saved original bytes. The model may still process the image. This may take longer and use more of your quota.", "发送保存的原始字节；模型仍可能按自身规则处理，额度和等待可能增加。") : t("Send a copy sized for the model. Only the first frame of an animation is sent. The local original is kept.", "按模型尺寸发送副本，动图使用首帧；本机原件始终保留。"); mode.setAttribute("aria-label", t(`Image upload mode: ${mode.textContent}`, `图片发送方式：${mode.textContent}`)); };
          mode.addEventListener("click", () => { const originals = new Set(this.originalImageIds); if (originals.has(clip.id)) originals.delete(clip.id); else originals.add(clip.id);
            this.state.contextOriginalImageIds = [...originals]; this.changed(); label(); }); label(); row.append(mode);
        }
        else { const text = document.createElement("pre"); text.textContent = clip.text ?? ""; row.append(text); }
        if (clip.source?.sessionId) { const source = document.createElement("button"); source.type = "button"; source.textContent = t("↗ Back to Source Session", "↗ 回到来源会话"); source.addEventListener("click", () => void window.sancho.desktopCommand("context_source", { id: clip.id }).catch(contextError)); row.append(source); }
      }
      this.references.append(row);
    });
  }
}
