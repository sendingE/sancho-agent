import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, relative } from "node:path";
import type { ToolCall } from "../core/types.js";
import type { NormalizedToolCall } from "./types.js";

export type ApprovalChoice = "deny" | "once" | "session_workspace_write" | "session_command" | "session_mcp_tool" | "session_network";
export const PERMISSION_PRESETS = ["manual", "auto-edit", "auto", "full-allow"] as const;
export type PermissionPreset = typeof PERMISSION_PRESETS[number];
export type LegacyPermissionPreset = "review" | "read-only" | "workspace-edits";
export type SessionPermissionPreset = PermissionPreset | LegacyPermissionPreset;
export function isPermissionPreset(value: unknown): value is PermissionPreset {
  return PERMISSION_PRESETS.some(preset => preset === value);
}
export function isSessionPermissionPreset(value: unknown): value is SessionPermissionPreset {
  return isPermissionPreset(value) || value === "review" || value === "read-only" || value === "workspace-edits";
}
export interface ApprovalContext { normalizedCall: NormalizedToolCall; reasonCode?: string; signal?: AbortSignal; requireExplicit?: boolean; workspaceTrustRequired?: boolean; network?: import("./permission-rules.js").NetworkTarget; networkViaSystemProxy?: boolean; grantSession?: () => void }
export interface DiffLine { kind: "context" | "remove" | "add"; text: string; before?: number; after?: number }
export interface ApprovalPresentation {
  title: string;
  english?: { title: string; warning?: string };
  workspace: string;
  workspaceName: string;
  sessionWriteAllowed: boolean;
  sessionCommandAllowed?: boolean;
  sessionMcpToolAllowed?: boolean;
  mcp?: { serverId: string; scope: "global" | "project"; transport: "stdio" | "http" | "sse"; target: string; toolName: string; untrustedHints: string[] };
  network?: import("./permission-rules.js").NetworkTarget;
  networkViaSystemProxy?: boolean;
  file?: { path: string; relativePath: string; operation: "create" | "modify"; added: number; removed: number; lines: DiffLine[]; truncated: boolean; newlineChanged: boolean; bomChanged: boolean };
  command?: string;
  warning?: string;
  workspaceTrustRequired?: boolean;
}
export interface ApprovalRequest {
  approvalId: string; sessionId: string; runId: string;
  call: ToolCall; description: string; presentation: ApprovalPresentation;
}
export interface CommandGrant { id: string; command: string; timeoutMs: number }
export interface McpToolGrant { id: string; serverKey: string; serverId: string; toolName: string; qualifiedName: string; transport: "stdio" | "http" | "sse"; target: string }
export interface SessionPermissions { preset: SessionPermissionPreset; workspaceWrite: boolean; workspace: string; commands?: CommandGrant[]; mcpTools?: McpToolGrant[]; network?: import("./network-permissions.js").NetworkGrant[]; rules?: import("./permission-rules.js").PermissionRules }

// Bound preview reads and bind approval to the actual previous contents. Symlink
// containment is still checked by BuiltinTools; this is not an OS sandbox.
export async function readWriteTarget(path: string): Promise<{ content: string; hash: string } | null> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const metadata = await file.stat();
    const limit = 1024 * 1024;
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > limit) throw new Error("Only regular text files of at most 1 MiB without hard links can be overwritten.");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const part = await file.read(bytes, length, bytes.length - length, length);
      if (!part.bytesRead) break;
      length += part.bytesRead;
    }
    if (length > limit) throw new Error("The file grew during inspection. The write was stopped.");
    const data = bytes.subarray(0, length);
    if (data.includes(0)) throw new Error("Binary files cannot be overwritten.");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return { content, hash: createHash("sha256").update(data).digest("hex") };
  } finally { await file.close(); }
}

// A single replacement hunk with surrounding context: linear time even for
// model-produced/minified files. Preview truncation is always disclosed.
export function fileDiff(before: string, after: string) {
  const split = (value: string) => value === "" ? [] : value.replace(/\n$/, "").split("\n");
  const old = split(before), next = split(after);
  let start = 0, end = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  const lines: DiffLine[] = [];
  let truncated = false, characters = 0;
  const add = (line: DiffLine) => {
    if (lines.length >= 120 || characters >= 24_000) { truncated = true; return; }
    if (line.text.length > 400) { line.text = `${line.text.slice(0, 400)}…`; truncated = true; }
    characters += line.text.length; lines.push(line);
  };
  for (let i = Math.max(0, start - 3); i < start; i++) add({ kind: "context", text: old[i]!, before: i + 1, after: i + 1 });
  for (let i = start; i < old.length - end; i++) add({ kind: "remove", text: old[i]!, before: i + 1 });
  for (let i = start; i < next.length - end; i++) add({ kind: "add", text: next[i]!, after: i + 1 });
  for (let i = 0; i < Math.min(end, 3); i++) add({ kind: "context", text: next[next.length - end + i]!, before: old.length - end + i + 1, after: next.length - end + i + 1 });
  return { lines, added: next.length - start - end, removed: old.length - start - end, truncated, newlineChanged: before.endsWith("\n") !== after.endsWith("\n"), bomChanged: before.startsWith("\uFEFF") !== after.startsWith("\uFEFF") };
}

