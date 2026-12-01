import { markProviderFailure } from "../runtime/provider-error-summary.js";
import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MacKeychainKey, type VaultKeyProvider } from "../credentials/store.js";
import { subscriptionNetwork } from "../network/subscription-fetch.js";
import { atomicWrite, missing, readRegular, withFileLock } from "../storage/files.js";
import { resolveSanchoHome } from "./store.js";

const ISSUER = "https://auth.openai.com";
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const RESOURCE = "https://api.openai.com/v1";
const AUTHORIZATION_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const DYNAMIC_CLIENT = "dynamic_agent_client";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const CALLBACK_PATH = "/auth/callback";
const LOOPBACK_HOST = "127.0.0.1";
const SIGN_IN_REQUIRED = "Sign in with ChatGPT to continue.";
const STORAGE_DOMAIN = Buffer.from("sancho/openai-sign-in/v1");
const UNUSABLE_REFRESH_CODES = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired",
  "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
]);

export interface OpenAiSignInOptions {
  homeDirectory?: string;
  /** An already-issued application registration for this installation, if provisioned. */
  clientId?: string;
  fetchImplementation?: typeof fetch;
  keyProvider?: VaultKeyProvider;
}

export interface OpenAiSignInPrompt {
  verificationUrl: string;
  userCode?: string;
}

export interface OpenAiSignInLoginOptions {
  onPrompt: (prompt: OpenAiSignInPrompt) => void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Start a new account/workspace registration instead of reconnecting the active one. */
  newAccount?: boolean;
  /** Reauthorize this saved registration and activate it only after validation. */
  accountId?: string;
}

export interface OpenAiSignInAccount {
  accountId: string;
  email?: string;
  signedIn: boolean;
  planAccess: boolean;
  active: boolean;
  planUsageWelcomePending?: true;
}

export interface OpenAiSignInCredentials {
  accountId: string;
  accessToken: string;
  expiresAt: number;
  /** Selection/session revision. A refresh preserves it, but sign-out and sign-in do not. */
  generation: number;
  email?: string;
}

export interface OpenAiSignInCredentialsOptions {
  forceRefresh?: boolean;
  expectedAccountId?: string;
  expectedGeneration?: number;
  /** A concurrent request already rotated this rejected token if it no longer matches. */
  rejectedAccessToken?: string;
  signal?: AbortSignal;
}

interface Identity {
  subject: string;
  email?: string;
}

interface Grant {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface TokenResponse {
  scopes: string[];
  grant?: Grant;
  idToken?: string;
}

interface AccountRecord extends Identity {
  clientId: string;
  accountId: string;
  scopes: string[];
  idToken?: string;
  grant?: Grant;
  planUsageWelcome?: "pending" | "acknowledged";
}

interface SignInState {
  version: 1;
  generation: number;
  hostId: string;
  activeAccountId?: string;
  accounts: AccountRecord[];
}

interface AppAuthorization {
  code: string;
  clientId: string;
  redirectUri: string;
  verifier: string;
  nonce: string;
}

class TokenFailure extends Error {
  constructor(readonly status: number, readonly code: string | undefined) {
    super(`OpenAI's ChatGPT sign-in token request failed (HTTP ${status}).`);
    markProviderFailure(this, { status, ...(code ? { code } : {}) });
  }
}

export class OpenAiSignInChangedError extends Error {
  constructor() {
    super("The ChatGPT account changed. Restart this request for the selected account.");
  }
}

export class OpenAiSignIn {
  private readonly home: string;
  private readonly path: string;
  private readonly clientId: string | undefined;
  private readonly fetchImplementation: typeof fetch;
  private readonly keyProvider: VaultKeyProvider;

  constructor(options: OpenAiSignInOptions = {}) {
    this.home = resolve(options.homeDirectory ?? resolveSanchoHome());
    this.path = join(this.home, "auth", "openai-sign-in.json");
    this.clientId = options.clientId?.trim() || undefined;
    if (this.clientId && !issuedClientId(this.clientId)) throw new Error("Invalid issued Sign in with ChatGPT client ID.");
    this.fetchImplementation = options.fetchImplementation ?? subscriptionNetwork.fetch;
    this.keyProvider = options.keyProvider ?? new MacKeychainKey(this.home);
  }

