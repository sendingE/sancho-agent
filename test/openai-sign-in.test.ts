import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiSignIn } from "../src/auth/openai-sign-in.js";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";

const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const PLAN = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const CLIENT = "oaiapp_test_registration";
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const REVOKE = `${ISSUER}/api/accounts/oauth/revoke`;
const keyProvider = { get: async () => Buffer.alloc(32, 64) };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const asJwtPart = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function idToken(nonce: string, clientId: string, claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const jwt = [
    asJwtPart({ alg: "RS256", kid: "test-siwc", typ: "JWT" }),
    asJwtPart({
      iss: ISSUER, aud: clientId, nonce, sub: "user_iso", iat: now, exp: now + 3600,
      email: "test@example.invalid", email_verified: true, ...claims,
    }),
  ].join(".");
  return `${jwt}.${sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url")}`;
}

function mockedOpenAi() {
  let authorization: URL;
  let pendingClaims: Record<string, unknown> = {};
  let signupScopes = PLAN;
  let signupAccessToken = "local-access-fixture";
  let clientId = CLIENT;
  let exchangeFailure: string | undefined;
  let refreshFailure: string | undefined;
  let revoked = 200;
  let refreshCount = 0;
  let callbackCount = 0;
  const browser = vi.fn(async ({ verificationUrl }: { verificationUrl: string }) => {
    authorization = new URL(verificationUrl);
    callbackCount++;
    expect(authorization.origin + authorization.pathname).toBe(`${ISSUER}/api/accounts/authorize`);
    const callback = new URL(authorization.searchParams.get("redirect_uri")!);
    expect(callback.hostname).toBe("127.0.0.1");
    expect(callback.pathname).toBe("/auth/callback");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorization.searchParams.get("scope")).toBe(PLAN);
    expect(authorization.searchParams.get("resource")).toBe(RESOURCE);
    callback.searchParams.set("state", "wrong");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("code", "test-auth-code");
    callback.searchParams.set("state", authorization.searchParams.get("state")!);
    if (authorization.searchParams.get("client_id") === "dynamic_agent_client") callback.searchParams.set("client_id", clientId);
    const result = await fetch(callback);
    return { status: result.status, headers: result.headers, html: await result.text() };
  });
  const request = vi.fn(async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    const url = String(target);
    if (url === DISCOVERY) return Response.json({ issuer: ISSUER, jwks_uri: JWKS, revocation_endpoint: REVOKE });
    if (url === JWKS) return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-siwc", alg: "RS256", use: "sig" }] });
    const body = new URLSearchParams(init?.body as URLSearchParams);
    if (url === TOKEN && body.get("grant_type") === "authorization_code") {
      expect(body.get("code")).toBe("test-auth-code");
      expect(body.get("redirect_uri")).toBe(authorization.searchParams.get("redirect_uri"));
      expect(body.get("resource")).toBe(RESOURCE);
      expect(body.get("client_id")).toBe(clientId);
      expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"))
        .toBe(authorization.searchParams.get("code_challenge"));
      if (exchangeFailure) {
        const error = exchangeFailure;
        exchangeFailure = undefined;
        return Response.json({ error }, { status: 400 });
      }
      return Response.json({
        scope: signupScopes, token_type: "Bearer", expires_in: 3600,
        access_token: signupAccessToken, refresh_token: "local-refresh-fixture",
        id_token: idToken(authorization.searchParams.get("nonce")!, clientId, pendingClaims),
      });
    }
    if (url === TOKEN && body.get("grant_type") === "refresh_token") {
      expect(body.get("client_id")).toBe(clientId);
      expect(body.get("resource")).toBe(RESOURCE);
      expect(body.has("scope")).toBe(false);
      expect(body.get("refresh_token")).toBe("local-refresh-fixture");
      refreshCount++;
      if (refreshFailure) return Response.json({ error: { code: refreshFailure } }, { status: 400 });
      return Response.json({
        scope: PLAN, token_type: "Bearer", expires_in: 7200,
        access_token: "local-access-rotated", refresh_token: "local-refresh-rotated",
      });
    }
    if (url === REVOKE) {
      expect(body.get("client_id")).toBe(clientId);
      expect(["local-refresh-fixture", "local-refresh-rotated"]).toContain(body.get("token"));
      expect(body.get("token_type_hint")).toBe("refresh_token");
      return new Response(null, { status: revoked });
    }
    throw new Error(`Unexpected mock route: ${url}`);
  });
  return {
    browser, request,
    authorization: () => authorization,
    countRefresh: () => refreshCount,
    countCallback: () => callbackCount,
    scope: (value: string) => { signupScopes = value; },
    accessToken: (value: string) => { signupAccessToken = value; },
    claims: (value: Record<string, unknown>) => { pendingClaims = value; },
    registration: (value: string) => { clientId = value; },
    failExchange: (value: string) => { exchangeFailure = value; },
    failRefresh: (value: string) => { refreshFailure = value; },
    revokeStatus: (value: number) => { revoked = value; },
  };
}

