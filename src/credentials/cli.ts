import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { CredentialStore } from "./store.js";

export async function credentialsCli(args: string[]): Promise<void> {
  const store = new CredentialStore();
  const command = args[0] ?? "list";
  if (command === "list") { process.stdout.write(`${JSON.stringify(await store.list(), null, 2)}\n`); return; }
  if (command === "remove") { if (!args[1]) throw new Error("Usage: sancho credentials remove <id>"); await store.remove(args[1]); process.stdout.write("Credential removed.\n"); return; }
  if (command === "proxy") { if (!args[1]) throw new Error("Usage: sancho credentials proxy /absolute/path/to/mitmdump"); await store.setProxyPath(args[1]); process.stdout.write("mitmdump path saved. The proxy starts on the next approved command that uses a credential.\n"); return; }
  if (command !== "add") throw new Error("Usage: sancho credentials list|add|remove <id>|proxy <path>");
  if (!process.stdin.isTTY) throw new Error("Use an interactive terminal or the desktop Credentials dialog to save credentials. Secrets are not accepted as command-line arguments.");
  let hidden = false;
  const output = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stdout.write(chunk); done(); } });
  const input = createInterface({ input: process.stdin, output, terminal: true });
  try {
    process.stdout.write("Save registers the credential without granting permission to use it. The default scope is read-only, and each use still requires approval.\n");
    const id = (await input.question("ID (for example, github-work): ")).trim();
    const label = (await input.question("Name: ")).trim();
    const workspace = (await input.question(`Workspace [${process.cwd()}]: `)).trim() || process.cwd();
    const env = (await input.question("Environment variable [GH_TOKEN]: ")).trim() || "GH_TOKEN";
    const header = (await input.question("Authentication header [Authorization]: ")).trim() || "Authorization";
    const prefix = (await input.question("Prefix: bearer / none [bearer]: ")).trim() === "none" ? "" : "Bearer ";
    const target = (await input.question("Allowed HTTPS URL prefix (for example, https://api.github.com/repos/owner/repo/): ")).trim();
    const methods = ((await input.question("Allowed methods, comma-separated [GET]: ")).trim() || "GET").toUpperCase().split(",").map((value) => value.trim());
    process.stdout.write("Token (input hidden): "); hidden = true;
    const secret = await input.question(""); hidden = false; process.stdout.write("\n");
    await store.save({ id, label, workspace, env, header, prefix, target, methods, secret });
    process.stdout.write("Saved with encryption. The vault key is stored in macOS Keychain. The token is not displayed or copied.\n");
  } finally { hidden = false; input.close(); }
}
