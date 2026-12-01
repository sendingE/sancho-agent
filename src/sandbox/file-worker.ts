// Runs only as an MXC workload. No model/provider/credential modules are loaded.
import { constants } from "node:fs";
import { open, readdir, mkdir, realpath } from "node:fs/promises";
import { resolve, dirname, relative, sep } from "node:path";
import { createHash } from "node:crypto";

async function main() {
  let input = "";
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 3 * 1024 * 1024) throw new Error("File request too large."); }
  const request = JSON.parse(input) as { tool: string; args: Record<string, unknown>; previousHash?: string | null };
  const root = await realpath(process.cwd());
  const path = resolve(root, String(request.args.path ?? "."));
  const contains = (target: string) => target === root || target.startsWith(root + sep);
  if (!contains(path)) throw new Error("Path is outside the current workspace.");
  const protectedPath = (target: string) => relative(root, target).split(sep).some((part) => [".sancho", ".env", ".env.local", ".env.production", ".npmrc"].includes(part));
  if (protectedPath(path)) throw new Error("Protected workspace path.");
  if (request.tool === "list_files") {
    const files: string[] = [], limit = Number(request.args.max_results ?? 300);
    const walk = async (directory: string): Promise<void> => {
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (files.length >= limit) return;
        const child = resolve(directory, entry.name);
        if (entry.isSymbolicLink() || protectedPath(child) || [".git", "node_modules", "dist", ".next", "coverage"].includes(entry.name)) continue;
        if (entry.isDirectory()) await walk(child);
        else if (entry.isFile()) files.push(relative(root, child));
      }
    };
    if (!contains(await realpath(path))) throw new Error("Path escapes workspace.");
    await walk(path); return { ok: true, output: files.join("\n") || "No files found." };
  }
  if (request.tool === "write_file") {
    if (relative(root, path).split(sep).includes(".git")) throw new Error("Protected metadata.");
    await mkdir(dirname(path), { recursive: true });
  }
  if (!contains(await realpath(dirname(path)))) throw new Error("Parent escapes workspace.");
  const file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | (request.tool === "write_file" ? constants.O_RDWR | (request.previousHash === null ? constants.O_CREAT | constants.O_EXCL : 0) : constants.O_RDONLY), 0o600);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 1024 * 1024) throw new Error("Only bounded regular, non-hardlinked files are supported.");
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const part = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!part.bytesRead) break;
      bytesRead += part.bytesRead;
    }
    if (bytesRead > 1024 * 1024) throw new Error("File too large.");
    const data = buffer.subarray(0, bytesRead);
    if (request.tool === "write_file") {
      // Recheck on the opened descriptor immediately before modifying it.
      const hash = createHash("sha256").update(data).digest("hex");
      if (request.previousHash !== null && request.previousHash !== hash) throw new Error("File changed after approval.");
      if (request.previousHash === null && metadata.size !== 0) throw new Error("File appeared after approval.");
      const content = String(request.args.content);
      if (Buffer.byteLength(content) > 1024 * 1024) throw new Error("Content too large.");
      await file.truncate(0); await file.writeFile(content, "utf8");
      return { ok: true, output: `Wrote ${Buffer.byteLength(content)} bytes to ${request.args.path}.` };
    }
    const start = Number(request.args.start_line ?? 1), limit = Number(request.args.max_lines ?? 500);
    return { ok: true, output: data.toString("utf8").split("\n").slice(start - 1, start - 1 + limit).map((line, index) => `${start + index}: ${line}`).join("\n") };
  } finally { await file.close(); }
}
main().then((result) => process.stdout.write(JSON.stringify(result))).catch((error: unknown) => { process.stdout.write(JSON.stringify({ ok: false, output: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; });
