import { t } from "../i18n.js";
import type { CredentialMetadata } from "../../credentials/store.js";
import { button, element as node, emptyState, pill } from "./dialog-frame.js";

export function installCredentialSettings(getWorkspace: () => string | undefined): void {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = element<HTMLDialogElement>("credentials-dialog");
  const form = element<HTMLFormElement>("credential-form");
  const message = element<HTMLElement>("credential-message");
  const list = element<HTMLElement>("credential-list");
  const value = (id: string) => element<HTMLInputElement>(`credential-${id}`).value;
  const report = (error: unknown) => { message.textContent = error instanceof Error ? error.message : t("Credential operation failed.", "凭据操作失败。"); };
  async function refresh() {
    const result = await window.sancho.request("credentials/list", { workspace: getWorkspace() }) as { credentials: CredentialMetadata[]; mitmdump: string | null; proxyAvailable: boolean };
    element<HTMLInputElement>("credential-proxy-path").value = result.mitmdump ?? "";
    element("credential-proxy-status").textContent = result.mitmdump
      ? t("Custom runtime configured. Availability is checked when an approved command starts.", "已配置自定义运行时。获批命令启动时检查可用性。")
      : result.proxyAvailable
      ? t("Bundled runtime found. Starts only for approved commands that use credentials.", "已找到内置运行时。仅在获批的凭据命令中启动。")
      : t("Runtime unavailable. Reinstall the complete App, or configure a trusted runtime for source/CLI use.", "代理不可用。请重新安装完整 App；源码/CLI 可配置可信运行时。");
    list.replaceChildren();
    if (!result.credentials.length) list.append(emptyState(t("No credentials are saved for this workspace.", "此工作目录尚未保存凭据。")));
    for (const item of result.credentials) {
      const row = node("div", "credential-row");
      const main = node("div", "credential-main");
      const head = node("div", "credential-head");
      head.append(node("strong", undefined, item.label), node("code", "credential-id", item.id));
      const methods = node("div", "dialog-pills");
      for (const method of item.methods) methods.append(pill(method, method === "GET" ? "muted" : "warn"));
      const scope = node("code", "credential-target", item.target);
      const environment = node("small", undefined, t(`${item.env} → ${item.header} · The shell only receives a placeholder`, `${item.env} → ${item.header} · Shell 只获得占位值`));
      main.append(head, methods, scope, environment);
      const remove = button(t("Delete Credential", "删除凭据"), "danger"); remove.classList.add("subtle", "small");
      remove.addEventListener("click", () => {
        if (!window.confirm(t(`Delete ${item.label} and revoke active calls using it? External actions that already happened cannot be undone.`, `删除 ${item.label} 并撤销运行中的凭据调用？外部已发生的操作不会撤回。`))) return;
        void window.sancho.request("credentials/remove", { id: item.id }).then(refresh).catch(report);
      });
      row.append(main, remove); list.append(row);
    }
  }
  element("credentials-button").addEventListener("click", () => {
    form.reset(); message.textContent = t("Tokens stay out of chat history. Saving a credential does not authorize its use. Sancho asks for approval each time.", "Token 不进入聊天记录。保存不会授权执行；实际使用仍需逐次确认。");
    element<HTMLInputElement>("credential-workspace").value = getWorkspace() ?? "";
    dialog.showModal(); void refresh().catch(report);
  });
  dialog.addEventListener("close", () => { element<HTMLInputElement>("credential-secret").value = ""; });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.disabled = true;
    const payload = { id: value("id").trim(), label: value("label").trim(), workspace: value("workspace"), env: value("env").trim(), header: value("header").trim(), prefix: value("prefix") === "bearer" ? "Bearer " : "", target: value("target").trim(), methods: Array.from(form.querySelectorAll<HTMLInputElement>('input[name="credential-method"]:checked')).map((item) => item.value), secret: value("secret") };
    element<HTMLInputElement>("credential-secret").value = "";
    void window.sancho.request("credentials/save", payload).then(async () => { form.reset(); element<HTMLInputElement>("credential-workspace").value = getWorkspace() ?? ""; message.textContent = t("Saved and encrypted. Ask the agent to use this credential ID and keep the token out of chat.", "已加密保存。可以让 Agent 使用此凭据 ID；不要在聊天中粘贴 Token。"); await refresh(); }).catch(report).finally(() => { payload.secret = ""; submit.disabled = false; });
  });
  element("credential-proxy-save").addEventListener("click", () => {
    void window.sancho.request("credentials/proxy", { path: value("proxy-path").trim() }).then(async () => { await refresh(); message.textContent = t("Saved the proxy setting. An empty path uses the App's bundled runtime.", "已保存代理设置。路径留空时使用 App 内置运行时。"); }).catch(report);
  });
  element("credential-revoke").addEventListener("click", () => {
    void window.sancho.request("credentials/revoke").then(() => { message.textContent = t("Revoked active credential calls in this runtime. External actions already sent may still take effect.", "已撤销当前 Runtime 的运行中凭据调用；已发出的外部操作不能保证撤回。"); }).catch(report);
  });
}
