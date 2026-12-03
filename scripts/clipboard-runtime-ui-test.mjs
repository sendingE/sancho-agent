import "./desktop-test-guard.mjs";
// Native pasteboard and product windows, dedicated CI only. Never personal data.
import { app, BrowserWindow, ipcMain, clipboard, ClipboardItem } from "electron";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir, release } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
assert.equal(process.env.GITHUB_ACTIONS, "true", "Native clipboard acceptance runs on a dedicated CI desktop");
assert.equal(process.env.SANCHO_QA_NATIVE_CLIPBOARD, "1", "Explicit native clipboard CI opt-in is required");
assert.equal(process.platform, "darwin"); assert.equal(process.arch, "arm64");
assert.equal(Number(release().split(".")[0]), 24, "Acceptance must exercise macOS 15");
const product = process.argv[2] ? resolve(process.argv[2]) : resolve(".");
const load = path => import(pathToFileURL(join(product, "dist", path)).href);
const root = await mkdtemp(join(tmpdir(), "sancho-native-clipboard-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.SANCHO_HOME = join(root, "home"); app.setPath("userData", join(root, "electron"));
let phase = "starting the workbench";
const deadline = setTimeout(() => { console.error(`Native clipboard acceptance timed out while ${phase}.`); app.exit(1); }, 120_000);
app.once("quit", () => clearTimeout(deadline));
const until = async (condition, description) => {
  for (let n = 0; n < 240; n++) {
    if (await condition()) return;
    await new Promise(done => setTimeout(done, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
};
async function main() {
  const { RuntimeHost } = await load("runtime-host/host.js");
  const { DesktopLayoutStore } = await load("desktop/layout-store.js");
  const { createInitialDesktopState } = await load("desktop/layout-state.js");
  const cwd = join(root, "workspace"); await mkdir(cwd);
  let done = false;
  const host = new RuntimeHost({ homeDirectory: process.env.SANCHO_HOME, defaultWorkspace: cwd,
    emit(method) { if (method === "turn/completed") done = true; },
    providerFactory: () => ({ model: "clipboard-fixture", setModel() {}, setReasoningEffort() {}, async respond() {
      const text = "Clipboard fixture response\n第二行 Unicode 🐕\n";
      return { text, toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] };
    } }),
  });
  const { session } = await host.request("session/create", { cwd });
  await host.request("turn/start", { sessionId: session.id, message: "Clipboard fixture prompt" });
  await until(() => done, "the fixture response");
  const original = await sharp({ create: { width: 28, height: 19, channels: 4, background: { r: 28, g: 100, b: 202, alpha: 1 } } }).png().toBuffer();
  const jpeg = await sharp(original).jpeg().withExif({ IFD0: { ImageDescription: "Synthetic original" } }).toBuffer();
  const saved = await host.request("context/save", { kind: "image", title: "synthetic-original.jpg", base64: jpeg.toString("base64"), mimeType: "image/jpeg" });
  await host.shutdown();
  const layout = createInitialDesktopState(cwd); layout.nativeWindows[0].windows[0].root.sessionId = session.id;
  layout.nativeWindows[0].windows[0].root.draft = "Preserve this draft; do not send."; layout.contextTray = { open: true };
  await new DesktopLayoutStore().save(layout);
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, channel === "sancho:request" ? async (event, method, params) => {
    if (method === "models/list") return { models: [] };
    if (["turn/start", "turn/steer", "turn/queue"].includes(method)) throw new Error("No model requests during native clipboard acceptance");
    const result = await listener(event, method, params);
    return method === "initialize" ? { ...result, auth: { loggedIn: true, email: "fixture@example.invalid" } } : result;
  } : listener);
  await load("desktop/main.js");
  let workspace, tray;
  await until(() => {
    const windows = BrowserWindow.getAllWindows();
    workspace = windows.find(window => window.webContents.getURL().includes("/renderer/index.html"));
    tray = windows.find(window => window.webContents.getURL().includes("/renderer/context-tray.html"));
    return Boolean(workspace && tray);
  }, "the workbench and Context Tray windows to navigate");
  const js = code => workspace.webContents.executeJavaScript(code), tj = code => tray.webContents.executeJavaScript(code);
  await until(() => js("!!window.sancho?.copyText && !!document.querySelector('.pane-prompt')").catch(() => false), "the workbench composer");
  await until(() => tj("!!window.sancho?.desktopCommand && !!document.querySelector('#context-clips')").catch(() => false), "the Context Tray");
  const checks = [];
  phase = "checking the native clipboard";
  const text = "  Synthetic text\n中文 🐕\n";
  await js(`window.sancho.copyText(${JSON.stringify(text)})`);
  assert.equal(await clipboard.readText(), text); checks.push("ordinary copy waits for native write and preserves Unicode/whitespace");
  await js(`window.sancho.desktopCommand('buffer_save',{text:${JSON.stringify("Durable clipboard history\n")},name:'Native fixture'})`);
  assert.equal(await clipboard.readText(), "Durable clipboard history\n");
  assert.ok((await js("window.sancho.desktopCommand('buffer_list')")).some(item => item.text === "Durable clipboard history\n"));
  checks.push("explicit copy persists history and acknowledges the native clipboard write");
  await clipboard.writeText(text);
  await tj("window.sancho.desktopCommand('context_paste')");
  assert.ok((await tj("window.sancho.request('context/list')")).some(item => item.text === text));
  await clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(original)], { type: "image/png" }), "text/plain": "prefer image" })]);
  const pasted = await tj("window.sancho.desktopCommand('context_paste')");
  assert.ok(pasted.image); assert.equal(pasted.kind, "image");
  const asset = join(process.env.SANCHO_HOME, "context-tray/assets", pasted.image.assetId + ".bin");
  const pixels = await sharp(await readFile(asset)).ensureAlpha().raw().toBuffer(), expected = await sharp(original).ensureAlpha().raw().toBuffer();
  assert.deepEqual(pixels, expected); checks.push("native paste saves actual text/image pixels, preferring image when both are offered");
  await tj(`window.sancho.desktopCommand('context_media',{action:'copy',id:${JSON.stringify(saved.id)}})`);
  const imageItem = (await clipboard.read()).find(item => item.types.includes("image/png")); assert.ok(imageItem);
  const imageBlob = await imageItem.getType("image/png");
  assert.deepEqual(await sharp(Buffer.from(await imageBlob.arrayBuffer())).ensureAlpha().raw().toBuffer(), await sharp(jpeg).ensureAlpha().raw().toBuffer());
  assert.deepEqual(await readFile(join(process.env.SANCHO_HOME, "context-tray/assets", saved.image.assetId + ".bin")), jpeg);
  checks.push("image copy uses native PNG clipboard while original JPEG bytes/metadata stay intact");
  phase = "checking keyboard copy mode";
  tray.hide();
  workspace.show(); workspace.focus();
  await until(() => workspace.isFocused(), "the workbench to gain focus");
  workspace.webContents.focus();
  await until(() => js("document.querySelector('.message.assistant .message-content')?.textContent.includes('Clipboard fixture response')"), "the fixture transcript");
  await js("document.querySelector('.pane-prompt').focus()");
  await until(() => js("document.hasFocus() && document.activeElement?.matches('.pane-prompt') && !!document.querySelector('.agent-pane[data-sync-status=synced]')"), "the synchronized composer to gain focus");
  const key = async (keyCode, modifiers = []) => { workspace.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers }); workspace.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers }); await new Promise(done => setTimeout(done, 40)); };
  await key("b", ["control"]);
  await until(() => js("document.querySelector('#prefix-state')?.classList.contains('armed')"), "the copy-mode keyboard prefix");
  await key("[");
  await until(() => js("!!document.querySelector('.copy-surface')"), "copy mode to open");
  await key("g"); const line = await js("document.querySelector('.copy-text-line[data-row=\"0\"]').textContent");
  await key("V", ["shift"]); await key("Enter"); await until(() => js("!document.querySelector('.copy-surface')"), "copy mode to close");
  const copied = await clipboard.readText(); assert.equal(copied.trimEnd(), line.trimEnd());
  assert.ok((await js("window.sancho.desktopCommand('buffer_list')")).some(item => item.text === copied));
  assert.equal(await js("document.querySelector('.pane-prompt').value"), "Preserve this draft; do not send.");
  checks.push("real Ctrl+B [ / vi selection copies through Main into native clipboard and durable history without changing draft");
  await clipboard.clear();
  await assert.rejects(tj("window.sancho.desktopCommand('context_paste')"), /clipboard|剪贴板/i);
  checks.push("empty native clipboard reports an error without a successful save");
  await mkdir("build/qa", { recursive: true });
  await writeFile("build/qa/clipboard-runtime-results.json", JSON.stringify({ platform: process.platform, architecture: process.arch, darwin: release(), versions: process.versions, packaged: product.endsWith(".asar"), checks, scope: "Dedicated CI macOS15 real clipboard/windows/input; synthetic files and provider fixture; no account/model requests" }, null, 2) + "\n");
  phase = "waiting for the application to quit";
  console.log("Native clipboard checks passed. Waiting for application shutdown.");
  app.quit();
}
main().catch(async error => {
  console.error(error);
  try { if (app.isReady()) await clipboard.clear(); } finally { app.exit(1); }
});
