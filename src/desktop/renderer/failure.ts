import { language, t } from "../i18n.js";
import type { TranscriptItem } from "../../workbench/session.js";

export const continueTaskMessage = t(
  "Continue the unfinished task. Use the current context and tool results to verify what already happened. Work only on what remains. Avoid repeating successful actions and investigate any uncertain outcome before deciding what to do next.",
  "继续未完成的任务。先根据当前上下文和工具结果核对已完成的操作，只处理剩余工作；不要重复已成功执行的操作，对结果不明的操作先检查再决定。",
);

export function failureSummary(message: string): { title: string; hint: string; connection: boolean; limit?: boolean; storage?: boolean } {
  if (message.includes("[journal_write_failed]")) {
    // Older sessions can contain journal warnings written in Chinese.
    const result = /The tool reported success|工具已返回成功/.test(message)
      ? t("The tool succeeded, but its result was not fully saved. Changes were not rolled back.", "工具已返回成功，但结果记录未完整保存；修改不会自动撤销。")
      : /The background process was registered as started|后台程序已登记启动/.test(message)
        ? t("The background process started, but its record was not fully saved. It may still be running.", "后台程序已登记启动，但记录未完整保存；它可能仍在运行。")
        : /This entry was written|本条记录已写入/.test(message)
          ? t("The record was written, but the log file could not be closed.", "本条记录已写入，但日志文件关闭失败。")
          : t("Some actions may have taken effect.", "已有操作可能已生效。");
    const uncertain = /rolling back the journal is uncertain|回退结果不确定/.test(message)
      ? t(" The log state is uncertain. Keep the original file. Restarting will not repair it.", " 日志状态不确定，请保留原文件；重启不会自动修复损坏。") : "";
    const next = t("New actions are paused. Check disk space and folder permissions, then restart the runtime. Review existing results before retrying.", "已暂停此会话的新操作。请检查磁盘空间和目录权限，修复后重启运行服务；先核对已有结果，不要直接重复执行。");
    return { title: t("Session log storage error", "会话日志存储异常"), hint: `${result}${uncertain} ${next}`, connection: false, storage: true };
  }
  if (/Runtime Host (?:disconnected|exited|is not running)/i.test(message)) {
    return { title: t("Runtime disconnected", "运行服务已断开"), hint: t("Restart Sancho and review existing results before continuing. Completed actions were not rolled back.", "请重启 Sancho 后检查已有结果，再继续任务；已执行的操作不会回滚。"), connection: false };
  }
  const limit = /^Agent loop exceeded (\d+)\s*(ms|model turns|total tokens)\.$/.exec(message.trim());
  if (limit) {
    const amount = Number(limit[1]);
    const count = (limit[2] === "ms" ? amount / 60_000 : amount).toLocaleString(language);
    const reason = limit[2] === "ms" ? t(`${count} min of execution time`, `${count} 分钟执行时长`)
      : limit[2] === "model turns" ? t(`${count} model calls`, `${count} 次模型调用`) : t(`${count} tokens`, `${count} Token 用量`);
    return { title: t("Run limit reached", "已达到本轮执行上限"), hint: t(`Model calls stopped at the limit of ${reason}. You can continue in this session. Completed actions were not rolled back.`, `达到 ${reason}上限，已停止继续调用模型。可以在当前会话继续；已执行的操作不会撤销。`), connection: false, limit: true };
  }
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|could not reach|timed? ?out|timeout|proxy|certificate/i.test(message)) {
    return { title: t("Connection failed", "连接未成功"), hint: t("Check your network or proxy, then resend. A connection failure may not require signing in again.", "请检查网络或代理，然后重新发送。网络故障不一定需要重新登录。"), connection: true };
  }
  if (/401|refresh_token|invalid_grant|sign in|log in|unauthori|credential/i.test(message)) {
    return { title: t("Check sign-in status", "需要检查登录状态"), hint: t("Open Account and Connection and check the connection. Sign in again if your session has expired.", "打开账户与连接，检查连接；确认登录失效后再重新登录。"), connection: true };
  }
  if (/429|rate.?limit|quota/i.test(message)) return { title: t("Temporarily unable to continue", "暂时无法继续"), hint: t("A usage or rate limit may have been reached. Review the details and retry later.", "可能达到用量或请求频率限制，请查看详情后稍后重试。"), connection: false };
  return { title: t("Run did not finish", "本次执行未完成"), hint: t("Review the details, then adjust your input and retry.", "查看详情，调整输入后再试。"), connection: false };
}

export function recoveryInput(transcript: TranscriptItem[]): { text: string; canResend: boolean } | undefined {
  const index = transcript.findLastIndex((item) => item.kind === "user");
  if (index < 0 || !transcript[index]?.text) return undefined;
  // Even a planned tool may have executed before a crash. Do not offer one-click replay.
  return { text: transcript[index]!.text!, canResend: !transcript.slice(index + 1).some((item) => item.kind === "tool") };
}
