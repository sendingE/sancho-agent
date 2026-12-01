import { randomUUID } from "node:crypto";
import { BackupMaintenance, type BackupCleanupPreview } from "./maintenance.js";

/** Human controls only. A token binds confirmation to a server-owned inventory. */
export class BackupControl {
  private previews = new Map<string, { preview: BackupCleanupPreview; expires: number }>();
  constructor(readonly maintenance: BackupMaintenance) {}
  async preview(action: "prune" | "clear" = "prune", project?: string, exempt: ReadonlySet<string> = new Set()) {
    const preview = await this.maintenance.preview(action, project, exempt), token = randomUUID();
    for (const [id, value] of this.previews) if (value.expires < Date.now()) this.previews.delete(id);
    if (this.previews.size >= 20) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(token, { preview, expires: Date.now() + 10 * 60_000 });
    return { ...preview, token };
  }
  async clean(token: string, confirmed: boolean, exempt: ReadonlySet<string> = new Set()) {
    if (confirmed !== true) throw new Error("Backup cleanup requires explicit confirmation.");
    const value = this.previews.get(token);
    if (!value || value.expires < Date.now()) throw new Error("The cleanup preview has expired. Preview again.");
    this.previews.delete(token);
    return this.maintenance.clean(value.preview, exempt);
  }
}
