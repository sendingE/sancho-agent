import { readFile, realpath } from "node:fs/promises";
import { PermissionRulesStore } from "./permission-rules.js";

export async function permissionsCli(argv: string[]): Promise<void> {
  const cwdIndex = argv.indexOf("--cwd");
  if (cwdIndex >= 0 && !argv[cwdIndex + 1]) throw new Error("--cwd requires a path.");
  const cwd = await realpath(cwdIndex >= 0 ? argv[cwdIndex + 1]! : process.cwd());
  const args = argv.filter((_value, index) => index !== cwdIndex && index !== cwdIndex + 1 || cwdIndex < 0);
  const store = new PermissionRulesStore();
  if (!args.length || args[0] === "show") { process.stdout.write(JSON.stringify({ workspace: cwd, path: store.path(cwd), ...await store.read(cwd) }, null, 2) + "\n"); return; }
  if (args[0] === "set" && args[1] && args.length === 2) {
    const contents = await readFile(args[1], "utf8");
    if (contents.length > 256 * 1024) throw new Error("The permissions file is too large.");
    await store.write(cwd, JSON.parse(contents));
    process.stdout.write("Permission rules saved. New sessions load them automatically. In an open CLI session, use /permissions reload. On desktop, restart the app or save in Permissions to stop existing tasks and apply the rules.\n"); return;
  }
  throw new Error("Usage: sancho permissions show|set <rules.json> [--cwd <project>]");
}
