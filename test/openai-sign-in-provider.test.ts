import { describe, expect, it, vi } from "vitest";
import type { ProviderRequest } from "../src/core/types.js";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";
import { classifyProviderError } from "../src/runtime/provider-error.js";

const API = "https://api.openai.com/v1";
const credentials = { accountId: "test-account", accessToken: "fixture-access", expiresAt: Date.now() + 3_600_000, generation: 2 };
const request: ProviderRequest = {
  instructions: "Help with this workspace.",
  sessionId: "fixture-session",
  input: [{ role: "system", content: "Historical constraint." }, { role: "user", content: "Read a file." }],
  tools: [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object" }, strict: false }],
};

function toolReply() {
  const call = { type: "function_call", id: "fc_test", name: "read", namespace: "sancho", call_id: "upstream_call", arguments: "{\"path\":\"notes\"}", status: "completed" };
  const events = [
    { type: "response.output_text.delta", delta: "Reading the file." },
    {
      type: "response.completed",
      response: {
        id: "resp_test", status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading the file." }] }, call],
      },
    },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

describe("public ChatGPT Responses provider", () => {
  it("uses account display slugs in server order and keeps a successful empty list authoritative", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ models: [
      { slug: "server-preferred", display_name: "Recommended", visibility: "list", context_window: 100_000, max_input_tokens: 90_000 },
      { slug: "not-shown", display_name: "Hidden", visibility: "hidden" },
      { slug: "server-other", display_name: "Alternatives", visibility: "list" },
    ] })).mockResolvedValueOnce(Response.json({ models: [] }));
    const provider = new OpenAiSignInProvider({ auth, model: "server-preferred", fetchImplementation: requestFetch });
    const result = await provider.listModels();
    expect(result).toMatchObject({
      authority: "account_live", stale: false,
      models: [{ id: "server-preferred", displayName: "Recommended", contextWindow: 100_000, maxInputTokens: 90_000 }, { id: "server-other" }],
    });
    expect(await provider.getContextLimits()).toMatchObject({ source: "account_live", contextWindow: 100_000, maxInputTokens: 90_000 });
    expect(requestFetch.mock.calls).toHaveLength(1);
    expect(await provider.listModels()).toMatchObject({ authority: "account_live", models: [] });
    expect(requestFetch.mock.calls[0]?.[0]).toBe(`${API}/models`);
    expect(new Headers(requestFetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer fixture-access");
  });

  it("does not inherit OpenAI API Key limits or prices for the same ChatGPT model ID", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [
      { slug: "gpt-6.2-sol", visibility: "list", context_window: 500_000 },
    ] }));
    const provider = new OpenAiSignInProvider({ auth, model: "gpt-6.2-sol", fetchImplementation: requestFetch });
    const limits = await provider.getContextLimits();
    expect(limits).toMatchObject({ source: "account_live", contextWindow: 500_000 });
    expect(limits).not.toHaveProperty("maxInputTokens");
    expect(limits).not.toHaveProperty("maxOutputTokens");
    expect(limits).not.toHaveProperty("standardPriceInputLimit");
  });

  it("offers each account model's public Responses efforts in display order", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [
      {
        slug: "gpt-6.2-sol", visibility: "list", default_reasoning_level: "low",
        supported_reasoning_levels: [
          { effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" },
          { effort: "max" }, { effort: "ultra" }, { effort: "low" }, null,
        ],
      },
      { slug: "another-model", visibility: "list", supported_reasoning_levels: [{ effort: "minimal" }, { effort: "low" }] },
      { slug: "unknown-capabilities", visibility: "list" },
    ] }));
    const provider = new OpenAiSignInProvider({ auth, model: "gpt-6.2-sol", fetchImplementation: requestFetch });
    const { models } = await provider.listModels();
    expect(models.map(({ id, supportedReasoningEfforts }) => [id, supportedReasoningEfforts])).toEqual([
      ["gpt-6.2-sol", ["low", "medium", "high", "xhigh", "max"]],
      ["another-model", ["minimal", "low"]],
      ["unknown-capabilities", []],
    ]);
    // The public request's default can differ from the catalog's Codex default.
    expect(models[0]).not.toHaveProperty("defaultReasoningEffort");
  });

  it("falls back for missing effort metadata without overriding an explicit empty list", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [
      { slug: "gpt-6.2-sol", visibility: "list", supported_reasoning_levels: [] },
      { slug: "gpt-6.1-sol", visibility: "list" },
    ] }));
    const provider = new OpenAiSignInProvider({ auth, model: "gpt-6.2-sol", fetchImplementation: requestFetch });
    expect(await provider.listModels()).toMatchObject({
      authority: "account_live",
      models: [
        { id: "gpt-6.2-sol", supportedReasoningEfforts: [] },
        { id: "gpt-6.1-sol", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    });
  });

  it("marks bundled candidates on server failure and surfaces policy errors", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "subscription_sharing_user_not_eligible" } }, { status: 403 }));
    const provider = new OpenAiSignInProvider({ auth, model: "gpt-6.2-sol", fetchImplementation: requestFetch });
    expect(await provider.listModels()).toMatchObject({
      authority: "bundled_fallback", stale: true,
      models: ["gpt-6.2-sol", "gpt-6.1-sol"].map(id => ({
        id, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      })),
    });
    await expect(provider.listModels()).rejects.toThrow("unavailable for the selected account");
    expect(requestFetch.mock.calls).toHaveLength(2);
  });

  it("compiles the preview request and keeps same-route function call/output IDs paired", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockImplementation(async () => toolReply());
    const provider = new OpenAiSignInProvider({ auth, model: "server-preferred", reasoningEffort: "high", fetchImplementation: requestFetch });
    const stream = vi.fn();
    const turn = await provider.respond(request, stream);
    expect(stream).toHaveBeenCalledWith("Reading the file.");
    expect(turn.toolCalls).toMatchObject([{ name: "read", arguments: { path: "notes" } }]);
    const body = JSON.parse(String(requestFetch.mock.calls[0]?.[1]?.body));
    expect(requestFetch.mock.calls[0]?.[0]).toBe(`${API}/responses`);
    expect(requestFetch.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(body).toMatchObject({
      model: "server-preferred", instructions: "Help with this workspace.", stream: true, store: false,
      input: [{ role: "developer" }, { role: "user" }],
      tools: [{ type: "namespace", name: "sancho", tools: [{ name: "read" }] }],
      reasoning: { effort: "high" },
    });
    expect(body).not.toHaveProperty("max_output_tokens");
    expect(body).not.toHaveProperty("previous_response_id");
    expect(new Headers(requestFetch.mock.calls[0]?.[1]?.headers).get("chatgpt-account-id")).toBeNull();
    const output = { type: "function_call_output", call_id: turn.toolCalls[0]?.callId, output: "Some notes" };
    await provider.respond({ ...request, input: [...request.input, ...turn.outputItems, output] });
    const replay = JSON.parse(String(requestFetch.mock.calls[1]?.[1]?.body));
    expect(replay.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "function_call", call_id: "upstream_call", namespace: "sancho" }),
      expect.objectContaining({ type: "function_call_output", call_id: "upstream_call", output: "Some notes" }),
    ]));
  });

  it("retries rejected authentication once against the same account, without changing billing route", async () => {
    const auth = { getValidCredentials: vi.fn().mockResolvedValueOnce(credentials).mockResolvedValueOnce({ ...credentials, accessToken: "fixture-rotated" }) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(toolReply());
    const provider = new OpenAiSignInProvider({ auth, model: "server-preferred", fetchImplementation: requestFetch });
    await provider.respond(request);
    expect(auth.getValidCredentials).toHaveBeenLastCalledWith({
      forceRefresh: true, expectedAccountId: "test-account", expectedGeneration: 2, rejectedAccessToken: "fixture-access",
    });
    expect(requestFetch.mock.calls.map(([url, options]) => [url, new Headers(options?.headers).get("authorization")])).toEqual([
      [`${API}/responses`, "Bearer fixture-access"], [`${API}/responses`, "Bearer fixture-rotated"],
    ]);
  });

  it("reports the ChatGPT plan limit as quota, with no authentication refresh", async () => {
    const auth = { getValidCredentials: vi.fn(async () => credentials) };
    const requestFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      error: { code: "subscription_sharing_usage_limit_exceeded", message: "untrusted response body" },
    }, { status: 429 }));
    const provider = new OpenAiSignInProvider({ auth, model: "server-preferred", fetchImplementation: requestFetch });
    await provider.respond(request).then(() => { throw new Error("Expected quota failure"); }, (error: unknown) => {
      expect(classifyProviderError(error).category).toBe("quota");
      expect(String(error)).toContain("https://chatgpt.com/settings/usage");
      expect(String(error)).not.toContain("untrusted response body");
    });
    expect(requestFetch.mock.calls).toHaveLength(1);
    expect(auth.getValidCredentials.mock.calls).toHaveLength(1);
  });
});
