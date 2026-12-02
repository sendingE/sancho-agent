import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { main, parseArguments, shouldRelaunchWithEnvProxy } from "../src/cli.js";
import { OpenAiSignIn } from "../src/auth/openai-sign-in.js";
import { SettingsStore } from "../src/config/settings-store.js";
import type { ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { ProviderConnections } from "../src/providers/connections.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import type { AgentJournalEventType } from "../src/runtime/types.js";
import { TerminalUi } from "../src/ui/terminal-ui.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("shows the ChatGPT data notice before starting authorization", async () => {
  const diagnostics: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, callback) { diagnostics.push(chunk.toString()); callback(); },
  });
  const login = vi.spyOn(OpenAiSignIn.prototype, "login").mockImplementation(async () => {
    expect(diagnostics.join(" ")).toMatch(/installation identifier.*stored encrypted.*conversation context.*disconnect Sancho/);
    return { accountId: "fixture", signedIn: true, planAccess: true, active: true };
  });
  vi.spyOn(process, "stderr", "get").mockReturnValue(output as unknown as typeof process.stderr);
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await main(["login", "--no-open"]);
  expect(login).toHaveBeenCalledOnce();
});

describe("CLI argument parsing", () => {
  it("starts the interactive TUI when invoked as bare sancho", () => {
    expect(parseArguments([])).toEqual(expect.objectContaining({ command: "chat", cwd: process.cwd() }));
    expect(parseArguments([])).not.toHaveProperty("reasoning");
  });

  it("supports an explicit run task and runtime options", () => {
    expect(
      parseArguments([
        "run",
        "inspect",
        "this",
        "--model",
        "gpt-test",
        "--reasoning",
        "high",
        "--session",
        "work-42",
        "--yes",
      ]),
    ).toEqual(
      expect.objectContaining({
        command: "run",
        prompt: "inspect this",
        model: "gpt-test",
        reasoning: "high",
        sessionId: "work-42",
        yes: true,
      }),
    );
  });

  it("treats plain positional text as a one-shot task", () => {
    expect(parseArguments(["explain", "README.md"])).toEqual(
      expect.objectContaining({ command: "run", prompt: "explain README.md" }),
    );
  });

  it("accepts auto and newly advertised effort names as ephemeral overrides", () => {
    expect(parseArguments(["run", "task", "--reasoning", "auto"])).toEqual(
      expect.objectContaining({ reasoning: "auto" }),
    );
    expect(parseArguments(["run", "task", "--reasoning", "ultra"])).toEqual(
      expect.objectContaining({ reasoning: "ultra" }),
    );
  });

  it("accepts the context overrides only for chat and run", () => {
    expect(parseArguments(["chat", "--long-context"])).toMatchObject({ command: "chat", longContext: true });
    expect(parseArguments(["run", "--standard-context", "task"])).toMatchObject({ command: "run", longContext: false });
    expect(parseArguments(["run", "--", "--long-context"])).toMatchObject({ command: "run", prompt: "--long-context" });
    expect(parseArguments([])).not.toHaveProperty("longContext");
    expect(() => parseArguments(["chat", "--long-context", "--standard-context"])).toThrow("cannot be combined");
    expect(() => parseArguments(["status", "--long-context"])).toThrow("apply to sancho chat or run");
  });

  it("selects explicit approval modes before applying the legacy --yes alias", () => {
    expect(parseArguments([]).permissionMode).toBe("manual");
    expect(parseArguments(["run", "task", "--yes"]).permissionMode).toBe("auto-edit");
    for (const mode of ["manual", "auto-edit", "auto", "full-allow"]) {
      expect(parseArguments(["chat", "--permission-mode", mode, "--yes"]).permissionMode).toBe(mode);
    }
    expect(() => parseArguments(["chat", "--permission-mode", "review"])).toThrow("Choose one of these permission modes");
    expect(() => parseArguments(["chat", "--permission-mode"])).toThrow("requires a value");
    expect(() => parseArguments(["status", "--permission-mode", "manual"])).toThrow("applies to sancho chat or run");
  });

  it("applies and journals the one-shot CLI mode through the running session", async () => {
    const home = await mkdtemp(join(tmpdir(), "sancho-cli-permission-test-"));
    try {
      vi.stubEnv("SANCHO_HOME", home);
      vi.spyOn(ProviderConnections.prototype, "verifyConnected").mockResolvedValue(undefined);
      vi.spyOn(ProviderConnections.prototype, "create").mockReturnValue({
        model: "fixture", reasoningEffort: undefined,
        setModel: vi.fn(), setReasoningEffort: vi.fn(), listModels: vi.fn(), respond: vi.fn(),
      });
      const run = vi.spyOn(TerminalUi.prototype, "runOnce").mockResolvedValue(undefined);
      await main(["run", "task", "--permission-mode", "full-allow", "--session", "cli-mode"]);
      expect(run).toHaveBeenCalledOnce();
      const records = (await readFile(join(home, "sessions", "cli-mode.jsonl"), "utf8")).trim()
        .split("\n").map(line => JSON.parse(line));
      expect(records).toContainEqual(expect.objectContaining({ type: "session_permissions_changed",
        details: { previousPreset: "manual", requestedPreset: "full-allow" } }));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("switches CLI modes while a turn is awaiting approval and applies the new mode to later calls", async () => {
    const home = await mkdtemp(join(tmpdir(), "sancho-cli-active-mode-"));
    const cwd = join(home, "workspace");
    await mkdir(cwd);
    vi.stubEnv("SANCHO_HOME", home);
    const input = Object.assign(new PassThrough(), { isTTY: true });
    let transcript = "";
    const output = Object.assign(new Writable({
      write(chunk, _encoding, callback) { transcript += chunk.toString(); callback(); },
    }), { isTTY: true });
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as typeof process.stdout);
    const toolTurn = (callId: string): ProviderTurn => ({ text: "",
      outputItems: [{ type: "function_call", call_id: callId, name: "list_files", arguments: "{}" }],
      toolCalls: [{ callId, name: "list_files", arguments: {}, rawArguments: "{}" }],
    });
    const respond = vi.fn<(request: ProviderRequest) => Promise<ProviderTurn>>()
      .mockResolvedValueOnce(toolTurn("before-switch"))
      .mockResolvedValueOnce(toolTurn("after-switch"))
      .mockResolvedValueOnce({ text: "Turn completed", outputItems: [], toolCalls: [] });
    vi.spyOn(ProviderConnections.prototype, "create").mockReturnValue({ model: "fixture", reasoningEffort: undefined,
      setModel: vi.fn(), setReasoningEffort: vi.fn(), listModels: vi.fn(), respond });
    const terminalWait = { timeout: 3_000 };
    const chat = main(["chat", "--cwd", cwd, "--session", "cli-active-mode"]);
    try {
      await vi.waitFor(() => expect(transcript).toContain("permissions manual"), terminalWait);
      input.write("start this turn\n");
      await vi.waitFor(() => expect(transcript).toContain("Allow this tool?"), terminalWait);

      const continued = transcript.length;
      input.write("/permissions mode full-allow\n");
      await vi.waitFor(() => expect(transcript.slice(continued)).toMatch(/Permission mode: full-allow[\s\S]+Allow this tool\?/), terminalWait);
      expect(respond).toHaveBeenCalledTimes(1);

      input.write("y\n");
      await vi.waitFor(() => expect(transcript).toContain("Turn completed"), terminalWait);
      expect(respond).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(respond.mock.calls.map(([request]) => request.input))).not.toContain("/permissions mode");
      const records = (await readFile(join(home, "sessions", "cli-active-mode.jsonl"), "utf8")).trim()
        .split("\n").map(line => JSON.parse(line));
      expect(records.filter(record => record.type === "session_permissions_changed")).toEqual([
        expect.objectContaining({ details: { previousPreset: "manual", requestedPreset: "full-allow" } }),
      ]);
      expect(records.filter(record => record.type === "approval_resolved")).toEqual([
        expect.objectContaining({ details: expect.objectContaining({ callId: "before-switch", approved: true }) }),
      ]);
    } finally {
      input.write("/exit\n");
      input.end();
      try { await chat; }
      finally { await rm(home, { recursive: true, force: true }); }
    }
  }, 15_000);

  it("scopes stored and explicit context choices to the effective invocation route", async () => {
    vi.stubEnv("SANCHO_MODEL", undefined);
    vi.spyOn(SettingsStore.prototype, "read").mockResolvedValue({
      version: 2, sessionModels: { work: { provider: "openai", model: "gpt-6.2-sol", longContext: true } },
    });
    const stop = new Error("stop before opening a session");
    const create = vi.spyOn(ProviderConnections.prototype, "create").mockImplementation(() => { throw stop; });
    const resume = ["chat", "--session", "work"];

    await expect(main(resume)).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "gpt-6.2-sol", undefined, undefined, true);
    await expect(main([...resume, "--standard-context"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "gpt-6.2-sol", undefined, undefined, false);
    await expect(main([...resume, "--model", "gpt-6-luna"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "gpt-6-luna", undefined, undefined, false);
    await expect(main([...resume, "--model", "gpt-6-luna", "--long-context"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "gpt-6-luna", undefined, undefined, true);
    await expect(main([...resume, "--provider", "chatgpt", "--long-context"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("chatgpt", "gpt-6.2-sol", undefined, undefined, false);
  });

  it("reuses legacy and current JSONL context in CLI requests without replaying tools", async () => {
    const home = await mkdtemp(join(tmpdir(), "sancho-cli-reopen-"));
    const cwd = join(home, "workspace");
    await mkdir(cwd);
    vi.stubEnv("SANCHO_HOME", home);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(ProviderConnections.prototype, "verifyConnected").mockResolvedValue(undefined);
    const respond = vi.fn<(request: ProviderRequest) => Promise<ProviderTurn>>()
      .mockResolvedValue({ text: "fixture answer", outputItems: [], toolCalls: [] });
    vi.spyOn(ProviderConnections.prototype, "create").mockReturnValue({ model: "fixture", reasoningEffort: undefined,
      setModel: vi.fn(), setReasoningEffort: vi.fn(), listModels: vi.fn(), respond });
    const sessionId = "cli-reopen";
    const journal = new FileEventJournal({ sessionId, directory: join(home, "sessions") });
    const append = (type: AgentJournalEventType, details: Record<string, unknown>) => journal.append({
      version: 1, id: type, sessionId, type, timestamp: new Date().toISOString(), details,
    });

    try {
      await append("session_started", { cwd: await realpath(cwd) });
      await append("context_compacted", { input: [{ role: "developer", content: [{ type: "input_text", text: "fixture summary" }] }],
        summary: { text: "fixture summary" }, removedItems: 1 });
      await append("user_message", { message: "legacy retained prompt" });
      const call = { callId: "previous-read", name: "read_file", rawArguments: "{}", arguments: {} };
      await append("assistant_turn", { outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: "{}" }],
        toolCalls: [call], text: "" });
      await append("tool_execution_completed", { callId: call.callId, ok: true, result: { ok: true, output: "recorded result" } });
      for (const prompt of ["first new prompt", "second new prompt"]) {
        await main(["run", prompt, "--cwd", cwd, "--session", sessionId]);
      }
      expect(respond.mock.calls).toHaveLength(2);
      for (const [request] of respond.mock.calls) {
        expect(request.input.filter(item => JSON.stringify(item).includes("legacy retained prompt"))).toHaveLength(1);
        expect(request.input.filter(item => JSON.stringify(item).includes("fixture summary"))).toHaveLength(1);
        expect(request.input).toContainEqual(expect.objectContaining({ type: "function_call", call_id: call.callId }));
        expect(request.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: call.callId,
          output: expect.stringContaining("recorded result") }));
      }
      expect(respond.mock.calls[1]![0].input.filter(item => JSON.stringify(item).includes("first new prompt"))).toHaveLength(1);
      expect((await journal.read()).filter(event => event.type === "tool_execution_completed")).toHaveLength(1);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("inherits the new-session default and gives explicit CLI options precedence", async () => {
    vi.stubEnv("SANCHO_MODEL", undefined);
    vi.spyOn(SettingsStore.prototype, "read").mockResolvedValue({
      version: 2,
      provider: "chatgpt",
      model: "old-default",
      newSessionDefault: { provider: "openai", model: "default-api-model", reasoningEffort: "high" },
      reasoningByModel: { "openai/default-api-model": "low", "openai/other-model": "medium" },
    });
    const stop = new Error("stop before opening a session");
    const create = vi.spyOn(ProviderConnections.prototype, "create").mockImplementation(() => { throw stop; });

    await expect(main(["chat"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "default-api-model", "high", undefined, false);
    await expect(main(["chat", "--reasoning", "auto"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "default-api-model", undefined, undefined, false);
    await expect(main(["chat", "--model", "other-model"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("openai", "other-model", "medium", undefined, false);
    await expect(main(["chat", "--provider", "chatgpt"])).rejects.toBe(stop);
    expect(create).toHaveBeenLastCalledWith("chatgpt", "gpt-6.2-sol", undefined, undefined, false);
  });

  it("relaunches network commands when an environment proxy needs enabling", () => {
    const environment = { https_proxy: "http://127.0.0.1:7890" };

    expect(shouldRelaunchWithEnvProxy([], environment, [], true)).toBe(true);
    expect(shouldRelaunchWithEnvProxy(["login"], environment, [], true)).toBe(true);
    expect(shouldRelaunchWithEnvProxy(["status"], environment, [], true)).toBe(false);
    expect(shouldRelaunchWithEnvProxy([], { ...environment, NODE_USE_ENV_PROXY: "1" }, [], true)).toBe(false);
    expect(shouldRelaunchWithEnvProxy([], environment, ["--use-env-proxy"], true)).toBe(false);
    expect(shouldRelaunchWithEnvProxy([], environment, [], false)).toBe(false);
  });
});
