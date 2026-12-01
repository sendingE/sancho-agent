import { describe, expect, it, vi } from "vitest";
import { bundledApiModelLimits, resolveProviderContextLimits } from "../src/providers/bundled-model-limits.js";
import { apiHeaders, apiProviderPresets, isApiProviderId, listApiModels } from "../src/providers/provider-presets.js";

const { anthropic, deepseek, glm, google, openrouter, qwen, xiaomi } = apiProviderPresets;
const key = "fixture-api-key";

describe("API provider presets", () => {
  it("fills individual missing limits without replacing valid live fields", () => {
    const bundled = bundledApiModelLimits("openai", "gpt-6.2-sol");
    expect(resolveProviderContextLimits({ contextWindow: 500_000, maxOutputTokens: 65_536 }, bundled, "account_live"))
      .toEqual({ source: "account_live", contextWindow: 500_000, maxInputTokens: 922_000, maxOutputTokens: 65_536 });
    expect(resolveProviderContextLimits({}, bundled, "account_live"))
      .toEqual({ source: "bundled", contextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000 });
    expect(resolveProviderContextLimits({}, bundled, "bundled_fallback", 100_000))
      .toMatchObject({ source: "configured", contextWindow: 100_000, maxInputTokens: 922_000 });
    expect(bundledApiModelLimits("openai", "constructor")).toBeUndefined();
  });

  it("recognizes the nine API connections and uses provider-native authentication", () => {
    expect(Object.keys(apiProviderPresets)).toHaveLength(9);
    expect(isApiProviderId("chatgpt")).toBe(false);
    expect(isApiProviderId("constructor")).toBe(false);
    expect(apiHeaders(google, key)).toEqual({ "x-goog-api-key": key });
    expect(apiHeaders(anthropic, key)).toEqual({ "x-api-key": key, "anthropic-version": "2023-06-01" });
    expect(apiHeaders(xiaomi, key)).toEqual({ "api-key": key });
    expect(apiHeaders(deepseek, key)).toEqual({ Authorization: `Bearer ${key}` });
  });

  it("uses the authenticated OpenRouter catalog and honors a successful empty list", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [] }));
    const catalog = await listApiModels({ ...openrouter, modelsUrl: "https://invalid.example" }, key, { fetchImplementation: request });
    expect(request).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models/user", expect.objectContaining({ redirect: "error" }));
    expect(catalog).toMatchObject({ authority: "account_live", stale: false, models: [] });
  });

  it("paginates Gemini discovery on the fixed origin and keeps input and output separate", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ models: [{ name: "models/gemini-embed", supportedGenerationMethods: ["embedContent"] }], nextPageToken: "next?//page" }))
      .mockResolvedValueOnce(Response.json({ models: [{ name: "models/gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 100_000, outputTokenLimit: 8_192 }] }));
    const catalog = await listApiModels(google, key, { fetchImplementation: request });
    expect(request.mock.calls.map(call => call[0])).toEqual([google.modelsUrl, `${google.modelsUrl}?pageToken=next%3F%2F%2Fpage`]);
    expect(catalog.models).toEqual([{ id: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", priority: 1,
      supportedReasoningEfforts: [], maxInputTokens: 100_000, maxOutputTokens: 8_192 }]);
  });

  it("reads Anthropic's native input ceiling without inferring a total window", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      { id: "claude-sonnet-5-5", max_input_tokens: 1_000_000, max_tokens: 128_000 },
    ] }));
    const [model] = (await listApiModels(anthropic, key, { fetchImplementation: request })).models;
    expect(model).toMatchObject({ maxInputTokens: 1_000_000, maxOutputTokens: 128_000 });
    expect(model?.contextWindow).toBeUndefined();
  });

  it("reads native DeepSeek effort and context tokens without converting units", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{
      id: "deepseek-flash", context_window: 1_048_576, max_output_tokens: 393_216,
      input_modalities: ["text", "image"], output_modalities: ["text"],
      effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
    }] }));
    const catalog = await listApiModels(deepseek, key, { fetchImplementation: request });
    expect(catalog.models).toEqual([expect.objectContaining({ contextWindow: 1_048_576, maxOutputTokens: 393_216,
      inputModalities: ["text", "image"], supportedReasoningEfforts: ["low", "high", "max"], defaultReasoningEffort: "high" })]);
  });

  it.each([401, 403, 429])("keeps HTTP %i visible and does not carry provider error text", async (status) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(key, { status }));
    await expect(listApiModels(openrouter, key, { fetchImplementation: request })).rejects.toMatchObject({
      facts: { status }, message: "The provider rejected the model catalog request.",
    });
  });

  it("uses explicitly labeled bundled suggestions for offline and unavailable discovery", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }));
    for (const preset of [deepseek, qwen, glm]) {
      const catalog = await listApiModels(preset, key, { fetchImplementation: request });
      expect(catalog).toMatchObject({ models: preset.bundledModels, stale: true, authority: "bundled_fallback", fetchedAt: expect.any(Number) });
    }
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects redirects and caller cancellation even when the key has bundled defaults", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.redirect("https://invalid.example"));
    await expect(listApiModels(google, key, { fetchImplementation: request })).rejects.toThrow("unexpected redirect");
    const signal = AbortSignal.abort(new Error(key));
    await expect(listApiModels(google, key, { fetchImplementation: request, signal })).rejects.toMatchObject({ name: "AbortError", message: "Model discovery was cancelled." });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
