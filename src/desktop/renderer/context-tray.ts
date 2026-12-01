import { localizeDocument, t } from "../i18n.js";
import { watchAppearance } from "./appearance.js";
import type { ContextClip } from "../../context/clip-store.js";
import { contextNotice, contextError, writeContextFileDrag, readContextDrag, saveContextPayload, importContextImage } from "./context.js";
import { openImageViewer } from "./image-viewer.js";
import { showMenu, setDialogErrorHandler } from "./workbench-menu.js";

localizeDocument();
watchAppearance(window.sancho);

const list = document.getElementById("context-clips")!;
const status = document.getElementById("context-status")!;
const picker = document.getElementById("image-picker") as HTMLInputElement;
const search = document.getElementById("context-search") as HTMLInputElement;
const filter = document.getElementById("context-filter") as HTMLSelectElement;
const undo = document.getElementById("context-undo") as HTMLButtonElement;
const pin = document.getElementById("context-pin") as HTMLButtonElement;
const rename = document.getElementById("context-rename") as HTMLDialogElement;
const name = document.getElementById("context-name") as HTMLInputElement;
let revision = 0, allClips: ContextClip[] = [], pinned = false;
const removed: string[] = [], observers: Array<{ disconnect(): void }> = [];
let closeMenu: (() => void) | undefined;
setDialogErrorHandler(contextError);
const button = (label: string, action: () => Promise<unknown>) => {
  const node = document.createElement("button"); node.type = "button"; node.textContent = label;
  node.addEventListener("click", () => { node.disabled = true; void action().catch(contextError).finally(() => { node.disabled = false; }); }); return node;
};
function paint(): void {
  closeMenu?.(); closeMenu = undefined;
  for (const observer of observers.splice(0)) observer.disconnect();
  for (let i = removed.length - 1; i >= 0; i--) if (!allClips.find(clip => clip.id === removed[i])?.removedAt) removed.splice(i, 1);
  const scroll = list.scrollTop, query = search.value.trim().toLocaleLowerCase();
  document.body.classList.toggle("context-has-clips", allClips.some(clip => !clip.removedAt));
  const candidates = allClips.filter(clip => filter.value === "removed" ? !!clip.removedAt : !clip.removedAt && (filter.value === "all" || clip.kind === filter.value));
  const clips = candidates.filter(clip => !query || [clip.title, clip.text, clip.source?.sessionId, clip.source?.workspace].some(value => value?.toLocaleLowerCase().includes(query)));
  list.replaceChildren(); undo.disabled = !removed.length; undo.hidden = !removed.length;
  const count = clips.length === candidates.length ? String(clips.length) : `${clips.length} / ${candidates.length}`;
  const removedFilter = filter.value === "removed";
  status.textContent = clips.length
    ? t(`Items: ${count}`, `${count} 项资料`) + (removedFilter ? t(" · Removed items retain their originals", " · 已移除，原件保留") : "")
    : query ? t("No matching items. Try a different search.", "没有匹配资料，试试其他关键词")
    : removedFilter ? t("No removed items.", "没有已移除资料")
    : t("No items yet. Drag text here from a chat.", "还没有资料，从聊天中拖一段文字试试");
  for (const clip of clips) {
    const card = document.createElement("article"); card.className = "context-clip"; card.draggable = true; card.dataset.clipId = clip.id;
    const type = clip.kind === "image" ? t("Image", "图片") : t("Text", "文字");
    card.setAttribute("aria-label", t(`${type}: ${clip.title}`, `${type}：${clip.title}`));
    card.addEventListener("dragstart", event => { if ((event.target as Element).closest("button,input")) { event.preventDefault(); return; } writeContextFileDrag(event, clip.id); });
    const head = document.createElement("div"); head.className = "context-clip-head";
    const kind = document.createElement("span"); kind.className = "context-clip-kind"; kind.textContent = clip.kind === "image" ? "▧" : "❞"; kind.setAttribute("aria-hidden", "true");
    const remove = async () => {
      await window.sancho.request(clip.removedAt ? "context/restore" : "context/remove", { id: clip.id });
      if (!clip.removedAt) removed.push(clip.id); await render(); contextNotice(clip.removedAt ? t("Item restored", "资料已恢复") : t("Item removed. The original is kept. Undo or find it under Removed.", "已移除，原件保留；可撤销或在已移除中找回"));
    };
    const renameClip = async () => { rename.dataset.clipId = clip.id; name.value = clip.title; rename.showModal(); name.focus(); name.select(); };
    const copy = async () => { const result = await window.sancho.desktopCommand("context_media", { action: "copy", id: clip.id }) as { copied?: boolean }; if (result.copied) contextNotice(clip.image ? t("Image copied", "已复制图片") : t("Original text copied", "已复制原文")); };
    const exportClip = async () => { const result = await window.sancho.desktopCommand("context_media", { action: "export", id: clip.id }) as { saved?: boolean }; if (result.saved) contextNotice(t("Original exported", "原件已导出")); };
    const title = button(clip.title, renameClip); title.className = "context-clip-title"; title.title = t(`${clip.title} · Click to rename`, `${clip.title} · 点击重命名`);
    const normalized = (value: string) => value.trim().replace(/\s+/g, " ");
    const content = normalized(clip.text ?? ""), label = normalized(clip.title);
    const repeatedTitle = !clip.image && (label === content || label === content.slice(0, 36));
    const more = button("⋯", async () => {
      const rect = more.getBoundingClientRect();
      closeMenu = showMenu([
        { key: "c", label: clip.image ? t("Copy Image", "复制图片") : t("Copy Original Text", "复制原文"), run: copy },
        { key: "e", label: t("Export Original…", "导出原件…"), run: exportClip },
        { key: "r", label: t("Rename", "重命名"), run: renameClip },
        { key: "x", label: clip.removedAt ? t("Restore Item", "恢复资料") : t("Remove Item", "移除资料"), run: remove },
      ], rect.right - 170, rect.bottom + 3, false, () => { more.setAttribute("aria-expanded", "false"); });
      more.setAttribute("aria-expanded", "true");
    });
    more.className = "context-clip-more"; more.title = t("Copy, export, rename, or remove", "复制、导出、重命名或移除");
    more.setAttribute("aria-label", t(`More actions for ${clip.title}`, `更多资料操作：${clip.title}`)); more.setAttribute("aria-haspopup", "menu"); more.setAttribute("aria-expanded", "false");
    head.append(kind); if (!repeatedTitle) head.append(title); head.append(more);
    card.append(head);
    if (clip.image) {
      const image = document.createElement("img"); image.alt = clip.title; image.draggable = false; image.loading = "lazy"; image.tabIndex = 0; image.title = t("Click to view the original. Drag the card to reuse it.", "点击查看原图；拖动整张卡片可复用");
      const preview = () => openImageViewer({ title: clip.title, image: clip.image!, url: window.sancho.request("context/image", { id: clip.id }).then(value => (value as { url: string }).url) });
      image.addEventListener("click", preview); image.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); preview(); } });
      const observer = new IntersectionObserver(entries => { if (!entries.some(entry => entry.isIntersecting)) return; observer.disconnect();
        void window.sancho.request("context/image", { id: clip.id }).then(value => { image.src = (value as { url: string }).url; }).catch(contextError);
      }); card.append(image); observer.observe(image); observers.push(observer);
    } else {
      const text = document.createElement("pre"); text.className = "context-clip-text"; text.textContent = clip.text ?? "";
      const expand = document.createElement("button"); expand.type = "button"; expand.className = "context-clip-expand"; expand.textContent = t("Show Full Text", "展开全文"); expand.hidden = true;
      expand.setAttribute("aria-expanded", "false");
      expand.addEventListener("click", () => {
        const expanded = text.classList.toggle("expanded"); expand.textContent = expanded ? t("Collapse", "收起") : t("Show Full Text", "展开全文");
        expand.setAttribute("aria-expanded", String(expanded));
      });
      const observer = new ResizeObserver(() => { expand.hidden = !text.classList.contains("expanded") && text.scrollHeight <= text.clientHeight + 1; });
      observer.observe(text); observers.push(observer); card.append(text, expand);
    }
    const actions = document.createElement("footer");
    if (clip.source?.sessionId) actions.append(button(t("↗ Source", "↗ 来源"), () => window.sancho.desktopCommand("context_source", { id: clip.id })));
    else { const origin = document.createElement("span"); origin.textContent = t("Saved on this device", "本机资料"); actions.append(origin); }
    actions.append(button(t("Add to Message", "放入输入框"), async () => { if (clip.removedAt) await window.sancho.request("context/restore", { id: clip.id }); return window.sancho.desktopCommand("context_attach", { id: clip.id }); }));
    card.append(actions); list.append(card);
  }
  list.scrollTop = scroll;
}
async function render(): Promise<void> { const current = ++revision; const clips = await window.sancho.request("context/list", { includeRemoved: true }) as ContextClip[]; if (current !== revision) return; allClips = clips; paint(); }
async function importFiles(files: File[]): Promise<void> { for (const file of files) await importContextImage(file); await render(); contextNotice(t("Image saved to Context Tray", "图片已保存到暂存区")); }
search.addEventListener("input", paint); filter.addEventListener("change", () => { list.scrollTop = 0; paint(); });
document.addEventListener("keydown", event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && !rename.open) { event.preventDefault(); search.focus(); search.select(); } });
undo.addEventListener("click", () => { const id = removed.pop(); if (id) void window.sancho.request("context/restore", { id }).then(render).catch(error => { removed.push(id); contextError(error); }); });
document.getElementById("context-rename-form")!.addEventListener("submit", event => { event.preventDefault(); const title = name.value.trim(); if (!title) { name.focus(); return; }
  void window.sancho.request("context/rename", { id: rename.dataset.clipId, title }).then(() => { rename.close(); return render(); }).catch(contextError); });
