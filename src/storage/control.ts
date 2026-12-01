import { randomUUID } from "node:crypto";
import { StorageMaintenance, type CleanupOptions, type CleanupPreview } from "./maintenance.js";
import { saveStoragePolicy } from "./policy.js";

/** User UI only; never registered as a model tool. Confirmation binds to a server-owned preview. */
export class StorageControl {
  private previews = new Map<string, { preview: CleanupPreview; options: CleanupOptions; expires: number }>();
  constructor(readonly maintenance: StorageMaintenance) {}
  async preview(options: CleanupOptions = {}) {
    if (options.includeReferenced !== undefined && typeof options.includeReferenced !== "boolean") throw new Error("Invalid includeReferenced option.");
    if (options.workspace !== undefined && (typeof options.workspace !== "string" || !options.workspace.trim())) throw new Error("Invalid workspace.");
    const preview = await this.maintenance.preview(options), token = randomUUID();
    for (const [id, item] of this.previews) if (item.expires < Date.now()) this.previews.delete(id);
    if (this.previews.size >= 20) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(token, { preview, options: { ...options }, expires: Date.now() + 10 * 60_000 });
    return { ...preview, token };
  }
  async clean(token: string, confirmed: boolean) {
    if (confirmed !== true) throw new Error("Explicit cleanup confirmation is required.");
    const item = this.previews.get(token);
    if (!item || item.expires < Date.now()) throw new Error("Cleanup preview expired; preview again.");
    this.previews.delete(token);
    return this.maintenance.clean(item.preview, item.options);
  }
  async configure(value: unknown) { return saveStoragePolicy(this.maintenance.home, value); }
}
