import "./desktop-test-guard.mjs";
// Run after pnpm build with pnpm exec electron scripts/team-panes-ui-test.mjs.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";
import { SettingsStore } from "../dist/config/settings-store.js";
import { createInitialDesktopState, listPanes } from "../dist/desktop/layout-state.js";
import { DesktopLayoutStore } from "../dist/desktop/layout-store.js";
import { FileEventJournal } from "../dist/runtime/event-journal.js";
import { SessionController } from "../dist/runtime/session-controller.js";
import { teamFixture as fixture } from "./fixtures/team-pane-runtime.mjs";

async function main() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-team-panes-ui-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const sessionDirectory = join(home, "sessions");
  const leaderId = randomUUID();
  const originalSpawn = childProcess.spawn;
  const productionHost = fileURLToPath(new URL("../dist/runtime-host/main.js", import.meta.url));
  const fixtureHost = fileURLToPath(new URL("./fixtures/team-pane-runtime.mjs", import.meta.url));
  let fixtureProcess;
  let runtimeDiagnostic = "";
  let rendererDiagnostic = async () => null;
  const deadline = setTimeout(() => {
    console.error("Team pane desktop test exceeded 45 seconds.", runtimeDiagnostic);
    fixtureProcess?.kill();
    app.exit(1);
  }, 45_000);
  deadline.unref();

  async function until(description, predicate) {
    let lastError;
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        const result = await predicate();
        if (result) return result;
      } catch (error) {
        lastError = error;
      }
      await delay(35);
    }
    const ui = await rendererDiagnostic().catch(() => null);
    throw new Error(`Timed out waiting for ${description}. UI: ${JSON.stringify(ui)}. Runtime: ${runtimeDiagnostic}`, { cause: lastError });
  }

  async function checkTeamPanes() {
    process.env.SANCHO_HOME = home;
    app.setPath("userData", join(root, "electron"));
    await mkdir(workspace);
    await writeFile(join(workspace, fixture.manualFile), fixture.manualFileContent);
    app.setPath("documents", workspace);
    const settings = new SettingsStore(home);
    await settings.setNewSessionDefault(fixture.defaultRoute);
    await settings.setSessionModel(leaderId, fixture.route.model, fixture.route.reasoningEffort, fixture.route.provider);
    const leaderJournal = new FileEventJournal({ sessionId: leaderId, directory: sessionDirectory });
    await new SessionController({ sessionId: leaderId, cwd: workspace, journal: leaderJournal }).initialize();
    const layout = createInitialDesktopState(workspace);
    const native = layout.nativeWindows[0];
    const tab = native.windows[0];
    const paneId = tab.root.id;
    tab.root.sessionId = leaderId;
    const layoutStore = new DesktopLayoutStore();
    await layoutStore.save(layout);
    await layoutStore.saveLanguage("en");

    childProcess.spawn = function (command, args, options) {
      if (command !== process.execPath || !Array.isArray(args) || resolve(args[0] ?? "") !== productionHost
          || options?.env?.ELECTRON_RUN_AS_NODE !== "1") return originalSpawn.apply(this, arguments);
      assert.equal(options.env.SANCHO_HOME, home);
      assert.ok(args.includes("--desktop-workbench"));
      fixtureProcess = originalSpawn.call(this, command, [fixtureHost, ...args.slice(1)], {
        ...options, env: { ...options.env, SANCHO_TEAM_UI_FIXTURE: "1" },
      });
      fixtureProcess.stderr.on("data", chunk => { runtimeDiagnostic += chunk.toString(); });
      return fixtureProcess;
    };
    syncBuiltinESMExports();
    await import("../dist/desktop/main.js");
    const window = await until("a real desktop window", () => BrowserWindow.getAllWindows()[0]);
    assert.ok(fixtureProcess?.pid, "the offline runtime child must be running before any chat is submitted");
    const js = source => window.webContents.executeJavaScript(source);
    const parent = `.agent-pane[data-pane-id="${paneId}"]`;
    const inParent = suffix => JSON.stringify(`${parent} ${suffix}`);
    const snapshot = () => js("window.sancho.desktopState()");
    rendererDiagnostic = () => js(`({
      panes: document.querySelectorAll(".agent-pane").length,
      active: document.querySelector(".agent-pane.active")?.dataset.paneId,
      approvals: document.querySelector(".approval-card")?.textContent,
      transcript: Array.from(document.querySelectorAll(".message")).map(item => item.textContent).slice(-10),
      model: document.querySelector(".composer-model")?.textContent,
      toast: document.querySelector("#toast")?.textContent,
    })`);
    const typeDraft = text => js(`(() => {
      const prompt = document.querySelector(${inParent(".pane-prompt")});
      prompt.focus();
      prompt.value = ${JSON.stringify(text)};
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    const send = async text => {
      await typeDraft(text);
      await until("a usable Send button", () => js(`!document.querySelector(${inParent(".send-button")}).disabled`));
      await js(`document.querySelector(${inParent(".send-button")}).click()`);
    };
    const findReply = (text, selector = ".message.assistant") => js(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
      .some(item => item.textContent.includes(${JSON.stringify(text)}))`);
    const waitForReply = text => until(`reply "${text}"`, () => findReply(text, `${parent} .message.assistant`));
    const awaitApproval = async (title, task) => {
      await until("the leader's visible approval card", () => js(`document.querySelector(${inParent(".approval-card")})?.getBoundingClientRect().height > 0`));
      assert.equal(await js(`document.querySelector(${inParent(".approval-card h3")}).textContent`), "Start this team pane?");
      assert.equal(await js(`document.querySelector(${inParent(".approval-command")}).textContent`), `${title}\n\n${task}`);
      assert.match(await js(`document.querySelector(${inParent(".approval-card")}).textContent`), /openai · fixture-pinned/);
      assert.deepEqual(await js(`Array.from(document.querySelectorAll(${inParent(".approval-actions button")})).map(button => button.textContent)`), ["Deny", "Allow Once"]);
    };
    const choose = async choice => {
      const current = inParent(`.approval-actions button[data-choice="${choice}"]`);
      await until(`the ${choice} action to be enabled`, () => js(`document.querySelector(${current})?.matches(":enabled")`));
      await js(`document.querySelector(${current}).click()`);
    };
    const chooseMode = async (mode, label) => {
      const select = inParent(".permission-preset select");
      await until("the leader's approval mode selector", () => js(`document.querySelector(${select})?.matches(":enabled")`));
      await js(`(() => {
        const preset = document.querySelector(${select});
        preset.value = ${JSON.stringify(mode)};
        preset.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await until(`the leader's ${label} mode`, () => js(`document.querySelector(${inParent(".pane-permissions summary")})?.textContent === ${JSON.stringify(label)}`));
    };

    await until("the leader composer", () => js(`Boolean(document.querySelector(${inParent(".pane-prompt")}))`));
    await until("the leader's approval mode selector", () => js(`document.querySelector(${inParent(".permission-preset select")})?.matches(":enabled")`));
    assert.deepEqual(await js(`Array.from(document.querySelector(${inParent(".permission-preset select")}).options).map(option => option.text)`), ["Manual", "Auto Edit", "Auto", "Full Allow"]);
    assert.equal(await js(`document.querySelector(${inParent(".pane-permissions summary")}).textContent`), "Manual");
    await send(fixture.manualReadRequest);
    for (const [title, target] of [["Allow reading this file?", fixture.manualFile], ["Allow listing this directory?", "."]]) {
      await until(title, () => js(`document.querySelector(${inParent(".approval-card h3")})?.textContent === ${JSON.stringify(title)}`));
      assert.equal(await js(`document.querySelector(${inParent(".approval-command")}).textContent`), target);
      assert.equal(await js(`document.querySelector(${inParent(".permission-preset select")}).disabled`), false);
      assert.deepEqual(await js(`Array.from(document.querySelectorAll(${inParent(".approval-actions button")})).map(button => button.dataset.choice)`), ["deny", "once"]);
      await choose("once");
    }
    await waitForReply(fixture.manualReadReply);

    await send(fixture.modeSwitchRequest);
    const heldApproval = await until("the pending Manual read approval", () => js(`(() => {
      const card = document.querySelector(${inParent(".approval-card")});
      return card?.querySelector("h3")?.textContent === "Allow reading this file?" ? card.dataset.approvalId : undefined;
    })()`));
    await chooseMode("auto-edit", "Auto Edit");
    assert.equal(await js(`document.querySelector(${inParent(".approval-card")})?.dataset.approvalId`), heldApproval);
    const permissions = await js(`window.sancho.request("session/permissions/get", { sessionId: ${JSON.stringify(leaderId)} })`);
    assert.equal(permissions.preset, "auto-edit");
    await choose("once");
    await waitForReply(fixture.modeSwitchReply);
    assert.equal(await js(`Boolean(document.querySelector(${inParent(".approval-card")}))`), false);

    await chooseMode("full-allow", "Full Allow");
    await send(fixture.parentHistory);
    await waitForReply(fixture.historyReply);
    await send(fixture.deniedRequest);
    await awaitApproval(fixture.deniedTitle, fixture.deniedTask);
    await choose("deny");
    await waitForReply(fixture.deniedReply);
    assert.equal(await js('document.querySelectorAll(".agent-pane").length'), 1);
    assert.deepEqual((await readdir(sessionDirectory)).filter(name => name.endsWith(".jsonl")), [`${leaderId}.jsonl`]);
    assert.ok(!(await leaderJournal.read()).some(record => record.type === "team_session"));
    console.log("Deny left one pane and created no worker session.");

    await send(fixture.approvedRequest);
    await awaitApproval(fixture.workerTitle, fixture.workerTask);
    assert.equal(await js('document.querySelectorAll(".agent-pane").length'), 1);
    await typeDraft(fixture.draft);
    await choose("once");
    await until("two visible team panes", () => js('document.querySelectorAll(".agent-pane").length === 2'));
    await waitForReply(fixture.leaderReply);
    await until("the completed delegation link", async () => (await leaderJournal.read())
      .some(record => record.type === "team_session" && record.details.phase === "admitted"));

    const state = (await snapshot()).state;
    assert.equal(state.nativeWindows.length, 1);
    const teamWindow = state.nativeWindows[0];
    assert.equal(teamWindow.id, native.id);
    assert.equal(teamWindow.windows.length, 1);
    const teamTab = teamWindow.windows[0];
    assert.equal(teamTab.id, tab.id);
    assert.equal(teamTab.activePaneId, paneId);
    assert.equal(teamTab.root.direction, "columns");
    const [leader, worker] = listPanes(teamTab.root);
    assert.equal(leader.id, paneId);
    assert.equal(leader.sessionId, leaderId);
    assert.equal(worker.cwd, workspace);
    assert.notEqual(worker.sessionId, leaderId);
    assert.equal(await js('document.querySelector(".agent-pane.active").dataset.paneId'), paneId);
    assert.equal(await js('document.activeElement.closest(".agent-pane")?.dataset.paneId'), paneId);
    assert.equal(await js(`document.querySelector(${inParent(".pane-prompt")}).value`), fixture.draft);
    const workerSelector = `.agent-pane[data-pane-id="${worker.id}"]`;
    await until("the worker's own visible reply", () => findReply(fixture.workerReply, `${workerSelector} .message.assistant`));
    assert.equal(await findReply(fixture.workerTask, `${workerSelector} .message.user`), true);
    assert.equal(await findReply(fixture.parentHistory, `${workerSelector} .message.user`), false);
    const workerPermissions = await js(`window.sancho.request("session/permissions/get", { sessionId: ${JSON.stringify(worker.sessionId)} })`);
    assert.equal(workerPermissions.preset, "manual");
    await until("the leader draft in the layout store", async () => {
      const saved = await layoutStore.read(workspace);
      return listPanes(saved.nativeWindows[0].windows[0].root)[0].draft === fixture.draft;
    });

    const workerJournal = new FileEventJournal({ sessionId: worker.sessionId, directory: sessionDirectory });
    const workerRecords = await workerJournal.read();
    const leaderRecords = await leaderJournal.read();
    const link = leaderRecords.find(record => record.type === "team_session" && record.details.phase === "admitted");
    assert.equal(link.details.childSessionId, worker.sessionId);
    assert.ok(workerRecords.some(record => record.type === "team_session" && record.details.parentSessionId === leaderId));
    assert.deepEqual(workerRecords.filter(record => record.type === "run_started").map(record => record.details.message), [fixture.workerTask]);
    assert.ok(workerRecords.some(record => record.type === "run_completed" && record.details.runId === link.details.runId));
    const collected = leaderRecords.find(record => record.type === "tool_execution_completed" && record.details.callId === "fixture-team-wait");
    assert.deepEqual(JSON.parse(collected.details.result.output), {
      childSessionId: worker.sessionId, runId: link.details.runId, status: "completed", text: fixture.workerReply,
    });
    const calls = (await readFile(join(home, fixture.callsFile), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const workerCalls = calls.filter(call => call.sessionId === worker.sessionId);
    assert.equal(workerCalls.length, 1);
    assert.deepEqual(workerCalls[0].input.filter(item => item.role === "user"), [
      { role: "user", content: [{ type: "input_text", text: fixture.workerTask }] },
    ]);
    assert.ok(calls.filter(call => call.sessionId === leaderId).some(call => JSON.stringify(call.input).includes(fixture.parentHistory)));
    assert.doesNotMatch(JSON.stringify(workerCalls), /purple notebook|Continue this leader draft/);
    const { provider, model, reasoningEffort, tools } = workerCalls[0];
    assert.deepEqual({ provider, model, reasoningEffort }, fixture.route);
    assert.ok(!tools.some(name => name.startsWith("team_")), "worker must not have nested team tools");
    assert.deepEqual((await settings.read()).newSessionDefault, fixture.defaultRoute);
    console.log("Manual required separate file and directory approvals. Switching to Auto Edit preserved the pending card and allowed the next listing. Full Allow retained team start approval and the worker started in Manual.");

    if (process.env.SANCHO_TEAM_UI_SCREENSHOT) {
      const screenshot = resolve(process.env.SANCHO_TEAM_UI_SCREENSHOT);
      await writeFile(screenshot, (await window.webContents.capturePage()).toPNG());
      console.log(`Saved team pane screenshot to ${screenshot}`);
    }
  }

  try {
    await checkTeamPanes();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    app.once("will-quit", event => {
      event.preventDefault();
      // Main has already had a chance to stop the fixture via its normal runtime handshake.
      fixtureProcess?.kill();
      void rm(root, { recursive: true, force: true }).finally(() => app.exit(process.exitCode ?? 0));
    });
    app.quit();
  }
}

void main().catch(error => {
  console.error(error);
  app.exit(1);
});