document.getElementById("context-rename-cancel")!.addEventListener("click", () => rename.close());
const pinLabel = () => { pin.textContent = pinned ? t("Pinned", "已置顶") : t("Pin Window", "置顶"); pin.setAttribute("aria-pressed", String(pinned)); pin.title = t("Keep the Context Tray above other windows", "让暂存区保持在其他窗口上方"); };
void window.sancho.desktopCommand("context_preferences").then(value => { pinned = (value as { pinned: boolean }).pinned; pinLabel(); }).catch(contextError);
pin.addEventListener("click", () => { pin.disabled = true; void window.sancho.desktopCommand("context_preferences", { pinned: !pinned }).then(value => { pinned = (value as { pinned: boolean }).pinned; pinLabel(); }).catch(contextError).finally(() => { pin.disabled = false; }); });
document.getElementById("import-images")!.addEventListener("click", () => picker.click());
document.getElementById("context-paste")!.addEventListener("click", event => {
  const button = event.currentTarget as HTMLButtonElement; button.disabled = true;
  void window.sancho.desktopCommand("context_paste").then(() => { contextNotice(t("Clipboard item saved", "已保存剪贴板资料")); return render(); }).catch(contextError).finally(() => { button.disabled = false; });
});
picker.addEventListener("change", () => { const files = [...picker.files ?? []]; picker.value = ""; void importFiles(files).catch(contextError); });
document.body.addEventListener("dragover", event => { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"; document.body.classList.add("context-drag-over"); });
document.body.addEventListener("dragleave", event => { if (!document.body.contains(event.relatedTarget as Node)) document.body.classList.remove("context-drag-over"); });
document.body.addEventListener("drop", event => {
  event.preventDefault(); document.body.classList.remove("context-drag-over"); const files = [...event.dataTransfer?.files ?? []];
  const operation = readContextDrag(event).then(async payload => {
    if (!payload) { if (files.length) await importFiles(files); return; }
    const clip = await saveContextPayload(payload);
    if (payload.clipId && !clip.removedAt) return;
    await render(); contextNotice(payload.clipId ? t("Item restored", "资料已恢复") : t("Saved to Context Tray", "已保存到暂存区"));
  });
  void operation.catch(contextError);
});
document.body.addEventListener("paste", event => {
  if ((event.target as Element).closest("input,textarea,[contenteditable=true]")) return;
  const files = [...event.clipboardData?.files ?? []].filter(file => file.type.startsWith("image/"));
  if (files.length) { event.preventDefault(); void importFiles(files).catch(contextError); }
  else { const text = event.clipboardData?.getData("text/plain"); if (text?.trim()) { event.preventDefault(); void saveContextPayload({ kind: "text", text }).then(render).then(() => contextNotice(t("Text saved to Context Tray", "文字已保存到暂存区"))).catch(contextError); } }
});
window.sancho.onNotification(message => {
  if (message.method === "desktop/command" && (message.params as { command?: string } | undefined)?.command === "close_window") {
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]"); if (dialog) dialog.close(); else void window.sancho.desktopCommand("context_hide").catch(contextError);
  }
  if (message.method === "context/changed") void render().catch(contextError);
  if (message.method === "runtime/disconnected") status.textContent = t("The runtime disconnected. Restart Sancho to reconnect. Saved items are kept.", "运行服务断开，请重启 Sancho；已保存资料保留。");
});
void render().catch(contextError);
