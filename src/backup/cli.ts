import { resolve } from "node:path";
import { WorkspaceBackupStore, type BackupMode } from "./store.js";
import { BackupMaintenance } from "./maintenance.js";
import { BackupControl } from "./control.js";
import { WorkspaceRestore } from "./restore.js";
import { digest } from "../storage/files.js";
import { realpath } from "node:fs/promises";

export async function backupCommand(store: WorkspaceBackupStore, cwd: string, action = "status", control = new BackupControl(new BackupMaintenance(store)), exempt: ReadonlySet<string> = new Set()): Promise<string> {
  const [command = "status", id, ...extra] = action.trim().split(/\s+/).filter(Boolean);
  if (extra.length || (id && !["show", "clear", "confirm"].includes(command))) throw new Error("backup status|on|off|auto|list|show <id>|prune|clear [project-key]|confirm <token>");
  if (command === "confirm" && id) return JSON.stringify(await control.clean(id, true, exempt), null, 2);
  if (["prune", "clear", "usage"].includes(command)) {
    const preview = await control.preview(command === "clear" ? "clear" : "prune", command === "clear" ? id ?? digest(await realpath(cwd)) : undefined, exempt);
    return JSON.stringify(preview, null, 2) + (command === "usage" ? "" : `\nCleanup is permanent. It keeps the workspace, your Git repository, and chat history intact. Confirm with /backup confirm ${preview.token}.`);
  }
  if (["on", "off", "auto"].includes(command)) {
    const state = await store.configure(cwd, command as BackupMode);
    return JSON.stringify(state, null, 2) + "\nSettings saved for future backup attempts. A turn that already attempted a backup will not try again. Disabling backups keeps existing backups.";
  }
  if (command === "status") return JSON.stringify(await store.status(cwd), null, 2);
  if (command === "list") return JSON.stringify(await store.list(cwd), null, 2);
  if (command === "show" && id) return JSON.stringify(await store.inspect(cwd, id), null, 2);
  throw new Error("backup status|on|off|auto|list|show <id>");
}

export async function backupCli(argv: string[], store = new WorkspaceBackupStore(), output = (text: string) => { process.stdout.write(text); }): Promise<void> {
  const args = [...argv]; let cwd = process.cwd();
  const separator = args.indexOf("--");
  const literal = separator < 0 ? [] : args.splice(separator).slice(1);
  const index = args.indexOf("--cwd");
  if (index >= 0) {
    const path = args[index + 1]; if (!path) throw new Error("--cwd requires a directory.");
    cwd = resolve(path); args.splice(index, 2);
  }
  args.push(...literal);
  if (["restore-preview", "restore-apply", "restore-undo-preview", "restore-status", "restore-list", "restore-inspect"].includes(args[0] ?? "")) {
    const [command, id, ...paths] = args;
    const restore = new WorkspaceRestore(store);
    if (command === "restore-list" && !id) { output(JSON.stringify(await restore.list(cwd), null, 2) + "\n"); return; }
    if (!id || (command === "restore-status" ? paths.length > 0
      : command === "restore-inspect" ? paths.length !== 1 : command === "restore-list" || paths.length === 0)) {
      throw new Error("Usage: sancho backup restore-preview <snapshot> <files...> | restore-inspect <token> <file> | restore-apply <token> <same-files...> | restore-undo-preview <receipt> <files...> | restore-list | restore-status <receipt>");
    }
    const result = command === "restore-status" ? await restore.status(cwd, id)
      : command === "restore-inspect" ? await restore.inspect(cwd, id, paths[0]!)
      : command === "restore-apply" ? await restore.apply(cwd, id, paths)
      : await restore.preview(cwd, { kind: command === "restore-preview" ? "snapshot" : "receipt", id }, paths);
    output(JSON.stringify(result, null, 2) + "\n");
    if (command === "restore-apply" && "phase" in result && ["rolled_back", "rollback_incomplete"].includes(result.phase)) {
      throw new Error(`Workspace restore did not complete (${result.phase}). Review the recovery receipt above.`);
    }
    return;
  }
  const control = new BackupControl(new BackupMaintenance(store));
  if (["prune", "clear"].includes(args[0] ?? "")) {
    const yes = args.includes("--yes"), parts = args.filter(item => item !== "--yes");
    if (parts.length > (parts[0] === "clear" ? 2 : 1)) throw new Error("backup prune|clear [project-key] [--yes] [--cwd <directory>]");
    const preview = await control.preview(parts[0] as "prune" | "clear", parts[0] === "clear" ? parts[1] ?? digest(await realpath(cwd)) : undefined);
    output(JSON.stringify(preview, null, 2) + "\n");
    if (yes) output(JSON.stringify(await control.clean(preview.token, true), null, 2) + "\n");
    else output("No backups have been removed. Check the project and scope, then use --yes to confirm. Cleanup is permanent and keeps the workspace, your Git repository, and chat history intact.\n");
    return;
  }
  output(await backupCommand(store, cwd, args.join(" ") || "status", control) + "\n");
}
