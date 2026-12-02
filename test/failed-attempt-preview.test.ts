import { describe, expect, it } from "vitest";
import { FAILED_PREVIEW_BYTES, FailedAttemptPreviews } from "../src/runtime-host/failed-attempt-preview.js";

describe("failed model attempt preview cache", () => {
  it("retains only the latest nonempty preview for a matching session and run", () => {
    const cache = new FailedAttemptPreviews();
    cache.capture("a", "run", "initial", "Draft one");
    cache.capture("a", "run", "next", "Draft two");
    expect(cache.capture("a", "run", "empty", "\n")).toBeUndefined();
    expect(cache.get("a", "run")).toMatchObject({ attemptId: "next", text: "Draft two", truncated: false });
    expect(cache.get("a", "another-run")).toBeUndefined();
    expect(cache.get("b", "run")).toBeUndefined();
    cache.clear("a");
    expect(cache.get("a", "run")).toBeUndefined();
  });

  it("caps bytes without introducing invalid UTF-8 and evicts stale entries", () => {
    const cache = new FailedAttemptPreviews();
    const preview = cache.capture("a", "run", "wide", "😀界".repeat(5_000))!;
    expect(Buffer.byteLength(preview.text)).toBeLessThanOrEqual(FAILED_PREVIEW_BYTES);
    expect(preview.text).not.toContain("�");
    expect(preview.truncated).toBe(true);
    for (let n = 0; n < 32; n++) cache.capture(`session-${n}`, "run", "draft", "partial");
    expect(cache.get("a", "run")).toBeUndefined();
    expect(cache.get("session-31", "run")?.text).toBe("partial");
  });

  it("redacts complete sensitive values and omits incomplete sensitive previews", () => {
    const cache = new FailedAttemptPreviews();
    const complete = cache.capture("a", "run", "a", 'partial: password="synthetic-marker"');
    expect(complete?.text).toContain("[REDACTED]");
    expect(complete?.text).not.toContain("synthetic-marker");
    expect(cache.capture("a", "run", "b", 'partial: password="synthetic fragment with spaces')?.text)
      .toBe("[Preview omitted.]");
  });
});
