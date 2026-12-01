/** Composer commands are handled locally; their arguments are never chat input. */
export const composerCommands = [{
  name: "compaction", aliases: ["compact"], label: "整理上下文",
  description: "生成上下文摘要，可在命令后补充整理重点",
  englishLabel: "Compact Context",
  englishDescription: "Summarize the context. Add a focus after the command if needed.",
}, {
  name: "stop", aliases: [], label: "停止后台程序",
  description: "停止本会话已登记的后台程序，当前对话继续",
  englishLabel: "Stop Background Processes",
  englishDescription: "Stop this session’s registered background processes and keep the current conversation running.",
}] as const;

export type ComposerCommand = { name: "compaction"; focus: string } | { name: "stop"; arguments: string };

export function parseComposerCommand(text: string): ComposerCommand | undefined {
  const input = text.trim();
  const stop = /^\/stop(?:\s+([\s\S]*))?$/.exec(input);
  if (stop) return { name: "stop", arguments: (stop[1] ?? "").trim() };
  const match = /^\/(?:compaction|compact)(?:\s+([\s\S]*))?$/.exec(input);
  return match ? { name: "compaction", focus: (match[1] ?? "").trim() } : undefined;
}
