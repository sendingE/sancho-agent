import { t } from "../i18n.js";
import type { CleanupPreview, CleanupResult } from "../../storage/maintenance.js";
import type { StoragePolicy } from "../../storage/policy.js";
import { button, checkbox, createDialogFrame, element, emptyState, field, pill, section } from "./dialog-frame.js";
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
const labels = { logs: t("1 Runtime logs", "1 运行日志"), temporary: t("2 Temporary files", "2 临时文件"), cache: t("3 Model cache", "3 模型缓存"), dependency_cache: t("3 Workspace cache", "3 项目缓存"), tool_output: t("4 Tool output files", "4 工具结果文件") };

function stat(label: string): { root: HTMLElement; value: HTMLElement } {
  const root = element("div", "dialog-stat"), value = element("strong", "dialog-stat-value", "—");
  root.append(element("span", "dialog-stat-label", label), value);
  return { root, value };
}

export function installStorageSettings(): void {
  document.getElementById("storage-button")!.addEventListener("click", () => { void show().catch(error => window.alert(String(error))); });
  async function show() {
    const { dialog, body, footer } = createDialogFrame({
      className: "storage-settings", iconFrom: "storage-button",
      title: t("Storage Management", "存储管理"),
      subtitle: t("Chats are kept. Automatic cleanup removes only expired files known to be idle. It skips open sessions and keeps code backups, dependencies, credentials, and settings.", "对话长期保留。自动清理只处理到期且可确认闲置的文件；不删除代码备份、依赖、凭据和配置。当前打开的会话会跳过。"),
    });
    const error = element("p", "dialog-message"); error.setAttribute("role", "alert");
    const scanned = stat(t("Managed files scanned", "已扫描受管文件")), reclaimable = stat(t("Reclaimable", "可释放"));
    const summary = element("div", "storage-summary dialog-stats");
    summary.append(scanned.root, reclaimable.root, element("p", "dialog-note storage-summary-note", t("Files that could not be inspected are excluded.", "无法检查的文件不计入容量。")));
    const { label: refLabel, input: referenced } = checkbox(t("Include expired full outputs still referenced in session history. Deleting them removes access to the full output and keeps the chat.", "同时预览到期、仍被历史引用的全文（手动删除后将无法回读，聊天保留）"));
    const workspace = element("input"); workspace.placeholder = t("Absolute path to a closed workspace", "已关闭项目的绝对路径"); workspace.setAttribute("aria-label", t("Workspace cache directory", "项目缓存目录")); workspace.spellcheck = false;
    const entries = element("div", "storage-entries");
    const previewButton = button(t("Refresh Preview", "刷新预览"));
    const clean = button(t("Confirm Cleanup of Eligible Items", "确认清理预览中的可清理项"), "danger"); clean.disabled = true;
    const close = button(t("Close", "关闭")); close.onclick = () => dialog.close();
    const scope = section(t("Preview scope", "预览范围"), previewButton);
    const workspaceRow = field(t("Optional: only node_modules/.cache/sancho is cleaned", "可选：只清理 node_modules/.cache/sancho"), workspace, true);
    scope.content.append(refLabel, workspaceRow);
    const items = section(t("Files", "文件"));
    items.content.append(entries);
    const settings = element("details", "dialog-disclosure"), settingsTitle = element("summary", undefined, t("Automatic Cleanup and Retention", "自动清理与保留期限")); settings.append(settingsTitle);
    const settingsBody = element("div", "dialog-disclosure-body");
    const { label: autoLabel, input: automatic } = checkbox(t("Try automatic cleanup at startup and every 24 hours", "启动时及每 24 小时尝试一次自动清理"));
    const grid = element("div", "dialog-grid");
    const inputs = new Map<string, HTMLInputElement>();
    for (const [key, label] of [["logDays", t("Runtime logs (days)", "运行日志（天）")], ["temporaryHours", t("Leftover temporary files (hours)", "异常临时文件（小时）")], ["cacheDays", t("Unused model cache (days)", "未使用模型缓存（天）")], ["orphanDays", t("Unreferenced full outputs (days)", "无引用全文（天）")]]) {
      const input = element("input"); input.type = "number"; input.min = "1"; input.setAttribute("aria-label", label!); grid.append(field(label!, input)); inputs.set(key!, input);
    }
    const save = button(t("Save Settings", "保存设置"));
    const saveRow = element("div", "dialog-row-end"); saveRow.append(save);
    settingsBody.append(autoLabel, grid, saveRow); settings.append(settingsBody);
    let current: (CleanupPreview & { token: string }) | undefined;
    const invalidate = () => { current = undefined; clean.disabled = true; };
    referenced.onchange = invalidate; workspace.oninput = invalidate;
    const refresh = async () => {
      invalidate(); error.textContent = ""; error.className = "dialog-message"; previewButton.disabled = true;
      try {
        const result = await window.sancho.request("storage/preview", { includeReferenced: referenced.checked, ...(workspace.value.trim() ? { workspace: workspace.value.trim() } : {}) }) as CleanupPreview & { token: string };
        current = result; automatic.checked = result.policy.automatic;
        for (const [key, input] of inputs) input.value = String(result.policy[key as keyof StoragePolicy]);
        scanned.value.textContent = size(result.totalBytes); reclaimable.value.textContent = size(result.reclaimableBytes);
        reclaimable.root.classList.toggle("positive", result.reclaimableBytes > 0);
        entries.replaceChildren();
        if (!result.items.length) entries.append(emptyState(t("No managed files found.", "没有发现受管文件。")));
        for (const item of result.items) {
          const row = element("div", "storage-entry");
          const head = element("div", "storage-entry-head");
          head.append(element("strong", undefined, labels[item.kind]), element("span", "storage-entry-size", size(item.bytes)), item.eligible ? pill(t("Eligible for cleanup", "可清理"), "warn") : pill(t("Keep", "保留")));
          row.append(head, element("code", "storage-entry-path", item.path), element("span", "storage-entry-reason", item.reason));
          entries.append(row);
        }
        if (result.warnings.length) { error.textContent = result.warnings.join("\n"); error.className = "dialog-message warning"; }
        clean.disabled = !result.items.some(item => item.eligible);
      } finally { previewButton.disabled = false; }
    };
    const fail = (cause: unknown) => { error.textContent = String(cause); error.className = "dialog-message error"; };
    previewButton.onclick = () => { void refresh().catch(fail); };
    save.onclick = async () => {
      if (!current) return;
      save.disabled = true;
      try { await window.sancho.request("storage/configure", { policy: { ...current.policy, automatic: automatic.checked, ...Object.fromEntries([...inputs].map(([key, input]) => [key, Number(input.value)])) } }); await refresh(); }
      catch (cause) { fail(cause); } finally { save.disabled = false; }
    };
    clean.onclick = async () => {
      if (!current) return;
      const amount = size(current.reclaimableBytes);
      const prompt = [
        t(`Permanently delete eligible files in this preview and reclaim about ${amount}?`, `将清理当前预览中可清理的文件，预计 ${amount}。删除不可撤销。`),
        referenced.checked
          ? t("Expired full outputs still referenced in history may be deleted. Chats will be kept.", "历史引用的到期全文也可能删除，聊天仍保留。")
          : t("Referenced full outputs will be kept.", "被引用全文保留。"),
        workspace.value ? t("Confirm that npm or pnpm has stopped in this workspace.", "请确认已停止项目 npm/pnpm。") : "",
      ].filter(Boolean).join(t(" ", ""));
      if (!window.confirm(prompt)) return;
      const token = current.token; invalidate();
      try {
        const result = await window.sancho.request("storage/clean", { token, confirmed: true }) as CleanupResult;
        await refresh();
        const { removed, skipped, failed } = result;
        const reclaimed = size(result.reclaimedBytes);
        error.textContent = t(
          `Reclaimed ${reclaimed}. Removed: ${removed.length} files or record groups, skipped: ${skipped.length}, failed: ${failed.length}.\n`,
          `释放 ${reclaimed}；删除 ${removed.length} 个文件/记录组，跳过 ${skipped.length}，失败 ${failed.length}。\n`,
        ) + failed.map(item => `${item.path}: ${item.reason}`).join("\n");
        error.className = failed.length ? "dialog-message warning" : "dialog-message success";
      }
      catch (cause) { fail(cause); }
    };
    dialog.addEventListener("close", () => dialog.remove());
    body.append(summary, scope.root, items.root, settings, error);
    footer.append(close, clean);
    document.body.append(dialog); dialog.showModal();
    try { await refresh(); } catch (cause) { fail(cause); }
  }
}
