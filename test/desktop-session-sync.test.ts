import { describe, expect, it, vi } from "vitest";
import { SessionSynchronizer, SYNC_BUFFER_BYTES, SYNC_BUFFER_EVENTS, type SyncStatus } from "../src/desktop/session-sync.js";

const point = (sequence: number, snapshot = 1, runtimeId = "runtime") => ({ runtimeId, sequence, snapshot });
const snapshot = (sequence = 0, text = "", serial = 1, id = "a") => ({ session: { id }, sync: point(sequence, serial), text });
const event = (sequence: number, delta = "B", id = "a") => ({ method: "turn/text_delta", params: { sessionId: id, sync: point(sequence), delta } });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (cause: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function view() {
  let text = "", status: SyncStatus = "syncing";
  const diagnostic = vi.fn(), applied = vi.fn();
  const sync = new SessionSynchronizer<ReturnType<typeof snapshot>>({ runtimeId: () => "runtime",
    snapshot: value => { text = value.text; applied(value); },
    event: message => { text += (message.params as { delta: string }).delta; },
    status: value => { status = value; }, diagnostic });
  return { sync, diagnostic, applied, get text() { return text; }, get status() { return status; } };
}

describe("A07 per-pane state synchronization", () => {
  it("buffers updates during read and discards those already in the snapshot", async () => {
    const v = view(), read = deferred<ReturnType<typeof snapshot>>();
    const ready = v.sync.connect("a", () => read.promise);
    v.sync.accept(event(1, "A")); v.sync.accept(event(2, "B"));
    read.resolve(snapshot(1, "A")); expect(await ready).toBe(true);
    v.sync.accept(event(2, "B")); v.sync.accept(event(3, "C"));
    expect(v.text).toBe("ABC"); expect(v.status).toBe("synced");
  });
  it("ignores stale full snapshots and accepts a newer complete snapshot", async () => {
    const v = view(); await v.sync.connect("a", async () => snapshot(2, "AB", 2));
    v.sync.accept({ method: "session/updated", params: snapshot(1, "A", 10) });
    v.sync.accept({ method: "session/updated", params: snapshot(2, "old", 1) });
    expect(v.text).toBe("AB");
    v.sync.accept({ method: "session/updated", params: snapshot(8, "complete", 3) });
    v.sync.accept(event(9, "!")); expect(v.text).toBe("complete!");
  });
  it("ignores session/opened response mirrors", async () => {
    const v = view(); await v.sync.connect("a", async () => snapshot(0, "original"));
    v.sync.accept({ method: "session/opened", params: snapshot(9, "mirror", 4) });
    expect(v.text).toBe("original");
  });
  it("isolates two panes displaying the same session", async () => {
    const a = view(), b = view(), read = deferred<ReturnType<typeof snapshot>>();
    await a.sync.connect("a", async () => snapshot(0, ""));
    const ready = b.sync.connect("a", () => read.promise);
    for (const v of [a,b]) v.sync.accept(event(1, "A"));
    read.resolve(snapshot(1, "A")); await ready;
    for (const v of [a,b]) v.sync.accept(event(2, "B"));
    expect([a.text, b.text]).toEqual(["AB", "AB"]);
  });
  it("abandons old responses on session switch and close", async () => {
    const v = view(), old = deferred<ReturnType<typeof snapshot>>();
    const first = v.sync.connect("a", () => old.promise);
    await v.sync.connect("b", async () => snapshot(0, "B", 1, "b"));
    old.resolve(snapshot(0, "A")); expect(await first).toBe(false);
    v.sync.accept(event(1)); expect(v.text).toBe("B");
    const read = deferred<ReturnType<typeof snapshot>>(), pending = v.sync.connect("b", () => read.promise);
    v.sync.dispose(); read.resolve(snapshot(1, "closed", 2, "b")); expect(await pending).toBe(false); expect(v.text).toBe("B");
  });
  it("does not accept notifications from a previous Runtime", async () => {
    const v = view(); await v.sync.connect("a", async () => snapshot());
    const stale = event(1); stale.params.sync.runtimeId = "previous"; v.sync.accept(stale);
    expect(v.text).toBe(""); expect(v.status).toBe("synced");
    expect(v.diagnostic).toHaveBeenCalledWith(expect.objectContaining({ code: "foreign_runtime" }));
  });
  it("permits exactly 512 buffered events", async () => {
    const v = view(), read = deferred<ReturnType<typeof snapshot>>();
    const ready = v.sync.connect("a", () => read.promise);
    for (let n = 1; n <= SYNC_BUFFER_EVENTS; n++) v.sync.accept(event(n, "x"));
    read.resolve(snapshot()); expect(await ready).toBe(true); expect(v.text.length).toBe(512);
  });
  it.each(["count", "bytes"])("overflow by %s re-reads once, never loops", async kind => {
    const v = view(), first = deferred<ReturnType<typeof snapshot>>(), second = deferred<ReturnType<typeof snapshot>>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const ready = v.sync.connect("a", read);
    const overflow = () => { if (kind === "bytes") v.sync.accept(event(1, "x".repeat(SYNC_BUFFER_BYTES))); else for (let n = 1; n <= 513; n++) v.sync.accept(event(n)); };
    overflow(); first.resolve(snapshot()); await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    overflow(); second.resolve(snapshot()); expect(await ready).toBe(false);
    expect(v.status).toBe("failed"); expect(read).toHaveBeenCalledTimes(2);
    expect(await v.sync.connect("a", async () => snapshot(514, "manual retry", 3))).toBe(true);
    expect(v.text).toBe("manual retry");
  });
  it("live gap re-reads once and reconciles intervening traffic", async () => {
    const v = view(), pending = deferred<ReturnType<typeof snapshot>>();
    const read = vi.fn().mockResolvedValueOnce(snapshot(0, "")).mockReturnValueOnce(pending.promise);
    await v.sync.connect("a", read); v.sync.accept(event(2)); expect(v.status).toBe("syncing");
    v.sync.accept(event(3, "C")); pending.resolve(snapshot(2, "AB", 2));
    await vi.waitFor(() => expect(v.status).toBe("synced")); expect(v.text).toBe("ABC"); expect(read).toHaveBeenCalledTimes(2);
  });
  it("live gap plus another gap stops after one re-read", async () => {
    const v = view(), pending = deferred<ReturnType<typeof snapshot>>();
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockReturnValueOnce(pending.promise);
    await v.sync.connect("a", read); v.sync.accept(event(2)); v.sync.accept(event(9)); pending.resolve(snapshot(2, "AB", 2));
    await vi.waitFor(() => expect(v.status).toBe("failed")); expect(read).toHaveBeenCalledTimes(2); expect(v.text).toBe("AB");
  });
  it("read failure is visible without automatically retrying ordinary errors", async () => {
    const v = view(), read = vi.fn().mockRejectedValue(new Error("fixture"));
    expect(await v.sync.connect("a", read)).toBe(false); expect(read).toHaveBeenCalledTimes(1); expect(v.status).toBe("failed");
  });
  it("disconnection invalidates pending reads without reconnect or execution", async () => {
    const v = view(), pending = deferred<ReturnType<typeof snapshot>>(), read = vi.fn(() => pending.promise);
    const ready = v.sync.connect("a", read); v.sync.disconnect(); pending.resolve(snapshot(0, "late"));
    expect(await ready).toBe(false); v.sync.accept(event(1)); expect(v.status).toBe("disconnected"); expect(v.text).toBe(""); expect(read).toHaveBeenCalledTimes(1);
  });
  it("rejects older snapshot responses instead of overwriting newer text", async () => {
    const v = view(); await v.sync.connect("a", async () => snapshot(2, "AB", 2));
    const read = vi.fn().mockResolvedValueOnce(snapshot(1, "A")).mockResolvedValueOnce(snapshot(2, "AB", 3));
    expect(await v.sync.connect("a", read)).toBe(true); expect(v.text).toBe("AB"); expect(read).toHaveBeenCalledTimes(2);
  });
  it("logs only fixed metadata, never snapshot or delta payloads", async () => {
    const v = view(); await v.sync.connect("a", async () => snapshot(0, "private message"));
    v.sync.accept(event(0, "private token")); v.sync.disconnect();
    for (const [entry] of v.diagnostic.mock.calls) expect(Object.keys(entry).every(key => ["buffered", "code", "sequence"].includes(key))).toBe(true);
    expect(JSON.stringify(v.diagnostic.mock.calls)).not.toContain("private");
  });
  it("does not accept a wrong Runtime snapshot and stops after the authorized re-read", async () => {
    const v = view(), stale = snapshot(); stale.sync.runtimeId = "previous";
    const read = vi.fn(async () => stale);
    expect(await v.sync.connect("a", read)).toBe(false); expect(read).toHaveBeenCalledTimes(2); expect(v.applied).not.toHaveBeenCalled();
  });
  it("reports rendering failure rather than pretending the snapshot was installed", async () => {
    let status: SyncStatus = "syncing";
    const sync = new SessionSynchronizer({ runtimeId: () => "runtime", snapshot: () => { throw new Error("fixture"); }, event: () => {}, status: value => { status = value; } });
    expect(await sync.connect("a", async () => snapshot())).toBe(false); expect(status).toBe("failed");
  });
});
