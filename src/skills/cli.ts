import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { SkillRegistry } from "./registry.js";

export async function skillsCli(
  argv: string[],
  options: { homeDirectory?: string; userHomeDirectory?: string; output?: (text: string) => void } = {},
): Promise<void> {
  const write = options.output ?? ((text: string) => process.stdout.write(text));
  const parsed = parseSkillsCliArgs(argv);
  const cwd = await realpath(resolve(parsed.cwd)).catch(() => resolve(parsed.cwd));
  const registry = new SkillRegistry({
    homeDirectory: options.homeDirectory ?? resolveSanchoHome(),
    ...(options.userHomeDirectory ? { userHomeDirectory: options.userHomeDirectory } : {}),
  });

  switch (parsed.action) {
    case "list": {
      const inspection = await registry.inspect(cwd);
      const trustLabel = inspection.workspace?.trusted ? "trusted" : "untrusted (project skills locked)";
      write(`Workspace: ${inspection.workspace?.workspace ?? cwd} [${trustLabel}]\n`);
      if (!inspection.skills.length) {
        write("No skills discovered in workspace or global directories.\n");
        return;
      }
      for (const skill of inspection.skills) {
        const flags = [
          skill.status,
          skill.source,
          ...(skill.disableModelInvocation ? ["manual-only"] : []),
        ].join(" · ");
        const detail = skill.error
          ? `Error: ${skill.error}`
          : skill.overriddenBy
            ? `Overridden by ${skill.overriddenBy.source}`
            : skill.description;
        write(`- ${skill.name} [${flags}] (${skill.id})\n  ${detail}\n`);
      }
      return;
    }
    case "show": {
      if (!parsed.target) throw new Error("Usage: sancho skills show <name|id> [--cwd <path>]");
      const detail = await registry.readDetail(parsed.target, cwd);
      const { skill } = detail;
      write(`Name: ${skill.name}\n`);
      write(`ID: ${skill.id}\n`);
      write(`Status: ${skill.status}\n`);
      write(`Source: ${skill.source}\n`);
      write(`Directory: ${skill.directory}\n`);
      write(`Auto model invocation: ${skill.disableModelInvocation ? "disabled (/skill only)" : "enabled"}\n`);
      if (skill.error) write(`Diagnostic: ${skill.error}\n`);
      if (skill.overriddenBy) write(`Overridden by: ${skill.overriddenBy.source} (${skill.overriddenBy.directory})\n`);
      if (skill.resources.length) write(`Resources (${skill.resources.length}): ${skill.resources.join(", ")}\n`);
      if (detail.content) {
        write(`\n${detail.content.trim()}\n`);
      } else if (skill.status === "untrusted_locked") {
        write("\nContent is locked until this workspace is trusted (`sancho skills trust`).\n");
      }
      return;
    }
    case "enable":
    case "disable": {
      if (!parsed.target) throw new Error(`Usage: sancho skills ${parsed.action} <name|id> [--cwd <path>]`);
      const updated = await registry.setEnabled(parsed.target, parsed.action === "enable", cwd);
      const changed = updated.skills.filter((item) => item.id === parsed.target || item.name === parsed.target);
      write(
        `${parsed.action === "enable" ? "Enabled" : "Disabled"} skill ${parsed.target} (${changed.map((item) => `${item.source}:${item.status}`).join(", ")}).\n`,
      );
      return;
    }
    case "trust": {
      const status = await registry.trustStore.setTrusted(cwd, !parsed.revoke);
      write(
        status.trusted
          ? `Trusted workspace extensions for ${status.workspace}.\n`
          : `Revoked workspace extension trust for ${status.workspace}.\n`,
      );
      return;
    }
    default:
      throw new Error(
        "Usage: sancho skills [list|show <name>|enable <name>|disable <name>|trust [--revoke]] [--cwd <path>]",
      );
  }
}

function parseSkillsCliArgs(argv: string[]): {
  action: "list" | "show" | "enable" | "disable" | "trust";
  target?: string;
  cwd: string;
  revoke: boolean;
} {
  let cwd = process.cwd();
  let revoke = false;
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--cwd") {
      const next = argv[++index];
      if (!next) throw new Error("--cwd requires a directory path.");
      cwd = next;
      continue;
    }
    if (arg === "--revoke") {
      revoke = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown skills option: ${arg}`);
    }
    positional.push(arg);
  }

  const rawAction = positional[0] ?? "list";
  if (!["list", "show", "enable", "disable", "trust"].includes(rawAction)) {
    throw new Error(
      `Unknown skills subcommand: ${rawAction}. Expected list, show, enable, disable, or trust.`,
    );
  }
  return {
    action: rawAction as "list" | "show" | "enable" | "disable" | "trust",
    ...(positional[1] ? { target: positional[1] } : {}),
    cwd,
    revoke,
  };
}
