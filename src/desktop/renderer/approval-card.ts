import { t } from "../i18n.js";
import type { ApprovalChoice } from "../../security/approval.js";
import type { WorkbenchApproval } from "../../workbench/session.js";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
}

export function approvalCard(request: WorkbenchApproval, respond: (choice: ApprovalChoice | { optionId: string }) => Promise<void>, copy: (text: string) => void): HTMLElement {
  if (request.externalOptions) return externalApprovalCard(request, respond);
  const view = request.presentation;
  const title = view.english ? t(view.english.title, view.title) : view.title;
  const warning = view.english?.warning && view.warning ? t(view.english.warning, view.warning) : view.warning;
  const card = element("section", "approval-card");
  card.dataset.approvalId = request.approvalId;
  card.setAttribute("aria-label", title);
  const header = element("div", "approval-heading");
  header.append(element("span", "approval-file-icon", view.file ? "▤" : ">_"), element("h3", "", title), element("span", "approval-waiting", t("◷ Approval required", "◷ 等待授权")));
  const project = element("div", "approval-project");
  project.append(element("span", "", t(`Workspace  ${view.workspaceName}`, `项目  ${view.workspaceName}`)));
  const path = element("details", "approval-path");
  path.append(element("summary", "", t("Show full path", "查看完整路径")));
  const pathText = view.file?.path ?? view.workspace;
  const copyPath = element("button", "text-button", t("Copy path", "复制路径")); copyPath.type = "button";
  copyPath.addEventListener("click", () => copy(pathText));
  path.append(element("code", "", pathText), copyPath);
  project.append(path);
  card.append(header, project);
  if (view.workspaceTrustRequired) card.append(element("p", "approval-warning", t("Confirm that you trust this workspace before the first operation. Approval also trusts the workspace for this session. The sandbox remains active. Trust expires when you restart or revoke it.", "首次执行：请确认信任这个工作目录。批准本次操作也会在当前会话信任目录；不会解除沙箱限制，重启或撤销权限后失效。")));
  if (view.file) {
    const file = view.file;
    const diff = element("div", "approval-diff");
    const heading = element("div", "diff-heading");
    heading.append(element("strong", "", file.relativePath), element("span", "diff-operation", file.operation === "create" ? t("Create", "新增") : t("Modify", "修改")), element("span", "diff-count", `+${file.added}  −${file.removed}`));
    const code = element("div", "diff-lines"); code.tabIndex = 0; code.setAttribute("aria-label", t("File change preview", "文件修改预览"));
    for (const line of file.lines) {
      const row = element("div", `diff-line ${line.kind}`);
      row.append(element("span", "diff-number", String(line.before ?? "")), element("span", "diff-number", String(line.after ?? "")),
        element("span", "diff-sign", line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "), element("code", "", line.text));
      code.append(row);
    }
    if (!file.lines.length) code.append(element("p", "diff-note", t("The file is empty or has no text changes.", "文件内容为空或没有文本差异。")));
    diff.append(heading, code);
    if (file.newlineChanged) diff.append(element("p", "diff-note", t("The trailing newline changed.", "文件末尾换行发生变化。")));
    if (file.bomChanged) diff.append(element("p", "diff-note", t("The UTF-8 byte order mark (BOM) changed.", "UTF-8 文件头（BOM）发生变化。")));
    if (file.truncated) diff.append(element("p", "diff-note", t("The preview is truncated. Approval writes the complete file. See technical details for the full arguments.", "预览已截断，未显示全部内容。批准将写入完整文件；可在技术详情中查看完整参数。")));
    card.append(diff);
  } else {
    card.append(element("pre", "approval-command", view.command ?? ""));
  }
  if (warning) card.append(element("p", "approval-warning", warning));
  if (view.sessionWriteAllowed) {
    card.append(element("p", "approval-scope", t(`Session approval allows creating and editing files in ${view.workspaceName}`, `本会话授权：允许新增、修改 ${view.workspaceName} 内的文件`)),
      element("p", "approval-boundary", t("Commands, network access, and files outside the workspace require separate approval. Session approval expires on restart.", "不包含执行命令、联网或项目外文件；重启后需重新授权。")));
  }
  if (view.sessionCommandAllowed) {
    card.append(element("p", "approval-scope", t("Session trust applies to this exact command, its arguments, and the current workspace.", "本会话信任：只匹配这条完整命令、执行参数和当前工作目录")),
      element("p", "approval-boundary", t("Changes to arguments require approval again. Other commands remain subject to approval and safety rules still apply. Revoke trust in Permissions. It expires on restart or reset.", "参数变化会重新询问；不放行其他命令，安全禁令仍生效。可在顶部权限菜单撤销；重启或重置后失效。")));
  }
  if (view.sessionMcpToolAllowed && view.mcp) {
    card.append(
      element("p", "approval-scope", t(`Session trust allows ${view.mcp.serverId} / ${view.mcp.toolName} on ${view.mcp.target} for this session.`, `本会话信任：允许在当前会话复用 MCP 工具 ${view.mcp.serverId} / ${view.mcp.toolName}`)),
      element("p", "approval-boundary", t("Other tools on this MCP server still require approval. Revoke anytime in Permissions. Expires on restart or reset.", "同一 MCP 服务的其他工具仍需单独授权。可在顶部权限菜单随时撤销；重启或重置后失效。")),
    );
  }
  if (view.network) {
    if (view.networkViaSystemProxy !== undefined) {
      const route = view.networkViaSystemProxy
        ? t("Connection route · System proxy", "连接路径 · 系统代理")
        : t("Connection route · Direct", "连接路径 · 直连");
      card.append(element("p", "approval-boundary approval-route", route));
    }
    card.append(element("p", "approval-scope", t("Session approval can reuse this exact destination. Commands still require their own approval when applicable.", "本会话可复用对此目标的授权。命令仍按命令规则单独审批。")));
  } else if (request.call.name === "run_command" && !view.sessionCommandAllowed) {
    card.append(element("p", "approval-scope", t("Approval covers one command execution. Network destinations may need separate approval.", "只授权执行这条命令一次。连接网络目标可能需要单独批准。")));
  }
  const details = element("details", "approval-details");
  details.append(element("summary", "", t("Technical details", "技术详情")), element("pre", "", `${request.call.name}\n${JSON.stringify(request.call.arguments, null, 2)}`));
  const error = element("p", "approval-error hidden"); error.setAttribute("role", "alert");
  const actions = element("fieldset", "approval-actions");
  const duration = view.network ? element("select") : undefined;
  if (duration) {
    const label = element("label", "approval-duration", t("Duration", "授权时长"));
    const once = element("option", "", t("Only this time", "仅本次"));
    once.value = "once";
    const session = element("option", "", t("For this session", "本会话"));
    session.value = "session_network";
    duration.append(once, session);
    duration.value = "once";
    label.append(duration);
    actions.append(label);
  }
  const options: [ApprovalChoice, string, string][] = [["deny", t("Deny", "拒绝"), "secondary-button"]];
  if (duration) {
    options.push(["once", t("Allow", "允许"), "primary-button"]);
  } else {
    const onceLabel = request.call.name === "run_command" ? t("Run Command Once", "仅执行这次命令") : t("Allow Once", "仅允许这次");
    options.push(["once", onceLabel, "primary-button"]);
    if (view.sessionWriteAllowed) options.push(["session_workspace_write", t("Allow Workspace Edits for This Session", "本会话允许编辑项目文件"), "session-allow-button"]);
    if (view.sessionCommandAllowed) options.push(["session_command", t("Trust This Command for This Session", "本会话信任这条命令"), "session-allow-button"]);
    if (view.sessionMcpToolAllowed) options.push(["session_mcp_tool", t("Allow This MCP Tool for This Session", "本会话允许此 MCP 工具"), "session-allow-button"]);
  }
  for (const [choice, label, className] of options) {
    const button = element("button", className, label);
    button.type = "button";
    button.dataset.choice = duration && choice === "once" ? "allow" : choice;
    button.addEventListener("click", async () => {
      if (button.matches(":disabled")) return;
      const selected = choice === "once" && duration?.value === "session_network" ? "session_network" : choice;
      const controls = actions.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select");
      controls.forEach((item) => { item.disabled = true; }); error.classList.add("hidden"); card.setAttribute("aria-busy", "true");
      try { await respond(selected); }
      catch (cause) {
        error.textContent = t(`Approval failed: ${cause instanceof Error ? cause.message : String(cause)}`, `授权未完成：${cause instanceof Error ? cause.message : String(cause)}`);
        error.classList.remove("hidden"); controls.forEach((item) => { item.disabled = false; });
      } finally { card.removeAttribute("aria-busy"); }
    });
    actions.append(button);
  }
  card.append(details, error, actions);
  return card;
}

function externalApprovalCard(request: WorkbenchApproval, respond: (choice: { optionId: string }) => Promise<void>): HTMLElement {
  const view = request.presentation;
  const card = element("section", "approval-card");
  card.dataset.approvalId = request.approvalId;
  card.setAttribute("aria-label", view.title);
  card.append(element("h3", "", view.title), element("p", "approval-project", view.workspace));
  if (view.command) card.append(element("pre", "approval-command", view.command));
  const actions = element("fieldset", "approval-actions");
  const error = element("p", "approval-error hidden");
  error.setAttribute("role", "alert");
  for (const option of request.externalOptions ?? []) {
    const control = element("button", option.kind === "allow_once" ? "primary-button" : "secondary-button", option.label);
    control.type = "button";
    control.addEventListener("click", async () => {
      if (actions.disabled) return;
      actions.disabled = true;
      error.classList.add("hidden");
      try { await respond({ optionId: option.id }); }
      catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        error.textContent = t(`Approval failed: ${detail}`, `授权未完成：${detail}`);
        error.classList.remove("hidden");
        actions.disabled = false;
      }
    });
    actions.append(control);
  }
  card.append(error, actions);
  return card;
}
