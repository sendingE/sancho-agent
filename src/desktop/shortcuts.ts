import { t } from "./i18n.js";
import { copyActionLabels, effectiveCopyBindings } from "./copy-bindings.js";
/** Shared by Main, shortcut help and preferences. No OS hooks or shell commands. */
export interface ShortcutBinding { key: string; action: string; label: string; repeat?: boolean; argument?: string }
export interface KeyboardSettings {
  prefix: string;
  prefixTimeout: number;
  repeatTime: number;
  modeKeys: "vi" | "emacs";
  statusKeys: "vi" | "emacs";
  bindings: Record<string, string>;
  copyBindings?: Partial<Record<"vi"|"emacs",Record<string,string>>>;
}
export const defaultKeyboardSettings: KeyboardSettings = { prefix: "C-b", prefixTimeout: 0, repeatTime: 500, modeKeys: "vi", statusKeys:"emacs", bindings: {} };
const binding = (key: string, action: string, label: string, repeat = false, argument?: string): ShortcutBinding =>
  ({ key, action, label, ...(repeat ? { repeat } : {}), ...(argument === undefined ? {} : { argument }) });
export const shortcutBindings: ShortcutBinding[] = [
  binding("%", "split-columns", t("Split Side by Side", "左右分屏")), binding('"', "split-rows", t("Split Top and Bottom", "上下分屏")),
  binding("c", "new-window", t("New Tab", "新建标签")), binding("n", "next-window", t("Next Tab", "下一标签")), binding("p", "previous-window", t("Previous Tab", "上一标签")),
  binding("l", "last-window", t("Last Tab", "上次标签")), binding("b", "last-window", t("Last Tab (Alternate)", "上次标签（个人习惯）")),
  ...Array.from({ length: 10 }, (_, i) => binding(String(i), "select-window", t(`Select Tab ${i}`, `选择标签 ${i}`), false, String(i))),
  ...["Up", "Down", "Left", "Right"].flatMap(direction => [
    binding(direction, "select-pane", t("Focus a Pane", "切换分屏"), true, direction.toLowerCase()),
    binding(`C-${direction}`, "resize-pane", t("Move Divider by 1 Unit", "调整分隔线 1 单位"), true, direction.toLowerCase()),
    binding(`M-${direction}`, "resize-pane-large", t("Move Divider by 5 Units", "调整分隔线 5 单位"), true, direction.toLowerCase()),
    binding(`S-${direction}`, "pan-view", t("Pan the Visible Area", "移动可见区域"), true, direction.toLowerCase()),
  ]),
  binding("o", "next-pane", t("Next Pane", "下一分屏")), binding(";", "last-pane", t("Last Pane", "上次分屏")), binding("q", "display-panes", t("Select Pane by Number", "按编号选择分屏")),
  binding("z", "zoom-pane", t("Zoom or Restore Pane", "放大 / 还原")), binding("x", "close-pane", t("Close Pane and Keep Session", "关闭分屏，保留会话")), binding("X", "close-pane", t("Close Pane (Shift+X)", "关闭分屏（Shift+X）")),
  binding("&", "close-window", t("Close Tab and Keep Session", "关闭标签，保留会话")), binding("!", "break-pane", t("Move to New Tab", "移到新标签")),
  binding("{", "swap-pane-previous", t("Swap with Previous Pane", "与上一分屏换位")), binding("}", "swap-pane-next", t("Swap with Next Pane", "与下一分屏换位")),
  binding("C-o", "rotate-panes", t("Rotate Panes", "旋转分屏")), binding("M-o", "rotate-panes-reverse", t("Rotate Panes Backward", "反向旋转分屏")),
  binding("Space", "next-layout", t("Cycle Layouts", "轮换布局")), binding("E", "equalize-panes", t("Equalize Panes", "均分当前布局")),
  ...["even-horizontal", "even-vertical", "main-horizontal", "main-vertical", "tiled", "main-horizontal-mirrored", "main-vertical-mirrored"]
    .map((layout, index) => binding(`M-${index + 1}`, "select-layout", t(`Layout: ${layout}`, `布局：${layout}`), false, layout)),
  binding(",", "rename-window", t("Rename Tab", "重命名标签")), binding("'", "select-window-prompt", t("Select Tab by Number", "按编号选择标签")), binding(".", "move-window", t("Move Tab", "移动标签位置")),
  binding("m", "mark-pane", t("Mark Pane", "标记分屏")), binding("M", "unmark-pane", t("Unmark Pane", "取消标记")),
  binding("[", "copy-mode", t("Enter Copy Mode", "进入复制模式")), binding("PPage", "copy-mode-page-up", t("Enter Copy Mode and Page Up", "复制模式并上翻")),
  binding("]", "paste-buffer", t("Insert Copy Buffer into Message", "将复制缓冲放入输入框")), binding("#", "list-buffers", t("List Copy Buffers", "复制缓冲列表")), binding("=", "choose-buffer", t("Choose Copy Buffer", "选择复制缓冲")),
  binding("-", "delete-buffer", t("Remove Most Recent Copy Buffer", "移除最近复制缓冲")), binding(":", "command-prompt", t("Enter a Command", "命令输入")),
  binding("w", "choose-tree", t("Tabs and Panes", "标签与分屏")), binding("s", "choose-session", t("AI Sessions", "AI 会话列表")), binding("f", "find-window", t("Search Tabs and Sessions", "搜索标签与会话")),
  binding("(", "previous-session", t("Previous AI Session", "上个 AI 会话")), binding(")", "next-session", t("Next AI Session", "下个 AI 会话")), binding("L", "last-session", t("Last AI Session", "上次 AI 会话")),
  binding("$", "rename-session", t("Rename AI Session", "重命名 AI 会话")), binding("C", "customize", t("Shortcuts and Options", "快捷键与选项")),
  binding("D", "choose-client", t("Application Windows", "应用窗口")), binding("d", "detach", t("Hide Main Window", "收起主窗")), binding("C-z", "suspend", t("Minimize Main Window", "最小化主窗")),
  binding("C-b", "send-prefix", t("Send Prefix Key to Editor or Copy Mode", "在当前编辑 / 复制模式处理前缀键")),
  binding("?", "help", t("Keyboard Shortcuts", "快捷键帮助")), binding("/", "describe-key", t("Look Up a Shortcut", "查询按键")), binding("i", "pane-info", t("Current Pane Information", "当前分屏信息")),
  binding("<", "window-menu", t("Tab Actions Menu", "标签操作菜单")),binding(">", "pane-menu", t("Pane Actions Menu", "分屏操作菜单")),
  binding("r", "refresh", t("Refresh Workbench", "刷新工作台视图")), binding("DC", "reset-view", t("Reset Visible Area", "恢复可见区域"),true),
  binding("t", "clock", t("Clock", "时钟")), binding("~", "messages", t("Workbench Notifications", "工作台通知")),
  binding("M-n", "next-alert", t("Next Tab with Updates", "下个有更新的标签")), binding("M-p", "previous-alert", t("Previous Tab with Updates", "上个有更新的标签")),
  binding("C-n", "next-window", t("Next Tab (Alternate)", "下一标签（个人习惯）")), binding("C-p", "previous-window", t("Previous Tab (Alternate)", "上一标签（个人习惯）")),
  binding("C-s", "save-layout", t("Save Layout Snapshot", "保存布局快照")), binding("C-r", "restore-layout", t("Restore Layout Snapshot", "恢复布局快照")), binding("R", "reload-settings", t("Reload Keyboard Settings", "重新读取键设置")),
];
export function shortcutActionId(item: ShortcutBinding): string { return item.argument === undefined ? item.action : `${item.action}:${item.argument}`; }
const actions = new Map(shortcutBindings.map(item => [shortcutActionId(item), item]));
export function validShortcutKey(value: unknown): value is string {
  if(typeof value!=="string"||!value||value.length>64||/\s/.test(value))return false;
  const modifiers:string[]=[];let rest=value,match:RegExpExecArray|null;
  while((match=/^(C|M|Meta|S)-/.exec(rest))){if(modifiers.includes(match[1]!))return false;modifiers.push(match[1]!);rest=rest.slice(match[0].length);}
  if(modifiers.join("-")!==["C","M","Meta","S"].filter(modifier=>modifiers.includes(modifier)).join("-")||modifiers.includes("S")&&(Array.from(rest).length===1||rest==="BTab"))return false;
  return Array.from(rest).length===1&&rest.charCodeAt(0)>=33 || /^(?:Space|Enter|Escape|Tab|BTab|Up|Down|Left|Right|PPage|NPage|DC|BSpace|Home|End|Insert|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(rest);
}
export function validateKeyboardSettings(value: unknown): KeyboardSettings {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error(t("Invalid keyboard settings.", "无效的快捷键设置。"));
  const v=value as Partial<KeyboardSettings>;
  if(v.prefix==="Escape")throw new Error(t("Esc is reserved for canceling. Choose another prefix.", "Esc保留用于取消，请选择其他前缀。"));
  if(v.prefix!==undefined&&!validShortcutKey(v.prefix))throw new Error(t("Enter a prefix in standard notation, e.g. C-b, C-a, or M-Space.", "前缀应为规范键名，例如 C-b、C-a 或 M-Space。"));
  for(const [key,max] of [["prefixTimeout",60000],["repeatTime",5000]] as const){const n=v[key];if(n!==undefined&&(!Number.isInteger(n)||n<0||n>max))throw new Error(t(`${key} must be between 0 and ${max} milliseconds.`, `${key}应为0至${max}毫秒。`));}
  if(v.modeKeys!==undefined&&!["vi","emacs"].includes(v.modeKeys)||v.statusKeys!==undefined&&!["vi","emacs"].includes(v.statusKeys))throw new Error(t("Choose vi or emacs key mode.", "请选择vi或emacs键模式。"));
  if(v.bindings!==undefined){if(!v.bindings||typeof v.bindings!=="object"||Array.isArray(v.bindings))throw new Error(t("Invalid key bindings.", "无效的键绑定。"));for(const[key,action]of Object.entries(v.bindings))if(!validShortcutKey(key)||key==="Escape"||typeof action!=="string"||action!==""&&!actions.has(action))throw new Error(t(`Invalid key binding: ${key}`, `无效的键绑定：${key}`));}
  if(v.copyBindings!==undefined){if(!v.copyBindings||typeof v.copyBindings!=="object"||Array.isArray(v.copyBindings))throw new Error(t("Invalid copy mode bindings.", "无效的复制模式绑定。"));for(const[mode,table]of Object.entries(v.copyBindings)){if(!["vi","emacs"].includes(mode)||!table||typeof table!=="object"||Array.isArray(table))throw new Error(t("Invalid copy mode bindings.", "无效的复制模式绑定。"));for(const[key,action]of Object.entries(table))if(!validShortcutKey(key)||typeof action!=="string"||action!==""&&!Object.hasOwn(copyActionLabels,action)||action==="repeat-count"&&!/^(?:M-)?[0-9]$/.test(key))throw new Error(t(`Invalid copy mode binding: ${key}`, `无效的复制模式绑定：${key}`));}}
  return parseKeyboardSettings(value);
}
export function resolveShortcut(key: string, settings: KeyboardSettings): ShortcutBinding | undefined {
  const override = Object.hasOwn(settings.bindings, key) ? settings.bindings[key] : undefined;
  if (override === "") return undefined;
  if (override !== undefined) { const source = actions.get(override); return source && { ...source, key }; }
  if(key===settings.prefix)return{key,action:"send-prefix",label:t("Send Prefix Key to Editor or Copy Mode", "在当前编辑 / 复制模式处理前缀键")};
  return shortcutBindings.find(item => item.key === key);
}
export function parseKeyboardSettings(value: unknown): KeyboardSettings {
  const v = value && typeof value === "object" ? value as Partial<KeyboardSettings> : {};
  const integer = (n: unknown, fallback: number, maximum: number) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= maximum ? n : fallback;
  const bindings: Record<string, string> = {};
  if (v.bindings && typeof v.bindings === "object" && !Array.isArray(v.bindings)) {
    for (const [key, action] of Object.entries(v.bindings)) if (validShortcutKey(key) && key!=="Escape" && typeof action === "string" && (action === "" || actions.has(action))) Object.defineProperty(bindings, key, { value: action, enumerable: true, configurable: true, writable: true });
  }
  const copies:Partial<Record<"vi"|"emacs",Record<string,string>>>={};
  for(const mode of ["vi","emacs"]as const){const table=v.copyBindings?.[mode];if(table&&typeof table==="object"&&!Array.isArray(table)){const entries=Object.entries(table).filter(([key,action])=>validShortcutKey(key)&&typeof action==="string"&&(action===""||Object.hasOwn(copyActionLabels,action))&&(action!=="repeat-count"||/^(?:M-)?[0-9]$/.test(key)));if(entries.length)copies[mode]=Object.fromEntries(entries);}}
  return { ...(Object.keys(copies).length?{copyBindings:copies}:{}),prefix: typeof v.prefix === "string" && validShortcutKey(v.prefix) && v.prefix!=="Escape" ? v.prefix : defaultKeyboardSettings.prefix,
    prefixTimeout: integer(v.prefixTimeout, 0, 60_000), repeatTime: integer(v.repeatTime, 500, 5_000), modeKeys: v.modeKeys === "emacs" ? "emacs" : "vi", statusKeys:v.statusKeys==="vi"?"vi":"emacs", bindings };
}

export interface ShortcutInput { type: string; key: string; code?: string; control?: boolean; alt?: boolean; shift?: boolean; meta?: boolean; isAutoRepeat?: boolean; isComposing?: boolean }
const namedKeys: Record<string, string> = { " ": "Space", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", PageUp: "PPage", PageDown: "NPage", Delete: "DC", Backspace: "BSpace", Esc: "Escape" };
export function canonicalKey(input: ShortcutInput): string {
  let key = namedKeys[input.key] ?? input.key;
  const shiftedTab=key==="Tab"&&input.shift;
  if(shiftedTab)key="BTab";
  // Physical Option chords are commands only after the prefix. Dead/composition
  // keys are excluded by the owner before normalization, preserving IME input.
  if (input.alt && input.key !== "Dead" && input.key !== "Process") {
    const letter = /^Key([A-Z])$/.exec(input.code ?? "")?.[1];
    const digit = /^Digit([0-9])$/.exec(input.code ?? "")?.[1];
    if (letter) key = input.shift ? letter : letter.toLowerCase(); else if (digit) key = digit;
    const punctuation: Record<string, [string,string]> = { Comma:[",","<"], Period:[".",">"], BracketLeft:["[","{"], BracketRight:["]","}"], Minus:["-","_"], Equal:["=","+"], Slash:["/","?"], Semicolon:[";",":"], Quote:["'",'"'], Backslash:["\\","|"], Backquote:["`","~"] };
    const pair = punctuation[input.code ?? ""]; if (pair) key = pair[input.shift ? 1 : 0];
  }
  if (input.control && /^[A-Z]$/.test(key) && !input.shift) key = key.toLowerCase();
  const modifiers = [input.control ? "C" : "", input.alt ? "M" : "", input.meta ? "Meta" : "",
    input.shift && key.length !== 1 && !shiftedTab ? "S" : ""].filter(Boolean);
  return [...modifiers, key].join("-");
}
/** Reconstruct a configured key for explicit send-prefix without a captured event. */
export function shortcutInputForKey(key:string):ShortcutInput{
  if(!validShortcutKey(key))throw new Error(t("Invalid prefix key.", "无效的前缀键。"));
  const modifiers=new Set<string>();let rest=key,match:RegExpExecArray|null;
  while((match=/^(C|M|Meta|S)-/.exec(rest))){modifiers.add(match[1]!);rest=rest.slice(match[0].length);}
  const named:Record<string,string>={Space:" ",Up:"ArrowUp",Down:"ArrowDown",Left:"ArrowLeft",Right:"ArrowRight",PPage:"PageUp",NPage:"PageDown",DC:"Delete",BSpace:"Backspace",BTab:"Tab"};
  const raw=named[rest]??rest,shift=modifiers.has("S")||rest==="BTab"||/^[A-Z~!@#$%^&*()_+{}|:"<>?]$/.test(raw);
  return{type:"keyDown",key:raw,control:modifiers.has("C"),alt:modifiers.has("M"),meta:modifiers.has("Meta"),shift,...(/^[A-Za-z]$/.test(raw)?{code:`Key${raw.toUpperCase()}`}:/^\d$/.test(raw)?{code:`Digit${raw}`}:{})};
}
export interface ShortcutOutcome { consume: boolean; armed: boolean; sequence: number; generation:number; action?: ShortcutBinding; unknown?: string }
export function ownsCopyShortcut(input:ShortcutInput,settings:KeyboardSettings):boolean{
  return Boolean(effectiveCopyBindings(settings.modeKeys,settings.copyBindings?.[settings.modeKeys])[canonicalKey(input)]);
}
/** Main is the only owner. Non-repeat keys immediately return to ordinary input. */
export class ShortcutController {
  armed = false;
  sequence = 0;
  generation = 0;
  private armedAt = 0;
  private repeatUntil = 0;
  settings: KeyboardSettings;
  constructor(settings: KeyboardSettings = { ...defaultKeyboardSettings, bindings: {} }) { this.settings = settings; }
  reset(cancelPending=true): ShortcutOutcome { this.armed = false; this.repeatUntil = 0; return { consume: false, armed: false, sequence: ++this.sequence,generation:cancelPending?++this.generation:this.generation }; }
  get repeating(): boolean { return this.repeatUntil > Date.now(); }
  handle(input: ShortcutInput, now = Date.now()): ShortcutOutcome {
    const outcome = (consume: boolean, extra: Partial<ShortcutOutcome> = {}): ShortcutOutcome => ({ consume, armed: this.armed, sequence: ++this.sequence,generation:this.generation, ...extra });
    if (input.isComposing || input.key === "Dead" || input.key === "Process") return this.reset();
    if (input.type !== "keyDown") return outcome(false);
    if (this.armed && this.settings.prefixTimeout > 0 && now - this.armedAt >= this.settings.prefixTimeout) this.reset(false);
    if (["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"].includes(input.key)) return outcome(this.armed);
    const key = canonicalKey(input);
    if (key === this.settings.prefix && !this.armed) {
      if (input.isAutoRepeat) return outcome(true);
      this.armed = true; this.armedAt = now; this.repeatUntil = 0; return outcome(true);
    }
    if (this.armed) {
      if (key === this.settings.prefix && input.isAutoRepeat) return outcome(true);
      this.armed = false;
      if (key === "Escape") { this.repeatUntil = 0; return outcome(true); }
      const action = resolveShortcut(key, this.settings);
      this.repeatUntil = action?.repeat ? now + this.settings.repeatTime : 0;
      return outcome(true, action ? { action } : { unknown: key });
    }
    if (this.repeatUntil > now) {
      const action = resolveShortcut(key, this.settings);
      if (action?.repeat) { this.repeatUntil = now + this.settings.repeatTime; return outcome(true, { action }); }
    }
    this.repeatUntil = 0; return outcome(false);
  }
}
