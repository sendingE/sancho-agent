import { formatProviderErrorSummary } from "../runtime/provider-error-summary.js";

/** A03: deterministic rules for saved/diagnostic copies, never execution inputs.
 * No vault access, environment enumeration, vendor-token or entropy detection.
 */
export const REDACTED = "[REDACTED]";
export const DIAGNOSTIC_REDACTION_FAILURE = "[Sancho could not safely format this diagnostic]";

// Exact names only; case, snake_case, kebab-case and camelCase share a spelling.
// In particular, input_tokens, tokenCount, secretName, PATH, etc. do not match.
const sensitiveNames = new Set([
  "authorization", "proxyauthorization", "cookie", "setcookie", "password",
  "apikey", "xapikey", "token", "accesstoken", "refreshtoken", "clientsecret",
]);
export function isSensitiveLogField(key: string): boolean {
  return sensitiveNames.has(key.replace(/[-_]/g, "").toLowerCase());
}
function isTokenCount(key: string, value: unknown): boolean {
  return key.toLowerCase() === "token" && typeof value === "number";
}
const numberLiteral = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
// These cannot belong to a Base64 credential; in free prose they may terminate
// a token count or a Basic value. Do not apply this to quoted fields or URLs.
const proseSuffix = /[.!?:)]+$/;

/** Only call on content fields; callers keep IDs, types, usage and hashes out. */
export function redactLogValue<T>(value: T): T {
  const summary = formatProviderErrorSummary(value);
  if (summary !== undefined) return summary as T;
  if (typeof value === "string") return redactLogText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactLogValue(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      isSensitiveLogField(key) && !isTokenCount(key, item) ? REDACTED : redactLogValue(item),
    ])) as T;
  }
  return value;
}

