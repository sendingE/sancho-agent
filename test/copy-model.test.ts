import { expect, it } from "vitest";
import { CopyTextModel } from "../src/desktop/copy-model.js";
import { copyBindings } from "../src/desktop/copy-bindings.js";
it("moves over complete Unicode graphemes and copies exact whitespace across lines", () => {
  const m = new CopyTextModel("  e\u0301🧑🏽‍💻中\n\nnext");
  m.move({row:0,column:2});m.apply("begin-selection");m.apply("cursor-right",2);
  expect(m.selectedText()).toBe("e\u0301🧑🏽‍💻中");
  m.move({row:2,column:1});expect(m.selectedText()).toBe("e\u0301🧑🏽‍💻中\n\nne");
  const copy=m.apply("copy-pipe-and-cancel");expect(copy.exit).toBe(true);expect(copy.copy).toBe(m.selectedText());
  expect(m.text).toBe("  e\u0301🧑🏽‍💻中\n\nnext");
});
it("supports reversed linear, rectangular and line selections including blank lines", () => {
  const m=new CopyTextModel("abcd\nx\n12345\nlast");m.move({row:2,column:3});m.apply("begin-selection");m.move({row:0,column:1});
  expect(m.selectedText()).toBe("bcd\nx\n1234");m.apply("rectangle-toggle");expect(m.selectedText()).toBe("bcd\n\n234");
  m.apply("select-line",2);expect(m.selectedText()).toBe("abcd\nx\n");m.apply("clear-selection");expect(m.selectedText()).toBe("");
});
it("distinguishes full/half pages, 5-line scrolling and saved mark from position display", () => {
  const m=new CopyTextModel(Array.from({length:100},(_,i)=>`line ${i}`).join("\n"));m.pageSize=20;m.move({row:70,column:0});
  m.apply("set-mark");m.apply("page-up");expect(m.cursor.row).toBe(50);m.apply("halfpage-up");expect(m.cursor.row).toBe(40);
  const before={...m.cursor};m.apply("toggle-position");expect(m.cursor).toEqual(before);expect(m.showPosition).toBe(false);
  m.apply("jump-to-mark");expect(m.cursor.row).toBe(70);const top=m.top;m.apply("scroll-up",5);expect(m.top).toBe(top-5);
});
it("search wraps, retains cursor on misses and repeated reverse does not flip original search direction", () => {
  const m=new CopyTextModel("hit one\nhit two\nhit three");m.find("hit",1);expect(m.cursor.row).toBe(1);
  m.apply("search-reverse");expect(m.cursor.row).toBe(0);m.apply("search-reverse");expect(m.cursor.row).toBe(2);
  m.apply("search-again");expect(m.cursor.row).toBe(0);const before={...m.cursor};expect(m.find("missing")).toBe(false);expect(m.cursor).toEqual(before);
  expect(m.find("hit",1,1_000_000)).toBe(true);
});
it("jump and reverse use the current line and preserve position if a requested character is absent", () => {
  const m=new CopyTextModel("abc abc abc\ndef");m.apply("jump-forward",2,"b");expect(m.cursor.column).toBe(5);
  m.apply("jump-reverse");expect(m.cursor.column).toBe(1);m.apply("jump-to-forward",1,"c");expect(m.cursor.column).toBe(1);
  const before={...m.cursor};expect(m.apply("jump-forward",1,"z").message).toBeTruthy();expect(m.cursor).toEqual(before);
});
it("word selection at the beginning of a new line never jumps to the previous line", () => {
  const m=new CopyTextModel("previous word\nhello world");m.move({row:1,column:0});m.apply("select-word");expect(m.selectedText()).toBe("hello");
  m.apply("copy-pipe-end-of-line-and-cancel");expect(m.selectedText()).toBe("o world");
});
it("every registered copy action has a concrete model branch, while terminal pipe execution is absent", () => {
  const actions=new Set(Object.values(copyBindings).flatMap(table=>Object.values(table).map(item=>item.action)));
  expect(actions.size).toBe(60);
  for(const action of actions){const m=new CopyTextModel("one (two)\n\nthree four\nfive");m.apply("begin-selection");expect(()=>m.apply(action,2,action==="goto-line"?"2":"o")).not.toThrow();}
  expect(()=>new CopyTextModel("text").apply("execute-shell")).toThrow("Unsupported copy action");
});

it("effective copy keys expose Sancho aliases and allow their explicit unbinding",async()=>{
 const {effectiveCopyBindings}=await import("../src/desktop/copy-bindings.js");
 expect(effectiveCopyBindings("vi").y?.action).toBe("copy-pipe-and-cancel");const keys=effectiveCopyBindings("vi",{y:"",u:"",d:"",x:"scroll-up"});
 expect(keys.y).toBeUndefined();expect(keys.u).toBeUndefined();expect(keys.d).toBeUndefined();expect(keys.x).toEqual({action:"scroll-up"});
});
it("desktop copy saves the selected text without leaving the reader or clearing its selection",async()=>{
 const{effectiveCopyBindings}=await import("../src/desktop/copy-bindings.js"),m=new CopyTextModel("alpha beta");m.apply("select-word");
 const action=effectiveCopyBindings("vi")["Meta-c"]!.action;expect(m.apply(action)).toEqual({copy:"alpha"});expect(m.selectedText()).toBe("alpha");
 expect(effectiveCopyBindings("vi",{v:"copy-selection"}).v?.action).toBe("copy-selection");
});