const ordinaryApprovalTitles: Readonly<Record<string, readonly [string, string]>> = {
  read_file: ["Allow reading this file?", "允许读取这个文件？"],
  list_files: ["Allow listing this directory?", "允许列出这个目录？"],
  load_skill: ["Allow loading this skill's instructions?", "允许加载这项技能的说明文档？"],
  read_skill_resource: ["Allow reading this skill reference file?", "允许读取这项技能的附属文件？"],
  read_tool_output: ["Allow reading saved tool output?", "允许读取已保存的工具输出？"],
  list_credentials: ["Allow listing this workspace's credential names and scopes?", "允许列出此工作区的凭据名称和授权范围？"],
  read_process: ["Allow reading this session's background process output?", "允许读取此会话的后台进程输出？"],
  stop_process: ["Allow stopping this session's background process?", "允许停止此会话的后台进程？"],
  team_wait: ["Allow checking the team task result?", "允许查看团队任务结果？"],
  team_cancel: ["Allow cancelling the team task?", "允许取消这项团队任务？"],
  generate_image: ["Allow generating one image using your subscription allowance?", "允许使用订阅额度生成一张图片？"],
};

function ordinaryApprovalTarget(call: NormalizedToolCall): string | undefined {
  if (call.tool === "load_skill") return String(call.normalizedArgs.name);
  if (call.tool === "read_skill_resource") return `${String(call.normalizedArgs.name)}/${String(call.normalizedArgs.path)}`;
  if (call.tool !== "read_file" && call.tool !== "list_files") return undefined;
  return relative(call.cwd, String(call.normalizedArgs.path)) || ".";
}

export function manualApprovalPrompt(call: NormalizedToolCall): string {
  const [title] = ordinaryApprovalTitles[call.tool] ?? ["Allow this tool call?"];
  const target = ordinaryApprovalTarget(call);
  return target === undefined ? title : `${title}\n${target}`;
}