const keyPattern = "(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie|x[-_]?api[-_]?key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|token)";
const quotedValue = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`;
/** Partial output snapshots must not end inside a value this same redactor would
 * remove once complete. Field-local quotes cannot be balanced by prose such as can't.
 */
export function unfinishedSensitiveValue(text: string): boolean {
  const opening = new RegExp(String.raw`(^|[\s({\[,;])(["']?${keyPattern}["']?[ \t]*[:=][ \t]*)(["'])`, "gim");
  for (const match of text.matchAll(opening)) {
    const quote = match[3]!; let escaped = false, closed = false;
    for (let index = match.index! + match[0].length; index < text.length; index++) {
      const character = text[index];
      if (escaped) { escaped = false; continue; }
      if (character === "\\") { escaped = true; continue; }
      if (character === quote) { closed = true; break; }
    }
    if (!closed) return true;
  }
  return false;
}
const assignment = new RegExp(String.raw`(^|[\s({\[,;])(["']?${keyPattern}["']?[ \t]*[:=][ \t]*)(${quotedValue}|\[REDACTED\]|(?:Basic|Bearer)[ \t]+(?:\[REDACTED\]|[^\s,;"'\x60<>}\]]+)|[^\s,;"'\x60<>}\]]+)`, "gim");

export function redactLogText(text: string): string {
  // Validate JSON, then edit its string/value spans. Re-serializing a parsed
  // object would collapse duplicate keys and round unrelated large numbers.
  const trimmed = text.trim();
  if (/^[\[{\"]/.test(trimmed)) {
    let valid = false;
    try { JSON.parse(text); valid = true; } catch { /* free text */ }
    if (valid) return redactJsonSpans(text);
  }
  // An embedded JSON string can itself contain escaped JSON (e.g. an error
  // containing {"payload":"{\"password\":\"…\"}"}). Keep unchanged spans intact.
  let result = text.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => {
    let decoded: string;
    try { decoded = JSON.parse(quoted) as string; } catch { return quoted; }
    const filtered = redactLogText(decoded);
    return filtered === decoded ? quoted : JSON.stringify(filtered);
  });
  result = result.replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/gi, redactUrl);
  // Only the recognizable cookie key/value prefix is an unquoted header value.
  // Preserve trailing diagnostic prose instead of hiding the remainder of a line.
  result = result.replace(/(^|[\s({\[,;])((?:set[-_]?cookie|cookie)[ \t]*:[ \t]*)([^\r\n]*)/gi,
    (_match, boundary: string, label: string, tail: string) => boundary + label + redactCookiePairs(tail));
  result = result.replace(assignment, (match, boundary: string, label: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
    const key = label.replace(/["'\s:=]/g, "").toLowerCase();
    if (key === "token" && !quote && numberLiteral.test(value.replace(proseSuffix, ""))) return match;
    if (/^(?:set[-_]?cookie|cookie)$/.test(key) && label.includes(":") && !quote) return match;
    return `${boundary}${label}${quote}${REDACTED}${quote}`;
  });
  return result.replace(/\b(Basic|Bearer)([ \t]+)(\[REDACTED\]|[^\s,;"'`<>}\]]+)/gi,
    (match, scheme: string, space: string, value: string) => {
      if (scheme.toLowerCase() !== "basic" || value === REDACTED) return `${scheme}${space}${REDACTED}`;
      const credential = value.replace(proseSuffix, "");
      return isBasicCredential(credential) ? `${scheme}${space}${REDACTED}${value.slice(credential.length)}` : match;
    });
}

/** Bare Basic must be base64 encoding of the standard user:password form.
 * Labeled Authorization fields are still hidden even for malformed values. */
function isBasicCredential(value: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.includes(0x3a) && bytes.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "");
}

function redactCookiePairs(tail: string): string {
  // Explicitly quoted header values are handled as a whole by assignment.
  if (/^["']/.test(tail)) return tail;
  let index = 0, output = "";
  while (index < tail.length) {
    const pair = /^([!#$%&'*+\-.^_`|~\w]+[ \t]*=[ \t]*)("(?:[^"\\]|\\.)*"|[^\s;,"']*)/.exec(tail.slice(index));
    if (!pair) break;
    const value = pair[2]!;
    output += pair[1] + (value.startsWith('"') ? `"${REDACTED}"` : REDACTED);
    index += pair[0].length;
    // Expires is a recognizable value containing spaces and a comma; consume
    // that value without mistaking the comma for trailing diagnostic prose.
    while (true) {
      const flag = /^;[ \t]*(?:HttpOnly|Secure|Partitioned)(?=;|[ \t,]|$)/i.exec(tail.slice(index));
      const expires = /^(;[ \t]*Expires=)[A-Za-z]{3},[ \t]+\d{1,2}[ -][A-Za-z]{3}[ -]\d{4}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+GMT/i.exec(tail.slice(index));
      const attribute = flag ?? expires;
      if (!attribute) break;
      output += expires ? expires[1] + REDACTED : attribute[0]; index += attribute[0].length;
    }
    const separator = /^;[ \t]*(?=[!#$%&'*+\-.^_`|~\w]+[ \t]*=)/.exec(tail.slice(index));
    if (!separator) break;
    output += separator[0]; index += separator[0].length;
  }
  return output + tail.slice(index);
}

function redactJsonSpans(text: string): string {
  const strings = /"(?:[^"\\]|\\.)*"/g;
  let output = "", copied = 0;
  for (let match = strings.exec(text); match; match = strings.exec(text)) {
    const decoded = JSON.parse(match[0]) as string;
    let next = strings.lastIndex;
    while (/\s/.test(text[next] ?? "") && next < text.length) next++;
    if (text[next] === ":") {
      if (!isSensitiveLogField(decoded)) continue;
      next++;
      while (/\s/.test(text[next] ?? "") && next < text.length) next++;
      const end = jsonValueEnd(text, next);
      if (decoded.toLowerCase() === "token" && numberLiteral.test(text.slice(next, end))) continue;
      output += text.slice(copied, next) + JSON.stringify(REDACTED);
      copied = end;
      strings.lastIndex = end;
    } else {
      const filtered = redactLogText(decoded);
      if (filtered === decoded) continue;
      output += text.slice(copied, match.index) + JSON.stringify(filtered);
      copied = strings.lastIndex;
    }
  }
  return output + text.slice(copied);
}

/** Input is already validated JSON; skip a value without decoding its numbers. */
function jsonValueEnd(text: string, start: number): number {
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') { quoted = false; if (depth === 0) return index + 1; }
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") { if (depth === 0) return index; if (--depth === 0) return index + 1; }
    else if (depth === 0 && (char === "," || /\s/.test(char ?? ""))) return index;
  }
  return text.length;
}

function redactUrl(raw: string): string {
  // Leave punctuation/formatting alone except for the sensitive portions.
  // URL parsing validates the authority; original safe query encoding is kept.
  let url: URL;
  try { url = new URL(raw); } catch { return raw; }
  let result = raw;
  if (url.username || url.password) result = result.replace(/^(\w[\w+.-]*:\/\/)[^/?#]*@/, "$1");
  const queryStart = result.indexOf("?");
  if (queryStart < 0) return result;
  const fragmentStart = result.indexOf("#", queryStart);
  const end = fragmentStart < 0 ? result.length : fragmentStart;
  const query = result.slice(queryStart + 1, end).split("&").map((part) => {
    const equals = part.indexOf("=");
    const key = equals < 0 ? part : part.slice(0, equals);
    let decoded: string;
    try { decoded = decodeURIComponent(key.replace(/\+/g, " ")); } catch { return part; }
    return isSensitiveLogField(decoded) ? `${key}=${REDACTED}` : part;
  }).join("&");
  return result.slice(0, queryStart + 1) + query + result.slice(end);
}

/** Diagnostic failures must not fall back to the original text or error cause. */
export function safeDiagnostic(error: unknown): string {
  try { return formatProviderErrorSummary(error) ?? redactLogText(error instanceof Error ? error.message : String(error ?? "Unknown error")); }
  catch { return DIAGNOSTIC_REDACTION_FAILURE; }
}

export function safeDiagnosticData(value: unknown): unknown {
  try { return redactLogValue(value); }
  catch { return DIAGNOSTIC_REDACTION_FAILURE; }
}
