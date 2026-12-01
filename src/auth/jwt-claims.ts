/** Decode JWT claims without authenticating or validating them. */
export function parseJwtClaims(token: string | undefined): Record<string, unknown> | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function extractAccountId(claims: Record<string, unknown> | undefined): string | undefined {
  if (!claims) return undefined;
  if (typeof claims.chatgpt_account_id === "string") return claims.chatgpt_account_id;
  const namespaced = claims["https://api.openai.com/auth"];
  if (namespaced && typeof namespaced === "object") {
    const accountId = (namespaced as Record<string, unknown>).chatgpt_account_id;
    if (typeof accountId === "string") return accountId;
  }
  const organizations = claims.organizations;
  if (Array.isArray(organizations)) {
    const first = organizations[0];
    if (first && typeof first === "object" && typeof (first as Record<string, unknown>).id === "string") {
      return (first as Record<string, unknown>).id as string;
    }
  }
  return undefined;
}
