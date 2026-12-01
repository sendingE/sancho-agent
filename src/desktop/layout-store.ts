import { chmod, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import {
  createInitialDesktopState,
  parseDesktopLayoutState,
  type DesktopLayoutState,
} from "./layout-state.js";
import { listPanes } from "./layout-state.js";
import { validateKeyboardSettings,type KeyboardSettings } from "./shortcuts.js";
import { redactLogText } from "../security/log-redaction.js";
import { isDesktopLanguage, t, type DesktopLanguage } from "./i18n.js";

export class DesktopLayoutStore {
  static readonly maximumSnapshots = 192;
  readonly directory: string;
  readonly snapshotsDirectory: string;
  readonly filePath: string;
  private writeTail: Promise<void> = Promise.resolve();

  constructor(homeDirectory = resolveSanchoHome()) {
    this.directory = join(homeDirectory, "ui");
    this.snapshotsDirectory = join(this.directory, "snapshots");
    this.filePath = join(this.directory, "layout.json");
  }

  async read(defaultCwd: string): Promise<DesktopLayoutState> {
    const current = await this.readOne(this.filePath);
    if (current) return current;
    try {
      const names = (await readdir(this.snapshotsDirectory))
        .filter((name) => /^layout-\d{8}T\d{6}-[A-Za-z0-9_-]+\.json$/.test(name))
        .sort()
        .reverse();
      for (const name of names) {
        const snapshot = await this.readOne(join(this.snapshotsDirectory, name));
        if (snapshot) return snapshot;
      }
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
    return createInitialDesktopState(defaultCwd);
  }

  async readLanguage(): Promise<DesktopLanguage | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(join(this.directory, "language.json"), "utf8"));
      if (typeof value === "object" && value !== null && "language" in value && isDesktopLanguage(value.language)) return value.language;
      return undefined;
    } catch (error) {
      if (isNodeError(error, "ENOENT") || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  async saveLanguage(language: DesktopLanguage): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.writeAtomic(join(this.directory, "language.json"), { language });
  }

  save(state: DesktopLayoutState, options: { snapshot?: boolean } = {}): Promise<void> {
    const copy = structuredClone({ ...state, updatedAt: new Date().toISOString() });
    const operation = this.writeTail.then(async () => {
      // Filter before opening any file. Failure rejects the save; the main
      // process retains its live draft and reports the existing layout error.
      for (const window of [...copy.nativeWindows.flatMap(native => native.windows), ...(copy.closedViews ?? []).map(closed => closed.view)]) {
        window.name = redactLogText(window.name);
        for (const pane of listPanes(window.root)) {
          pane.draft = redactLogText(pane.draft);
          for (const view of Object.values(pane.sessionViews ?? {})) view.draft = redactLogText(view.draft);
        }
      }
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await chmod(this.directory, 0o700);
      await this.writeAtomic(this.filePath, copy);
      if (options.snapshot) {
        await mkdir(this.snapshotsDirectory, { recursive: true, mode: 0o700 });
        await chmod(this.snapshotsDirectory, 0o700);
        const timestamp = copy.updatedAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "");
        const snapshotPath = join(this.snapshotsDirectory, `layout-${timestamp}-${crypto.randomUUID()}.json`);
        await this.writeAtomic(snapshotPath, copy);
        await this.pruneSnapshots();
      }
    });
    this.writeTail = operation.catch(() => undefined);
    return operation;
  }
  async readKeyboardSettings():Promise<KeyboardSettings>{
    await this.writeTail;
    const value:unknown=JSON.parse(await readFile(this.filePath,"utf8"));
    if(!parseDesktopLayoutState(value))throw new Error(t("Saved layout or keyboard settings are invalid. Your current settings were kept.", "已保存的布局/键盘设置无效，当前配置已保留。"));
    const keyboard=(value as{keyboard?:unknown}).keyboard;return validateKeyboardSettings(keyboard===undefined?{}:keyboard);
  }
  async listSnapshots(): Promise<Array<{ name: string; updatedAt: string; tabs: number; panes: number }>> {
    let names: string[];
    try { names=await readdir(this.snapshotsDirectory); } catch(error){if(isNodeError(error,"ENOENT"))return[];throw error;}
    const result:Array<{name:string;updatedAt:string;tabs:number;panes:number}>=[];
    for(const name of names.filter(name=>/^layout-\d{8}T\d{6}-[A-Za-z0-9_-]+\.json$/.test(name)).sort().reverse()){
      const state=await this.readOne(join(this.snapshotsDirectory,name));if(!state)continue;
      const windows=state.nativeWindows.flatMap(n=>n.windows);result.push({name,updatedAt:state.updatedAt,tabs:windows.length,panes:windows.reduce((sum,w)=>sum+listPanes(w.root).length,0)});
    }
    return result;
  }
  async readSnapshot(name: string): Promise<DesktopLayoutState> {
    if(!/^layout-\d{8}T\d{6}-[A-Za-z0-9_-]+\.json$/.test(name))throw new Error(t("Invalid layout snapshot.", "无效的布局快照。"));
    const state=await this.readOne(join(this.snapshotsDirectory,name));if(!state)throw new Error(t("The layout snapshot is damaged or missing. Your current layout was kept.", "布局快照损坏或已经不存在，当前布局已保留。"));return state;
  }

  private async pruneSnapshots(): Promise<void> {
    const names = (await readdir(this.snapshotsDirectory))
      .filter((name) => /^layout-\d{8}T\d{6}-[A-Za-z0-9_-]+\.json$/.test(name))
      .sort()
      .reverse();
    for (const name of names.slice(DesktopLayoutStore.maximumSnapshots)) {
      await unlink(join(this.snapshotsDirectory, name));
    }
  }

  private async readOne(path: string): Promise<DesktopLayoutState | undefined> {
    try {
      return parseDesktopLayoutState(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if (isNodeError(error, "ENOENT") || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  private async writeAtomic(path: string, value: DesktopLayoutState | { language: DesktopLanguage }): Promise<void> {
    const temporaryPath = join(this.directory, `.ui-${process.pid}-${crypto.randomUUID()}.tmp`);
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      try {
        await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, path);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
