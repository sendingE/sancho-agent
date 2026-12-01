import { t } from "../i18n.js";
import type { PermissionRule, PermissionRules } from "../../security/permission-rules.js";
import type { SessionPermissions } from "../../security/approval.js";
import { button, createDialogFrame, element, emptyState, icon, section } from "./dialog-frame.js";

export function installPermissionSettings(currentSession: () => string | undefined): (sessionId: string) => Promise<void> {
  const trigger = document.getElementById("permissions-button")!;
  trigger.addEventListener("click", () => { void show(currentSession()).catch((error) => window.alert(String(error))); });
  async function show(sessionId: string | undefined, focusNetwork = false) {
    if (!sessionId) throw new Error(t("Open a session first.", "请先打开一个会话。"));
    const state = await window.sancho.request("session/permissions/get", { sessionId }) as SessionPermissions;
    const frame = createDialogFrame({
      className: "permission-settings",
      iconFrom: "permissions-button",
      title: focusNetwork ? t("Workspace Network Settings", "工作区网络设置") : t("Workspace Permission Rules", "项目权限规则"),
      subtitle: t("Rules apply to this workspace. Deny rules take precedence, including over session approvals. Command and built-in tool network permissions are managed separately. Sancho asks before connecting to a website without a rule. Safety rules always apply.", "规则仅用于当前项目。拒绝优先；会话批准不会覆盖拒绝。命令与内置工具的网络授权分别管理；未配置的网站将询问。安全禁令始终有效。"),
    });
    const { dialog, body, footer } = frame;
    const workspace = element("code", "dialog-path", state.workspace);
    const add = button(t("＋ Add Rule", "＋ 添加规则"), "ghost"); add.classList.add("permission-add");
    const save = button(t("Save Rules and Stop Active Workspace Tasks", "保存规则并停止本项目运行中的任务"), "primary");
    const cancel = button(t("Close", "关闭"));
    const error = element("p", "approval-error dialog-message error"); error.setAttribute("role", "alert");
    const rules = section(t("Rules", "规则"));
    const columns = element("div", "permission-columns");
    columns.append(element("span", undefined, t("Type", "类型")), element("span", undefined, t("Target", "目标")), element("span", undefined, t("Action", "处理方式")), element("span"));
    const list = element("div", "permission-list");
    const empty = emptyState(t("No rules yet. Sancho asks before each action that is not covered by a rule.", "暂无规则。未被规则覆盖的操作会逐次询问。"));
    const sync = () => { const hasRules = entries.length > 0; empty.hidden = hasRules; columns.hidden = !hasRules; };
    const entries: Array<{ row: HTMLElement; read(): PermissionRule }> = [];
    const addRule = (initial?: PermissionRule) => {
      const row = element("div", "permission-rule");
      const resource = element("select"); resource.setAttribute("aria-label", t("Permission type", "权限类型"));
      for (const [value, label] of [["shell_network", t("Command network access", "命令联网")], ["tool_network", t("Built-in tool network access", "内置工具联网")], ["file_read", t("Read files", "读取文件")], ["file_write", t("Modify files", "修改文件")], ["command", t("Run commands", "执行命令")]]) { const option = document.createElement("option"); option.value = value!; option.textContent = label!; resource.append(option); }
      resource.value = initial?.resource ?? "shell_network";
      const target = element("input"); target.setAttribute("aria-label", t("Rule target", "规则目标")); target.value = initial?.target ?? ""; target.spellcheck = false;
      const action = element("select"); action.setAttribute("aria-label", t("Action", "处理方式"));
      for (const [value, label] of [["allow", t("Allow", "允许")], ["ask", t("Ask every time", "每次询问")], ["deny", t("Deny", "拒绝")]]) { const option = document.createElement("option"); option.value = value!; option.textContent = label!; action.append(option); }
      action.value = initial?.action ?? "allow";
      const privateLabel = element("label", "dialog-check permission-private"), privateInput = element("input"); privateInput.type = "checkbox"; privateInput.checked = initial?.allowPrivate ?? false;
      privateLabel.append(privateInput, element("span", undefined, t("Include private networks or localhost (exact host)", "包括私网／本机（精确主机）")));
      const update = () => {
        const network = resource.value.endsWith("_network"), file = resource.value.startsWith("file_");
        const ask = action.querySelector<HTMLOptionElement>('option[value="ask"]')!; ask.disabled = file; ask.hidden = file;
        if (file && action.value === "ask") action.value = "deny";
        privateLabel.hidden = !network || action.value !== "allow";
        if (privateLabel.hidden) privateInput.checked = false;
        row.dataset.action = action.value;
        target.placeholder = network ? "https://registry.npmjs.org:443" : resource.value === "command" ? t("Full command. High-risk commands require individual approval.", "完整命令；高风险仍逐次审批") : t("src/** or relative file path", "src/** 或文件相对路径");
      };
      resource.addEventListener("change", update); action.addEventListener("change", update); update();
      const remove = element("button", "icon-button permission-remove"); remove.type = "button";
      remove.setAttribute("aria-label", t("Remove", "移除")); remove.title = t("Remove rule", "移除规则");
      remove.append(icon("M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"));
      const entry = { row, read: (): PermissionRule => ({ id: initial?.id ?? crypto.randomUUID(), resource: resource.value as PermissionRule["resource"], target: target.value.trim(), action: action.value as PermissionRule["action"], ...(resource.value.endsWith("_network") && privateInput.checked ? { allowPrivate: true } : {}) }) };
      remove.addEventListener("click", () => { entries.splice(entries.indexOf(entry), 1); row.remove(); sync(); });
      row.append(resource, target, action, remove, privateLabel); entries.push(entry); list.append(row); sync();
      return target;
    };
    for (const rule of state.rules?.rules ?? []) addRule(rule);
    sync();
    add.addEventListener("click", () => addRule().focus());
    rules.content.append(columns, list, empty, add);
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.remove());
    save.addEventListener("click", async () => {
      save.disabled = true; error.textContent = "";
      try { const value: PermissionRules = { version: 1, rules: entries.map((entry) => entry.read()) }; await window.sancho.request("session/permissions/set_rules", { sessionId, rules: value }); dialog.close(); }
      catch (cause) { error.textContent = String(cause); save.disabled = false; }
    });
    const scope = element("div", "dialog-meta");
    scope.append(element("span", "dialog-meta-label", t("Workspace", "工作区")), workspace);
    body.append(scope, rules.root, error);
    footer.append(cancel, save);
    document.body.append(dialog); dialog.showModal();
    if (focusNetwork) add.focus();
  }
  return sessionId => show(sessionId, true);
}
