import { t } from "../i18n.js";
import type { DiscoveredSkill, SkillDetailResult, SkillInspectionResult } from "../../skills/registry.js";
import type {
  McpInspectionResult,
  McpServerStateView,
  McpTestResult,
} from "../../mcp/client-manager.js";
import type { McpScope, McpTransportKind, SaveMcpServerInput } from "../../mcp/config-store.js";
import type { McpAuthScheme } from "../../mcp/secret-store.js";

export interface ExtensionsUiHooks {
  getWorkspace: () => string | undefined;
  insertIntoComposer: (text: string) => void;
  onSkillsUpdated?: (workspace: string | undefined, activeSkills: Array<{ name: string; description: string }>) => void;
}

export interface ExtensionsController {
  open: (tab?: "skills" | "mcp") => Promise<void>;
  refreshSkillsForWorkspace: (workspace: string | undefined) => Promise<void>;
}

export function installExtensionsSettings(hooks: ExtensionsUiHooks): ExtensionsController {
  const el = <T extends HTMLElement>(id: string) => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`Missing extensions element: ${id}`);
    return node as T;
  };

  const dialog = el<HTMLDialogElement>("extensions-dialog");
  const tabSkills = el<HTMLButtonElement>("extensions-tab-skills");
  const tabMcp = el<HTMLButtonElement>("extensions-tab-mcp");
  const panelSkills = el<HTMLElement>("extensions-panel-skills");
  const panelMcp = el<HTMLElement>("extensions-panel-mcp");
  const trustStatus = el<HTMLElement>("extensions-trust-status");
  const trustButton = el<HTMLButtonElement>("extensions-trust-toggle");

  // Skills DOM
  const searchInput = el<HTMLInputElement>("skills-search-input");
  const refreshButton = el<HTMLButtonElement>("skills-refresh-button");
  const statusMessage = el<HTMLElement>("skills-status-message");
  const listContainer = el<HTMLElement>("skills-list");
  const detailContainer = el<HTMLElement>("skills-detail");

  // MCP DOM
  const mcpSearchInput = el<HTMLInputElement>("mcp-search-input");
  const mcpAddButton = el<HTMLButtonElement>("mcp-add-button");
  const mcpRefreshButton = el<HTMLButtonElement>("mcp-refresh-button");
  const mcpStatusMessage = el<HTMLElement>("mcp-status-message");
  const mcpListContainer = el<HTMLElement>("mcp-list");
  const mcpDetailContainer = el<HTMLElement>("mcp-detail");

  let activeTab: "skills" | "mcp" = "skills";
  let currentInspection: SkillInspectionResult | undefined;
  let selectedSkillId: string | undefined;
  let selectedResource: string | undefined;
  let loadingRevision = 0;

  let currentMcpInspection: McpInspectionResult | undefined;
  let selectedMcpKey: string | undefined;
  let mcpFormState: { mode: "add" } | { mode: "edit"; server: McpServerStateView } | undefined;

  const selectTab = (tab: "skills" | "mcp") => {
    activeTab = tab;
    const isSkills = tab === "skills";
    tabSkills.setAttribute("aria-selected", String(isSkills));
    tabMcp.setAttribute("aria-selected", String(!isSkills));
    tabSkills.classList.toggle("active", isSkills);
    tabMcp.classList.toggle("active", !isSkills);
    panelSkills.hidden = !isSkills;
    panelMcp.hidden = isSkills;
  };

  const reportError = (error: unknown) => {
    statusMessage.textContent = error instanceof Error ? error.message : String(error);
  };

  const reportMcpError = (error: unknown) => {
    mcpStatusMessage.textContent = error instanceof Error ? error.message : String(error);
  };

  const notifyComposerSkills = (workspace: string | undefined, inspection: SkillInspectionResult) => {
    hooks.onSkillsUpdated?.(
      workspace,
      inspection.callableSkills.map((skill) => ({ name: skill.name, description: skill.description })),
    );
  };

  const renderTrustBanner = (ws = currentInspection?.workspace ?? currentMcpInspection?.workspace) => {
    if (!ws || ws.workspaceIdentity === "unavailable") {
      trustStatus.textContent = t(
        "No active workspace selected. Global extensions remain available.",
        "当前未选择有效工作区；全局扩展仍可使用。",
      );
      trustButton.hidden = true;
      return;
    }
    trustButton.hidden = false;
    trustStatus.textContent = ws.trusted
      ? t(
          `Trusted workspace: ${ws.workspace} · Project-level extensions are unlocked`,
          `已信任工作区：${ws.workspace} · 项目级扩展已解锁`,
        )
      : t(
          `Untrusted workspace: ${ws.workspace} · Project-level skills and MCP configs stay locked`,
          `未信任工作区：${ws.workspace} · 项目级 Skills 与 MCP 配置默认锁定`,
        );
    trustStatus.dataset.trusted = String(ws.trusted);
    trustButton.textContent = ws.trusted
      ? t("Revoke workspace trust", "撤销工作区信任")
      : t("Trust workspace extensions", "信任此工作区扩展");
  };

  // =========================================================================
  // Skills UI
  // =========================================================================

  const statusBadgeText = (skill: DiscoveredSkill): string => {
    switch (skill.status) {
      case "active":
        return skill.disableModelInvocation
          ? t("Active (/skill only)", "已启用（仅 /skill）")
          : t("Active", "已启用");
      case "disabled":
        return t("Disabled", "已禁用");
      case "untrusted_locked":
        return t("Locked · Untrusted", "待信任锁定");
      case "overridden":
        return t("Overridden", "已被覆盖");
      case "invalid":
        return t("Invalid SKILL.md", "格式错误");
    }
  };

  const renderDetail = async (skill: DiscoveredSkill | undefined) => {
    detailContainer.replaceChildren();
    if (!skill) {
      const empty = document.createElement("p");
      empty.className = "extensions-empty";
      empty.textContent = t(
        "Select a skill on the left to inspect its SKILL.md instructions, source path, and reference files.",
        "在左侧选择一个 Skill 查看其 SKILL.md 正文、来源路径及附属资源文件。",
      );
      detailContainer.append(empty);
      return;
    }

    const header = document.createElement("div");
    header.className = "skill-detail-header";
    const titleRow = document.createElement("div");
    titleRow.className = "skill-detail-title-row";
    const heading = document.createElement("h3");
    heading.textContent = skill.name;
    const badge = document.createElement("span");
    badge.className = `extension-pill status-${skill.status}`;
    badge.textContent = statusBadgeText(skill);
    const sourceBadge = document.createElement("code");
    sourceBadge.className = "extension-source-badge";
    sourceBadge.textContent = skill.source;
    titleRow.append(heading, badge, sourceBadge);

    const pathLine = document.createElement("code");
    pathLine.className = "skill-detail-path";
    pathLine.textContent = skill.directory;

    const actions = document.createElement("div");
    actions.className = "skill-detail-actions";

    const useButton = document.createElement("button");
    useButton.id = "skill-use-in-composer";
    useButton.type = "button";
    useButton.className = "primary-button";
    useButton.textContent = t("Use in composer", "填入输入框");
    useButton.disabled = skill.status !== "active";
    useButton.addEventListener("click", () => {
      hooks.insertIntoComposer(`/skill ${skill.name} `);
      dialog.close();
    });

    if (skill.status === "active" || skill.status === "disabled") {
      const toggleBtn = document.createElement("button");
      toggleBtn.id = "skill-detail-toggle";
      toggleBtn.type = "button";
      toggleBtn.className = "secondary-button";
      toggleBtn.textContent = skill.enabled ? t("Disable skill", "禁用此技能") : t("Enable skill", "启用此技能");
      toggleBtn.addEventListener("click", () => {
        toggleBtn.disabled = true;
        void setSkillEnabled(skill.id, !skill.enabled).finally(() => {
          toggleBtn.disabled = false;
        });
      });
      actions.append(toggleBtn);
    }
    actions.append(useButton);
    header.append(titleRow, pathLine, actions);
    detailContainer.append(header);

    if (skill.overriddenBy) {
      const note = document.createElement("p");
      note.className = "extension-callout warning";
      note.textContent = t(
        `Shadowed by higher-priority skill from ${skill.overriddenBy.source} (${skill.overriddenBy.directory}).`,
        `此项已被更高优先级的 ${skill.overriddenBy.source}（${skill.overriddenBy.directory}）覆盖。`,
      );
      detailContainer.append(note);
    }
    if (skill.error) {
      const err = document.createElement("p");
      err.className = "extension-callout error";
      err.textContent = t(`SKILL.md diagnostic: ${skill.error}`, `SKILL.md 诊断错误：${skill.error}`);
      detailContainer.append(err);
    }
    if (skill.status === "untrusted_locked") {
      const locked = document.createElement("p");
      locked.className = "extension-callout warning";
      locked.textContent = t(
        "This skill comes from the current workspace and is locked until you trust workspace extensions above.",
        "此技能来自当前工作区，在点击上方「信任此工作区扩展」前不会注入模型或允许读取。",
      );
      detailContainer.append(locked);
      return;
    }

    if (skill.resources.length > 0) {
      const resourceBar = document.createElement("div");
      resourceBar.className = "skill-resource-bar";
      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = `skill-resource-chip${!selectedResource ? " active" : ""}`;
      mainBtn.textContent = "SKILL.md";
      mainBtn.addEventListener("click", () => {
        selectedResource = undefined;
        void renderDetail(skill);
      });
      resourceBar.append(mainBtn);
      for (const rel of skill.resources) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `skill-resource-chip${selectedResource === rel ? " active" : ""}`;
        chip.textContent = rel;
        chip.addEventListener("click", () => {
          selectedResource = rel;
          void renderDetail(skill);
        });
        resourceBar.append(chip);
      }
      detailContainer.append(resourceBar);
    }

    if (skill.status === "invalid") return;

    const preview = document.createElement("pre");
    preview.id = "skill-preview-content";
    preview.className = "skill-preview-content";
    preview.textContent = t("Loading content…", "正在读取内容…");
    detailContainer.append(preview);

    const requestId = ++loadingRevision;
    try {
      const detail = (await window.sancho.request("skills/get", {
        cwd: hooks.getWorkspace(),
        id: skill.id,
        ...(selectedResource ? { resourcePath: selectedResource } : {}),
      })) as SkillDetailResult;
      if (requestId !== loadingRevision) return;
      preview.textContent = detail.content || t("(Empty file)", "（空文件）");
    } catch (error) {
      if (requestId !== loadingRevision) return;
      preview.textContent = error instanceof Error ? error.message : String(error);
    }
  };

  const renderSkillsList = () => {
    listContainer.replaceChildren();
    const inspection = currentInspection;
    if (!inspection) return;

    const term = searchInput.value.trim().toLowerCase();
    const filtered = inspection.skills.filter((skill) => {
      if (!term) return true;
      return `${skill.name} ${skill.description} ${skill.source} ${skill.error ?? ""}`.toLowerCase().includes(term);
    });

    if (!filtered.length) {
      const empty = document.createElement("p");
      empty.className = "extensions-empty";
      empty.textContent = inspection.skills.length
        ? t("No skills match the current filter.", "没有匹配当前搜索条件的 Skill。")
        : t(
            "No skills found in workspace (.sancho/.agents/.claude/skills) or global (~/.sancho/~/.agents/~/.claude/skills) directories.",
            "当前工作区（.sancho/.agents/.claude/skills）与全局目录（~/.sancho/~/.agents/~/.claude/skills）均未发现 SKILL.md。",
          );
      listContainer.append(empty);
      void renderDetail(undefined);
      return;
    }

    if (!selectedSkillId || !filtered.some((item) => item.id === selectedSkillId)) {
      selectedSkillId = filtered[0]!.id;
      selectedResource = undefined;
    }

    const groups: Array<[string, DiscoveredSkill[]]> = [
      [t("Current workspace", "当前工作区"), filtered.filter((item) => item.tier === "project")],
      [t("Global directories", "全局目录"), filtered.filter((item) => item.tier === "global")],
    ];

    for (const [groupLabel, items] of groups) {
      if (!items.length) continue;
      const groupHeading = document.createElement("div");
      groupHeading.className = "extensions-group-heading";
      groupHeading.textContent = `${groupLabel} (${items.length})`;
      listContainer.append(groupHeading);

      for (const skill of items) {
        const row = document.createElement("div");
        row.className = `extension-list-row${skill.id === selectedSkillId ? " selected" : ""}`;
        row.dataset.skillId = skill.id;
        row.dataset.skillName = skill.name;

        const mainButton = document.createElement("button");
        mainButton.type = "button";
        mainButton.className = "extension-row-select";
        const top = document.createElement("div");
        top.className = "extension-row-top";
        const name = document.createElement("strong");
        name.textContent = skill.name;
        const source = document.createElement("code");
        source.className = "extension-source-badge";
        source.textContent = skill.provider;
        const status = document.createElement("span");
        status.className = `extension-pill status-${skill.status}`;
        status.textContent = statusBadgeText(skill);
        top.append(name, source, status);

        const summary = document.createElement("span");
        summary.className = "extension-row-summary";
        summary.textContent =
          skill.error ??
          (skill.overriddenBy
            ? t(`Overridden by ${skill.overriddenBy.source}`, `已被 ${skill.overriddenBy.source} 覆盖`)
            : skill.description);
        mainButton.append(top, summary);
        mainButton.addEventListener("click", () => {
          selectedSkillId = skill.id;
          selectedResource = undefined;
          renderSkillsList();
        });
        row.append(mainButton);

        if (skill.status === "active" || skill.status === "disabled") {
          const toggleLabel = document.createElement("label");
          toggleLabel.className = "extension-switch";
          toggleLabel.title = t("Enable or disable this skill", "启用或禁用此技能");
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.checked = skill.enabled;
          checkbox.setAttribute("aria-label", t(`Enable skill ${skill.name}`, `启用技能 ${skill.name}`));
          checkbox.addEventListener("change", () => {
            checkbox.disabled = true;
            void setSkillEnabled(skill.id, checkbox.checked).finally(() => {
              checkbox.disabled = false;
            });
          });
          toggleLabel.append(checkbox);
          row.append(toggleLabel);
        }

        listContainer.append(row);
      }
    }

    const active = filtered.find((item) => item.id === selectedSkillId);
    void renderDetail(active);
  };

  async function refreshSkills(workspace = hooks.getWorkspace()): Promise<void> {
    const inspection = (await window.sancho.request("skills/list", {
      ...(workspace ? { cwd: workspace } : {}),
    })) as SkillInspectionResult;
    currentInspection = inspection;
    notifyComposerSkills(workspace, inspection);
    if (!dialog.open) return;
    renderTrustBanner(inspection.workspace);
    statusMessage.textContent = t(
      `${inspection.activeSkills.length} active in model instructions · ${inspection.skills.length} discovered`,
      `已注入模型目录 ${inspection.activeSkills.length} 项 · 共发现 ${inspection.skills.length} 项`,
    );
    renderSkillsList();
  }

  async function setSkillEnabled(id: string, enabled: boolean): Promise<void> {
    try {
      const workspace = hooks.getWorkspace();
      const inspection = (await window.sancho.request("skills/set_enabled", {
        id,
        enabled,
        ...(workspace ? { cwd: workspace } : {}),
      })) as SkillInspectionResult;
      currentInspection = inspection;
      notifyComposerSkills(workspace, inspection);
      renderTrustBanner(inspection.workspace);
      statusMessage.textContent = enabled
        ? t("Skill enabled. Takes effect on the next model turn.", "技能已启用，将在下一轮请求生效。")
        : t("Skill disabled. Removed from next turn's skill index.", "技能已禁用，下一轮请求起不再注入。");
      renderSkillsList();
    } catch (error) {
      reportError(error);
    }
  }

  // =========================================================================
  // MCP UI
  // =========================================================================

  const mcpStatusLabel = (server: McpServerStateView): string => {
    switch (server.status) {
      case "connected":
        return t("Connected", "已连接");
      case "disabled":
        return t("Disabled", "已禁用");
      case "untrusted_locked":
        return t("Locked · Untrusted", "待信任锁定");
      case "error":
        return t("Error", "连接异常");
      case "disconnected":
        return t("Disconnected", "未连接");
    }
  };

  const renderMcpForm = (state: NonNullable<typeof mcpFormState>) => {
    mcpDetailContainer.replaceChildren();
    const editing = state.mode === "edit" ? state.server : undefined;
    const form = document.createElement("form");
    form.id = "mcp-server-form";
    form.className = "mcp-form";

    const heading = document.createElement("h3");
    heading.style.margin = "0";
    heading.textContent = editing
      ? t(`Edit MCP Server · ${editing.id}`, `编辑 MCP 服务 · ${editing.id}`)
      : t("Add MCP Server", "添加 MCP 服务");
    form.append(heading);

    const grid = document.createElement("div");
    grid.className = "mcp-form-grid";

    const scopeLabel = document.createElement("label");
    scopeLabel.textContent = t("Scope", "配置范围");
    const scopeSelect = document.createElement("select");
    scopeSelect.id = "mcp-form-scope";
    scopeSelect.append(
      new Option(t("Global (~/.sancho/mcp.json)", "全局（~/.sancho/mcp.json）"), "global"),
      new Option(t("Current Workspace (.sancho/mcp.json)", "当前工作区（.sancho/mcp.json）"), "project"),
    );
    scopeSelect.value = editing ? editing.scope : "global";
    scopeSelect.disabled = Boolean(editing);
    scopeLabel.append(scopeSelect);

    const idLabel = document.createElement("label");
    idLabel.textContent = t("Server ID", "服务 ID");
    const idInput = document.createElement("input");
    idInput.id = "mcp-form-id";
    idInput.required = true;
    idInput.placeholder = "docs-mcp";
    idInput.value = editing ? editing.id : "";
    idInput.disabled = Boolean(editing);
    idLabel.append(idInput);

    grid.append(scopeLabel, idLabel);
    form.append(grid);

    const transportLabel = document.createElement("label");
    transportLabel.textContent = t("Transport", "传输协议");
    const transportSelect = document.createElement("select");
    transportSelect.id = "mcp-form-transport";
    transportSelect.append(
      new Option(t("stdio (Local child process)", "stdio（本地子进程）"), "stdio"),
      new Option(t("Streamable HTTP (auto-fallback to SSE)", "Streamable HTTP（自动兼容旧版 SSE）"), "http"),
      new Option(t("Legacy HTTP + SSE", "旧版 HTTP + SSE"), "sse"),
    );
    transportSelect.value = editing ? editing.transport : "stdio";
    transportLabel.append(transportSelect);
    form.append(transportLabel);

    // stdio fields
    const stdioBox = document.createElement("div");
    stdioBox.id = "mcp-form-stdio-fields";
    stdioBox.className = "mcp-form";

    const cmdLabel = document.createElement("label");
    cmdLabel.textContent = t("Executable Command", "可执行命令");
    const cmdInput = document.createElement("input");
    cmdInput.id = "mcp-form-command";
    cmdInput.placeholder = "npx";
    cmdInput.value = editing?.command ?? "";
    cmdLabel.append(cmdInput);

    const argsLabel = document.createElement("label");
    argsLabel.textContent = t("Arguments (one per line)", "命令参数（每行一个参数）");
    const argsTextarea = document.createElement("textarea");
    argsTextarea.id = "mcp-form-args";
    argsTextarea.placeholder = "-y\n@modelcontextprotocol/server-filesystem\n.";
    argsTextarea.value = (editing?.args ?? []).join("\n");
    argsLabel.append(argsTextarea);

    const cwdLabel = document.createElement("label");
    cwdLabel.textContent = t("Working Directory (optional; project scope must stay inside workspace)", "工作目录（可选；工作区级配置须位于工作区内）");
    const cwdInput = document.createElement("input");
    cwdInput.id = "mcp-form-cwd";
    cwdInput.placeholder = ".";
    cwdInput.value = editing?.cwd ?? "";
    cwdLabel.append(cwdInput);

    const envLabel = document.createElement("label");
    envLabel.textContent = editing?.envKeys.length
      ? t(
          `Environment Variables (leave blank to keep current ${editing.envKeys.join(", ")}; or enter KEY=VALUE lines to replace)`,
          `环境变量（留空则保留现有 ${editing.envKeys.join(", ")}；输入 KEY=VALUE 行则覆盖）`,
        )
      : t(
          "Environment Variables (KEY=VALUE per line; host API keys are stripped automatically)",
          "环境变量（每行 KEY=VALUE；宿主 API Key 自动剥离，禁止 DYLD_*/NODE_*/LD_*）",
        );
    const envTextarea = document.createElement("textarea");
    envTextarea.id = "mcp-form-env";
    envTextarea.placeholder = "LOG_LEVEL=info";
    envLabel.append(envTextarea);

    stdioBox.append(cmdLabel, argsLabel, cwdLabel, envLabel);

    // http/sse fields
    const httpBox = document.createElement("div");
    httpBox.id = "mcp-form-http-fields";
    httpBox.className = "mcp-form";

    const urlLabel = document.createElement("label");
    urlLabel.textContent = t("Server URL", "服务 URL");
    const urlInput = document.createElement("input");
    urlInput.id = "mcp-form-url";
    urlInput.type = "url";
    urlInput.placeholder = "https://mcp.example.com/mcp";
    urlInput.value = editing?.url ?? "";
    urlLabel.append(urlInput);

    const headersLabel = document.createElement("label");
    headersLabel.textContent = t(
      "Custom Non-Sensitive Headers (Header: Value per line; store tokens in Keychain below)",
      "非敏感请求头（每行 Header: Value；鉴权令牌请填入下方 Keychain 字段）",
    );
    const headersTextarea = document.createElement("textarea");
    headersTextarea.id = "mcp-form-headers";
    headersTextarea.placeholder = "X-Client-Env: dev";
    headersTextarea.value = Object.entries(editing?.headers ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");
    headersLabel.append(headersTextarea);

    const privateLabel = document.createElement("label");
    privateLabel.className = "mcp-checkbox-row";
    const privateCheckbox = document.createElement("input");
    privateCheckbox.id = "mcp-form-allow-private";
    privateCheckbox.type = "checkbox";
    privateCheckbox.checked = editing?.allowPrivate ?? false;
    const privateSpan = document.createElement("span");
    privateSpan.textContent = t(
      "Allow localhost / private LAN addresses (169.254.x.x cloud metadata remains blocked)",
      "允许连接本机回环或局域网私有地址（169.254.x.x 云元数据地址始终拦截）",
    );
    privateLabel.append(privateCheckbox, privateSpan);

    const tokenLabel = document.createElement("label");
    tokenLabel.textContent = editing?.secret.configured
      ? t("Replace Keychain Auth Token (leave blank to keep current)", "更新 Keychain 鉴权令牌（留空则保持现有令牌）")
      : t("Keychain Auth Token (optional, encrypted via macOS Keychain)", "Keychain 鉴权令牌（可选，使用 macOS Keychain 加密存储）");
    const tokenInput = document.createElement("input");
    tokenInput.id = "mcp-form-token";
    tokenInput.type = "password";
    tokenInput.autocomplete = "off";
    tokenInput.placeholder = editing?.secret.configured ? "••••••••" : t("Paste Bearer or API token", "粘贴 Bearer 或 API 令牌");
    tokenLabel.append(tokenInput);

    const authGrid = document.createElement("div");
    authGrid.className = "mcp-form-grid";
    const authHeaderLabel = document.createElement("label");
    authHeaderLabel.textContent = t("Auth Header", "鉴权请求头");
    const authHeaderInput = document.createElement("input");
    authHeaderInput.id = "mcp-form-auth-header";
    authHeaderInput.value = editing?.secret.header ?? "Authorization";
    authHeaderLabel.append(authHeaderInput);

    const authSchemeLabel = document.createElement("label");
    authSchemeLabel.textContent = t("Auth Scheme", "鉴权前缀");
    const authSchemeSelect = document.createElement("select");
    authSchemeSelect.id = "mcp-form-auth-scheme";
    authSchemeSelect.append(new Option("Bearer", "Bearer"), new Option(t("Raw value (none)", "原样发送（无前缀）"), "none"));
    authSchemeSelect.value = editing?.secret.scheme ?? "Bearer";
    authSchemeLabel.append(authSchemeSelect);
    authGrid.append(authHeaderLabel, authSchemeLabel);

    httpBox.append(urlLabel, headersLabel, privateLabel, tokenLabel, authGrid);

    const syncTransportVisibility = () => {
      const isStdio = transportSelect.value === "stdio";
      stdioBox.hidden = !isStdio;
      httpBox.hidden = isStdio;
    };
    transportSelect.addEventListener("change", syncTransportVisibility);
    syncTransportVisibility();

    const errorLine = document.createElement("p");
    errorLine.id = "mcp-form-error";
    errorLine.className = "extension-callout error";
    errorLine.hidden = true;

    const actions = document.createElement("div");
    actions.className = "mcp-form-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.id = "mcp-form-cancel";
    cancelBtn.type = "button";
    cancelBtn.className = "secondary-button";
    cancelBtn.textContent = t("Cancel", "取消");
    cancelBtn.addEventListener("click", () => {
      mcpFormState = undefined;
      renderMcpList();
    });

    const saveBtn = document.createElement("button");
    saveBtn.id = "mcp-form-save";
    saveBtn.type = "submit";
    saveBtn.className = "primary-button";
    saveBtn.textContent = t("Save Server", "保存服务");
    actions.append(cancelBtn, saveBtn);

    form.append(stdioBox, httpBox, errorLine, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      errorLine.hidden = true;
      saveBtn.disabled = true;
      try {
        const transport = transportSelect.value as McpTransportKind;
        const scope = scopeSelect.value as McpScope;
        const id = idInput.value.trim();
        let serverPayload: SaveMcpServerInput;
        if (transport === "stdio") {
          const args = argsTextarea.value
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          const env: Record<string, string> = {};
          for (const rawLine of envTextarea.value.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const eq = line.indexOf("=");
            if (eq <= 0) throw new Error(t(`Invalid env line: ${line}`, `环境变量格式无效：${line}`));
            env[line.slice(0, eq).trim()] = line.slice(eq + 1);
          }
          const cwdVal = cwdInput.value.trim();
          const hasTypedEnv = Object.keys(env).length > 0;
          serverPayload = {
            id,
            scope,
            transport,
            command: cmdInput.value.trim(),
            args,
            ...(cwdVal ? { cwd: cwdVal } : {}),
            ...(hasTypedEnv ? { env } : editing?.envKeys.length ? { preserveExistingEnv: true } : {}),
          };
        } else {
          const headers: Record<string, string> = {};
          for (const rawLine of headersTextarea.value.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const idx = line.indexOf(":");
            if (idx <= 0) throw new Error(t(`Invalid header line: ${line}`, `请求头格式无效：${line}`));
            headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
          }
          serverPayload = {
            id,
            scope,
            transport,
            url: urlInput.value.trim(),
            headers,
            allowPrivate: privateCheckbox.checked,
          };
        }
        const token = transport !== "stdio" ? tokenInput.value.trim() : "";
        const response = (await window.sancho.request("mcp/save", {
          cwd: hooks.getWorkspace(),
          server: serverPayload,
          ...(token
            ? {
                token,
                authHeader: authHeaderInput.value.trim() || "Authorization",
                authScheme: authSchemeSelect.value as McpAuthScheme,
              }
            : {}),
        })) as { savedKey: string; inspection: McpInspectionResult };
        mcpFormState = undefined;
        selectedMcpKey = response.savedKey;
        currentMcpInspection = response.inspection;
        renderTrustBanner(response.inspection.workspace);
        mcpStatusMessage.textContent = t(
          `Saved MCP server "${id}". Use Test Connection to verify tools.`,
          `已保存 MCP 服务「${id}」，可点击「测试连接」验证工具列表。`,
        );
        renderMcpList();
      } catch (error) {
        errorLine.textContent = error instanceof Error ? error.message : String(error);
        errorLine.hidden = false;
      } finally {
        saveBtn.disabled = false;
      }
    });

    mcpDetailContainer.append(form);
  };

  const renderMcpDetail = (server: McpServerStateView | undefined) => {
    if (mcpFormState) {
      renderMcpForm(mcpFormState);
      return;
    }
    mcpDetailContainer.replaceChildren();
    if (!server) {
      const empty = document.createElement("p");
      empty.className = "extensions-empty";
      empty.textContent = t(
        "Select an MCP server on the left or click '+ Add Server' to configure a local stdio or remote Streamable HTTP / SSE server.",
        "在左侧选择一个 MCP 服务，或点击「+ 添加服务」配置本地 stdio 或远程 Streamable HTTP / SSE 服务。",
      );
      mcpDetailContainer.append(empty);
      return;
    }

    const header = document.createElement("div");
    header.className = "skill-detail-header";
    const titleRow = document.createElement("div");
    titleRow.className = "skill-detail-title-row";
    const heading = document.createElement("h3");
    heading.textContent = server.id;
    const statusBadge = document.createElement("span");
    statusBadge.className = `extension-pill status-${server.status}`;
    statusBadge.textContent = mcpStatusLabel(server);
    const transportBadge = document.createElement("code");
    transportBadge.className = "extension-source-badge";
    transportBadge.textContent = server.activeTransport ?? server.transport;
    const sourceBadge = document.createElement("code");
    sourceBadge.className = "extension-source-badge";
    sourceBadge.textContent = server.source;
    titleRow.append(heading, statusBadge, transportBadge, sourceBadge);

    const targetLine = document.createElement("code");
    targetLine.className = "skill-detail-path";
    targetLine.textContent =
      server.targetSummary ||
      (server.previewTarget
        ? t(`Preview (locked): ${server.previewTarget}`, `待信任配置预览：${server.previewTarget}`)
        : t("(Locked until workspace is trusted)", "（信任工作区后显示完整命令或 URL）"));

    const configMetaParts: string[] = [];
    if (server.cwd) configMetaParts.push(`cwd: ${server.cwd}`);
    if (server.envKeys.length) configMetaParts.push(`env: ${server.envKeys.join(", ")}`);
    const headerKeys = Object.keys(server.headers);
    if (headerKeys.length) configMetaParts.push(`headers: ${headerKeys.join(", ")}`);
    if (server.allowPrivate) configMetaParts.push(t("allowPrivate: enabled", "允许私网/本机: 已开启"));
    const configMetaLine = configMetaParts.length ? document.createElement("span") : undefined;
    if (configMetaLine) {
      configMetaLine.className = "skill-detail-path";
      configMetaLine.textContent = configMetaParts.join(" · ");
    }

    const actions = document.createElement("div");
    actions.className = "skill-detail-actions";

    const testBtn = document.createElement("button");
    testBtn.id = "mcp-test-button";
    testBtn.type = "button";
    testBtn.className = "primary-button";
    testBtn.textContent = t("Test Connection", "测试连接");
    testBtn.disabled = !server.trusted;
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      mcpStatusMessage.textContent = t(`Connecting to ${server.id}…`, `正在连接并探测 ${server.id}…`);
      try {
        const result = (await window.sancho.request("mcp/test", {
          cwd: hooks.getWorkspace(),
          id: server.serverKey,
        })) as McpTestResult;
        await refreshMcp(hooks.getWorkspace(), false);
        mcpStatusMessage.textContent = result.ok
          ? t(
              `Connected to ${server.id} in ${result.latencyMs} ms · ${result.server.tools.length} tool(s) discovered`,
              `已连接 ${server.id}（${result.latencyMs} ms）· 发现 ${result.server.tools.length} 个工具`,
            )
          : t(`Connection failed: ${result.server.error ?? "Unknown error"}`, `连接失败：${result.server.error ?? "未知错误"}`);
      } catch (error) {
        reportMcpError(error);
      } finally {
        testBtn.disabled = false;
      }
    });
    actions.append(testBtn);

    if (!server.readOnlyConfig && server.trusted) {
      const editBtn = document.createElement("button");
      editBtn.id = "mcp-edit-button";
      editBtn.type = "button";
      editBtn.className = "secondary-button";
      editBtn.textContent = t("Edit", "编辑");
      editBtn.addEventListener("click", () => {
        mcpFormState = { mode: "edit", server };
        renderMcpDetail(server);
      });

      const deleteBtn = document.createElement("button");
      deleteBtn.id = "mcp-delete-button";
      deleteBtn.type = "button";
      deleteBtn.className = "secondary-button";
      deleteBtn.textContent = t("Delete", "删除");
      deleteBtn.addEventListener("click", async () => {
        deleteBtn.disabled = true;
        try {
          const updated = (await window.sancho.request("mcp/remove", {
            cwd: hooks.getWorkspace(),
            id: server.serverKey,
          })) as McpInspectionResult;
          currentMcpInspection = updated;
          selectedMcpKey = updated.servers[0]?.serverKey;
          mcpStatusMessage.textContent = t(`Removed MCP server "${server.id}".`, `已删除 MCP 服务「${server.id}」。`);
          renderMcpList();
        } catch (error) {
          reportMcpError(error);
          deleteBtn.disabled = false;
        }
      });
      actions.append(editBtn, deleteBtn);
    }

    header.append(titleRow, targetLine);
    if (configMetaLine) header.append(configMetaLine);
    if (server.serverInfo) {
      const meta = document.createElement("span");
      meta.className = "skill-detail-path";
      meta.textContent = `${server.serverInfo.name} v${server.serverInfo.version}${server.serverInfo.protocolVersion ? ` · MCP ${server.serverInfo.protocolVersion}` : ""}`;
      header.append(meta);
    }
    header.append(actions);
    mcpDetailContainer.append(header);

    if (server.status === "untrusted_locked") {
      const locked = document.createElement("p");
      locked.className = "extension-callout warning";
      locked.textContent = t(
        "This MCP server is defined in the current workspace (or its config changed on disk) and will never spawn or connect until you review the preview above and trust workspace extensions.",
        "此 MCP 服务定义在当前工作区配置中（或磁盘配置已变更）；在您核对上方预览并点击「信任此工作区扩展」前，绝不会启动进程或发起网络连接。",
      );
      mcpDetailContainer.append(locked);
      return;
    }

    if (server.secret.originMismatch) {
      const mismatch = document.createElement("p");
      mismatch.className = "extension-callout error";
      mismatch.textContent = t(
        `Saved Keychain token is bound to ${server.secret.allowedOrigin ?? "a previous origin/workspace"} and will not be sent to the current URL. Re-save the token below if intentional.`,
        `已保存的 Keychain 令牌绑定于 ${server.secret.allowedOrigin ?? "原地址或目录"}，不会发送给当前 URL。若确需切换地址，请在下方重新保存令牌。`,
      );
      mcpDetailContainer.append(mismatch);
    }

    if (server.readOnlyConfig) {
      const compat = document.createElement("p");
      compat.className = "extension-callout warning";
      compat.textContent = t(
        "Loaded from compatibility .mcp.json (read-only). Enable/disable and per-tool switches are stored locally in Sancho without modifying .mcp.json.",
        "来自项目根目录兼容文件 .mcp.json（只读兼容模式）。启用开关与单工具禁用状态保存在 Sancho 本地，不会污染项目 .mcp.json。",
      );
      mcpDetailContainer.append(compat);
    }

    if (server.error) {
      const err = document.createElement("p");
      err.className = "extension-callout error";
      err.textContent = server.error;
      mcpDetailContainer.append(err);
    }

    // Keychain Auth section for remote HTTP/SSE servers
    if (server.transport !== "stdio") {
      const secretSection = document.createElement("div");
      secretSection.className = "mcp-section";
      const secHeading = document.createElement("h4");
      secHeading.textContent = t("Keychain Authentication", "Keychain 鉴权令牌");
      const secBox = document.createElement("div");
      secBox.className = "mcp-secret-box";
      const secStatus = document.createElement("span");
      secStatus.id = "mcp-secret-status";
      secStatus.style.fontSize = "11.5px";
      secStatus.textContent = server.secret.configured
        ? t(
            `Saved in Keychain · ${server.secret.header ?? "Authorization"} (${server.secret.scheme ?? "Bearer"})`,
            `已加密保存在 Keychain · ${server.secret.header ?? "Authorization"}（${server.secret.scheme ?? "Bearer"}）`,
          )
        : t("No authentication token saved", "尚未保存鉴权令牌");

      const secRow = document.createElement("div");
      secRow.className = "mcp-secret-row";
      const tokenInput = document.createElement("input");
      tokenInput.id = "mcp-secret-token";
      tokenInput.type = "password";
      tokenInput.autocomplete = "off";
      tokenInput.placeholder = server.secret.configured
        ? t("Enter new token to replace…", "输入新令牌以替换…")
        : t("Paste Bearer / API token…", "粘贴 Bearer 或 API 令牌…");
      const headerInput = document.createElement("input");
      headerInput.id = "mcp-secret-header";
      headerInput.style.width = "130px";
      headerInput.value = server.secret.header ?? "Authorization";
      headerInput.setAttribute("aria-label", t("Auth header name", "鉴权请求头名称"));
      const schemeSelect = document.createElement("select");
      schemeSelect.id = "mcp-secret-scheme";
      schemeSelect.append(new Option("Bearer", "Bearer"), new Option("none", "none"));
      schemeSelect.value = server.secret.scheme ?? "Bearer";

      const saveSecretBtn = document.createElement("button");
      saveSecretBtn.id = "mcp-secret-save";
      saveSecretBtn.type = "button";
      saveSecretBtn.className = "secondary-button";
      saveSecretBtn.textContent = t("Save Token", "保存令牌");
      saveSecretBtn.addEventListener("click", async () => {
        const val = tokenInput.value.trim();
        if (!val) return;
        saveSecretBtn.disabled = true;
        try {
          const updated = (await window.sancho.request("mcp/save_secret", {
            cwd: hooks.getWorkspace(),
            id: server.serverKey,
            token: val,
            header: headerInput.value.trim() || "Authorization",
            scheme: schemeSelect.value,
          })) as McpInspectionResult;
          tokenInput.value = "";
          currentMcpInspection = updated;
          mcpStatusMessage.textContent = t("Encrypted token saved to Keychain.", "令牌已通过 Keychain 加密保存。");
          renderMcpList();
        } catch (error) {
          reportMcpError(error);
        } finally {
          saveSecretBtn.disabled = false;
        }
      });

      secRow.append(tokenInput, headerInput, schemeSelect, saveSecretBtn);
      if (server.secret.configured) {
        const clearBtn = document.createElement("button");
        clearBtn.id = "mcp-secret-remove";
        clearBtn.type = "button";
        clearBtn.className = "secondary-button";
        clearBtn.textContent = t("Clear Token", "清除令牌");
        clearBtn.addEventListener("click", async () => {
          clearBtn.disabled = true;
          try {
            const updated = (await window.sancho.request("mcp/remove_secret", {
              cwd: hooks.getWorkspace(),
              id: server.serverKey,
            })) as McpInspectionResult;
            currentMcpInspection = updated;
            mcpStatusMessage.textContent = t("Token removed from Keychain.", "已从 Keychain 移除令牌。");
            renderMcpList();
          } catch (error) {
            reportMcpError(error);
            clearBtn.disabled = false;
          }
        });
        secRow.append(clearBtn);
      }
      secBox.append(secStatus, secRow);
      secretSection.append(secHeading, secBox);
      mcpDetailContainer.append(secretSection);
    }

    // Discovered tools section
    const toolsSection = document.createElement("div");
    toolsSection.className = "mcp-section";
    const toolsHeading = document.createElement("h4");
    toolsHeading.textContent = t(
      `Discovered Tools (${server.tools.filter((x) => x.enabled).length}/${server.tools.length} enabled)`,
      `已发现工具（已启用 ${server.tools.filter((x) => x.enabled).length}/${server.tools.length}）`,
    );
    toolsSection.append(toolsHeading);

    if (!server.tools.length) {
      const note = document.createElement("p");
      note.className = "extension-row-summary";
      note.textContent =
        server.status === "connected"
          ? t("Server connected, but advertised 0 tools.", "服务已连接，但未声明任何工具。")
          : t("Click 'Test Connection' or 'Refresh & Connect' to discover tools from this server.", "点击「测试连接」或「刷新并探测」获取此服务的工具列表。");
      toolsSection.append(note);
    } else {
      const list = document.createElement("div");
      list.className = "mcp-tools-list";
      for (const tool of server.tools) {
        const row = document.createElement("div");
        row.className = "mcp-tool-row";
        row.dataset.mcpToolName = tool.originalName;

        const sw = document.createElement("label");
        sw.className = "extension-switch";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = tool.enabled;
        cb.dataset.mcpToolToggle = tool.originalName;
        cb.setAttribute("aria-label", t(`Enable MCP tool ${tool.originalName}`, `启用 MCP 工具 ${tool.originalName}`));
        cb.addEventListener("change", async () => {
          cb.disabled = true;
          try {
            const updated = (await window.sancho.request("mcp/set_tool_enabled", {
              cwd: hooks.getWorkspace(),
              id: server.serverKey,
              toolName: tool.originalName,
              enabled: cb.checked,
            })) as McpInspectionResult;
            currentMcpInspection = updated;
            renderMcpList();
          } catch (error) {
            reportMcpError(error);
            cb.disabled = false;
          }
        });
        sw.append(cb);

        const body = document.createElement("div");
        body.className = "mcp-tool-body";
        const head = document.createElement("div");
        head.className = "mcp-tool-head";
        const nameEl = document.createElement("code");
        nameEl.textContent = tool.originalName;
        const qualEl = document.createElement("code");
        qualEl.className = "extension-source-badge";
        qualEl.textContent = tool.qualifiedName;
        head.append(nameEl, qualEl);

        if (tool.annotations?.readOnlyHint) {
          const b = document.createElement("span");
          b.className = "mcp-hint-badge";
          b.textContent = t("untrusted: readOnlyHint", "未验证提示: readOnlyHint");
          head.append(b);
        }
        if (tool.annotations?.destructiveHint) {
          const b = document.createElement("span");
          b.className = "mcp-hint-badge";
          b.textContent = t("untrusted: destructiveHint", "未验证提示: destructiveHint");
          head.append(b);
        }

        const desc = document.createElement("p");
        desc.className = "mcp-tool-desc";
        desc.textContent = tool.description || t("No description provided.", "服务端未提供描述。");
        body.append(head, desc);
        row.append(sw, body);
        list.append(row);
      }
      toolsSection.append(list);
    }
    mcpDetailContainer.append(toolsSection);

    if (server.diagnostics.length > 0) {
      const diagSection = document.createElement("div");
      diagSection.className = "mcp-section";
      const diagHeading = document.createElement("h4");
      diagHeading.textContent = t("Sanitized Transport Diagnostics", "脱敏传输诊断日志");
      const diagPre = document.createElement("pre");
      diagPre.className = "skill-preview-content";
      diagPre.textContent = server.diagnostics.join("\n");
      diagSection.append(diagHeading, diagPre);
      mcpDetailContainer.append(diagSection);
    }
  };

  const renderMcpList = () => {
    mcpListContainer.replaceChildren();
    const inspection = currentMcpInspection;
    if (!inspection) return;

    const term = mcpSearchInput.value.trim().toLowerCase();
    const filtered = inspection.servers.filter((server) => {
      if (!term) return true;
      const toolNames = server.tools.map((tool) => `${tool.originalName} ${tool.description}`).join(" ");
      return `${server.id} ${server.transport} ${server.targetSummary} ${server.source} ${toolNames}`.toLowerCase().includes(term);
    });

    if (!filtered.length) {
      const empty = document.createElement("p");
      empty.className = "extensions-empty";
      empty.textContent = inspection.servers.length
        ? t("No MCP servers match the current filter.", "没有匹配当前筛选条件的 MCP 服务。")
        : t(
            "No MCP servers configured yet. Click '+ Add Server' to add a local stdio or remote Streamable HTTP / SSE server.",
            "尚未配置任何 MCP 服务。点击右上角「+ 添加服务」接入本地 stdio 或远程 Streamable HTTP / SSE 服务。",
          );
      mcpListContainer.append(empty);
      renderMcpDetail(undefined);
      return;
    }

    if (!selectedMcpKey || !filtered.some((item) => item.serverKey === selectedMcpKey)) {
      selectedMcpKey = filtered[0]!.serverKey;
    }

    const groups: Array<[string, McpServerStateView[]]> = [
      [t("Current workspace", "当前工作区"), filtered.filter((item) => item.scope === "project")],
      [t("Global configuration", "全局配置"), filtered.filter((item) => item.scope === "global")],
    ];

    for (const [groupLabel, items] of groups) {
      if (!items.length) continue;
      const groupHeading = document.createElement("div");
      groupHeading.className = "extensions-group-heading";
      groupHeading.textContent = `${groupLabel} (${items.length})`;
      mcpListContainer.append(groupHeading);

      for (const server of items) {
        const row = document.createElement("div");
        row.className = `extension-list-row${!mcpFormState && server.serverKey === selectedMcpKey ? " selected" : ""}`;
        row.dataset.mcpServerKey = server.serverKey;
        row.dataset.mcpServerId = server.id;

        const mainButton = document.createElement("button");
        mainButton.type = "button";
        mainButton.className = "extension-row-select";
        const top = document.createElement("div");
        top.className = "extension-row-top";
        const name = document.createElement("strong");
        name.textContent = server.id;
        const transport = document.createElement("code");
        transport.className = "extension-source-badge";
        transport.textContent = server.activeTransport ?? server.transport;
        const status = document.createElement("span");
        status.className = `extension-pill status-${server.status}`;
        status.textContent = mcpStatusLabel(server);
        top.append(name, transport, status);

        const summary = document.createElement("span");
        summary.className = "extension-row-summary";
        summary.textContent =
          server.error ??
          (server.status === "connected"
            ? t(
                `${server.tools.filter((x) => x.enabled).length} active tool(s) · ${server.targetSummary}`,
                `${server.tools.filter((x) => x.enabled).length} 个启用工具 · ${server.targetSummary}`,
              )
            : server.targetSummary || server.source);
        mainButton.append(top, summary);
        mainButton.addEventListener("click", () => {
          mcpFormState = undefined;
          selectedMcpKey = server.serverKey;
          renderMcpList();
        });
        row.append(mainButton);

        if (server.trusted) {
          const toggleLabel = document.createElement("label");
          toggleLabel.className = "extension-switch";
          toggleLabel.title = t("Enable or disable this MCP server", "启用或禁用此 MCP 服务");
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.checked = server.enabled;
          checkbox.setAttribute("aria-label", t(`Enable MCP server ${server.id}`, `启用 MCP 服务 ${server.id}`));
          checkbox.addEventListener("change", async () => {
            checkbox.disabled = true;
            try {
              const updated = (await window.sancho.request("mcp/set_enabled", {
                cwd: hooks.getWorkspace(),
                id: server.serverKey,
                enabled: checkbox.checked,
              })) as McpInspectionResult;
              currentMcpInspection = updated;
              renderMcpList();
            } catch (error) {
              reportMcpError(error);
              checkbox.disabled = false;
            }
          });
          toggleLabel.append(checkbox);
          row.append(toggleLabel);
        }

        mcpListContainer.append(row);
      }
    }

    const active = filtered.find((item) => item.serverKey === selectedMcpKey);
    renderMcpDetail(active);
  };

  async function refreshMcp(workspace = hooks.getWorkspace(), connect = false, forceRetry = false): Promise<void> {
    const inspection = (await window.sancho.request("mcp/list", {
      ...(workspace ? { cwd: workspace } : {}),
      connect,
      forceRetry,
    })) as McpInspectionResult;
    currentMcpInspection = inspection;
    if (!dialog.open) return;
    renderTrustBanner(inspection.workspace);
    const connectedCount = inspection.servers.filter((item) => item.status === "connected").length;
    mcpStatusMessage.textContent = t(
      `${connectedCount} connected · ${inspection.servers.length} configured`,
      `已连接 ${connectedCount} 项 · 共配置 ${inspection.servers.length} 项`,
    );
    renderMcpList();
  }

  // =========================================================================
  // Shared event listeners
  // =========================================================================

  tabSkills.addEventListener("click", () => {
    selectTab("skills");
    void refreshSkills().catch(reportError);
  });
  tabMcp.addEventListener("click", () => {
    selectTab("mcp");
    void refreshMcp(hooks.getWorkspace(), false).catch(reportMcpError);
  });
  searchInput.addEventListener("input", () => renderSkillsList());
  refreshButton.addEventListener("click", () => {
    void refreshSkills().catch(reportError);
  });

  mcpSearchInput.addEventListener("input", () => renderMcpList());
  mcpAddButton.addEventListener("click", () => {
    mcpFormState = { mode: "add" };
    renderMcpList();
  });
  mcpRefreshButton.addEventListener("click", () => {
    mcpStatusMessage.textContent = t("Connecting to enabled MCP servers…", "正在连接并探测已启用的 MCP 服务…");
    void refreshMcp(hooks.getWorkspace(), true, true).catch(reportMcpError);
  });

  trustButton.addEventListener("click", () => {
    const workspace =
      currentInspection?.workspace?.workspace ??
      currentMcpInspection?.workspace?.workspace ??
      hooks.getWorkspace();
    if (!workspace) return;
    const currentlyTrusted =
      currentInspection?.workspace?.trusted ?? currentMcpInspection?.workspace?.trusted ?? false;
    trustButton.disabled = true;
    void window.sancho
      .request("extensions/set_trust", { cwd: workspace, trusted: !currentlyTrusted })
      .then(() => Promise.all([refreshSkills(workspace), refreshMcp(workspace, false)]))
      .catch((error) => {
        reportError(error);
        reportMcpError(error);
      })
      .finally(() => {
        trustButton.disabled = false;
      });
  });

  el("extensions-button").addEventListener("click", () => {
    void open(activeTab).catch(reportError);
  });

  async function open(tab: "skills" | "mcp" = activeTab): Promise<void> {
    selectTab(tab);
    if (!dialog.open) dialog.showModal();
    if (tab === "skills") {
      statusMessage.textContent = t("Scanning skills…", "正在扫描技能目录…");
      await Promise.all([refreshSkills(), refreshMcp(hooks.getWorkspace(), false).catch(() => undefined)]);
    } else {
      mcpStatusMessage.textContent = t("Loading MCP configuration…", "正在加载 MCP 配置…");
      await Promise.all([refreshMcp(hooks.getWorkspace(), false), refreshSkills().catch(() => undefined)]);
    }
  }

  return {
    open,
    refreshSkillsForWorkspace: async (workspace) => {
      try {
        await refreshSkills(workspace);
        if (dialog.open && activeTab === "mcp") {
          await refreshMcp(workspace, false);
        }
      } catch {
        // Non-blocking background sync for slash-menu suggestions.
      }
    },
  };
}
