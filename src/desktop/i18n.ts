export type DesktopLanguage = "en" | "zh-CN";

export const DEFAULT_LANGUAGE: DesktopLanguage = "en";

export function isDesktopLanguage(value: unknown): value is DesktopLanguage {
  return value === "en" || value === "zh-CN";
}

function initialLanguage(): DesktopLanguage {
  if (typeof location === "undefined") return DEFAULT_LANGUAGE;
  const requested = new URLSearchParams(location.search).get("lang");
  return isDesktopLanguage(requested) ? requested : DEFAULT_LANGUAGE;
}

export let language = initialLanguage();

export function setLanguage(value: DesktopLanguage): void {
  language = value;
}

export function t(english: string, chinese: string): string {
  return language === "zh-CN" ? chinese : english;
}

const reasoningEffortLabels = new Map([
  ["minimal", "最少"], ["low", "低"], ["medium", "中"], ["high", "高"],
  ["xhigh", "很高"], ["max", "最高"], ["ultra", "极高"],
]);

export function displayReasoningEffort(effort: string | null | undefined): string {
  return effort ? t(effort, reasoningEffortLabels.get(effort) ?? effort) : t("Auto", "自动");
}

export function canSetModelEffort(provider: string): boolean {
  // These adapters currently leave reasoning effort to the provider in the wire request.
  return provider !== "anthropic" && provider !== "google";
}

export function displayModelEffort(provider: string, effort: string | null | undefined): string {
  return canSetModelEffort(provider) ? displayReasoningEffort(effort) : t("Provider default", "供应商默认");
}

export function displayModelProvider(id: string, label?: string): string {
  if (id === "chatgpt") return t("ChatGPT subscription", "ChatGPT 订阅");
  if (id === "openai") return "OpenAI API";
  return label ?? id;
}

export function sessionDisplayTitle(session?: { title: string; titleIsDefault?: true; titleUpdatedAt?: string }): string {
  if (!session || (session.titleIsDefault && !session.titleUpdatedAt)) return t("New session", "新会话");
  return session.title;
}

export function sessionDisplayPhase(phase?: string): string {
  switch (phase) {
    case "idle": return t("Idle", "空闲");
    case "sampling": return t("Thinking", "模型处理中");
    case "awaiting_approval": return t("Awaiting approval", "等待授权");
    case "executing_tools": return t("Running tools", "执行工具中");
    case "completed": return t("Completed", "已完成");
    case "failed": return t("Incomplete", "未完成");
    case "aborted": return t("Stopped", "已停止");
    default: return phase ?? t("Loading", "加载中");
  }
}

export function localizeDocument(): void {
  document.documentElement.lang = language;
  if (language !== "zh-CN") return;

  for (const element of document.querySelectorAll<HTMLElement>("[data-zh]")) {
    element.textContent = element.getAttribute("data-zh");
  }
  for (const element of document.querySelectorAll<HTMLElement>("*")) {
    for (const name of element.getAttributeNames()) {
      if (!name.startsWith("data-zh-")) continue;
      const translation = element.getAttribute(name);
      if (translation !== null) element.setAttribute(name.slice("data-zh-".length), translation);
    }
  }
}
