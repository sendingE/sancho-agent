import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface SeatbeltFilePolicy {
  readonlyPaths: string[];
  readwritePaths: string[];
  deniedPaths: string[];
}

interface SeatbeltRules {
  deniedReads?: string[];
  deniedWrites?: string[];
  readonlyDirectoryEntries?: string[];
  privateIpcDirectory?: string;
  proxyPort?: number | undefined;
  network?: "deny" | "outbound" | "server" | undefined;
}

const generator = fileURLToPath(new URL("../../dist/sandbox/bin/sancho-mxc-profile", import.meta.url))
  .replace(/\.asar([\\/])/, ".asar.unpacked$1");

function quotePath(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Unsupported control character in sandbox path.");
  return JSON.stringify(value);
}

export async function generateSeatbeltProfile(files: SeatbeltFilePolicy, rules: SeatbeltRules, signal?: AbortSignal): Promise<string> {
  for (const paths of Object.values(files)) paths.forEach(quotePath);
  const input = JSON.stringify({
    version: "1.0.0",
    containment: "seatbelt",
    process: { commandLine: "/usr/bin/true" },
    filesystem: files,
    seatbelt: {
      keychainAccess: false,
      guiAccess: false,
      nestedPty: false,
      extraMachLookups: [
        "com.apple.system.opendirectoryd.libinfo",
        ...(rules.proxyPort === undefined ? [] : ["com.apple.TrustEvaluationAgent"]),
      ],
    },
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    ui: { disable: true, clipboard: "none", injection: false },
  });
  const base = await new Promise<string>((resolve, reject) => {
    const child = execFile(generator, [], {
      env: { PATH: "/usr/bin:/bin" },
      signal,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) reject(signal?.aborted ? signal.reason : new Error("Could not generate the MXC Seatbelt rules. Execution was refused. Check your Sancho installation."));
      else resolve(stdout);
    });
    child.stdin?.on("error", () => {
      child.kill();
    });
    child.stdin?.end(input);
  });
  return appendSeatbeltRules(base, files, rules);
}

export function appendSeatbeltRules(base: string, files: SeatbeltFilePolicy, {
  deniedReads = [], deniedWrites = [], readonlyDirectoryEntries = [], privateIpcDirectory, proxyPort, network = "deny",
}: SeatbeltRules): string {
  if (!base.startsWith("(version 1)\n(deny default)\n")) throw new Error("Invalid MXC Seatbelt profile.");
  if (!["deny", "outbound", "server"].includes(network)) throw new Error("Invalid network permission.");
  if (network === "outbound" && proxyPort === undefined) throw new Error("Network execution requires a controlled proxy. Direct outbound access is denied.");

  // Selected compatibility operations adapted from Codex 38e42cdb (Apache-2.0).
  const lines = [base.trimEnd(),
    "; Limit inspection to this workload and support Python SemLock and libomp.",
    "(allow process-info* (target same-sandbox))",
    "(allow ipc-posix-sem)",
    '(allow ipc-posix-shm-read-data ipc-posix-shm-write-create ipc-posix-shm-write-unlink (ipc-posix-name-regex #"^/__KMP_REGISTERED_LIB_[0-9]+$"))',
    "; Restrict terminal I/O to PTYs created by this workload.",
    '(deny file-read* file-write* file-ioctl (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-read-data (literal "/dev"))',
    "(allow pseudo-tty)",
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
    '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
  ];
  const denyPaths = (operations: string, paths: string[]) => {
    if (paths.length) lines.push(`(deny ${operations} ${paths.map((path) => `(subpath ${quotePath(path)})`).join(" ")})`);
  };
  const unreadable = [...files.deniedPaths, ...deniedReads];
  for (const directory of readonlyDirectoryEntries) {
    if (!unreadable.some((path) => directory === path || directory.startsWith(`${path}/`))) {
      lines.push(`(allow file-read-data (literal ${quotePath(directory)}))`);
    }
  }
  // MXC V1 grants pathname Unix sockets with every writable root. File writes
  // remain available when we remove socket permission on these same filters.
  // Only the host-created, per-command scratch may carry developer IPC.
  denyPaths("network-bind network-outbound", files.readwritePaths);
  if (privateIpcDirectory !== undefined) {
    if (!files.readwritePaths.includes(privateIpcDirectory)) throw new Error("Sandbox IPC directory must be private writable scratch.");
    lines.push(`(allow network-bind network-outbound (subpath ${quotePath(privateIpcDirectory)}))`);
  }
  denyPaths("file-read-metadata", files.deniedPaths);
  denyPaths("file-read* file-write*", deniedReads);
  denyPaths("file-write*", deniedWrites);
  if (proxyPort !== undefined) {
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error("Invalid proxy port.");
    // Seatbelt can limit the host-local port and protocol, but not the listener's
    // identity or the specific host address. The proxy independently authenticates.
    lines.push(`(allow network-outbound (remote tcp "localhost:${proxyPort}"))`);
  }
  if (network === "server") {
    // The workload must bind loopback itself to avoid exposing a server to the LAN.
    lines.push('(allow network-bind network-inbound (local tcp))');
  }
  return lines.join("\n") + "\n";
}
