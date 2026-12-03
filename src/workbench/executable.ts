import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type { ExternalAgentId } from "./external-agent.js";

export const externalAgents = {
  codex: { label: "Codex", command: "codex" },
  agy: { label: "Antigravity CLI", command: "agy" },
  pi: { label: "Pi Agent", command: "pi" },
} as const;

export function isExternalAgent(value: unknown): value is ExternalAgentId {
  return typeof value === "string" && Object.hasOwn(externalAgents, value);
}

function searchPath(): string[] {
  const home = homedir();
  return [...new Set([
    ...(process.env.PATH ?? "").split(delimiter),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
    join(home, ".local", "bin"), join(home, ".bun", "bin"), join(home, ".npm-global", "bin"),
  ].filter(isAbsolute))];
}

export async function findAgentExecutable(agent: ExternalAgentId, configured?: string): Promise<string> {
  if (configured && !isAbsolute(configured)) throw new Error("Choose an absolute path to the agent executable.");
  const command = externalAgents[agent].command;
  const candidates = configured ? [configured] : searchPath().map(folder => join(folder, command));
  for (const path of candidates) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Continue through the fixed search path. */ }
  }
  throw new Error(`Could not find ${command}. Install it, or choose the executable in the new session dialog.`);
}

const inheritedEnvironment = /^(HOME|USER|LOGNAME|TMPDIR|TMP|TEMP|LANG|LC_[A-Z_]+|TERM|COLORTERM|SHELL|SYSTEMROOT|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|CODEX_HOME|PI_CODING_AGENT_DIR|PI_PACKAGE_DIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/i;

export function agentEnvironment(executable: string): NodeJS.ProcessEnv {
  // Keep native, on-disk profiles accessible. Ambient API keys and unrelated
  // credentials from the workbench process are not copied to the child.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => inheritedEnvironment.test(key)));
  env.PATH = [...new Set([...searchPath(), dirname(executable)])].join(delimiter);
  return env;
}
