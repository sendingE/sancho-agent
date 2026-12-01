import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("shared desktop dialog frame (.app-dialog)", () => {
  it("keeps static toolbar, connection, and login dialogs on the shared header/body frame with accessible close buttons", async () => {
    const html = await readFile(resolve("src/desktop/renderer/index.html"), "utf8");
    for (const id of [
      "credentials-dialog",
      "connection-dialog",
      "login-dialog",
      "processes-dialog",
      "extensions-dialog",
    ]) {
      const pattern = new RegExp(`<dialog\\s+id="${id}"[^>]*class="[^"]*\\bapp-dialog\\b[^"]*"[^>]*>[\\s\\S]*?<header\\s+class="dialog-header">[\\s\\S]*?class="dialog-close"[^>]*data-close="${id}"`);
      expect(html, `${id} uses .app-dialog + .dialog-header + .dialog-close`).toMatch(pattern);
    }
  });

  it("defines bounded viewport constraints, flex header/body/footer layout, and stable connection-result height in styles.css", async () => {
    const css = await readFile(resolve("src/desktop/renderer/styles.css"), "utf8");
    expect(css).toMatch(/\.app-dialog\s*\{[^}]*max-height:\s*min\(780px,\s*calc\(100vh\s*-\s*48px\)\)/);
    expect(css).toMatch(/\.app-dialog\s*\{[^}]*overflow:\s*hidden/);
    expect(css).toMatch(/\.app-dialog\[open\]\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/);
    expect(css).toMatch(/\.dialog-body\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.dialog-footer\s*\{[^}]*flex-shrink:\s*0/);
    expect(css).toMatch(/\.app-dialog\s+#connection-result\s*\{[^}]*min-height:\s*52px/);
  });

  it("builds dynamic permission, storage, and backup dialogs via createDialogFrame without innerHTML", async () => {
    const frameSource = await readFile(resolve("src/desktop/renderer/dialog-frame.ts"), "utf8");
    expect(frameSource).not.toMatch(/\.innerHTML\s*=/);
    for (const file of ["permissions.ts", "storage.ts", "backup.ts"]) {
      const source = await readFile(resolve("src/desktop/renderer", file), "utf8");
      expect(source, file).toContain("createDialogFrame(");
      expect(source, file).not.toMatch(/\.innerHTML\s*=/);
    }
  });
});