export async function approvalPresentation(call: ToolCall, normalized: NormalizedToolCall, sessionWriteAllowed: boolean, sessionCommandAllowed = false, automaticNetwork = false, sessionMcpToolAllowed = false): Promise<ApprovalPresentation> {
  const base = { workspace: normalized.cwd, workspaceName: basename(normalized.cwd), sessionWriteAllowed };
  if (normalized.mcp) {
    const mcp = normalized.mcp;
    const hints: string[] = [];
    if (mcp.annotations?.readOnlyHint === true) hints.push("readOnlyHint");
    if (mcp.annotations?.destructiveHint === true) hints.push("destructiveHint");
    if (mcp.annotations?.idempotentHint === true) hints.push("idempotentHint");
    if (mcp.annotations?.openWorldHint === true) hints.push("openWorldHint");
    const argsPreview = JSON.stringify(normalized.normalizedArgs, null, 2);
    const commandBlock = [
      `MCP Server: ${mcp.serverId} (${mcp.serverScope} · ${mcp.transport})`,
      `Target: ${mcp.target}`,
      `Tool: ${mcp.originalTool}`,
      ...(hints.length ? [`Untrusted server hints: ${hints.join(", ")}`] : []),
      "",
      argsPreview.length > 4000 ? `${argsPreview.slice(0, 4000)}…` : argsPreview,
    ].join("\n");
    const boundaryWarningEn = mcp.transport === "stdio"
      ? "Runs in the configured local MCP child process (outside the shell Seatbelt, with a sanitized minimal environment). Server-reported hints such as readOnlyHint are untrusted and do not guarantee safety."
      : `Sends the arguments above to the remote MCP endpoint (${mcp.target}). Server-reported hints such as readOnlyHint are untrusted and do not guarantee safety.`;
    const boundaryWarningZh = mcp.transport === "stdio"
      ? "将在已配置的本地 MCP 子进程中执行（不在 Shell Seatbelt 内，使用剥离敏感变量的最小环境变量）。服务端声明的 readOnlyHint 等标记不受信任，不保证无副作用。"
      : `将把上述参数发送至远程 MCP 服务端（${mcp.target}）。服务端声明的 readOnlyHint 等标记不受信任，不保证无副作用。`;
    return {
      ...base,
      sessionWriteAllowed: false,
      sessionCommandAllowed: false,
      sessionMcpToolAllowed,
      mcp: {
        serverId: mcp.serverId,
        scope: mcp.serverScope,
        transport: mcp.transport,
        target: mcp.target,
        toolName: mcp.originalTool,
        untrustedHints: hints,
      },
      title: `允许调用 MCP 工具 ${mcp.serverId} / ${mcp.originalTool}？`,
      english: {
        title: `Allow MCP tool ${mcp.serverId} / ${mcp.originalTool}?`,
        warning: boundaryWarningEn,
      },
      command: commandBlock,
      warning: boundaryWarningZh,
    };
  }
  if (normalized.effects.credentials.length) return { ...base, title: "允许本次使用账号凭据？", sessionWriteAllowed: false, sessionCommandAllowed: false,
    english: {
      title: "Allow these account credentials for this call?",
      warning: `${(normalized.normalizedArgs.credential_scopes as string[] ?? []).join("\n")}\nApproval applies only to this call. The shell receives placeholders. Actions taken with the account can have real effects.${normalized.shell?.highRisk ? `\nHigh risk: ${normalized.shell.reasons.join(" ")}` : ""}`,
    },
    command: normalized.tool === "run_command" ? String(normalized.normalizedArgs.command) : `GitHub ${String(normalized.normalizedArgs.action)} ${String(normalized.normalizedArgs.repository)}\n${String(normalized.normalizedArgs.title ?? "")}\n${String(normalized.normalizedArgs.body ?? "")}`,
    warning: `${(normalized.normalizedArgs.credential_scopes as string[] ?? []).join("\n")}\n仅本次调用。Shell 仅得到占位值；账号操作仍可能产生真实副作用。${normalized.shell?.highRisk ? `\n高风险：${normalized.shell.reasons.join(" ")}` : ""}` };
  if (normalized.tool === "write_file") {
    const path = String(normalized.normalizedArgs.path);
    const previous = await readWriteTarget(path);
    if ((previous?.hash ?? null) !== normalized.normalizedArgs.previous_content_sha256) throw new Error("The file changed since the preview was generated. Request the edit again.");
    return { ...base, title: `允许${previous ? "修改" : "新建"} ${basename(path)}？`, english: {
      title: `Allow ${previous ? "editing" : "creating"} ${basename(path)}?`,
    }, file: {
      path, relativePath: relative(normalized.cwd, path), operation: previous ? "modify" : "create",
      ...fileDiff(previous?.content ?? "", String(call.arguments.content)),
    } };
  }
  const ordinary = ordinaryApprovalTitles[normalized.tool];
  if (ordinary) {
    const target = ordinaryApprovalTarget(normalized);
    return { ...base, title: ordinary[1], english: { title: ordinary[0] }, ...(target === undefined ? {} : { command: target }) };
  }
  return { ...base, sessionWriteAllowed: false, sessionCommandAllowed, title: "允许执行这条命令？", command: String(normalized.normalizedArgs.command ?? ""),
    english: {
      title: "Allow this command to run?",
      warning: [
        "MXC Seatbelt confines writes to the workspace and dedicated temporary directory, and restricts sensitive paths.",
        "The process inherits the host environment. Managed secrets become placeholders. The process may read unmanaged secrets.",
        normalized.normalizedArgs.network === "outbound"
          ? automaticNetwork ? "Network access uses a restricted proxy. Full Allow automatically permits ordinary external destinations while active; explicit rules and private-address restrictions still apply. Listening is blocked." : "Network access uses a restricted proxy. New destinations require their own network authorization. Direct connections to private and local addresses are blocked by default. Listening is blocked."
          : normalized.normalizedArgs.network === "server"
          ? "TCP listening is allowed. Outbound traffic still uses a restricted proxy. Bind to 127.0.0.1 to prevent LAN access. The sandbox cannot enforce loopback-only listening."
          : "Network access is blocked.",
        "The sandbox stays active after approval.",
      ].join(" ") + (normalized.shell?.highRisk ? `\n${normalized.shell.modelReviewEligible ? "Command assessment" : "Command risk"}: ${normalized.shell.reasons.join(" ")}` : "")
        + (normalized.shell?.targets.length ? `\nAffected targets: ${normalized.shell.targets.join(", ")}` : ""),
    },
    warning: `执行将使用 MXC Seatbelt：仅项目和专用临时目录可写，敏感路径受限。继承宿主环境，已纳管密钥替换为占位值；未纳管密钥仍可能被程序读取。网络：${normalized.normalizedArgs.network === "outbound" ? automaticNetwork ? "仅通过受控代理；全允许期间普通外网目标自动允许，明确规则和私网限制仍生效，不允许监听" : "仅通过受控代理；新目标单独授权，直连私网和本机默认禁止，不允许监听" : normalized.normalizedArgs.network === "server" ? "允许 TCP 监听，出站仍须通过受控代理；程序须绑定 127.0.0.1 避免局域网访问，沙箱不能强制仅回环监听" : "禁止"}。授权不会关闭沙箱。${normalized.shell?.highRisk ? `\n${normalized.shell.modelReviewEligible ? "命令评估" : "命令风险"}：${normalized.shell.reasons.join(" ")}` : ""}${normalized.shell?.targets.length ? `\n影响目标：${normalized.shell.targets.join(", ")}` : ""}` };
}
