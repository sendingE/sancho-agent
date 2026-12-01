import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { safeDiagnostic } from "./log-redaction.js";

/** Wait for a line (or EOF) so a secret split across chunks is never emitted
 * piecewise. readline also preserves split UTF-8 characters. Not used for RPC. */
export function forwardDiagnosticLines(input: Readable, write: (line: string) => void): void {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  lines.on("line", (line) => write(safeDiagnostic(line)));
}
