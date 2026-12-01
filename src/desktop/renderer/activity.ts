import { t } from "../i18n.js";
import type { TimedAgentActivity } from "../../core/types.js";

export function isSessionBusy(state: { activeRunId?: string | null; activeCompactionId?: string | null } | undefined, activity?: TimedAgentActivity): boolean {
  return Boolean(state?.activeRunId || state?.activeCompactionId || activity?.phase === "stopping");
}

export function queuesComposerInput(state: { activeCompactionId?: string | null; queuePaused?: boolean } | undefined, activity?: TimedAgentActivity): boolean {
  return Boolean(state?.activeCompactionId || state?.queuePaused || activity?.phase === "stopping");
}

export function activityLabel(activity: TimedAgentActivity | undefined, waiting: boolean, submitting: boolean, now = Date.now(), submissionStartedAt = now) {
  const elapsed = Math.max(0, Math.floor((now - (activity?.startedAt ?? submissionStartedAt)) / 1000));
  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const duration = minutes
    ? t(`${minutes}m ${seconds}s`, `${minutes} 分 ${seconds} 秒`)
    : t(`${seconds}s`, `${seconds} 秒`);
  const silent = Math.max(0, Math.floor((now - (activity?.updatedAt ?? now)) / 1000));
  const stopping = activity?.phase === "stopping";
  const retryRemaining = Math.max(0, Math.ceil(((activity?.delayMs ?? 0) - (now - (activity?.updatedAt ?? now))) / 1000));
  let label: string;
  if (stopping) label = t("Stopping after the current operation finishes", "正在停止，等待当前操作收尾");
  else if (waiting) label = t("Waiting for your approval", "等待你的授权");
  else if (submitting && !activity) label = t("Sending", "正在发送");
  else if (activity?.phase === "executing_tool") {
    const tool = activity.tool ?? t("tool", "工具");
    label = tool === "generate_image"
      ? t("Generating an image. This may take a few minutes.", "正在生成图片，可能需要几分钟")
      : t(`Running ${tool}`, `正在执行 ${tool}`);
  } else if (activity?.phase === "compacting") label = t("Compacting context", "正在整理上下文");
  else if (activity?.phase === "responding") label = t("Responding", "正在回复");
  else if (activity?.phase === "retrying") {
    const purpose = activity.purpose === "summary" ? t("summary", "摘要") : t("response", "回复");
    const attempt = activity.attempt ? t(` (attempt ${activity.attempt})`, `（第 ${activity.attempt} 次）`) : "";
    const retryDelay = retryRemaining ? t(` · in at least ${retryRemaining}s`, ` · 至少 ${retryRemaining} 秒后`) : "";
    label = t(`Waiting to retry ${purpose}`, `${purpose}请求等待重试`) + attempt + retryDelay;
  } else label = t("Waiting for the model", "等待模型响应");
  return { label, detail: `${duration}${stopping ? t(" · Stop requested. Wait before continuing. Saved changes will not be rolled back.", " · 停止已请求，完成后再继续；已保存内容不会回滚") : !waiting && silent >= 30 ? t(` · No new output for ${silent}s. You can keep waiting or stop.`, ` · ${silent} 秒没有新输出，可继续等待或停止`) : ""}` };
}
