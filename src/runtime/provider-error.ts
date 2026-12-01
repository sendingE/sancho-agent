/** Lossless transport facts stay here; audit/UI retry events use categories, not raw bodies. */
export interface ProviderErrorFacts {
  status?: number;
  code?: string;
  type?: string;
  requestId?: string;
  retryAfterMs?: number;
  incompleteReason?: string;
  network?: boolean;
  cause?: unknown;
}

export class ProviderError extends Error {
  constructor(message: string, readonly facts: ProviderErrorFacts = {}) {
    super(message, facts.cause === undefined ? undefined : { cause: facts.cause });
    this.name = "ProviderError";
  }
}

/** Non-object throws need an occurrence-scoped carrier for public provenance.
 * Classification always receives the original value, including primitive quirks. */
export class ProviderOperationError extends Error {
  constructor(readonly original: unknown) {
    super("The model request failed for an unknown reason. Check the connection and service status before trying again.");
    this.name = "ProviderOperationError";
  }
}

export class LocalCallbackError extends Error {
  constructor(cause: unknown) { super("Local response callback failed.", { cause }); this.name = "LocalCallbackError"; }
}

export type ProviderErrorCategory = "cancelled" | "local" | "authentication" | "quota" | "invalid"
  | "overflow" | "incomplete" | "transient" | "rate_limit" | "unknown";
export interface ClassifiedProviderError { category: ProviderErrorCategory; retryAfterMs?: number; shortTerm?: boolean }

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const text = value.trim();
  const httpDate = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;
  if (!/^\d+(?:\.\d+)?$/.test(text) && !httpDate.test(text)) return undefined;
  const milliseconds = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text.endsWith(" GMT") ? text : `${text} GMT`) - now;
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : undefined;
}

export function classifyProviderError(error: unknown): ClassifiedProviderError {
  if (error instanceof ProviderOperationError) return classifyProviderError(error.original);
  const root = error instanceof Error ? error : new Error(String(error));
  if (root.name === "AbortError") return { category: "cancelled" };
  if (["ContextBudgetError", "AgentLimitError", "JournalWriteError", "CompactionStateError", "LocalCallbackError"].includes(root.name)) return { category: "local" };
  const facts = error instanceof ProviderError ? error.facts : {};
  const message = root.message;
  // Compatibility for third-party providers returning plain errors. The first explicit
  // status wins; a later diagnostic number must not override an authentication error.
  const legacyStatus = message.match(/(?:^|HTTP\s+|status[\s:=]+|\()(4\d\d|5\d\d)\b/i)?.[1];
  const status = facts.status ?? (legacyStatus ? Number(legacyStatus) : undefined);
  const code = `${facts.code ?? ""} ${facts.type ?? ""}`.toLowerCase();
  if (/configuration_changed/.test(code)) return { category: "local" };
  const quota = /usage_limit_reached|insufficient_quota|quota_exceeded|billing|credit.balance|credits?.exhausted|quota.exhausted|usage limit reached/i;
  if (status === 401 || status === 403 || /invalid_api_key|authentication_error|permission_denied/.test(code)) return { category: "authentication" };
  if (facts.incompleteReason) return { category: "incomplete" };
  if (quota.test(code) || (!code.trim() && quota.test(message))) return { category: "quota" };
  if (/context_length_exceeded|context_window_exceeded|prompt_too_long/.test(code)) return { category: "overflow" };
  if (/invalid_request|invalid_argument|model_not_found/.test(code)) return { category: "invalid" };
  if (status === 429 || /rate_limit/.test(code)) {
    return { category: "rate_limit", shortTerm: /rate_limit_exceeded/.test(code) || /rate_limit_exceeded|rate limit exceeded|too many requests/i.test(message), ...(facts.retryAfterMs === undefined ? {} : { retryAfterMs: facts.retryAfterMs }) };
  }
  if (status !== undefined && [408, 409, 425, 500, 502, 503, 504].includes(status)) {
    return { category: "transient", ...(facts.retryAfterMs === undefined ? {} : { retryAfterMs: facts.retryAfterMs }) };
  }
  if (/server_error|api_error|overloaded_error/.test(code)) return { category: "transient" };
  if (facts.status !== undefined && facts.status >= 400 && facts.status < 500) {
    if (!code.trim() && facts.status === 400 && /maximum context length|context (?:length|window).{0,12}exceeded|prompt (?:is )?too long/i.test(message)) return { category: "overflow" };
    return { category: "invalid" };
  }
  if (code.trim() || (status !== undefined && status >= 500)) return { category: "unknown" };
  if (/rate_limit_exceeded|rate limit exceeded|too many requests/i.test(message)) return { category: "rate_limit", shortTerm: true };
  // Text-only overflow compatibility excludes rate limiting even without an HTTP status.
  if (!/rate.?limit|too many requests|please (?:wait|retry)|per minute/i.test(message)
    && /context.{0,20}(length|window|limit|overflow)|maximum context|too many tokens|prompt.{0,8}too.{0,8}long/i.test(message)) {
    return { category: "overflow" };
  }
  if (status !== undefined && status >= 400 && status < 500 && ![408, 409, 425].includes(status)) return { category: "invalid" };
  if (facts.network) return { category: "transient" };
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let i = 0; i < 5 && current && typeof current === "object" && !seen.has(current); i++) {
    seen.add(current);
    const item = current as { code?: unknown; message?: unknown; cause?: unknown; name?: unknown };
    if (item.name === "AbortError") return { category: "cancelled" };
    if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(String(item.code))
      || /fetch failed|network|socket|ECONNRESET|ECONNREFUSED|ETIMEDOUT|stream ended before a terminal event/i.test(String(item.message))) return { category: "transient" };
    current = item.cause;
  }
  return { category: "unknown" };
}
