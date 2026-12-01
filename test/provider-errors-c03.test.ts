import { it, expect, vi, describe } from "vitest";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";
import { consumeResponseStream } from "../src/providers/responses-stream.js";
import { classifyProviderError } from "../src/runtime/provider-error.js";

const base = { instructions: "test", input: [], tools: [], sessionId: "c03-transport" };
const credential = { accessToken: "fixture-token", accountId: "fixture-a", expiresAt: 1, generation: 0 }; // Synthetic test value; never an account credential.
const auth = () => ({ getValidCredentials: vi.fn().mockResolvedValue(credential) });
const event = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
const completed = { type: "response.completed", response: { status: "completed", usage: { total_tokens: 123 }, output: [] } };

describe("C03 ChatGPT Responses adapter and stream compatibility with synthetic transport", () => {
  it("retains HTTP status, code, type and Retry-After even with a long error body", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: "rate_limit_exceeded", type: "rate_limit_error", message: "retry ".repeat(2000) } }, { status: 429, headers: { "retry-after": "2" } }));
    const provider = new OpenAiSignInProvider({ auth: auth(), model: "fixture-model", fetchImplementation: fetcher });
    await expect(provider.respond(base)).rejects.toMatchObject({ facts: { status: 429, code: "rate_limit_exceeded", type: "rate_limit_error", retryAfterMs: 2000 } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "Request rejected" } } }, "overflow"],
    [{ type: "error", error: { code: "insufficient_quota", message: "Request rejected" } }, "quota"],
    [{ type: "error", code: "rate_limit_exceeded", message: "Request rejected" }, "rate_limit"],
    [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }, "incomplete"],
  ])("retains SSE structured errors", async (data, category) => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(event(data)); controller.close(); } });
    try { await consumeResponseStream(body); expect.unreachable(); }
    catch (error) { expect(classifyProviderError(error).category).toBe(category); }
  });
  it("a completed protocol event survives a subsequent transport failure", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (pulls++ === 0) controller.enqueue(event(completed)); else controller.error(new Error("ECONNRESET after completion"));
    } });
    await expect(consumeResponseStream(body)).resolves.toMatchObject({ status: "completed", usage: { total_tokens: 123 } });
  });
  it("marks stream consumer callback errors as local", async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(event({ type: "response.output_text.delta", delta: "a" })); controller.close(); } });
    await expect(consumeResponseStream(body, () => { throw new Error("ECONNRESET UI"); })).rejects.toMatchObject({ name: "LocalCallbackError" });
  });
  it("refreshes once after 401 and does not turn a final authentication error into temporary retry", async () => {
    const authentication = auth(); const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response("diagnostic 503", { status: 401 }));
    const provider = new OpenAiSignInProvider({ auth: authentication, model: "fixture-model", fetchImplementation: fetcher });
    await expect(provider.respond(base)).rejects.toMatchObject({ facts: { status: 401 } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(authentication.getValidCredentials.mock.calls).toEqual([[{}], [{ forceRefresh: true, expectedAccountId: credential.accountId, expectedGeneration: credential.generation, rejectedAccessToken: credential.accessToken }]]);
  });
  it.each(["account", "model", "effort"])("does not change %s inside a 401 retry", async kind => {
    const authentication = auth(); const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("expired", { status: 401 }));
    const provider = new OpenAiSignInProvider({ auth: authentication, model: "fixture-model", fetchImplementation: fetcher });
    authentication.getValidCredentials.mockResolvedValueOnce(credential).mockImplementationOnce(async () => {
      if (kind === "model") provider.setModel("different");
      if (kind === "effort") provider.setReasoningEffort("high");
      return { ...credential, accountId: kind === "account" ? "fixture-b" : "fixture-a" };
    });
    await expect(provider.respond(base)).rejects.toThrow(/changed/); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("does not label local serialization failure as network failure", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const provider = new OpenAiSignInProvider({ auth: auth(), model: "fixture-model", fetchImplementation: fetcher });
    const item: Record<string, unknown> = {}; item.self = item;
    try { await provider.respond({ ...base, tools: [{ type: "function", name: "fixture", description: "", parameters: item, strict: false }] }); expect.unreachable(); }
    catch (error) { expect(classifyProviderError(error).category).toBe("unknown"); }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("honors cancellation before the authentication recovery POST", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => { controller.abort(); return new Response("expired", { status: 401 }); });
    const provider = new OpenAiSignInProvider({ auth: auth(), model: "fixture-model", fetchImplementation: fetcher });
    await expect(provider.respond({ ...base, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
