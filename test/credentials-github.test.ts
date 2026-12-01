import { EventEmitter } from "node:events";
import { request } from "node:https";
import { beforeEach, expect, it, vi } from "vitest";
import { githubIssues } from "../src/credentials/github.js";
import type { CredentialRecord } from "../src/credentials/store.js";
vi.mock("node:https", () => ({ request: vi.fn() }));
vi.mock("../src/credentials/upstream.js", () => ({ credentialUpstream: async () => undefined }));
const credential: CredentialRecord = { id: "fixture", label: "fixture", workspace: "/project", env: "GH_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://api.github.com/repos/acme/demo/", methods: ["GET", "POST"], revision: "1", secret: "test-only-trusted-client-secret" };
beforeEach(() => vi.resetAllMocks());
function fakeResponse(status: number, body: unknown) {
  vi.mocked(request).mockImplementation(((_url: URL, _options: unknown, callback: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.destroy = () => {};
    req.end = () => { const res = new EventEmitter() as EventEmitter & { statusCode: number; resume: () => void }; res.statusCode = status; res.resume = () => {}; callback(res); queueMicrotask(() => { res.emit("data", Buffer.from(JSON.stringify(body))); res.emit("end"); }); };
    return req;
  }) as typeof request);
}
it("trusted tool inserts the token itself, projects and redacts its result", async () => {
  fakeResponse(201, { number: 7, title: credential.secret, html_url: "https://github.com/acme/demo/issues/7", state: "open", internal_debug: credential.secret });
  const result = await githubIssues({ credential: "fixture", repository: "acme/demo", action: "create", title: "Example" }, credential);
  const [url, options] = vi.mocked(request).mock.calls[0]!;
  expect(String(url)).toBe("https://api.github.com/repos/acme/demo/issues");
  expect((options as { headers: { authorization: string } }).headers.authorization).toBe(`Bearer ${credential.secret}`);
  expect(result).toContain("[REDACTED]"); expect(result).not.toContain(credential.secret); expect(result).not.toContain("internal_debug");
});
it("does not follow redirects or retry failed writes", async () => {
  fakeResponse(302, {});
  await expect(githubIssues({ credential: "fixture", repository: "acme/demo", action: "create", title: "Example" }, credential)).rejects.toThrow("Redirects and automatic retries of write operations are disabled");
  expect(request).toHaveBeenCalledTimes(1);
});
it("refuses another repository or unapproved method before sending", async () => {
  await expect(githubIssues({ credential: "fixture", repository: "acme/other", action: "list" }, credential)).rejects.toThrow("does not authorize this GitHub repository");
  await expect(githubIssues({ credential: "fixture", repository: "acme/demo", action: "create", title: "Example" }, { ...credential, methods: ["GET"] })).rejects.toThrow("does not authorize this GitHub repository");
  expect(request).not.toHaveBeenCalled();
});
