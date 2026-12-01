// Interoperability data: tmux 3.6a default copy-mode key names/actions, ISC.
// https://github.com/tmux/tmux/blob/3.6a/key-bindings.c
// Implementation of the workbench text model is independent of tmux terminal code.
import { t } from "./i18n.js";

export interface CopyBinding { action: string; count?: number; prompt?: "character" | "number" | "search" }
export const copyBindings: Record<"vi" | "emacs", Record<string, CopyBinding>> = {
  "emacs": {
    "Escape": {
      "action": "cancel"
    },
    "Space": {
      "action": "page-down"
    },
    ",": {
      "action": "jump-reverse"
    },
    ";": {
      "action": "jump-again"
    },
    "F": {
      "action": "jump-backward",
      "prompt": "character"
    },
    "N": {
      "action": "search-reverse"
    },
    "P": {
      "action": "toggle-position"
    },
    "R": {
      "action": "rectangle-toggle"
    },
    "T": {
      "action": "jump-to-backward",
      "prompt": "character"
    },
    "X": {
      "action": "set-mark"
    },
    "f": {
      "action": "jump-forward",
      "prompt": "character"
    },
    "g": {
      "action": "goto-line",
      "prompt": "number"
    },
    "n": {
      "action": "search-again"
    },
    "q": {
      "action": "cancel"
    },
    "r": {
      "action": "refresh-from-pane"
    },
    "t": {
      "action": "jump-to-forward",
      "prompt": "character"
    },
    "MouseDown1Pane": {
      "action": "select-pane"
    },
    "MouseDrag1Pane": {
      "action": "begin-selection"
    },
    "MouseDragEnd1Pane": {
      "action": "copy-pipe-and-cancel"
    },
    "WheelUpPane": {
      "action": "scroll-up",
      "count": 5
    },
    "WheelDownPane": {
      "action": "scroll-down",
      "count": 5
    },
    "DoubleClick1Pane": {
      "action": "select-word"
    },
    "TripleClick1Pane": {
      "action": "select-line"
    },
    "Home": {
      "action": "start-of-line"
    },
    "End": {
      "action": "end-of-line"
    },
    "NPage": {
      "action": "page-down"
    },
    "PPage": {
      "action": "page-up"
    },
    "Up": {
      "action": "cursor-up"
    },
    "Down": {
      "action": "cursor-down"
    },
    "Left": {
      "action": "cursor-left"
    },
    "Right": {
      "action": "cursor-right"
    },
    "M-1": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-2": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-3": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-4": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-5": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-6": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-7": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-8": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-9": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "M-<": {
      "action": "history-top"
    },
    "M->": {
      "action": "history-bottom"
    },
    "M-R": {
      "action": "top-line"
    },
    "M-b": {
      "action": "previous-word"
    },
    "M-f": {
      "action": "next-word-end"
    },
    "M-l": {
      "action": "cursor-centre-horizontal"
    },
    "M-m": {
      "action": "back-to-indentation"
    },
    "M-r": {
      "action": "middle-line"
    },
    "M-v": {
      "action": "page-up"
    },
    "M-w": {
      "action": "copy-pipe-and-cancel"
    },
    "M-x": {
      "action": "jump-to-mark"
    },
    "M-{": {
      "action": "previous-paragraph"
    },
    "M-}": {
      "action": "next-paragraph"
    },
    "M-Up": {
      "action": "halfpage-up"
    },
    "M-Down": {
      "action": "halfpage-down"
    },
    "C-Space": {
      "action": "begin-selection"
    },
    "C-a": {
      "action": "start-of-line"
    },
    "C-b": {
      "action": "cursor-left"
    },
    "C-c": {
      "action": "cancel"
    },
    "C-e": {
      "action": "end-of-line"
    },
    "C-f": {
      "action": "cursor-right"
    },
    "C-g": {
      "action": "clear-selection"
    },
    "C-k": {
      "action": "copy-pipe-end-of-line-and-cancel"
    },
    "C-l": {
      "action": "cursor-centre-vertical"
    },
    "C-n": {
      "action": "cursor-down"
    },
    "C-p": {
      "action": "cursor-up"
    },
    "C-r": {
      "action": "search-backward-incremental",
      "prompt": "search"
    },
    "C-s": {
      "action": "search-forward-incremental",
      "prompt": "search"
    },
    "C-v": {
      "action": "page-down"
    },
    "C-w": {
      "action": "copy-pipe-and-cancel"
    },
    "C-Up": {
      "action": "scroll-up"
    },
    "C-Down": {
      "action": "scroll-down"
    },
    "C-M-b": {
      "action": "previous-matching-bracket"
    },
    "C-M-f": {
      "action": "next-matching-bracket"
    }
  },
  "vi": {
    "Enter": {
      "action": "copy-pipe-and-cancel"
    },
    "Escape": {
      "action": "clear-selection"
    },
    "Space": {
      "action": "begin-selection"
    },
    "#": {
      "action": "search-backward",
      "prompt": "search"
    },
    "$": {
      "action": "end-of-line"
    },
    "%": {
      "action": "next-matching-bracket"
    },
    "*": {
      "action": "search-forward",
      "prompt": "search"
    },
    ",": {
      "action": "jump-reverse"
    },
    "/": {
      "action": "search-forward",
      "prompt": "search"
    },
    "0": {
      "action": "start-of-line"
    },
    "1": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "2": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "3": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "4": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "5": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "6": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "7": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "8": {
      "action": "repeat-count",
      "prompt": "number"
    },
    "9": {
      "action": "repeat-count",
      "prompt": "number"
    },
    ":": {
      "action": "goto-line",
      "prompt": "number"
    },
    ";": {
      "action": "jump-again"
    },
    "?": {
      "action": "search-backward",
      "prompt": "search"
    },
    "A": {
      "action": "append-selection-and-cancel"
    },
    "B": {
      "action": "previous-space"
    },
    "D": {
      "action": "copy-pipe-end-of-line-and-cancel"
    },
    "E": {
      "action": "next-space-end"
    },
    "F": {
      "action": "jump-backward",
      "prompt": "character"
    },
    "G": {
      "action": "history-bottom"
    },
    "H": {
      "action": "top-line"
    },
    "J": {
      "action": "scroll-down"
    },
    "K": {
      "action": "scroll-up"
    },
    "L": {
      "action": "bottom-line"
    },
    "M": {
      "action": "middle-line"
    },
    "N": {
      "action": "search-reverse"
    },
    "P": {
      "action": "toggle-position"
    },
    "T": {
      "action": "jump-to-backward",
      "prompt": "character"
    },
    "V": {
      "action": "select-line"
    },
    "W": {
      "action": "next-space"
    },
    "X": {
      "action": "set-mark"
    },
    "^": {
      "action": "back-to-indentation"
    },
    "b": {
      "action": "previous-word"
    },
    "e": {
      "action": "next-word-end"
    },
    "f": {
      "action": "jump-forward",
      "prompt": "character"
    },
    "g": {
      "action": "history-top"
    },
    "h": {
      "action": "cursor-left"
    },
    "j": {
      "action": "cursor-down"
    },
    "k": {
      "action": "cursor-up"
    },
    "l": {
      "action": "cursor-right"
    },
    "n": {
      "action": "search-again"
    },
    "o": {
      "action": "other-end"
    },
    "q": {
      "action": "cancel"
    },
    "r": {
      "action": "refresh-from-pane"
    },
    "t": {
      "action": "jump-to-forward",
      "prompt": "character"
    },
    "v": {
      "action": "rectangle-toggle"
    },
    "w": {
      "action": "next-word"
    },
    "z": {
      "action": "scroll-middle"
    },
    "{": {
      "action": "previous-paragraph"
    },
    "}": {
      "action": "next-paragraph"
    },
    "MouseDown1Pane": {
      "action": "select-pane"
    },
    "MouseDrag1Pane": {
      "action": "begin-selection"
    },
    "MouseDragEnd1Pane": {
      "action": "copy-pipe-and-cancel"
    },
    "WheelUpPane": {
      "action": "scroll-up",
      "count": 5
    },
    "WheelDownPane": {
      "action": "scroll-down",
      "count": 5
    },
    "DoubleClick1Pane": {
      "action": "select-word"
    },
    "TripleClick1Pane": {
      "action": "select-line"
    },
    "BSpace": {
      "action": "cursor-left"
    },
    "Home": {
      "action": "start-of-line"
    },
    "End": {
      "action": "end-of-line"
    },
    "NPage": {
      "action": "page-down"
    },
    "PPage": {
      "action": "page-up"
    },
    "Up": {
      "action": "cursor-up"
    },
    "Down": {
      "action": "cursor-down"
    },
    "Left": {
      "action": "cursor-left"
    },
    "Right": {
      "action": "cursor-right"
    },
    "M-x": {
      "action": "jump-to-mark"
    },
    "C-b": {
      "action": "page-up"
    },
    "C-c": {
      "action": "cancel"
    },
    "C-d": {
      "action": "halfpage-down"
    },
    "C-e": {
      "action": "scroll-down"
    },
    "C-f": {
      "action": "page-down"
    },
    "C-h": {
      "action": "cursor-left"
    },
    "C-j": {
      "action": "copy-pipe-and-cancel"
    },
    "C-u": {
      "action": "halfpage-up"
    },
    "C-v": {
      "action": "rectangle-toggle"
    },
    "C-y": {
      "action": "scroll-up"
    },
    "C-Up": {
      "action": "scroll-up"
    },
    "C-Down": {
      "action": "scroll-down"
    }
  }
};