  async read(): Promise<OpenAiSignInAccount | undefined> {
    const state = await this.load();
    const account = activeAccount(state);
    return account ? accountSummary(account, state) : undefined;
  }

  async accounts(): Promise<OpenAiSignInAccount[]> {
    const state = await this.load();
    return state.accounts.map((account) => accountSummary(account, state));
  }

  async selectAccount(accountId: string): Promise<OpenAiSignInAccount> {
    return this.lock(async () => {
      const state = await this.load();
      const account = state.accounts.find((item) => item.accountId === accountId);
      if (!account) throw new Error("The saved ChatGPT account does not exist.");
      if (!account.idToken) throw new Error("Reconnect the saved ChatGPT account before selecting it.");
      if (state.activeAccountId !== accountId) {
        state.activeAccountId = accountId;
        state.generation++;
        await this.save(state);
      }
      return accountSummary(account, state);
    });
  }

  async login(options: OpenAiSignInLoginOptions): Promise<OpenAiSignInAccount> {
    if (options.newAccount && options.accountId) throw new Error("Choose a new or a saved ChatGPT account.");
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15 * 60_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const baseline = await this.lock(async () => {
      const state = await this.load();
      signal.throwIfAborted();
      if (!state.hostId) {
        state.hostId = `urn:uuid:${randomUUID()}`;
        await this.save(state);
      }
      return state;
    });
    const returningAccount = options.accountId
      ? baseline.accounts.find((account) => account.accountId === options.accountId)
      : options.newAccount ? undefined : activeAccount(baseline);
    if (options.accountId && !returningAccount) throw new Error("The saved ChatGPT account does not exist.");
    let authorization = await authorize(baseline.hostId, returningAccount?.clientId ?? (options.newAccount ? undefined : this.clientId), options.onPrompt, signal);
    let tokens: TokenResponse;
    try {
      tokens = await this.exchange(authorization, signal);
    } catch (error) {
      // Authorization codes are single use. Retain the issued registration for a fresh attempt.
      if (!(error instanceof TokenFailure) || error.code !== "invalid_grant") throw error;
      authorization = await authorize(baseline.hostId, authorization.clientId, options.onPrompt, signal);
      tokens = await this.exchange(authorization, signal);
    }
    if (!tokens.idToken) throw new Error("OpenAI did not return the ID token required to confirm the ChatGPT account.");
    const identity = await this.verifyIdentity(tokens.idToken, authorization.clientId, authorization.nonce, signal);
    if (returningAccount && identity.subject !== returningAccount.subject) throw new OpenAiSignInChangedError();
    const accountId = digest(JSON.stringify([ISSUER, authorization.clientId, identity.subject]));
    const account: AccountRecord = {
      ...identity, accountId, clientId: authorization.clientId, scopes: tokens.scopes, idToken: tokens.idToken,
      ...(tokens.grant ? { grant: tokens.grant } : {}),
    };
    return this.lock(async () => {
      signal.throwIfAborted();
      const state = await this.load();
      if (state.generation !== baseline.generation) throw new OpenAiSignInChangedError();
      const previous = state.accounts.find(item => item.accountId === accountId);
      if (previous?.planUsageWelcome) account.planUsageWelcome = previous.planUsageWelcome;
      else if (account.grant) account.planUsageWelcome = "pending";
      state.accounts = [...state.accounts.filter((item) => item.accountId !== accountId), account];
      state.activeAccountId = accountId;
      state.generation++;
      await this.save(state);
      return accountSummary(account, state);
    });
  }

  async acknowledgePlanUsage(accountId: string): Promise<void> {
    await this.lock(async () => {
      const state = await this.load();
      const account = state.accounts.find(item => item.accountId === accountId);
      if (account?.planUsageWelcome !== "pending") return;
      account.planUsageWelcome = "acknowledged";
      await this.save(state);
    });
  }

