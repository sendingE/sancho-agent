import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getNewSessionDefault, modelPreferenceEffort, SettingsStore } from "../src/config/settings-store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Sancho settings", () => {
  it("persists the selected model with private permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-"));
    temporaryDirectories.push(directory);
    const store = new SettingsStore(directory);

    await store.setModel("gpt-selected");

    expect(await store.read()).toEqual({ version: 2, model: "gpt-selected" });
    expect(JSON.parse(await readFile(store.filePath, "utf8"))).toEqual({ version: 2, model: "gpt-selected" });
    expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
  });

  it("remembers and clears reasoning effort independently for each model", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-"));
    temporaryDirectories.push(directory);
    const store = new SettingsStore(directory);

    await store.setReasoningForModel("gpt-a", "high");
    await store.setReasoningForModel("gpt-b", "ultra");
    expect(await store.read()).toEqual({
      version: 2,
      reasoningByModel: { "gpt-a": "high", "gpt-b": "ultra" },
    });

    await store.setReasoningForModel("gpt-a", undefined);
    expect(await store.read()).toEqual({ version: 2, reasoningByModel: { "gpt-b": "ultra" } });
  });

  it("reads version 1 settings as version 2 without losing the selected model", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-"));
    temporaryDirectories.push(directory);
    const store = new SettingsStore(directory);
    await writeFile(store.filePath, JSON.stringify({ version: 1, model: "gpt-legacy" }), "utf8");

    expect(await store.read()).toEqual({ version: 2, model: "gpt-legacy" });
  });

  it("maps the retired ChatGPT provider and old automatic model using the current provider", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-"));
    temporaryDirectories.push(directory);
    const store = new SettingsStore(directory);
    const stored = {
      version: 2,
      provider: "chatgpt-legacy",
      model: "gpt-5.4",
      reasoningByModel: { "gpt-6.1-sol": "low", "chatgpt/gpt-6.1-sol": "high", "qwen/aliased-model": "medium" },
      sessionModels: {
        "legacy-default": { provider: "chatgpt-legacy", model: "gpt-5.4", reasoningEffort: "xhigh" },
        "legacy-custom": { provider: "chatgpt-legacy", model: "gpt-6.1-sol", reasoningEffort: "high" },
        "implicit-default": { model: "gpt-5.4" },
        current: { provider: "chatgpt", model: "gpt-5.6-sol" },
        api: { provider: "qwen", model: "aliased-model", reasoningEffort: "medium" },
      },
    };
    await writeFile(store.filePath, JSON.stringify(stored), "utf8");
    const settings = await store.read();
    expect(settings).toMatchObject({
      provider: "chatgpt",
      model: "gpt-6.2-sol",
      sessionModels: {
        "legacy-default": { provider: "chatgpt", model: "gpt-6.2-sol", reasoningEffort: null },
        "legacy-custom": { provider: "chatgpt", model: "gpt-6.1-sol", reasoningEffort: "high" },
        "implicit-default": { model: "gpt-6.2-sol" },
        current: stored.sessionModels.current,
        api: stored.sessionModels.api,
      },
    });
    expect(JSON.parse(await readFile(store.filePath, "utf8"))).toEqual(stored);
    expect(modelPreferenceEffort(settings?.reasoningByModel, "gpt-6.1-sol", "chatgpt")).toBe("high");
    expect(modelPreferenceEffort({ "gpt-6.1-sol": "low" }, "gpt-6.1-sol", "chatgpt")).toBe("low");
    await store.setSessionReasoning("legacy-custom", "gpt-6.1-sol", undefined, "chatgpt");
    expect((await store.read())?.reasoningByModel).toEqual({ "qwen/aliased-model": "medium" });
  });

  it("serializes concurrent session preferences and preserves explicit auto effort independently of model defaults", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-")); temporaryDirectories.push(directory);
    await Promise.all(Array.from({ length: 8 }, (_, index) => new SettingsStore(directory).ensureSessionModel(`session-${index}`, `model-${index}`, "high")));
    const store = new SettingsStore(directory); expect(Object.keys((await store.read())!.sessionModels!)).toHaveLength(8);
    await store.setSessionModel("session-0", "selected", undefined); await store.setReasoningForModel("selected", "high");
    expect((await store.read())!.sessionModels!["session-0"]).toEqual({ model: "selected", reasoningEffort: null });
    await store.ensureSessionModel("session-0", "do-not-overwrite", "ultra");
    expect((await store.read())!.sessionModels!["session-0"]!.model).toBe("selected");
    await store.setSessionReasoning("session-1", "model-1", "low");
    expect((await store.read())!.sessionModels!["session-1"]).toEqual({ model: "model-1", reasoningEffort: "low" });
  });

  it("pins complete session choices during a concurrent default change and retains the legacy effort", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-"));
    temporaryDirectories.push(directory);
    const store = new SettingsStore(directory);
    const original = { provider: "chatgpt", model: "gpt-6.2-sol", reasoningEffort: "low" } as const;
    const next = { provider: "openai", model: "gpt-6.2-sol", reasoningEffort: null } as const;
    await store.setModel(original.model);
    await store.setReasoningForModel(original.model, original.reasoningEffort);
    const before = await store.ensureSessionModel("before");
    expect(before).not.toHaveProperty("newSessionDefault");
    expect(before.sessionModels?.before).toEqual(original);

    await store.setSessionReasoning("before", original.model, "high", original.provider);
    expect(getNewSessionDefault(await store.read())).toEqual(original);
    expect(modelPreferenceEffort((await store.read())?.reasoningByModel, original.model, original.provider)).toBe("high");

    const [during] = await Promise.all([
      store.ensureSessionModel("during"),
      new SettingsStore(directory).setNewSessionDefault(next),
    ]);
    const reopened = new SettingsStore(directory);
    const after = await reopened.ensureSessionModel("after");
    expect([original, next]).toContainEqual(during.sessionModels?.during);
    expect(after.sessionModels?.during).toEqual(during.sessionModels?.during);
    expect(after.sessionModels?.after).toEqual(next);
    expect(after.sessionModels?.before).toEqual({ ...original, reasoningEffort: "high" });
    expect(getNewSessionDefault(after)).toEqual(next);
  });

  it("keeps long context only on the session and model connection that opted in", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-settings-test-"));
    temporaryDirectories.push(directory);
    const store = new SettingsStore(directory);
    const selected = "gpt-6.2-sol";
    const sessionModel = async (sessionId: string) => (await new SettingsStore(directory).read())?.sessionModels?.[sessionId];

    await store.setSessionModel("selected", selected, "low", "openai", false, true);
    await store.ensureSessionModel("other", selected, "low", "openai");
    expect(await sessionModel("other")).not.toHaveProperty("longContext");
    await store.setSessionReasoning("selected", selected, "high", "openai");
    expect(await sessionModel("selected")).toMatchObject({ model: selected, reasoningEffort: "high", longContext: true });
    await store.setSessionModel("selected", selected, "high", "openai");
    expect(await sessionModel("selected")).toMatchObject({ longContext: true });

    await store.setSessionModel("selected", "gpt-6.1-terra", "high", "openai");
    expect(await sessionModel("selected")).not.toHaveProperty("longContext");
    await store.setSessionModel("selected", selected, undefined, "openai", false, true);
    await store.setSessionModel("selected", selected, undefined, "chatgpt");
    expect(await sessionModel("selected")).not.toHaveProperty("longContext");

    await store.setSessionModel("selected", selected, undefined, "openai", false, true);
    await store.setSessionModel("selected", selected, undefined, "openai", false, false);
    expect(await sessionModel("selected")).not.toHaveProperty("longContext");
  });
});
