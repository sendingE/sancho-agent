import type { CompactionEvent } from "../core/types.js";

/** Stable identity shared by live notices and journal reconstruction. No summary or raw error text. */
export function compactionNotice(event: CompactionEvent, timestamp = new Date().toISOString()) {
  if (!["completed", "noop", "cancelled", "failed"].includes(event.status)) return undefined;
  const text = event.status === "noop" ? "上下文和整理要求未变，无需再次生成摘要。"
    : event.status === "failed" ? event.saved
      ? "摘要已保存，但整理收尾未完成；后续执行已停止，请检查状态后继续。"
      : "整理未完成，原有上下文保留；请检查错误后重试。"
    : event.saved && event.stopped ? "摘要已保存，后续执行已停止；排队输入保留，需确认继续。"
    : event.status === "completed" ? "上下文已整理，原始对话仍保留。"
    : event.status === "cancelled" ? "整理已取消，未安装新摘要；排队输入保留。"
    : "整理未完成，请检查状态后继续。";
  const englishText = event.status === "noop" ? "Context and compaction instructions are unchanged. A new summary is unnecessary."
    : event.status === "failed" ? event.saved
      ? "The summary was saved, but compaction did not finish. Check the state before continuing."
      : "Compaction did not finish. The original context is kept. Check the error before retrying."
    : event.saved && event.stopped ? "The summary was saved and execution stopped. Queued messages are kept until you resume."
    : event.status === "completed" ? "Context compacted. The original conversation is kept."
    : event.status === "cancelled" ? "Compaction cancelled. The new summary was not installed. Queued messages are kept."
    : "Compaction did not finish. Check the state before continuing.";
  return { id: `compaction-${event.operationId}`, kind: "notice" as const, timestamp, text, englishText };
}