  async getValidCredentials(options: OpenAiSignInCredentialsOptions = {}): Promise<OpenAiSignInCredentials> {
    options.signal?.throwIfAborted();
    const baseline = await this.load();
    if (options.expectedGeneration !== undefined && baseline.generation !== options.expectedGeneration) throw new OpenAiSignInChangedError();
    const current = usableAccount(baseline, options.expectedAccountId);
    return this.lock(async () => {
      options.signal?.throwIfAborted();
      const state = await this.load();
      if (state.generation !== baseline.generation) throw new OpenAiSignInChangedError();
      const account = usableAccount(state, current.accountId);
      const fresh = account.grant.expiresAt > Date.now() + 60_000;
      const rotated = account.grant.accessToken !== (options.rejectedAccessToken ?? current.grant.accessToken);
      if (fresh && (!options.forceRefresh || rotated)) return credentials(account, state.generation);
      try {
        const tokens = await this.requestTokens({
          client_id: account.clientId, grant_type: "refresh_token",
          refresh_token: account.grant.refreshToken, resource: RESOURCE,
        }, options.signal);
        account.scopes = tokens.scopes;
        if (!tokens.grant) {
          delete (account as AccountRecord).grant;
          await this.save(state);
          throw new Error("ChatGPT plan access is disabled for this account. Reconnect to grant plan access.");
        }
        account.grant = tokens.grant;
        await this.save(state);
        return credentials(account, state.generation);
      } catch (error) {
        if (error instanceof TokenFailure && error.code && UNUSABLE_REFRESH_CODES.has(error.code)) {
          expire(account);
          await this.save(state);
          throw new Error(SIGN_IN_REQUIRED);
        }
        throw error;
      }
    });
  }

  async clear(): Promise<{ removed: boolean; remoteRevocationConfirmed: boolean | null }> {
    return this.lock(async () => {
      const state = await this.load();
      const account = activeAccount(state);
      if (!state.hostId) return { removed: false, remoteRevocationConfirmed: null };
      const refreshToken = account?.grant?.refreshToken;
      const removed = Boolean(account?.idToken || refreshToken);
      // Keep requests and refreshes behind the same lock until revocation finishes.
      const remoteRevocationConfirmed = account && refreshToken
        ? await this.revoke(account.clientId, refreshToken).catch(() => false)
        : null;
      if (account) expire(account);
      // A browser callback already pending must not sign back in after local sign-out.
      state.generation++;
      await this.save(state);
      return { removed, remoteRevocationConfirmed };
    });
  }

  private async load(): Promise<SignInState> {
    let bytes: Buffer;
    try {
      bytes = await readRegular(this.home, this.path);
    } catch (error) {
      if (missing(error)) return { version: 1, generation: 0, hostId: "", accounts: [] };
      throw error;
    }
    try {
      const envelope = object(JSON.parse(bytes.toString("utf8")));
      if (envelope?.version !== 1 || !nonempty(envelope.iv) || !nonempty(envelope.tag) || !nonempty(envelope.data)) {
        throw new Error("Invalid encrypted credential envelope.");
      }
      const iv = Buffer.from(envelope.iv, "base64");
      const tag = Buffer.from(envelope.tag, "base64");
      if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid encrypted credential envelope.");
      const cipher = createDecipheriv("aes-256-gcm", await this.keyProvider.get(false), iv);
      cipher.setAAD(STORAGE_DOMAIN);
      cipher.setAuthTag(tag);
      const decrypted = Buffer.concat([cipher.update(Buffer.from(envelope.data, "base64")), cipher.final()]);
      const value: unknown = JSON.parse(decrypted.toString("utf8"));
      if (validState(value)) return value;
    } catch { /* Discard parsing errors, which can contain credential fragments. */ }
    throw new Error("Unable to read Sign in with ChatGPT credentials. Check that the macOS Keychain is unlocked.");
  }

  private async save(state: SignInState): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await this.keyProvider.get(true), iv);
    cipher.setAAD(STORAGE_DOMAIN);
    const data = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
    const envelope = { version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
    await atomicWrite(this.home, this.path, `${JSON.stringify(envelope)}\n`);
  }

  private lock<T>(operation: () => Promise<T>): Promise<T> {
    return withFileLock(this.path, operation, 30_000);
  }

  private exchange(authorization: AppAuthorization, signal: AbortSignal): Promise<TokenResponse> {
    return this.requestTokens({
      grant_type: "authorization_code", code: authorization.code, code_verifier: authorization.verifier,
      client_id: authorization.clientId, redirect_uri: authorization.redirectUri, resource: RESOURCE,
    }, signal);
  }

