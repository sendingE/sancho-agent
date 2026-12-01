import { classifyProviderError, ProviderError, ProviderOperationError, LocalCallbackError, type ProviderErrorFacts } from "./provider-error.js";

// Provenance is process-local. Original errors, messages and retry facts remain intact.
const failures = new WeakMap<object, ProviderErrorFacts>();
const localFailures = new WeakSet<object>();

export function markProviderFailure(error: unknown, facts: ProviderErrorFacts = {}): unknown {
  const value = error && (typeof error === "object" || typeof error === "function") ? error : new ProviderOperationError(error);
  if (!localFailures.has(value) && !(value instanceof LocalCallbackError) && !failures.has(value)) failures.set(value, facts);
  return value;
}

/** Catch only the provider operation, never surrounding callbacks or persistence. */
export async function providerOperation<T>(operation: () => Promise<T> | T): Promise<T> {
  try { return await operation(); } catch (error) { throw markProviderFailure(error); }
}

/** Credential storage and account-selection failures are local diagnostics. Remote
 * token failures already have provider provenance and keep it. */
export async function localCredentialOperation<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) {
    if (error && typeof error === "object" && !(error instanceof ProviderError) && !failures.has(error)) localFailures.add(error);
    throw error;
  }
}

// Exact recognized values only. Pattern-valid provider fields are still untrusted.
const codes = new Set([
  "invalid_api_key", "authentication_error", "permission_denied", "invalid_grant",
  "insufficient_quota", "quota_exceeded", "usage_limit_reached", "billing_hard_limit_reached",
  "rate_limit_exceeded", "rate_limit_error", "context_length_exceeded", "context_window_exceeded", "prompt_too_long",
  "invalid_request", "invalid_request_error", "invalid_argument", "model_not_found",
  "server_error", "api_error", "overloaded_error", "configuration_changed", "invalid_model_catalog",
  "subscription_sharing_user_not_eligible", "subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable",
  "subscription_sharing_unsupported_capability", "subscription_sharing_route_not_supported", "subscription_sharing_invalid_user",
  "subscription_sharing_user_unavailable", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context",
]);
const messages = {
  authentication: "The model service could not authenticate this request. Reconnect the account or check the API key.",
  permission: "The model service did not allow this request. Check account, workspace, model access and region availability.",
  quota: "The model service reported a usage or billing limit. Check the account's usage and billing before trying again.",
  rate: "The model service is limiting requests. Wait before trying again; check usage limits if this continues.",
  context: "The request exceeds the model's context limit. Compact the conversation or shorten the input before trying again.",
  model: "The requested model is unavailable for this connection. Select an available model or check model access.",
  invalid: "The model service rejected the request parameters. Check the selected model and supported options before trying again.",
  service: "The model service is temporarily unavailable. Check its service status and try again later.",
  network: "Sancho could not complete the connection to the model service. Check the network or proxy before trying again.",
  tls: "Sancho could not establish a trusted TLS connection to the model service. Check the system clock, certificates and proxy settings.",
  cancelled: "The model request was cancelled. Saved results are retained; send a new request when ready.",
  incomplete: "The model service returned an incomplete response. Review the partial result and shorten the request or try again.",
  configuration: "The model connection or account changed during this operation. Start a new request using the selected connection.",
  catalog: "The model service returned an invalid model catalog. Refresh the model list or try again later.",
  capability: "The selected connection does not support this request capability. Check the model and enabled tools or choose another connection.",
  unknown: "The model request failed for an unknown reason. Check the connection and service status before trying again.",
} as const;

export interface ProviderErrorSummary {
  message: string;
  details: { status?: number; code?: string; requestId?: string };
}

