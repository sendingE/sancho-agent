import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { parse } from "shell-quote";

export interface ShellAnalysis {
  commands: string[][];
  highRisk: boolean;
  /** One-call review eligibility; does not make a command safe or reusable. */
  modelReviewEligible?: boolean;
  lowRisk: boolean;
  reasons: string[];
  targets: string[];
  trustable: boolean;
  scriptHashes: string[];
  deny?: { code: string; reason: string };
}

const literalReadCommands = new Set(["pwd", "echo", "printf", "ls", "cat", "head", "tail", "wc"]);
const gitStatusOptions = new Set(["-s", "--short", "-b", "--branch", "-sb", "-z", "--porcelain", "--porcelain=v1", "--porcelain=v2"]);

/** Conservative lexical analysis, not a proof of arbitrary shell/program effects. */
export async function analyzeShell(command: string, cwd: string): Promise<ShellAnalysis> {
  const result: ShellAnalysis = { commands: [], highRisk: false, modelReviewEligible: true, lowRisk: false, reasons: [], targets: [], trustable: true, scriptHashes: [] };
  let dynamic = false;
  let literalGitStatus = false;
  let words: string[] = [];
  const syntax = shellLines(command);
  result.modelReviewEligible = syntax.reviewable;
  // The previous parser made unquoted # non-reusable. Improving its lexical
  // accuracy must not expand deterministic allows or legacy command grants.
  if (syntax.hasUnquotedHash) result.trustable = false;
  try {
    const tokens = parse(syntax.text, (name) => { dynamic = true; return name === "HOME" ? homedir() : `__SANCHO_UNRESOLVED_${name}__`; });
    for (const token of tokens) {
      if (typeof token === "string") words.push(token);
      else {
        if (words.length) result.commands.push(words);
        words = []; result.trustable = false;
        if (!("op" in token) || ![";", "|", "&&", "||"].includes(String(token.op))) result.modelReviewEligible = false;
      }
    }
    if (words.length) result.commands.push(words);
  } catch { dynamic = true; result.modelReviewEligible = false; }
  if (dynamic) result.modelReviewEligible = false;
  if (dynamic || /[`\n]|\$[({]|[{}]/.test(command) || result.commands.length !== 1) {
    risk(result, "Compound syntax, expansion, or multiple commands prevent reuse of approval. Review the whole command.", true);
  }
  for (const original of result.commands) {
    const args = [...original];
    while (args[0] && /^(?:[A-Za-z_][A-Za-z_0-9]*=|(?:sudo|env|command|exec|nohup)$)/.test(args[0])) {
      risk(result, "Command wrappers and environment assignments require approval each time."); args.shift();
    }
    const name = basename(args.shift() ?? "");
    if (["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function"].includes(name)) result.modelReviewEligible = false;
    if (/^(?:mkfs(?:\..*)?|fdisk|sfdisk|parted|shutdown|reboot|halt|poweroff)$/.test(name) ||
        (name === "diskutil" && args.some((arg) => /^(erase|partition|zero|secureErase)/i.test(arg)))) {
      result.deny = { code: "safety_rule_host_destructive", reason: "Formatting disks, changing partitions, and shutting down the host are prohibited." };
    }
    if (name === "rm" || name === "rmdir") {
      risk(result, "Deletion may be irreversible and requires approval each time. Session command trust does not apply.");
      const paths = args.filter((arg) => !arg.startsWith("-"));
      for (const target of paths) {
        const path = resolve(cwd, target === "~" ? homedir() : target.startsWith("~/") ? resolve(homedir(), target.slice(2)) : target);
        result.targets.push(path);
        const boundaries = ["/", homedir(), cwd, "/Users", "/Volumes", "/System", "/Library", "/usr", "/etc", "/var", "/private", "/bin", "/sbin"];
        if (boundaries.includes(path) || cwd.startsWith(`${path}/`) || /__SANCHO_UNRESOLVED_|[$`*?]/.test(target)) {
          result.deny = { code: "safety_rule_catastrophic_delete", reason: "Deletion is prohibited for the root, home directory, whole workspace, its ancestors, and unresolved targets." };
        }
      }
      if (!paths.length || dynamic || /[`$*?]/.test(command)) result.deny = { code: "safety_rule_unresolved_delete", reason: "The deletion target contains expansion or cannot be determined. Resolve it to an explicit path first." };
    }
    if (["mv", "chmod", "chown", "dd", "truncate", "kill", "killall", "pkill", "osascript", "security", "launchctl"].includes(name)) risk(result, "Moving or overwriting data, changing permissions, and controlling processes require approval each time.");
    if (name === "git" && args.some((arg) => ["reset", "clean", "restore", "checkout", "push", "config", "submodule"].includes(arg))) risk(result, "Git operations that may overwrite files, run configuration, or change a remote require approval each time.");
    if (name === "git" && args.some(arg => arg.startsWith("-c") || arg.startsWith("--config-env") || arg.startsWith("--exec-path"))) risk(result, "Overriding Git configuration or tool paths can run additional code and requires approval each time.");
    if (name === "rg" && args.some(arg => arg === "--pre" || arg.startsWith("--pre="))) risk(result, "Search preprocessing runs an external program and requires approval each time.");
    if (/[>]/.test(command)) risk(result, "Redirection may overwrite files and requires approval each time.");
    if (["sh", "bash", "zsh", "python", "python3", "node", "ruby", "perl", "eval", "source", ".", "xargs", "find"].includes(name)) risk(result, "Interpreters and indirect execution can run additional code and require approval each time.");
    // Only bounded literal commands can receive a reusable grant. Unknown tools
    // still work with explicit per-call approval inside the sandbox.
    if (!literalReadCommands.has(name)) result.trustable = false;
    // Git configuration and rg --pre can invoke mutable external programs.
    // Custom binaries named like a system utility must not inherit its trust.
    const executable = original[0] ?? "";
    const standardExecutable = !executable.includes("/") || executable === `/bin/${name}` || executable === `/usr/bin/${name}`;
    if (!standardExecutable) result.trustable = false;
    if (standardExecutable && name === "git" && isLiteralGitStatus(args)) literalGitStatus = true;
    if (name === "npm" || name === "pnpm") {
      // Dependency trees and lifecycle hooks are executable inputs; a small hash
      // cannot bind the entire transitive graph. Do not offer persistent trust.
      result.trustable = false;
      for (const file of ["package.json", "package-lock.json", "pnpm-lock.yaml"]) await hashFile(resolve(cwd, file), result);
    }
    for (const arg of original) if (!arg.startsWith("-") && (isAbsolute(arg) || arg.includes("/") || /\.(?:[cm]?js|ts|sh|py|rb)$/.test(arg))) await hashFile(resolve(cwd, arg), result);
  }
  // Recognizing Git status for this call does not create a reusable grant.
  result.lowRisk = !result.highRisk && (result.trustable || literalGitStatus);
  result.scriptHashes.sort();
  return result;
}

/** shell-quote treats bare newlines as whitespace. Separate only unquoted
 * shell lines for analysis; the original command remains the review/execution
 * input. Complex grammar keeps the existing human path instead of pretending
 * this small lexical pass is a complete Bash parser. */
function shellLines(command: string): { text: string; reviewable: boolean; hasUnquotedHash: boolean } {
  let text = "", quote: "'" | '"' | undefined, reviewable = true, wordStart = true, hasUnquotedHash = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (character === "\\" && quote !== "'") {
      const next = command[index + 1];
      if (next === "\n") { index++; continue; }
      text += character;
      if (next !== undefined) { text += next; index++; }
      wordStart = false;
      continue;
    }
    if (quote) {
      text += character;
      if (character === quote) quote = undefined;
      else if (quote === '"' && (character === "$" || character === "`")) reviewable = false;
      continue;
    }
    if (character === "'" || character === '"') { quote = character; wordStart = false; text += character; continue; }
    // Do not split heredoc bodies into executable commands.
    if (character === "<" && command[index + 1] === "<") return { text: command, reviewable: false, hasUnquotedHash };
    if (character === "#" && wordStart) {
      hasUnquotedHash = true;
      while (index + 1 < command.length && command[index + 1] !== "\n") index++;
      continue;
    }
    // shell-quote treats even an in-word # as a comment. Preserve literal # in
    // the analysis copy so it cannot hide a later executable command.
    if (character === "#") { text += "\\#"; wordStart = false; hasUnquotedHash = true; continue; }
    if (/[`$(){}<>]/.test(character) || character === "&" && command[index + 1] !== "&" && command[index - 1] !== "&") reviewable = false;
    text += character === "\n" ? " ; " : character;
    // Escaped whitespace belongs to its word; a removed line continuation
    // preserves the prior word boundary. Looking at the previous raw character
    // would incorrectly turn a literal # into a comment and hide later commands.
    wordStart = /[ \t\n;|&()<>]/.test(character);
  }
  return { text, reviewable: reviewable && quote === undefined, hasUnquotedHash };
}

function isLiteralGitStatus(args: string[]): boolean {
  const command = args[0] === "--no-optional-locks" ? args.slice(1) : args;
  return command[0] === "status" && command.slice(1).every(argument => gitStatusOptions.has(argument));
}

function risk(result: ShellAnalysis, reason: string, reviewable = false): void {
  result.highRisk = true; result.trustable = false;
  result.modelReviewEligible = result.modelReviewEligible === true && reviewable;
  if (!result.reasons.includes(reason)) result.reasons.push(reason);
}
async function hashFile(path: string, result: ShellAnalysis): Promise<void> {
  try {
    const actual = await realpath(path), info = await stat(actual);
    if (!info.isFile()) return;
    if (info.size > 2 * 1024 * 1024) { risk(result, "The execution input file is too large to bind its content to an approval."); return; }
    result.scriptHashes.push(`${actual}:${info.dev}:${info.ino}:${createHash("sha256").update(await readFile(actual)).digest("hex")}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") risk(result, "Could not verify the execution input file.");
  }
}