  private async requestTokens(parameters: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
    const response = await this.authFetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(parameters),
    }, signal);
    const data = await jsonResponse(response);
    signal?.throwIfAborted();
    if (!response.ok) {
      const failure = data && object(data.error);
      const code = data && typeof data.error === "string" ? data.error : failure?.code;
      throw new TokenFailure(response.status, typeof code === "string" ? code : undefined);
    }
    if (!data || typeof data.scope !== "string") throw new Error("OpenAI returned an invalid ChatGPT authorization response.");
    const scopes = data.scope.split(/\s+/).filter(Boolean);
    const idToken = nonempty(data.id_token) ? data.id_token : undefined;
    if (!scopes.includes(PLAN_SCOPE)) return { scopes, ...(idToken ? { idToken } : {}) };
    const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, token_type: type } = data;
    if (!nonempty(accessToken) || !nonempty(refreshToken) || !positiveInteger(expiresIn) ||
        typeof type !== "string" || type.toLowerCase() !== "bearer") {
      throw new Error("OpenAI returned an invalid ChatGPT plan credential.");
    }
    const expiresAt = Date.now() + expiresIn * 1000;
    if (!Number.isSafeInteger(expiresAt)) throw new Error("OpenAI returned an invalid ChatGPT plan expiry.");
    return { scopes, grant: { accessToken, refreshToken, expiresAt }, ...(idToken ? { idToken } : {}) };
  }

  private async verifyIdentity(token: string, clientId: string, nonce: string, signal: AbortSignal): Promise<Identity> {
    const parts = token.split(".");
    const [encodedHeader, encodedClaims, signature] = parts;
    const invalid = new Error("OpenAI's ChatGPT ID token could not be verified.");
    if (parts.length !== 3 || !encodedHeader || !encodedClaims || !signature || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) throw invalid;
    const header = decodeJwtObject(encodedHeader);
    const claims = decodeJwtObject(encodedClaims);
    if (!header || !claims || header.alg !== "RS256" || !nonempty(header.kid) || header.crit !== undefined) throw invalid;
    const now = Math.floor(Date.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== ISSUER || !audiences.includes(clientId) ||
        (audiences.length > 1 || claims.azp !== undefined) && claims.azp !== clientId ||
        !positiveInteger(claims.exp) || claims.exp <= now || !positiveInteger(claims.iat) || claims.iat > now + 60 ||
        (claims.nbf !== undefined && (!positiveInteger(claims.nbf) || claims.nbf > now + 60)) ||
        claims.nonce !== nonce || !nonempty(claims.sub)) throw invalid;

    const jwksUrl = await this.discover("jwks_uri", signal);
    const response = await this.authFetch(jwksUrl, { headers: { accept: "application/json" } }, signal);
    const jwks = response.ok ? await jsonResponse(response) : undefined;
    const keys = Array.isArray(jwks?.keys) ? jwks.keys.map(object) : [];
    const matching = keys.filter((key) => key?.kid === header.kid);
    const key = matching[0];
    if (matching.length !== 1 || !key || key.kty !== "RSA" ||
        (key.alg !== undefined && key.alg !== "RS256") || (key.use !== undefined && key.use !== "sig") ||
        !nonempty(key.n) || !nonempty(key.e)) throw invalid;
    try {
      const publicKey = createPublicKey({ format: "jwk", key: { kty: "RSA", n: key.n, e: key.e } });
      if (!verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedClaims}`), publicKey, Buffer.from(signature, "base64url"))) throw invalid;
    } catch {
      throw invalid;
    }
    return { subject: claims.sub, ...(claims.email_verified === true && nonempty(claims.email) ? { email: claims.email } : {}) };
  }

  private async discover(field: "jwks_uri" | "revocation_endpoint", signal?: AbortSignal): Promise<URL> {
    const response = await this.authFetch(DISCOVERY_URL, { headers: { accept: "application/json" } }, signal);
    const metadata = response.ok ? await jsonResponse(response) : undefined;
    if (metadata?.issuer === ISSUER && nonempty(metadata[field])) {
      const url = URL.parse(metadata[field]);
      if (url?.origin === ISSUER && !url.username && !url.password && !url.search && !url.hash) return url;
    }
    throw new Error("OpenAI's ChatGPT sign-in discovery is unavailable or invalid.");
  }

  private async revoke(clientId: string, refreshToken: string): Promise<boolean> {
    const signal = AbortSignal.timeout(10_000);
    let endpoint: URL | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
        endpoint ??= await this.discover("revocation_endpoint", attemptSignal);
        const response = await this.authFetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: clientId, token: refreshToken, token_type_hint: "refresh_token" }),
        }, attemptSignal);
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 200) return true;
        if (response.status < 500) return false;
      } catch (error) {
        if (signal.aborted || attempt > 0) throw error;
      }
      if (attempt === 0) await delay(250, undefined, { signal });
    }
    return false;
  }

  private async authFetch(url: string | URL, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(10_000);
    try {
      return await this.fetchImplementation(url, {
        ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      signal?.throwIfAborted();
      throw new Error("Could not reach OpenAI's ChatGPT sign-in service.");
    }
  }
}

async function authorize(
  hostId: string,
  clientId: string | undefined,
  onPrompt: OpenAiSignInLoginOptions["onPrompt"],
  signal: AbortSignal,
): Promise<AppAuthorization> {
  signal.throwIfAborted();
  const icon = await readFile(new URL("./sancho-auth-icon.png", import.meta.url))
    .catch(() => readFile(new URL("../../build/icon.png", import.meta.url)))
    .then((image) => `data:image/png;base64,${image.toString("base64")}`, () => undefined);
  signal.throwIfAborted();
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  let complete!: (callback: { code: string; clientId: string }) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<{ code: string; clientId: string }>((resolve, reject) => {
    complete = resolve;
    fail = reject;
  });
  // Cancellation can arrive while the listener is still binding.
  void promise.catch(() => undefined);
  const server = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "text/plain; charset=utf-8");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("connection", "close");
    const url = request.url?.startsWith("/") ? URL.parse(request.url, `http://${LOOPBACK_HOST}`) : null;
    if (request.method !== "GET" || url?.hostname !== LOOPBACK_HOST || url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end("Not found.");
      return;
    }
    const query = url.searchParams;
    if (query.getAll("state").length !== 1 || query.get("state") !== state) {
      response.writeHead(400).end("The ChatGPT sign-in state did not match.");
      return;
    }
    if (query.has("error")) {
      const error = new Error(query.get("error") === "access_denied"
        ? "ChatGPT sign-in was declined. You can start a new sign-in to grant access."
        : "OpenAI did not authorize this ChatGPT sign-in.");
      replyToBrowser(response, 400, "ChatGPT sign-in did not complete. Return to Sancho.", icon, () => fail(error));
      return;
    }
    const code = query.get("code");
    const returnedClient = query.get("client_id");
    const issuedClient = clientId ?? returnedClient;
    if (!code || query.getAll("code").length !== 1 || query.getAll("client_id").length > 1 ||
        (clientId && query.has("client_id") && returnedClient !== clientId) ||
        !issuedClientId(issuedClient)) {
      replyToBrowser(response, 400, "ChatGPT returned an incomplete sign-in. Return to Sancho.", icon, () => {
        fail(new Error("OpenAI returned an incomplete or mismatched ChatGPT authorization."));
      });
      return;
    }
    replyToBrowser(response, 200, "ChatGPT authorization received. Return to Sancho to finish signing in.", icon, () => {
      complete({ code, clientId: issuedClient });
    });
  });
  const onAbort = () => fail(signal.reason);
  server.on("error", fail);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const binding = new Promise<void>((ready) => server.listen(0, LOOPBACK_HOST, ready));
    await Promise.race([binding, promise]);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not open Sancho's local ChatGPT callback.");
    const redirectUri = `http://${LOOPBACK_HOST}:${address.port}${CALLBACK_PATH}`;
    const authorization = new URL(AUTHORIZATION_URL);
    authorization.search = new URLSearchParams({
      client_id: clientId ?? DYNAMIC_CLIENT,
      ...(!clientId ? { agent_name_hint: "Sancho" } : {}),
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: SCOPES,
      resource: RESOURCE,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    // Resolve as soon as the browser returns, while still reporting a browser launch failure.
    const prompt = Promise.resolve().then(() => onPrompt({ verificationUrl: authorization.toString() }));
    const callback = await Promise.race([promise, prompt.then(() => promise)]);
    return { ...callback, redirectUri, verifier, nonce };
  } finally {
    signal.removeEventListener("abort", onAbort);
    server.close();
    server.closeAllConnections();
  }
}

