import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { AgentRunOptions, ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import type { InteractiveModelProvider } from "../src/providers/connected-provider.js";
import { MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { TerminalUi } from "../src/ui/terminal-ui.js";
import { waitForCliChild } from "../src/ui/cli-signals.js";

const cwd = fileURLToPath(new URL("..", import.meta.url));
function capture() {
  let text = "";
  const output = new Writable({ write(chunk, _encoding, done) { text += String(chunk); done(); } });
  return { output, get text() { return text; } };
}
async function seed(journal: MemoryEventJournal) {
  const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
  await controller.appendUserMessage("old ".repeat(5_000));
  for (let i = 0; i < 10; i++) await controller.appendUserMessage(`recent-${i}`);
}

describe("C04 terminal lifecycle", () => {
  it.each(["SIGINT", "SIGTERM"] as const)("%s waits for cancellation persistence, cleans listeners and returns a signal exit code", async signal => {
    const child = await signalChild(signal);
    expect(child.signal).toBe(null);
    expect(child.code).toBe(signal === "SIGINT" ? 130 : 143);
    expect(child.stderr).toBe("");
    expect(child.stdout).toContain("Stopping. Waiting for the current request");
    expect(child.stdout).toContain("Execution stopped");
    expect(child.stdout.indexOf("PERSISTED_ABORT")).toBeLessThan(child.stdout.indexOf("Execution stopped"));
    expect(child.stdout).toContain('"phase":"aborted"');
    expect(child.stdout).toContain('"listenersRestored":true');
    expect(child.stdout).toContain('"calls":1');
  });

  it("does not hide a persistence failure behind a requested CLI stop", async () => {
    const child = await signalChild("SIGINT", true);
    expect(child.code).toBe(1);
    expect(child.signal).toBe(null);
    expect(child.stdout).toContain("JournalWriteError");
    expect(child.stdout).not.toContain("Execution stopped");
    expect(child.stdout).toContain('"listenersRestored":true');
  });

  it("keeps the CLI-owned signal scope alive through outer cleanup after the run settles", async () => {
    const child = await signalChild("SIGINT", false, false, false, true);
    expect(child.signal).toBe(null);
    expect(child.code).toBe(130);
    expect(child.stdout).toContain("CLEANUP_STARTED");
    expect(child.stdout).toContain("CLEANUP_DONE");
    expect(child.stdout).toContain('"listenersRestored":true');
  });

  it.each(["SIGINT", "SIGTERM"] as const)("forwards %s through the proxy relaunch parent and preserves child cleanup and exit status", async signal => {
    const child = await signalChild(signal, false, true);
    expect(child.signal).toBe(null);
    expect(child.code).toBe(signal === "SIGINT" ? 130 : 143);
    expect(child.stdout).toContain("PERSISTED_ABORT");
    expect(child.stdout).toContain('"listenersRestored":true');
    expect(child.stdout).toContain("PARENT_LISTENERS_RESTORED=true");
  });

  it.each(["SIGINT", "SIGTERM"] as const)("TUI receives external %s and finishes cancellation before closing", async signal => {
    const child = await signalChild(signal, false, false, true);
    expect(child.signal).toBe(null);
    expect(child.code).toBe(signal === "SIGINT" ? 0 : 143);
    expect(child.stdout).toContain("PERSISTED_ABORT");
    expect(child.stdout).toContain('"listenersRestored":true');
    expect(child.stdout.indexOf("PERSISTED_ABORT")).toBeLessThan(child.stdout.indexOf("Execution stopped"));
  });

  it("distinguishes proxy child startup failure and removes forwarding handlers", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const child = spawn("/sancho-c04-nonexistent-cli", [], { stdio: "ignore" });
    await expect(waitForCliChild(child)).rejects.toMatchObject({ code: "ENOENT" });
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });

  it("preserves an ordinary proxy child's exit status", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const child = spawn(process.execPath, ["-e", "process.exitCode = 42"], { stdio: "ignore" });
    await expect(waitForCliChild(child)).resolves.toBe(42);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });

  it.each([false, true])("removes CLI signal handlers after an ordinary operation (failure=%s)", async fail => {
    const counts = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const error = new Error("ordinary failure");
    const loop = { run: async () => { if (fail) throw error; return { text: "done", iterations: 1 }; } } as unknown as AgentLoop;
    const ui = new TerminalUi({ output: capture().output });
    if (fail) await expect(ui.runOnce(loop, "go")).rejects.toBe(error);
    else await ui.runOnce(loop, "go");
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(counts);
    ui.close();
  });

  it("renders automatic compaction completion and the resumed request separately", async () => {
    const out = capture();
    const loop = { run: async (_prompt: string, events: AgentRunOptions) => {
      events.onActivity?.({ phase: "compacting" });
      events.onCompaction?.({ operationId: "auto-1", status: "running", trigger: "threshold" });
      events.onActivity?.({ phase: "retrying", purpose: "summary", attempt: 2, delayMs: 200 });
      events.onActivity?.({ phase: "compacting" });
      events.onCompaction?.({ operationId: "auto-1", status: "completed", trigger: "threshold", saved: true });
      events.onActivity?.({ phase: "waiting_model" });
      events.onTextDelta?.("normal answer");
      return { text: "normal answer", iterations: 1 };
    } } as unknown as AgentLoop;
    const ui = new TerminalUi({ output: out.output });
    await ui.runOnce(loop, "go");
    expect(out.text).toContain("Automatic compaction · Context compacted");
    expect(out.text).toContain("Retrying the summary request (attempt 2)");
    expect(out.text.indexOf("Context compacted")).toBeLessThan(out.text.indexOf("Waiting for the model"));
    expect(out.text.indexOf("Waiting for the model")).toBeLessThan(out.text.indexOf("normal answer"));
    ui.close();
  });

  it.each(["completed", "failed"] as const)("reports a saved summary truthfully when stop arrives during persistence (%s)", async status => {
    const out = capture();
    const loop = { run: async (_prompt: string, events: AgentRunOptions) => {
      events.onActivity?.({ phase: "stopping" });
      events.onTextDelta?.("late ignored output");
      events.onCompaction?.({ operationId: "manual-1", status, trigger: "manual", saved: true, stopped: true });
      return { text: "", iterations: 1 };
    } } as unknown as AgentLoop;
    const ui = new TerminalUi({ output: out.output });
    await ui.runOnce(loop, "go");
    expect(out.text).toContain(status === "completed" ? "The summary was saved and execution stopped" : "The summary was saved, but compaction could not finish");
    expect(out.text).not.toContain("Compaction cancelled");
    expect(out.text).not.toContain("late ignored output");
    ui.close();
  });

  it("queues ordinary TUI input during manual compaction and after stopping without losing it", async () => {
    const journal = new MemoryEventJournal("c04-terminal-queue"); await seed(journal);
    const input = new PassThrough(), out = capture();
    let calls = 0;
    const provider: ModelProvider = { model: "fixture", async respond(request: ProviderRequest) {
      calls++;
      return new Promise<ProviderTurn>((_resolve, reject) => request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true }));
    } };
    const loop = new AgentLoop({ provider, journal, cwd, sessionId: journal.sessionId, approve: async () => false });
    await loop.initialize();
    const ui = new TerminalUi({ input, output: out.output });
    const chat = ui.chat(loop, provider as InteractiveModelProvider, cwd);
    try {
      input.write("/compact keep paths\n");
      await vi.waitFor(() => expect(calls).toBe(1));
      input.write("first queued input\n");
      await vi.waitFor(() => expect(out.text).toContain("It does not change the current summary request"));
      input.write("/cancel\n");
      await vi.waitFor(() => expect(loop.isRunning).toBe(false));
      expect(out.text).toContain("Execution stopped");
      input.write("second queued input\n");
      await vi.waitFor(() => expect(loop.pendingInputs()).toHaveLength(2));
      expect(loop.pendingInputs().map(item => item.text)).toEqual(["first queued input", "second queued input"]);
      expect(out.text).toContain("The queue is paused. The message was kept");
      expect(calls).toBe(1);
      expect(loop.state().queuePaused).toBe(true);
    } finally { input.write("/exit\n"); await chat; await loop.dispose(); }
  });
});