const copyActionTranslations: Record<string, readonly [string, string]> = {
  "copy-selection": ["Copy to Local Buffer and Stay in Copy Mode", "复制并存入本机缓冲，保留复制模式"],
  "cancel": ["Return to Chat", "返回聊天"],
  "page-down": ["Page Down", "向下翻一整页"],
  "page-up": ["Page Up", "向上翻一整页"],
  "jump-reverse": ["Repeat Character Jump in Reverse", "反向重复字符跳转"],
  "jump-again": ["Repeat Character Jump", "重复字符跳转"],
  "jump-backward": ["Find Character Backward", "向后寻找指定字符"],
  "jump-to-backward": ["Jump Backward to Before Character", "向后跳到指定字符前"],
  "jump-forward": ["Find Character Forward", "向前寻找指定字符"],
  "jump-to-forward": ["Jump Forward to Before Character", "向前跳到指定字符前"],
  "search-reverse": ["Repeat Search in Reverse", "反向重复搜索"],
  "search-again": ["Repeat Search", "重复搜索"],
  "toggle-position": ["Toggle Position Indicator", "显示/隐藏位置指标"],
  "rectangle-toggle": ["Toggle Rectangular Selection", "切换矩形选区"],
  "set-mark": ["Set Copy Mark", "设置复制位置标记"],
  "goto-line": ["Go to History Line", "输入并跳到历史行"],
  "refresh-from-pane": ["Refresh Chat Text", "重新读取聊天文字"],
  "select-pane": ["Select Pane Under Pointer", "选择鼠标所在窗格"],
  "begin-selection": ["Begin Character Selection", "开始字符选区"],
  "copy-pipe-and-cancel": ["Copy to Local Buffer and Return", "复制并存入本机缓冲后返回"],
  "scroll-up": ["Scroll Back One Line", "向上滚动历史一行"],
  "scroll-down": ["Scroll Forward One Line", "向下滚动历史一行"],
  "select-word": ["Select Word", "选择单词"],
  "select-line": ["Select Line", "选择整行"],
  "start-of-line": ["Move Cursor to Start of Line", "复制光标移到行首"],
  "end-of-line": ["Move Cursor to End of Line", "复制光标移到行尾"],
  "cursor-up": ["Move Cursor Up", "复制光标上移"],
  "cursor-down": ["Move Cursor Down", "复制光标下移"],
  "cursor-left": ["Move Cursor Left", "复制光标左移"],
  "cursor-right": ["Move Cursor Right", "复制光标右移"],
  "history-top": ["Go to Start of History", "跳到历史顶部"],
  "history-bottom": ["Go to End of History", "跳到历史底部"],
  "top-line": ["Go to Top Visible Line", "移到可见顶行"],
  "previous-word": ["Go to Previous Word", "移到上个词"],
  "next-word-end": ["Go to End of Next Word", "移到下个词末"],
  "cursor-centre-horizontal": ["Center Copy Cursor Horizontally", "将复制光标水平居中"],
  "back-to-indentation": ["Go to First Nonblank Character", "移到首个非空白字符"],
  "middle-line": ["Go to Middle Visible Line", "移到可见中间行"],
  "jump-to-mark": ["Go to Copy Mark", "跳到复制标记"],
  "previous-paragraph": ["Go to Previous Paragraph", "跳到上一段"],
  "next-paragraph": ["Go to Next Paragraph", "跳到下一段"],
  "halfpage-up": ["Half Page Up", "向上翻半页"],
  "halfpage-down": ["Half Page Down", "向下翻半页"],
  "clear-selection": ["Clear Selection and Stay in Copy Mode", "清除选区但保留复制模式"],
  "copy-pipe-end-of-line-and-cancel": ["Copy to End of Line and Return", "保存至行尾并返回"],
  "cursor-centre-vertical": ["Center Copy Cursor Vertically", "将复制光标垂直居中"],
  "search-backward-incremental": ["Search Backward Incrementally", "向上增量搜索"],
  "search-forward-incremental": ["Search Forward Incrementally", "向下增量搜索"],
  "search-backward": ["Enter a Backward Search", "输入内容向上搜索"],
  "search-forward": ["Enter a Forward Search", "输入内容向下搜索"],
  "previous-matching-bracket": ["Find Previous Matching Bracket", "找上一个匹配括号"],
  "next-matching-bracket": ["Find Next Matching Bracket", "找下一个匹配括号"],
  "append-selection-and-cancel": ["Append to Copy Buffer and Return", "追加到复制缓冲并返回"],
  "previous-space": ["Go to Previous Space-Separated Word", "移到上个空白分隔词"],
  "next-space-end": ["Go to End of Next Space-Separated Word", "移到下个空白分隔词末"],
  "next-space": ["Go to Next Space-Separated Word", "移到下个空白分隔词"],
  "next-word": ["Go to Next Word", "移到下个词"],
  "bottom-line": ["Go to Bottom Visible Line", "移到可见底行"],
  "other-end": ["Switch Active Selection End", "切换选区活动端"],
  "scroll-middle": ["Scroll Current Line to Middle", "将当前行滚到可见区域中部"],
  "repeat-count": ["Enter Repeat Count", "输入下一操作的重复次数"],
};

export const copyActionLabels: Record<string, string> = Object.fromEntries(
  Object.entries(copyActionTranslations).map(([action, [, chinese]]) => [action, chinese]),
);

export function copyActionLabel(action: string): string {
  const labels = Object.hasOwn(copyActionTranslations, action) ? copyActionTranslations[action] : undefined;
  return labels ? t(...labels) : action;
}

export function effectiveCopyBindings(mode:"vi"|"emacs",overrides:Record<string,string>={}):Record<string,CopyBinding>{
  const result:Record<string,CopyBinding>={"Meta-c":{action:"copy-selection"},"C-C":{action:"copy-selection"},y:{action:"copy-pipe-and-cancel"},u:{action:"halfpage-up"},d:{action:"halfpage-down"},...copyBindings[mode]};
  const actions=new Map([...Object.values(copyBindings).flatMap(table=>Object.values(table)),...Object.values(result)].map(binding=>[binding.action,binding]));
  for(const[key,action]of Object.entries(overrides)){
    if(!action)delete result[key];else{const binding=actions.get(action);if(binding)Object.defineProperty(result,key,{value:{action:binding.action,...(binding.prompt?{prompt:binding.prompt}:{})},enumerable:true,configurable:true,writable:true});}
  }return result;
}
