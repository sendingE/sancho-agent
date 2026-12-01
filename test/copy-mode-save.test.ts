import { expect, it, vi } from "vitest";
import { CopyModeView } from "../src/desktop/renderer/copy-mode.js";
import { CopyTextModel } from "../src/desktop/copy-model.js";

// Exercise the real copy action without constructing a DOM or opening a window.
function view(save: (text: string, append: boolean) => Promise<void | { copied: boolean }>) {
  const model = new CopyTextModel("saved selection");
  model.apply("select-line");
  const instance = Object.assign(Object.create(CopyModeView.prototype), {
    model, busy: false, closed: false, status: { textContent: "" },
    options: { save, error: vi.fn() }, paint: vi.fn(), close: vi.fn(),
  });
  return instance as CopyModeView & { status: { textContent: string }; busy: boolean; options: { error: ReturnType<typeof vi.fn> } };
}

it("waits for the system copy to complete before returning to the chat", async () => {
  let finish!: (value: { copied: boolean }) => void;
  const save = vi.fn(() => new Promise<{ copied: boolean }>(done => { finish = done; }));
  const instance = view(save), copying = instance.perform("copy-pipe-and-cancel");
  expect(save).toHaveBeenCalledWith("saved selection", false);
  expect(instance.close).not.toHaveBeenCalled();
  finish({ copied: true }); await copying;
  expect(instance.close).toHaveBeenCalledOnce();
});

it("keeps the selection and reports local persistence when a newer copy supersedes it", async () => {
  const instance = view(async () => ({ copied: false }));
  await instance.perform("copy-pipe-and-cancel");
  expect(instance.close).not.toHaveBeenCalled();
  expect(instance.model.selectedText()).toBe("saved selection");
  expect(instance.status.textContent).toContain("Saved to the local buffer");
  expect(instance.status.textContent).toContain("newer copy");
});

it("keeps the selection on a rejected save and forwards the error", async () => {
  const error = new Error("clipboard unavailable"), instance = view(async () => { throw error; });
  await instance.perform("copy-pipe-and-cancel");
  expect(instance.close).not.toHaveBeenCalled();
  expect(instance.options.error).toHaveBeenCalledWith(error);
  expect(instance.model.selectedText()).toBe("saved selection");
  expect(instance.status.textContent).toContain("Could not save");
});
