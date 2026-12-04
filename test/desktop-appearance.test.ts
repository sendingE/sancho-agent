import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppearanceStore, DesktopAppearance, type Appearance } from "../src/desktop/appearance.js";
import { watchAppearance } from "../src/desktop/renderer/appearance.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

it("stores appearance independently of layouts and falls back to the system for invalid disk state", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "sancho-appearance-")));
  homes.push(home);
  const store = new AppearanceStore(home);
  expect(await store.read()).toBe("system");
  await store.write("mocha");
  expect(store.filePath).toBe(join(home, "ui", "appearance.json"));
  expect(JSON.parse(await readFile(store.filePath, "utf8"))).toEqual({ preference: "mocha" });
  await writeFile(join(home, "ui", "layout.json"), JSON.stringify({ restored: true, theme: "light" }));
  expect(await new AppearanceStore(home).read()).toBe("mocha");
  for (const invalid of ["{", "null", "{\"preference\":\"ice\"}"]) {
    await writeFile(store.filePath, invalid);
    expect(await store.read()).toBe("system");
    expect(await readFile(store.filePath, "utf8")).toBe(invalid);
  }
});

it("switches native sources, tracks OS changes in system mode, and emits only stable effective states", async () => {
  const write = vi.fn(async () => {});
  const changes: Appearance[] = [];
  let osDark = false;
  let themeSource: "system" | "light" | "dark" = "system";
  const native = {
    get themeSource() { return themeSource; },
    set themeSource(value) { themeSource = value; controller.systemUpdated(); },
    get shouldUseDarkColors() { return themeSource === "dark" || (themeSource === "system" && osDark); },
  };
  const controller = new DesktopAppearance({ read: async () => "system", write }, native, appearance => changes.push(appearance));
  await controller.initialize();
  expect(controller.current).toEqual({ preference: "system", effective: "light", dark: false });
  osDark = true;
  controller.systemUpdated();
  expect(controller.current).toEqual({ preference: "system", effective: "dark", dark: true });
  await controller.set("nord");
  expect(native.themeSource).toBe("dark");
  osDark = false;
  controller.systemUpdated();
  expect(controller.current).toEqual({ preference: "nord", effective: "nord", dark: true });
  await controller.set("system");
  expect(native.themeSource).toBe("system");
  expect(changes).toEqual([
    { preference: "system", effective: "dark", dark: true },
    { preference: "nord", effective: "nord", dark: true },
    { preference: "system", effective: "light", dark: false },
  ]);
  expect(write.mock.calls).toHaveLength(2);
});

it("serializes writes, keeps the old appearance on failure and accepts a later change", async () => {
  const write = vi.fn(async () => {});
  let rejectFirst!: (error: Error) => void;
  write.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
  const changed = vi.fn();
  const native = { themeSource: "system" as const, shouldUseDarkColors: false };
  const controller = new DesktopAppearance({ read: async () => "system", write }, native, changed);
  await controller.initialize();
  const first = expect(controller.set("dark")).rejects.toThrow("disk unavailable");
  const second = controller.set("gruvbox");
  await Promise.resolve();
  expect(write.mock.calls).toHaveLength(1);
  expect(controller.current.preference).toBe("system");
  expect(changed).not.toHaveBeenCalled();
  rejectFirst(new Error("disk unavailable"));
  await first;
  expect(await second).toEqual({ preference: "gruvbox", effective: "gruvbox", dark: true });
  await controller.flush();
  expect(changed).toHaveBeenCalledOnce();
  expect(native.themeSource).toBe("dark");
});

it("applies the launch theme and uses live changes ahead of a delayed startup query", async () => {
  const root = { dataset: {}, style: {}, ownerDocument: { defaultView: { location: { search: "?appearance=system&theme=dark" } } } } as unknown as HTMLElement;
  let query!: (value: unknown) => void;
  let listener!: (message: { method: string; params?: unknown }) => void;
  const remove = vi.fn();
  const changed = vi.fn();
  const unwatch = watchAppearance({
    desktopCommand: vi.fn(() => new Promise(resolve => { query = resolve; })),
    onNotification(subscription) { listener = subscription; return remove; },
  }, changed, root);
  expect(root.dataset.theme).toBe("dark");
  expect(root.style.colorScheme).toBe("dark");
  listener({ method: "desktop/appearance", params: { preference: "mocha", effective: "mocha", dark: true } });
  query({ preference: "system", effective: "light", dark: false });
  await Promise.resolve();
  expect(root.dataset.theme).toBe("mocha");
  listener({ method: "desktop/appearance", params: { preference: "system", effective: "nord", dark: true } });
  expect(root.dataset.theme).toBe("mocha");
  listener({ method: "desktop/appearance", params: { preference: "light", effective: "light", dark: false } });
  expect(root.dataset.theme).toBe("light");
  expect(root.style.colorScheme).toBe("light");
  unwatch();
  expect(remove).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledTimes(3);
});
