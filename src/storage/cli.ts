import { readFile } from "node:fs/promises";
import { resolveSanchoHome } from "../auth/store.js";
import { StorageControl } from "./control.js";
import { StorageMaintenance, type CleanupOptions } from "./maintenance.js";
import { storagePolicy } from "./policy.js";

export async function storageCli(argv: string[], home = resolveSanchoHome(), output: (text: string) => void = text => { process.stdout.write(text); }): Promise<void> {
  const control = new StorageControl(new StorageMaintenance(home));
  const command = argv[0] ?? "preview", options: CleanupOptions = {}; let confirmed = false;
  if (command === "policy") { output(JSON.stringify(await storagePolicy(home), null, 2) + "\n"); return; }
  if (command === "configure" && argv.length === 2) { output(JSON.stringify(await control.configure(JSON.parse(await readFile(argv[1]!, "utf8"))), null, 2) + "\n"); return; }
  if (!["preview", "clean"].includes(command)) throw new Error("sancho storage preview|clean [--include-referenced] [--workspace <project>] [--yes]; policy|configure <json>");
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] === "--yes") confirmed = true;
    else if (argv[index] === "--include-referenced") options.includeReferenced = true;
    else if (argv[index] === "--workspace" && argv[index + 1]) options.workspace = argv[++index]!;
    else throw new Error(`Unknown storage argument: ${argv[index]}`);
  }
  const preview = await control.preview(options);
  output(JSON.stringify(preview, null, 2) + "\n");
  if (command === "clean") {
    if (!confirmed) { output("Preview only. Use --yes to confirm. With --include-referenced, old full outputs can no longer be read, while chat history is kept. Stop npm and pnpm tasks before cleaning up project cache.\n"); return; }
    output(JSON.stringify(await control.clean(preview.token, true), null, 2) + "\n");
  }
}
