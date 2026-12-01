import { DEFAULT_LANGUAGE, setLanguage } from "../src/desktop/i18n.js";
import { afterEach, describe, expect, it } from "vitest";
import { failureSummary, recoveryInput } from "../src/desktop/renderer/failure.js";
import type { TranscriptItem } from "../src/runtime-host/host.js";
const item = (kind: TranscriptItem["kind"], text: string): TranscriptItem => ({ id: "test", timestamp: "", kind, text });
describe("desktop failure recovery", () => {
  afterEach(() => setLanguage(DEFAULT_LANGUAGE));
  it("presents storage failure without offering network or quota recovery", () => {
    const summary = failureSummary("[journal_write_failed] 会话日志保存异常（ENOSPC）。");
    expect(summary).toMatchObject({ title: "Session log storage error", connection: false, storage: true });
    expect(summary.limit).toBeUndefined();
    expect(summary.hint).toContain("Review existing results before retrying");
    const partial = failureSummary("[journal_write_failed] 工具已返回成功。日志写入及回退结果不确定。");
    expect(partial.hint).toContain("The tool succeeded");
    expect(partial.hint).toContain("Restarting will not repair it");
    const current = failureSummary("[journal_write_failed] The tool reported success. The outcome of writing or rolling back the journal is uncertain.");
    expect(current).toEqual(partial);
  });
  it("recognizes old and current budget errors without suggesting a network fix", () => {
    for (const message of ["Agent loop exceeded 900000ms.", "Agent loop exceeded 3600000ms.", "Agent loop exceeded 100 model turns.", "Agent loop exceeded 500000 total tokens."]) {
      expect(failureSummary(message)).toMatchObject({ title: "Run limit reached", connection: false, limit: true });
    }
    expect(failureSummary("Agent loop exceeded 900000ms.").hint).toContain("15 min");
    expect(failureSummary("HTTP 429 quota exceeded").limit).toBeUndefined();
  });
  it("keeps the same recovery classification in Simplified Chinese", () => {
    setLanguage("zh-CN");
    expect(failureSummary("Agent loop exceeded 900000ms.")).toMatchObject({ title: "已达到本轮执行上限", connection: false, limit: true });
    expect(failureSummary("[journal_write_failed] 工具已返回成功。").hint).toContain("工具已返回成功");
  });
  it("separates transport errors from tool and usage failures", () => {
    expect(failureSummary("Token refresh could not reach auth.openai.com (ECONNRESET).").connection).toBe(true);
    expect(failureSummary("HTTP 401 unauthorized").connection).toBe(true);
    expect(failureSummary("HTTP 429 quota exceeded").connection).toBe(false);
    expect(failureSummary("Permission denied by user").connection).toBe(false);
  });
  it("offers resend only before any tools in the last input", () => {
    expect(recoveryInput([item("user", "hello"), item("status", "failed")])).toEqual({ text: "hello", canResend: true });
    expect(recoveryInput([item("user", "write"), item("tool", "planned"), item("status", "failed")])).toEqual({ text: "write", canResend: false });
    expect(recoveryInput([])).toBeUndefined();
  });
});