async function signalChild(signal: "SIGINT" | "SIGTERM", failSave = false, relay = false, interactive = false, cleanupGate = false) {
  // Real OS signals target only this isolated child. No account, files, network or tool execution.
  const source = `
    import {AgentLoop} from "./src/core/agent-loop.ts";
    import {MemoryEventJournal} from "./src/runtime/event-journal.ts";
    import {SessionController} from "./src/runtime/session-controller.ts";
    import {TerminalUi} from "./src/ui/terminal-ui.ts";
    import {CliInterruptedError,listenForCliSignals} from "./src/ui/cli-signals.ts";
    import {PassThrough} from "node:stream";
    const counts=[process.listenerCount("SIGINT"),process.listenerCount("SIGTERM")];
    const journal=new MemoryEventJournal("c04-signal-child");
    const controller=new SessionController({sessionId:journal.sessionId,cwd:process.cwd(),journal});
    await controller.appendUserMessage("old ".repeat(5000));
    for(let i=0;i<10;i++) await controller.appendUserMessage("recent-"+i);
    const append=journal.append.bind(journal);
    journal.append=async record=>{
      if(record.type==="run_aborted") {
        await new Promise(resolve=>setTimeout(resolve,35));
        if(${failSave}) throw Object.assign(new Error("simulated disk failure"),{code:"EIO"});
        await append(record); console.log("PERSISTED_ABORT"); return;
      }
      await append(record);
    };
    let calls=0;
    const provider={model:"fixture",async respond(request){
      calls++;console.log("PROVIDER_READY");
      return new Promise((resolve,reject)=>{
        const keepAlive=setInterval(()=>{},1000);
        request.signal.addEventListener("abort",()=>{
          clearInterval(keepAlive); setTimeout(()=>reject(request.signal.reason),35);
        },{once:true});
      });
    }};
    const loop=new AgentLoop({provider,journal,sessionId:journal.sessionId,cwd:process.cwd(),approve:async()=>false,maxContextCharacters:3000});
    const input=new PassThrough();
    const ui=new TerminalUi(${interactive ? "{input}" : ""});
    const signalScope=${cleanupGate}?listenForCliSignals(reason=>loop.cancel(undefined,reason.message)):undefined;
    try{
      if(${interactive}) {
        const chat=ui.chat(loop,provider,process.cwd());
        input.write("continue\\n");
        const poll=setInterval(()=>{if(${JSON.stringify(signal)}==="SIGINT"&&!loop.isRunning&&loop.state().queuePaused)input.write("/exit\\n");},20);
        try{await chat;}finally{clearInterval(poll);}
      } else await ui.runOnce(loop,"continue",signalScope);
    }
    catch(error){console.log("ERROR_NAME="+error.name);process.exitCode=error instanceof CliInterruptedError?error.exitCode:1;}
    finally{
      if(${cleanupGate}){console.log("CLEANUP_STARTED");await new Promise(resolve=>setTimeout(resolve,100));console.log("CLEANUP_DONE");}
      try{await loop.dispose();}catch(error){console.log("CLEANUP_ERROR="+error.name);process.exitCode=1;}
      ui.close();signalScope?.dispose();
      console.log(JSON.stringify({phase:loop.state().phase,calls,listenersRestored:counts[0]===process.listenerCount("SIGINT")&&counts[1]===process.listenerCount("SIGTERM")}));
    }
  `;
  const entrySource = relay ? `
    import {spawn} from "node:child_process";
    import {waitForCliChild} from "./src/ui/cli-signals.ts";
    const before=[process.listenerCount("SIGINT"),process.listenerCount("SIGTERM")];
    const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",${JSON.stringify(source)}],{stdio:"inherit",env:{...process.env,NODE_USE_ENV_PROXY:"1"}});
    process.exitCode=await waitForCliChild(child);
    console.log("PARENT_LISTENERS_RESTORED="+(before[0]===process.listenerCount("SIGINT")&&before[1]===process.listenerCount("SIGTERM")));
  ` : source;
  return new Promise<{ stdout: string; stderr: string; code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", entrySource], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", sent = false, sentDuringCleanup = false;
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Signal child timed out: ${stdout} ${stderr}`)); }, 7_000);
    child.stdout.on("data", chunk => {
      stdout += String(chunk);
      if (!sent && stdout.includes("PROVIDER_READY")) { sent = true; child.kill(signal); }
      if (cleanupGate && !sentDuringCleanup && stdout.includes("CLEANUP_STARTED")) { sentDuringCleanup = true; child.kill(signal); }
    });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    child.on("error", error => { clearTimeout(timeout); reject(error); });
    child.on("close", (code, receivedSignal) => { clearTimeout(timeout); resolve({ stdout, stderr, code, signal: receivedSignal }); });
  });
}
