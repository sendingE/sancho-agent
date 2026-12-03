import { language, t } from "../i18n.js";
import type { SessionSummary } from "../../workbench/session.js";
import type { BackupMode, BackupStatus, WorkspaceSnapshot } from "../../backup/store.js";
import type { BackupCleanupPreview, BackupCleanupResult } from "../../backup/maintenance.js";
import { button, createDialogFrame, element, emptyState, field, pill, section } from "./dialog-frame.js";

const targetBytes = 500 * 1024 * 1024;

function backupCounts(item: BackupCleanupPreview["projects"][number]): string {
  const available = item.snapshots.filter(snapshot => !snapshot.cleanup).length;
  const pending = item.snapshots.filter(snapshot => snapshot.cleanup?.status === "pending").length;
  const removed = item.snapshots.filter(snapshot => snapshot.cleanup?.status === "done").length;
  return t(`Available: ${available} · Pending cleanup: ${pending} · Removed: ${removed}`, `可用 ${available} 份 · 清理中 ${pending} 份 · 已清理 ${removed} 份`);
}

export function installBackupSettings(currentSession: () => SessionSummary | undefined): void {
  document.getElementById("backup-button")!.addEventListener("click", () => {
    const session = currentSession();
    const id = session?.id;
    const external = Boolean(session?.backend);
    const { dialog, body, footer } = createDialogFrame({
      className: "backup-settings", iconFrom: "backup-button",
      title: t("Workspace Backup", "工作区备份"),
      subtitle: external
        ? t("Take a snapshot of this local workspace when you choose. The external agent controls its own file operations. Workspace restoration is unavailable.", "手动为当前工作区保存快照。文件操作由外部 Agent 控制，暂不提供工作区恢复。")
        : t("Sancho takes one backup per turn before the first approved file write or shell command. Project backups expire after 15 days of inactivity. The total target is 500 MiB. Sancho packs backups first, then removes older ones, keeping at least one for each unexpired workspace. Automatic cleanup skips open projects. Manual cleanup can process idle projects in this instance. Cleanup is permanent and leaves the workspace, Git, and chats intact. To restore files, close this workspace and use sancho backup restore-preview in your terminal.", "每轮首次获批的写文件或 Shell 命令前保存一次。闲置 15 天清空项目备份；全部项目合计目标 500 MiB，先打包再淘汰旧备份，未过期项目至少留一份。自动清理跳过打开的项目；手动可清理本实例的空闲项目。清理不可撤销，不修改工作目录、用户 Git 或聊天。要恢复文件，请关闭此工作区，然后在终端运行 sancho backup restore-preview。"),
    });
    const error = element("p", "dialog-message"); error.setAttribute("role", "alert");
    const report = (text: string, tone: "error" | "success" | "warning" = "error") => { error.textContent = text; error.className = `dialog-message ${text ? tone : ""}`; };

    // Current workspace: identity, state and mode.
    const workspacePath = element("code", "dialog-path"), statusPills = element("div", "dialog-pills"), directory = element("p", "dialog-note backup-directory");
    const status = element("div", "backup-status");
    status.append(workspacePath, statusPills, directory);
    const mode = element("select"); mode.setAttribute("aria-label", t("Workspace backup mode", "工作区备份模式"));
    for (const [value, text] of [["auto", t("Automatic for Git projects", "自动：Git 项目开启")], ["on", t("On for all directories", "开启：包括非 Git 目录")], ["off", t("Off", "关闭")]]) {
      const option = document.createElement("option"); option.value = value!; option.textContent = text!; mode.append(option);
    }
    const save = button(t("Save Settings", "保存设置"));
    const modeRow = element("div", "dialog-inline");
    modeRow.append(field(t("Backup mode", "备份模式"), mode), save);
    const capture = button(t("Take Snapshot", "保存快照"));
    if (external) modeRow.append(capture);
    const current = section(t("This workspace", "当前工作区"));
    current.content.append(status, modeRow);

    // Backup history for the open session's workspace.
    const refresh = button(t("Refresh History", "刷新历史"), "ghost");
    const entries = element("div", "storage-entries backup-history");
    const history = section(t("History", "备份历史"), refresh);
    history.content.append(entries);

    // Space and cleanup across workspaces.
    const usage = element("p", "dialog-note backup-usage"), meter = element("div", "dialog-meter"), meterFill = element("span"); meter.append(meterFill);
    const projectDetails = element("p", "dialog-note backup-project-details"), project = element("select"); project.setAttribute("aria-label", t("Workspace to clean up", "清理备份项目"));
    const projectField = field(t("Workspace", "项目"), project, true);
    const prune = button(t("Run Cleanup Now", "立即按规则清理"));
    const clear = button(t("Clear Backups for Selected Workspace", "清空指定项目备份"));
    const cleanupActions = element("div", "dialog-actions-row"); cleanupActions.append(prune, clear);
    const previewText = element("pre", "backup-cleanup-preview");
    const confirm = button(t("Confirm Permanent Cleanup", "确认不可撤销清理"), "danger"); confirm.hidden = true;
    const cancel = button(t("Cancel Cleanup", "取消清理")); cancel.hidden = true;
    const confirmRow = element("div", "dialog-actions-row backup-confirm"); confirmRow.append(cancel, confirm);
    const syncPreview = () => { previewText.hidden = !previewText.textContent; confirmRow.hidden = confirm.hidden && cancel.hidden; };
    const cleanup = section(t("Space and cleanup", "空间与清理"));
    cleanup.content.append(meter, usage, projectField, projectDetails, cleanupActions, previewText, confirmRow);
    syncPreview();

    let token: string | undefined;
    cancel.onclick = () => { token = undefined; confirm.hidden = true; cancel.hidden = true; previewText.textContent = t("Cleanup canceled. Backups are unchanged.", "已取消，备份保持原状。"); syncPreview(); };
    const close = button(t("Close", "关闭")); close.onclick = () => dialog.close();
    const load = async () => {
      report("");
      if (!external) {
        const inventory = await window.sancho.request("backup/preview", {}) as BackupCleanupPreview;
        const totalMiB = (inventory.totalBytes / 1024 / 1024).toFixed(2);
        usage.textContent = t(
          `Backup space: ${totalMiB} MiB / target 500 MiB · Expires after 15 days without a backup attempt`,
          `备份实际占用 ${totalMiB} MiB / 目标 500 MiB · 最近备份尝试后闲置 15 天`,
        ) + (inventory.warnings.length ? "\n" + inventory.warnings.join("\n") : "");
        const ratio = Math.min(1, inventory.totalBytes / targetBytes);
        meterFill.style.width = `${Math.max(ratio > 0 ? 1.5 : 0, ratio * 100)}%`; meter.classList.toggle("warn", ratio >= 0.8);
        const selected = project.value; project.replaceChildren();
        for (const item of inventory.projects) {
          const option = document.createElement("option"); option.value = item.key;
          option.textContent = [item.workspace || item.key, backupCounts(item),
            item.active ? t("In use", "使用中") : "", item.error ? t("Retained due to an error", "异常保留") : "",
          ].filter(Boolean).join(" · ");
          project.append(option);
        }
        if ([...project.options].some(option => option.value === selected)) project.value = selected;
        const showProject = () => {
          const item = inventory.projects.find(item => item.key === project.value);
          const retry = item?.recoveryPending ? t(" · Previous cleanup pending resume or recovery", " · 上次清理待续做/回收") : "";
          projectDetails.textContent = item ? `${backupCounts(item)}${retry}` : t("No workspace backups yet.", "暂无项目备份。");
        };
        project.onchange = showProject; showProject();
        projectField.hidden = !project.options.length;
        clear.disabled = !project.options.length;
      }
      if (!id) {
        workspacePath.hidden = true; statusPills.replaceChildren(pill(t("No session", "未打开会话"), "muted"));
        directory.textContent = t("No session is open. You can still manage existing backups.", "未打开会话；可以管理已有项目备份。"); mode.disabled = true; save.disabled = true;
        entries.replaceChildren(emptyState(t("Open a session to see its backup history.", "打开会话后可查看备份历史。")));
        return;
      }
      const state = await window.sancho.request("backup/status", { sessionId: id }) as BackupStatus;
      mode.value = state.mode;
      capture.disabled = !state.enabled;
      workspacePath.textContent = state.workspace;
      const projectKind = state.gitManaged === null ? t("Off, Git not checked", "已关闭，未检测 Git")
        : state.gitManaged ? t("Git project", "Git 项目") : t("Non-Git directory", "非 Git 目录");
      statusPills.replaceChildren(state.enabled ? pill(t("Enabled", "已开启"), "ok") : pill(t("Disabled", "未开启"), "muted"), pill(projectKind));
      directory.textContent = t(`Backup directory: ${state.directory}`, `备份目录：${state.directory}`);
      const snapshots = await window.sancho.request("backup/list", { sessionId: id }) as WorkspaceSnapshot[];
      entries.replaceChildren();
      if (!snapshots.length) entries.append(emptyState(external ? t("No snapshots yet.", "暂无快照。")
        : t("No backups yet. With backups enabled, the first approved file write or shell operation creates one.", "暂无备份。开启后，首次获批的写文件或 Shell 操作前会创建。")));
      for (const item of snapshots) {
        const details = element("details", "backup-snapshot"), summary = element("summary"), files = element("pre", "backup-files");
        const createdAt = new Date(item.createdAt).toLocaleString(language);
        const kib = (item.bytes / 1024).toFixed(1);
        summary.append(element("strong", undefined, createdAt), element("span", "backup-snapshot-meta", t(`Files: ${item.files} · Original size: ${kib} KiB`, `${item.files} 个文件 · 原文件总量 ${kib} KiB`)));
        const identity = element("p", "dialog-note backup-identity");
        identity.textContent = t(`Session ${item.sessionId}`, `会话 ${item.sessionId}`) + ` · Turn ${item.runId}\n${item.id}`;
        let loaded = false;
        details.ontoggle = () => {
          if (!details.open || loaded) return;
          loaded = true; files.textContent = t("Loading file list…", "读取文件清单…");
          void window.sancho.request("backup/inspect", { sessionId: id, id: item.id }).then(value => {
            files.textContent = (value as { paths: string[] }).paths.join("\n") || t("Empty directory snapshot", "空目录快照（无文件）");
          }).catch(cause => { loaded = false; files.textContent = String(cause); });
        };
        details.append(summary, identity, files); entries.append(details);
      }
    };
    save.onclick = async () => {
      save.disabled = true;
      try {
        await window.sancho.request("backup/configure", { sessionId: id, mode: mode.value as BackupMode });
        await load();
        report(external ? t("Snapshot settings saved.", "已保存快照设置。")
          : t("Saved for future backup attempts. An attempt already made this turn will not repeat.", "已保存，供后续备份尝试使用；本轮若已尝试过则不再重复。"), "success");
      } catch (cause) { report(String(cause)); } finally { save.disabled = false; }
    };
    capture.onclick = async () => {
      capture.disabled = true;
      try {
        const result = await window.sancho.request("workbench/backup/capture", { sessionId: id });
        await load();
        report(result ? t("Snapshot saved.", "快照已保存。") : t("Backups are disabled for this workspace.", "此工作区尚未启用备份。"), result ? "success" : "warning");
      } catch (cause) {
        capture.disabled = false;
        report(String(cause));
      }
    };
    refresh.onclick = () => { void load().catch(cause => report(String(cause))); };
    const preview = async (action: "prune" | "clear") => {
      token = undefined; confirm.hidden = true; cancel.hidden = true; report(""); syncPreview();
      try {
        const value = await window.sancho.request("backup/preview", { action, ...(action === "clear" ? { project: project.value } : {}) }) as BackupCleanupPreview & { token: string };
        const selected = value.projects.filter(item => action !== "clear" || item.key === value.project);
        previewText.textContent = selected.map(item => {
          const projectName = item.workspace || item.key;
          if (item.active || item.error) {
            const reason = item.error || t("in use", "正在使用");
            return t(`${projectName}: skipped, ${reason}`, `${projectName}：跳过，${reason}`);
          }
          const count = item.snapshots.filter(s => !s.cleanup).length;
          if (item.recoveryPending) return t(`${item.workspace || item.key}: resumes recorded cleanup only. New backups will be kept.`, `${item.workspace || item.key}：仅续做上次已记录的清理/回收，本次不会删除新备份。`);
          const expired = item.lastAttemptAt && Date.parse(item.lastAttemptAt) <= Date.parse(value.createdAt) - value.idleDays * 86_400_000;
          const maximum = Math.max(0, count - 1);
          return action === "clear" || expired
            ? t(`${projectName}: Clear backups (${count}).`, `${projectName}：清空 ${count} 份备份。`)
            : t(`${projectName}: Pack backups first. If over capacity, remove up to ${maximum} older backups and keep the newest.`, `${projectName}：先打包；容量超标时最多淘汰 ${maximum} 份旧备份，保留最后一份。`);
        }).join("\n") + t("\nCleanup only processes the backups in this preview that have not changed. It may not reach the 500 MiB target.", "\n只处理本次预览内且执行时未变化的备份；不能保证达到 500 MiB。");
        token = value.token; confirm.hidden = false; cancel.hidden = false;
      } catch (cause) { report(String(cause)); }
      syncPreview();
    };
    prune.onclick = () => { void preview("prune"); }; clear.onclick = () => { void preview("clear"); };
    confirm.onclick = async () => {
      if (!token) return;
      const accepted = token; token = undefined; confirm.disabled = true; cancel.hidden = true;
      try {
        const result = await window.sancho.request("backup/clean", { token: accepted, confirmed: true }) as BackupCleanupResult;
        await load();
        const { removed, skipped, failed, warnings } = result;
        const before = (result.beforeBytes / 1024 / 1024).toFixed(2);
        const after = (result.afterBytes / 1024 / 1024).toFixed(2);
        previewText.textContent = [
          t(`Removed: ${removed.length}, skipped: ${skipped.length}, failed: ${failed.length}. Space: ${before} → ${after} MiB.`,
            `清理 ${removed.length} 份，跳过 ${skipped.length} 项，失败 ${failed.length} 项。占用 ${before} → ${after} MiB。`),
          ...warnings, ...skipped.map(item => item.reason), ...failed.map(item => item.message),
        ].join("\n");
      } catch (cause) { report(String(cause)); }
      finally { confirm.hidden = true; confirm.disabled = false; syncPreview(); }
    };
    dialog.addEventListener("close", () => dialog.remove());
    body.append(current.root, history.root, ...(external ? [] : [cleanup.root]), error);
    footer.append(close);
    document.body.append(dialog); dialog.showModal();
    void load().catch(cause => report(String(cause)));
  });
}