describe("official Sign in with ChatGPT", () => {
  let homeDirectory: string;
  const makeAuth = (fetchImplementation?: typeof fetch) => new OpenAiSignIn({
    homeDirectory, keyProvider, ...(fetchImplementation ? { fetchImplementation } : {}),
  });
  beforeEach(async () => { homeDirectory = await mkdtemp(join(tmpdir(), "sancho-siwc-")); });
  afterEach(async () => { await rm(homeDirectory, { recursive: true, force: true }); });

  it("registers a localhost public client and verifies signed identity before saving", async () => {
    const mock = mockedOpenAi();
    const auth = makeAuth(mock.request);
    expect(await auth.read()).toBeUndefined();
    const account = await auth.login({ onPrompt: mock.browser });
    const page = await mock.browser.mock.results[0]?.value;
    expect(page?.status).toBe(200);
    expect(page?.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page?.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page?.html).toMatch(/<link rel="icon" type="image\/png" href="data:image\/png;base64,iVBORw0KGgo/);
    expect(page?.html).toMatch(/<img src="data:image\/png;base64,iVBORw0KGgo/);
    expect(page?.html).toContain("ChatGPT authorization received.");
    expect(page?.html).not.toContain("test-auth-code");
    const url = mock.authorization();
    expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(url.searchParams.get("agent_name_hint")).toBe("Sancho");
    expect(url.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(account).toEqual({ accountId: expect.any(String), email: "test@example.invalid", signedIn: true, planAccess: true, active: true, planUsageWelcomePending: true });
    const path = join(homeDirectory, "auth", "openai-sign-in.json");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    const stored = await readFile(path, "utf8");
    expect(Object.keys(JSON.parse(stored)).sort()).toEqual(["data", "iv", "tag", "version"]);
    for (const privateValue of ["local-access-fixture", "local-refresh-fixture", "idToken", "test@example.invalid", CLIENT, "urn:uuid:"]) {
      expect(stored).not.toContain(privateValue);
    }
    expect(await makeAuth().read()).toEqual(account);
    expect(await auth.getValidCredentials()).toMatchObject({ accountId: account.accountId, accessToken: "local-access-fixture" });
  });

  it("rejects an invalid nonce before anything is stored as signed-in", async () => {
    const mock = mockedOpenAi();
    mock.claims({ nonce: "different-auth-attempt" });
    const auth = makeAuth(mock.request);
    await expect(auth.login({ onPrompt: mock.browser })).rejects.toThrow("could not be verified");
    expect(await auth.accounts()).toEqual([]);
  });

  it("restarts a single-use grant with fresh OAuth values and the callback-issued client ID", async () => {
    const mock = mockedOpenAi();
    mock.failExchange("invalid_grant");
    const auth = makeAuth(mock.request);
    const shown: URL[] = [];
    await auth.login({ onPrompt: async (prompt) => {
      shown.push(new URL(prompt.verificationUrl));
      await mock.browser(prompt);
    } });
    expect(mock.countCallback()).toBe(2);
    expect(shown[1]?.searchParams.get("client_id")).toBe(CLIENT);
    expect(shown[1]?.searchParams.get("ext_agent_host_id")).toBe(shown[0]?.searchParams.get("ext_agent_host_id"));
    expect(shown[1]?.searchParams.get("state")).not.toBe(shown[0]?.searchParams.get("state"));
    expect(shown[1]?.searchParams.has("agent_name_hint")).toBe(false);
    expect(shown[1]?.searchParams.has("id_token_hint")).toBe(false);
  });

  it("records identity-only grants without allowing an inference token", async () => {
    const mock = mockedOpenAi();
    mock.scope("openid email profile");
    const auth = makeAuth(mock.request);
    expect(await auth.login({ onPrompt: mock.browser })).toMatchObject({ signedIn: true, planAccess: false });
    await expect(auth.getValidCredentials()).rejects.toThrow("plan access is disabled");
    const serialized = await readFile(join(homeDirectory, "auth", "openai-sign-in.json"), "utf8");
    expect(serialized).not.toContain("local-refresh-fixture");
  });

  it("introduces plan usage once after the first eligible sign-in and remembers it after restart", async () => {
    const mock = mockedOpenAi();
    mock.scope("openid email profile");
    const auth = makeAuth(mock.request);
    const signIn = { onPrompt: mock.browser };
    expect((await auth.login(signIn)).planUsageWelcomePending).toBeUndefined();
    mock.scope(PLAN);
    const account = await auth.login(signIn);
    expect(account.planUsageWelcomePending).toBe(true);
    const restarted = makeAuth(mock.request);
    expect((await restarted.read())?.planUsageWelcomePending).toBe(true);
    await restarted.acknowledgePlanUsage(account.accountId);
    expect((await auth.login(signIn)).planUsageWelcomePending).toBeUndefined();
    mock.scope("openid email profile");
    await auth.login(signIn);
    mock.scope(PLAN);
    expect((await makeAuth(mock.request).login(signIn)).planUsageWelcomePending).toBeUndefined();
  });

  it("separates workspace registrations and refuses to replace a returning account with a different subject", async () => {
    const mock = mockedOpenAi();
    const auth = makeAuth(mock.request);
    const first = await auth.login({ onPrompt: mock.browser });
    expect(first.planUsageWelcomePending).toBe(true);
    mock.registration("oaiapp_test_workspace_two");
    const other = await auth.login({ onPrompt: mock.browser, newAccount: true });
    expect(other.planUsageWelcomePending).toBe(true);
    expect(other.email).toBe(first.email);
    expect(other.accountId).not.toBe(first.accountId);
    expect((await auth.accounts()).map(({ active }) => active)).toEqual([false, true]);
    await auth.selectAccount(first.accountId);
    mock.registration(CLIENT);
    mock.claims({ sub: "another-subject" });
    await expect(auth.login({ onPrompt: mock.browser })).rejects.toThrow("account changed");
    expect(await auth.read()).toEqual(first);
    expect(await auth.accounts()).toHaveLength(2);
  });

  it("serializes refreshes across auth instances and persists the rotating replacement", async () => {
    const mock = mockedOpenAi();
    const first = makeAuth(mock.request);
    const second = makeAuth(mock.request);
    const account = await first.login({ onPrompt: mock.browser });
    const options = { forceRefresh: true, expectedAccountId: account.accountId, rejectedAccessToken: "local-access-fixture" };
    const credentials = await Promise.all([first.getValidCredentials(options), second.getValidCredentials(options)]);
    expect(mock.countRefresh()).toBe(1);
    expect(credentials).toEqual([expect.objectContaining({ accessToken: "local-access-rotated" }), expect.objectContaining({ accessToken: "local-access-rotated" })]);
    expect(await second.getValidCredentials()).toMatchObject({ accessToken: "local-access-rotated" });
    expect(await first.clear()).toEqual({ removed: true, remoteRevocationConfirmed: true });
    expect(await second.read()).toMatchObject({ signedIn: false, planAccess: false, accountId: account.accountId });
    await expect(first.getValidCredentials()).rejects.toThrow("Sign in");
  });

  it("never replays an old credential recovery after sign-out and reconnect", async () => {
    const mock = mockedOpenAi();
    const auth = makeAuth(mock.request);
    const first = await auth.login({ onPrompt: mock.browser });
    const stale = await auth.getValidCredentials();
    await auth.clear();
    const again = await auth.login({ onPrompt: mock.browser, accountId: first.accountId });
    expect(again.accountId).toBe(first.accountId);
    await expect(auth.getValidCredentials({
      expectedAccountId: stale.accountId, expectedGeneration: stale.generation,
      forceRefresh: true, rejectedAccessToken: stale.accessToken,
    })).rejects.toThrow("account changed");
    expect(mock.countRefresh()).toBe(0);
  });

  it("retains registration after terminal refresh failure, and reports unconfirmed revocation", async () => {
    const mock = mockedOpenAi();
    const auth = makeAuth(mock.request);
    const account = await auth.login({ onPrompt: mock.browser });
    mock.failRefresh("refresh_token_reused");
    await expect(auth.getValidCredentials({ forceRefresh: true })).rejects.toThrow("Sign in with ChatGPT");
    expect(await auth.read()).toMatchObject({ accountId: account.accountId, signedIn: false });
    await auth.login({ onPrompt: mock.browser });
    expect(mock.authorization().searchParams.get("client_id")).toBe(CLIENT);
    mock.revokeStatus(503);
    expect(await auth.clear()).toEqual({ removed: true, remoteRevocationConfirmed: false });
    expect(mock.request.mock.calls.filter(([url]) => String(url) === REVOKE)).toHaveLength(2);
    expect(await auth.read()).toMatchObject({ accountId: account.accountId, signedIn: false });
  });

  it("lets cancellation end a pending browser session even if the launcher never returns", async () => {
    const mock = mockedOpenAi();
    const auth = makeAuth(mock.request);
    const abort = new AbortController();
    const login = auth.login({ signal: abort.signal, onPrompt: () => {
      abort.abort();
      return new Promise<void>(() => {});
    } });
    await expect(login).rejects.toMatchObject({ name: "AbortError" });
    expect(mock.request).not.toHaveBeenCalled();
    expect(await auth.accounts()).toEqual([]);
  });

  it("refuses to create credentials without a storage key and rejects a modified envelope", async () => {
    const mock = mockedOpenAi();
    const locked = new OpenAiSignIn({
      homeDirectory, fetchImplementation: mock.request,
      keyProvider: { get: async () => { throw new Error("Keychain unavailable"); } },
    });
    const path = join(homeDirectory, "auth", "openai-sign-in.json");
    await expect(locked.login({ onPrompt: mock.browser })).rejects.toThrow("Keychain unavailable");
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(mock.browser).not.toHaveBeenCalled();
    const auth = makeAuth(mock.request);
    await auth.login({ onPrompt: mock.browser });
    const envelope = JSON.parse(await readFile(path, "utf8"));
    const tag = Buffer.from(envelope.tag, "base64");
    tag[0] = tag[0]! ^ 1;
    envelope.tag = tag.toString("base64");
    const tampered = JSON.stringify(envelope);
    await writeFile(path, tampered);
    await expect(auth.read()).rejects.toThrow("Unable to read Sign in with ChatGPT credentials");
    await expect(auth.clear()).rejects.toThrow("Unable to read Sign in with ChatGPT credentials");
    expect(await readFile(path, "utf8")).toBe(tampered);
    expect(mock.request.mock.calls.some(([url]) => String(url) === REVOKE)).toBe(false);
  });

  it("refuses to send an active turn's tool output through a newly selected account", async () => {
    const mock = mockedOpenAi();
    const auth = makeAuth(mock.request);
    const first = await auth.login({ onPrompt: mock.browser });
    mock.registration("oaiapp_test_workspace_two");
    mock.accessToken("local-access-other-account");
    const other = await auth.login({ onPrompt: mock.browser, newAccount: true });
    await auth.selectAccount(first.accountId);

    const transport = vi.fn<typeof fetch>(async (target) => {
      if (String(target).endsWith("/models")) return Response.json({ models: [] });
      const output = [{ type: "function_call", namespace: "sancho", name: "read", call_id: "upstream_call", arguments: "{}" }];
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output } })}\n\n`);
    });
    const provider = new OpenAiSignInProvider({ auth, model: "test-model", fetchImplementation: transport });
    const signal = new AbortController().signal;
    const request = { instructions: "", sessionId: "test", input: [], tools: [] };
    await provider.getContextLimits(signal);
    const turn = await provider.respond({ ...request, signal });
    const input = [...turn.outputItems, { type: "function_call_output", call_id: turn.toolCalls[0]?.callId, output: "Local file contents" }];
    await makeAuth(mock.request).selectAccount(other.accountId);
    await expect(provider.getContextLimits(signal)).rejects.toMatchObject({ facts: { code: "configuration_changed" } });
    await expect(provider.respond({ ...request, input, signal })).rejects.toMatchObject({ facts: { code: "configuration_changed" } });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(mock.countRefresh()).toBe(0);

    await provider.respond({ ...request, signal: new AbortController().signal });
    expect(transport.mock.calls.map(([, options]) => new Headers(options?.headers).get("authorization")))
      .toEqual(["Bearer local-access-fixture", "Bearer local-access-fixture", "Bearer local-access-other-account"]);
  });
});