/** Public projection only: never return provider prose, body, param, type or cause. */
export function providerErrorSummary(error: unknown): ProviderErrorSummary | undefined {
  if (!(error instanceof ProviderError) && (!error || (typeof error !== "object" && typeof error !== "function") || !failures.has(error))) return undefined;
  try {
    const facts = error instanceof ProviderError ? error.facts : failures.get(error as object)!;
    const original = error instanceof ProviderOperationError ? error.original : error;
    const legacyMessage = original instanceof Error ? original.message : typeof original === "string" ? original : "";
    const legacy = facts.status === undefined ? legacyMessage.match(/(?:^|HTTP\s+|status[\s:=]+|\()(4\d\d|5\d\d)\b/i)?.[1] : undefined;
    const candidateStatus = facts.status ?? (legacy ? Number(legacy) : undefined);
    const status = Number.isInteger(candidateStatus) && candidateStatus! >= 400 && candidateStatus! <= 599 ? candidateStatus : undefined;
    const code = typeof facts.code === "string" && codes.has(facts.code) ? facts.code : undefined;
    const type = typeof facts.type === "string" && codes.has(facts.type) ? facts.type : undefined;
    const recognized = code ?? type;
    const requestId = typeof facts.requestId === "string" && /^req_[a-zA-Z0-9]{1,128}$/.test(facts.requestId) ? facts.requestId : undefined;
    let message: string = messages.unknown;
    if (recognized === "configuration_changed") message = messages.configuration;
    else if (status === 401 || ["invalid_api_key", "authentication_error", "invalid_grant", "subscription_sharing_invalid_user", "chatpass_v2_invalid_authorization_context"].includes(recognized ?? "")) message = messages.authentication;
    else if (status === 403 || ["permission_denied", "subscription_sharing_user_not_eligible", "chatpass_v2_scope_not_authorized"].includes(recognized ?? "")) message = messages.permission;
    else if (["insufficient_quota", "quota_exceeded", "usage_limit_reached", "billing_hard_limit_reached", "subscription_sharing_usage_limit_exceeded"].includes(recognized ?? "")) message = messages.quota;
    else if (["context_length_exceeded", "context_window_exceeded", "prompt_too_long"].includes(recognized ?? "")) message = messages.context;
    else if (recognized === "model_not_found") message = messages.model;
    else if (["subscription_sharing_unsupported_capability", "subscription_sharing_route_not_supported"].includes(recognized ?? "")) message = messages.capability;
    else if (recognized === "invalid_model_catalog") message = messages.catalog;
    else if (status === 429 || ["rate_limit_exceeded", "rate_limit_error"].includes(recognized ?? "")) message = messages.rate;
    else if ([408, 409, 425].includes(status ?? 0) || (status !== undefined && status >= 500) || ["server_error", "api_error", "overloaded_error", "subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"].includes(recognized ?? "")) message = messages.service;
    else if (["invalid_request", "invalid_request_error", "invalid_argument"].includes(recognized ?? "")) message = messages.invalid;
    else if (["max_output_tokens", "content_filter"].includes(facts.incompleteReason ?? "")) message = messages.incomplete;
    else if (!facts.code && !facts.type && status === undefined) {
      // Legacy plain-error support may recognize a cause; no matched text is copied.
      const category = classifyProviderError(error).category;
      if (category === "cancelled") message = messages.cancelled;
      else if (category === "overflow") message = messages.context;
      else if (category === "quota") message = messages.quota;
      else if (category === "rate_limit") message = messages.rate;
      else if (category === "transient" || facts.network) message = messages.network;
    }
    // Recognize certificate failures by exact transport codes, never by displaying a cause.
    if (message === messages.network && hasTlsCause(error)) message = messages.tls;
    return { message, details: { ...(status === undefined ? {} : { status }), ...(code ? { code } : {}), ...(requestId ? { requestId } : {}) } };
  } catch { return { message: messages.unknown, details: {} }; }
}

export function formatProviderErrorSummary(error: unknown): string | undefined {
  const summary = providerErrorSummary(error);
  if (!summary) return undefined;
  const { status, code, requestId } = summary.details;
  const details = [status === undefined ? undefined : `HTTP ${status}`, code, requestId ? `request ${requestId}` : undefined].filter(Boolean);
  return summary.message + (details.length ? ` (${details.join("; ")})` : "");
}

function hasTlsCause(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let item = error, depth = 0; item && typeof item === "object" && depth < 5 && !seen.has(item); depth++) {
    seen.add(item);
    const value = item as { code?: unknown; cause?: unknown };
    if (["CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"].includes(String(value.code))) return true;
    item = value.cause;
  }
  return false;
}
