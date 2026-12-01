import { t } from "../i18n.js";
import type { UserImage } from "../../runtime/types.js";

/** Native HTML modal keeps keyboard focus and Escape behavior in either window. */
export function openImageViewer(options: { title: string; url: string | Promise<string>; image?: UserImage; resolveImage?: () => Promise<UserImage> }): void {
  if (document.querySelector(".image-viewer[open]")) return;
  const previous = document.activeElement as HTMLElement | null;
  const dialog = document.createElement("dialog"); dialog.className = "image-viewer"; dialog.setAttribute("aria-label", t(`Image viewer: ${options.title}`, `图片查看：${options.title}`));
  const header = document.createElement("header"), title = document.createElement("strong"); title.textContent = options.title;
  const viewport = document.createElement("div"); viewport.className = "image-viewer-viewport";
  const image = document.createElement("img"); image.alt = options.title; image.draggable = false; viewport.append(image);
  const status = document.createElement("p"); status.className = "image-viewer-status"; status.setAttribute("role", "status"); status.textContent = t("Loading original image…", "正在加载原图…");
  const actions = document.createElement("div"); actions.className = "image-viewer-actions";
  const button = (text: string, action: () => void) => { const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.addEventListener("click", action); return b; };
  const close = button(t("Close (Esc)", "关闭 Esc"), () => dialog.close()); close.className = "image-viewer-close";
  const zoom = button(t("Actual Size", "查看 100%"), () => { const actual = viewport.classList.toggle("actual-size"); zoom.textContent = actual ? t("Fit to Window", "适应窗口") : t("Actual Size", "查看 100%"); }); zoom.disabled = true;
  let reference: Promise<UserImage> | undefined;
  const action = (kind: "copy" | "export") => {
    reference ??= options.image ? Promise.resolve(options.image) : options.resolveImage?.();
    if (!reference) return;
    copy.disabled = save.disabled = true;
    void reference.then(image => window.sancho.desktopCommand("context_media", { action: kind, image }))
      .then(value => { const result = value as { copied?: boolean; saved?: boolean }; status.textContent = result.copied ? t("Image copied. Paste it into another app.", "已复制图片，可粘贴到其他应用") : kind === "copy" ? t("A newer copy took precedence.", "已使用较新的复制内容") : result.saved ? t("Original exported", "原件已导出") : t("Export canceled", "已取消导出"); })
      .catch(error => { reference = undefined; status.textContent = t(`Could not complete the operation: ${error instanceof Error ? error.message : String(error)}`, `操作失败：${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { copy.disabled = save.disabled = false; });
  };
  const copy = button(t("Copy Image", "复制图片"), () => action("copy")), save = button(t("Export Original…", "导出原件…"), () => action("export")); copy.disabled = save.disabled = true;
  actions.append(zoom, copy, save); header.append(title, close); dialog.append(header, viewport, status, actions); document.body.append(dialog);
  dialog.addEventListener("close", () => { dialog.remove(); previous?.focus(); }, { once: true });
  dialog.addEventListener("click", event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } });
  dialog.showModal(); close.focus();
  void Promise.resolve(options.url).then(async url => { image.src = url; await image.decode(); if (!dialog.open) return;
    status.textContent = t(`${image.naturalWidth} × ${image.naturalHeight} · Original image`, `${image.naturalWidth} × ${image.naturalHeight} · 原始图片`); zoom.disabled = copy.disabled = save.disabled = false;
  }).catch(error => { status.textContent = t(`Could not read the original image: ${error instanceof Error ? error.message : String(error)}`, `原图读取失败：${error instanceof Error ? error.message : String(error)}`); });
}