function replyToBrowser(
  response: ServerResponse, status: number, message: string, icon: string | undefined, afterReply: () => void,
): void {
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.setHeader("content-security-policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Sancho · ChatGPT sign-in</title>
  ${icon ? `<link rel="icon" type="image/png" href="${icon}">` : ""}
  <style>
    :root { color-scheme: light dark; }
    body { font: 1rem/1.6 system-ui, sans-serif; margin: 0; padding: 3rem 1.5rem; }
    main { margin: 0 auto; max-width: 30rem; text-align: center; }
    img { border-radius: 1rem; vertical-align: top; }
    h1 { margin: .75rem 0 .25rem; }
    p { margin: 0; }
  </style>
</head>
<body><main>
  ${icon ? `<img src="${icon}" width="64" height="64" alt="">` : ""}
  <h1>Sancho</h1>
  <p>${message}</p>
</main></body>
</html>`;
  // The listener closes its sockets after resolving the attempt. Let the
  // response flush first, and still accept the callback if the tab closed.
  response.once("close", afterReply);
  response.writeHead(status).end(html, afterReply);
}

function activeAccount(state: SignInState): AccountRecord | undefined {
  return state.accounts.find((item) => item.accountId === state.activeAccountId);
}

function usableAccount(state: SignInState, expectedAccountId?: string): AccountRecord & { grant: Grant } {
  const account = activeAccount(state);
  if (expectedAccountId && account?.accountId !== expectedAccountId) throw new OpenAiSignInChangedError();
  if (!account?.idToken) throw new Error(SIGN_IN_REQUIRED);
  if (!account.grant || !account.scopes.includes(PLAN_SCOPE)) {
    throw new Error("ChatGPT plan access is disabled for this account. Reconnect to grant plan access.");
  }
  return account as AccountRecord & { grant: Grant };
}

function credentials(account: AccountRecord & { grant: Grant }, generation: number): OpenAiSignInCredentials {
  return {
    accountId: account.accountId, accessToken: account.grant.accessToken, expiresAt: account.grant.expiresAt, generation,
    ...(account.email ? { email: account.email } : {}),
  };
}

function accountSummary(account: AccountRecord, state: SignInState): OpenAiSignInAccount {
  const planAccess = Boolean(account.grant && account.scopes.includes(PLAN_SCOPE));
  return {
    accountId: account.accountId,
    ...(account.email ? { email: account.email } : {}),
    signedIn: Boolean(account.idToken),
    planAccess,
    ...(planAccess && account.planUsageWelcome === "pending" ? { planUsageWelcomePending: true } : {}),
    active: state.activeAccountId === account.accountId,
  };
}

function expire(account: AccountRecord): void {
  delete account.grant;
  delete account.idToken;
}

function validState(value: unknown): value is SignInState {
  const state = object(value);
  if (!state || state.version !== 1 || !Number.isSafeInteger(state.generation) ||
      typeof state.generation !== "number" || state.generation < 0 ||
      typeof state.hostId !== "string" || !/^urn:uuid:[0-9a-f-]{36}$/.test(state.hostId) || !Array.isArray(state.accounts) ||
      !state.accounts.every(validAccount)) return false;
  const accounts = state.accounts as AccountRecord[];
  return new Set(accounts.map((account) => account.accountId)).size === accounts.length &&
    (state.activeAccountId === undefined || accounts.some((account) => account.accountId === state.activeAccountId));
}

function validAccount(value: unknown): value is AccountRecord {
  const account = object(value);
  if (!account || !issuedClientId(account.clientId) || !nonempty(account.subject) ||
      account.accountId !== digest(JSON.stringify([ISSUER, account.clientId, account.subject])) ||
      (account.email !== undefined && !nonempty(account.email)) ||
      (account.idToken !== undefined && !nonempty(account.idToken)) ||
      (account.planUsageWelcome !== undefined && account.planUsageWelcome !== "pending" && account.planUsageWelcome !== "acknowledged") ||
      !Array.isArray(account.scopes) || !account.scopes.every(nonempty)) return false;
  if (account.grant === undefined) return true;
  const grant = object(account.grant);
  return Boolean(grant && account.idToken && account.scopes.includes(PLAN_SCOPE) &&
    nonempty(grant.accessToken) && nonempty(grant.refreshToken) && positiveInteger(grant.expiresAt));
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function issuedClientId(value: unknown): value is string {
  return typeof value === "string" && /^oaiapp_[A-Za-z0-9_-]+$/.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function decodeJwtObject(part: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
}

async function jsonResponse(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return object(await response.json());
  } catch {
    return undefined;
  }
}
