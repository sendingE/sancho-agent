import { expect,it } from "vitest";
import { PromptTextModel } from "../src/desktop/prompt-model.js";
it("supports Emacs editing with tmux whole-line C-u, saved-word paste and grapheme-safe deletion",()=>{
  const m=new PromptTextModel("emacs");m.load("ab 🧑🏽‍💻 e\u0301",11);m.apply("End");m.apply("BSpace");expect(m.text).toBe("ab 🧑🏽‍💻 ");
  m.apply("C-w");expect(m.saved).toBe("🧑🏽‍💻 ");expect(m.text).toBe("ab ");m.apply("C-y");expect(m.text).toBe("ab 🧑🏽‍💻 ");
  m.apply("Home");m.apply("Right");m.apply("C-u");expect(m.text).toBe("");expect(m.start).toBe(0);
});
it("does not treat vi insert as the whole Emacs map, and Escape switches both ways",()=>{
  const m=new PromptTextModel("vi");m.load("hello world",5);expect(m.apply("C-b").handled).toBe(true);expect(m.start).toBe(5);
  expect(m.apply("Space").handled).toBe(false);expect(m.apply("🦊").handled).toBe(false);
  m.apply("Escape");expect(m.entry).toBe(false);m.apply("BSpace");expect(m.start).toBe(4);expect(m.text).toBe("hello world");
  m.apply("X");expect(m.text).toBe("helo world");m.apply("Escape");expect(m.entry).toBe(true);expect(m.apply("q").handled).toBe(false);
  m.apply("Escape");expect(m.apply("q").cancel).toBe(true);
});
it("keeps vi p using saved prompt text first and requires explicit paste effect only without it",()=>{
  const m=new PromptTextModel("vi");m.load("two words",9);m.apply("C-w");m.apply("Escape");m.apply("p");expect(m.text).toBe("two words");
  const other=new PromptTextModel("vi");other.apply("Escape");expect(other.apply("p")).toEqual({handled:true,paste:true});
});
it("distinguishes word-end, next-word and whitespace-word movement",()=>{
  const m=new PromptTextModel("emacs");m.load("one.two three",0);m.apply("M-f");expect(m.start).toBe(3);m.apply("M-f");expect(m.start).toBe(4);
  const vi=new PromptTextModel("vi");vi.load("one.two three",0);vi.apply("Escape");vi.apply("W");expect(vi.start).toBe(8);vi.apply("B");expect(vi.start).toBe(0);vi.apply("e");expect(vi.start).toBe(2);
});
it("history browsing restores a pending command draft without persisting or executing it",()=>{
  const history=["one","two"],m=new PromptTextModel("emacs",history);m.load("unfinished",10);m.apply("Up");expect(m.text).toBe("two");m.apply("Up");expect(m.text).toBe("one");m.apply("Down");m.apply("Down");expect(m.text).toBe("unfinished");
  expect(m.apply("Enter").submit).toBe(true);expect(history).toEqual(["one","two","unfinished"]);
});
it("quotes the next control character and exposes search/completion separately from command execution",()=>{
  const m=new PromptTextModel("emacs");m.apply("C-v");expect(m.quoted).toBe(true);m.apply("C-c");expect(m.text).toBe("\u0003");expect(m.quoted).toBe(false);
  expect(m.apply("C-r")).toEqual({handled:true,searchDirection:-1});expect(m.apply("Tab").complete).toBe(true);expect(m.apply("Meta-w").handled).toBe(false);
});
it("quotes Unicode graphemes and literal Option output without losing input",()=>{
 const m=new PromptTextModel("emacs");m.apply("C-v");m.apply("🦊");expect(m.text).toBe("🦊");expect(m.quoted).toBe(false);
 m.apply("C-v");m.apply("M-p","π");m.apply("C-v");m.apply("é");expect(m.text).toBe("🦊πé");expect(m.quoted).toBe(false);
});
it("quoted Control+Space and named keys retain their explicit control values",()=>{
 const m=new PromptTextModel("emacs");for(const[key,raw]of [["C-Space"," "],["C-Enter","Enter"],["C-Tab","Tab"],["C-?","?"]]){m.apply("C-v");m.apply(key!,raw!);}expect(m.text).toBe("\u0000\r\t\u007f");
});
it("composer prefix navigation follows multiline Mac selection and preserves Unicode boundaries",async()=>{
 const{composerPrefixSelection:move}=await import("../src/desktop/prompt-model.js");const text="first\n🧑🏽‍💻 end";
 expect(move("C-a",text,14,14,true)).toEqual({start:6,end:6});expect(move("C-a","\ntext",0,0,true)).toEqual({start:0,end:0});expect(move("C-a",text,14,14,false)).toEqual({start:0,end:text.length});
 const afterEmoji=6+"🧑🏽‍💻".length;expect(move("C-b",text,afterEmoji,afterEmoji,true)).toEqual({start:6,end:6});expect(move("C-f",text,6,6,true)).toEqual({start:afterEmoji,end:afterEmoji});
 expect(move("C-b",text,2,4,true)).toEqual({start:2,end:2});expect(move("C-f",text,2,4,true)).toEqual({start:4,end:4});expect(move("C-e",text,0,0,true)).toEqual({start:5,end:5});
});
