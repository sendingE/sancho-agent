import{readFileSync}from"node:fs";import vm from"node:vm";import ts from"typescript";import{expect,it}from"vitest";
import{parseWorkbenchCommand,validateCommand,commandTarget,commandNumber}from"../src/desktop/workbench-command.js";
import{createInitialDesktopState,createPane,listPanes}from"../src/desktop/layout-state.js";
import { t as translate } from "../src/desktop/i18n.js";
import { SessionSynchronizer } from "../src/desktop/session-sync.js";
function harness(){
 const source=readFileSync(new URL("../src/desktop/renderer/renderer.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("renderer.ts",source,ts.ScriptTarget.Latest,true),fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="executeCommand")!;
 const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;
 const state=createInitialDesktopState("/w"),native=state.nativeWindows[0]!,tab=native.windows[0]!,p1=listPanes(tab.root)[0]!,p2=createPane("/w","session-2");p1.sessionId="session-1";
 const origin={state:p1},other={state:p2};let current=origin,release!:(value:unknown)=>void;const pending=new Promise(resolve=>{release=resolve}),insertions:unknown[][]=[],calls:unknown[][]=[];
 const context:any={translate,parseWorkbenchCommand,validateCommand,commandTarget,commandNumber,shortcutBindings:[],nativeWindow:()=>native,workspace:()=>tab,panes:new Map([[p1.id,origin],[p2.id,other]]),activePane:()=>current,putText:(...args:unknown[])=>insertions.push(args),command:async(...args:unknown[])=>calls.push(args),window:{sancho:{desktopCommand:async(name:string,...args:unknown[])=>{calls.push([name,...args]);return name==="buffer_list"?pending:undefined;}}}};
 vm.createContext(context);vm.runInContext(js+"\nthis.execute=executeCommand;",context);
 return{execute:context.execute,release,insertions,calls,origin,p1,switchPane:()=>{current=other;tab.activePaneId=p2.id;}};
}
it("paste-buffer retains the originating pane and session across asynchronous list loading",async()=>{
 const h=harness(),task=h.execute("paste-buffer");h.switchPane();h.release([{id:"buffer",text:"saved"}]);await task;
 expect(h.insertions).toHaveLength(1);expect(h.insertions[0]).toEqual([h.origin,"saved","session-1"]);
});
it("set-buffer retains its original source identity when focus changes during loading",async()=>{
 const h=harness(),task=h.execute('set-buffer "local text"');h.switchPane();h.release([]);await task;
 expect(h.calls.find(call=>call[0]==="buffer_save")?.[1]).toMatchObject({paneId:h.p1.id,expectedSessionId:"session-1",text:"local text"});
});
it("invalid target or syntax never reaches a mutating desktop command",async()=>{
 const h=harness();await expect(h.execute('kill-pane -t %missing')).rejects.toThrow("Target not found");expect(h.calls).toEqual([]);
 await expect(h.execute('kill-pane ; kill-window')).rejects.toThrow("one workbench command at a time");expect(h.calls).toEqual([]);
});

it("a delayed paste into a closed-and-restored pane never writes through the disposed instance",()=>{
 const source=readFileSync(new URL("../src/desktop/renderer/renderer.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("renderer.ts",source,ts.ScriptTarget.Latest,true),fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="putText")!;
 const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;let persisted=0;
 const old={state:{id:"same-pane",sessionId:"same-session"},persist(){persisted++;}},restored={state:{id:"same-pane",sessionId:"same-session"},draft:"new restored draft"};
 const ctx:any={translate,panes:new Map([["same-pane",restored]]),paneOwner:()=>({id:"window"})};vm.createContext(ctx);vm.runInContext(js+"\nthis.put=putText;",ctx);
 expect(()=>ctx.put(old,"buffer text","same-session")).toThrow("closed or reopened");expect(persisted).toBe(0);expect(restored.draft).toBe("new restored draft");
});

it("a late session open cannot apply or restart attachment on a restored instance with the same pane ID",async()=>{
 const source=readFileSync(new URL("../src/desktop/renderer/renderer.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("renderer.ts",source,ts.ScriptTarget.Latest,true),fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="attach")!;
 const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;let release!:(value:unknown)=>void,calls=0,applied=0;const gate=new Promise(resolve=>{release=resolve;});
 const old={state:{id:"pane",cwd:"/w",sessionId:"old"},setSyncStatus(){},apply(){applied++;},title:{textContent:""}},restored={state:{id:"pane",sessionId:"new"},draft:"keep"},map=new Map<string,unknown>([["pane",old]]);
 const sync=new SessionSynchronizer({runtimeId:()=>"runtime",snapshot:()=>old.apply(),event:()=>{},status:()=>{}});
 const ctx:any={panes:map,crypto,attachments:new WeakMap(),synchronizers:new Map([["pane",sync]]),paneOwner:()=>({id:"window",root:{type:"pane",id:"pane",sessionId:"new"}}),allPanes:(root:unknown)=>[root],window:{sancho:{request:async()=>{calls++;return gate;}}}};vm.createContext(ctx);vm.runInContext(js+"\nthis.attach=attach;",ctx);
 const pending=ctx.attach(old,"old","window");sync.dispose();map.set("pane",restored);release({session:{id:"old"},sync:{runtimeId:"runtime",sequence:0,snapshot:1}});await pending;expect(applied).toBe(0);expect(calls).toBe(1);expect(restored.draft).toBe("keep");
});

it("the top clock owns focus and releases copy shortcuts, then restores the underlying reader",()=>{
 const source=readFileSync(new URL("../src/desktop/renderer/renderer.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("renderer.ts",source,ts.ScriptTarget.Latest,true),names=["syncKeyboardContext","focusWorkbench","keyboard"],body=ast.statements.filter(n=>ts.isFunctionDeclaration(n)&&names.includes(n.name?.text??"")).map(n=>n.getText(ast)).join("\n");
 const js=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;const flags:any[]=[],focused:string[]=[],clockViews=new Map(),copyViews=new Map();
 const clock={focus(){focused.push("clock");}},reader={focus(){focused.push("copy");}},pane={state:{id:"p"},copyMode:true,element:{querySelector:()=>clockViews.has("p")?clock:null},prompt:{focus(){focused.push("prompt");}}};copyViews.set("p",reader);clockViews.set("p",()=>clockViews.delete("p"));
 const ctx:any={snapshot:{},composing:false,numberPicker:undefined,activePane:()=>pane,clockViews,copyViews,document:{querySelectorAll:()=>[],querySelector:()=>null},window:{sancho:{keyboardContext:(v:unknown)=>flags.push(v)}}};vm.createContext(ctx);vm.runInContext(js+"\nthis.sync=syncKeyboardContext;this.focus=focusWorkbench;this.key=keyboard;",ctx);
 ctx.sync();expect(flags.at(-1).copy).toBe(false);ctx.focus();expect(focused).toEqual(["clock"]);
 let prevented=0;const event={key:"c",metaKey:true,preventDefault(){prevented++;},stopImmediatePropagation(){}};ctx.key(event);expect(prevented).toBe(0);expect(clockViews.has("p")).toBe(true);
 ctx.key({...event,key:"q",metaKey:false});expect(prevented).toBe(1);expect(focused).toEqual(["clock","copy"]);ctx.sync();expect(flags.at(-1).copy).toBe(true);
});

it("a disposed same-ID pane cannot create or focus a reader after delayed activation",()=>{
 const source=readFileSync(new URL("../src/desktop/renderer/renderer.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("renderer.ts",source,ts.ScriptTarget.Latest,true),fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="enterCopyMode")!;
 const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;const old={state:{id:"p"}},restored={state:{id:"p"}},copies=new Map();let closed=0;
 const ctx:any={translate,panes:new Map([["p",restored]]),paneOwner:()=>({id:"tab"}),clockViews:new Map([["p",()=>closed++]]),copyViews:copies};vm.createContext(ctx);vm.runInContext(js+"\nthis.enter=enterCopyMode;",ctx);
 expect(()=>ctx.enter(old)).toThrow("closed or reopened");expect(closed).toBe(0);expect(copies.size).toBe(0);
});
