import{expect,it}from"vitest";
import{commandTokens,parseWorkbenchCommand,commandTarget,validateCommand,commandNumber}from"../src/desktop/workbench-command.js";
import{createInitialDesktopState,createPane}from"../src/desktop/layout-state.js";
it("parses literal names, spaces and escaped punctuation without shell evaluation",()=>{
 expect(commandTokens(`:rename-window "模型 调研;保留 $HOME"`)).toEqual(["rename-window","模型 调研;保留 $HOME"]);
 expect(commandTokens(`set-buffer -- 'a \\ b'`)).toEqual(["set-buffer","--","a \\ b"]);
 expect(()=>commandTokens('rename-window "unfinished')).toThrow("unclosed quote");expect(()=>commandTokens('kill-pane ; kill-window')).toThrow("one workbench command at a time");
 expect(parseWorkbenchCommand('bind -T prefix v split-window -h')).toEqual({name:"bind-key",flags:{T:"prefix"},args:["v","split-window","-h"]});
 expect(parseWorkbenchCommand('splitw -ht %pane')).toEqual({name:"split-window",flags:{h:true,t:"%pane"},args:[]});
 expect(()=>parseWorkbenchCommand("run-shell rm")).toThrow("Unknown workbench command");
});
it("rejects unknown/missing/repeated options before execution",()=>{
 expect(()=>parseWorkbenchCommand("select-pane -t")).toThrow("needs a value");expect(()=>parseWorkbenchCommand("select-pane -LL")).toThrow("Duplicate flag");
 expect(()=>validateCommand(parseWorkbenchCommand("split-window -Q"),"thv")).toThrow("does not support");
 expect(()=>commandNumber("1.4",0)).toThrow();expect(()=>commandNumber("",0)).toThrow();
});
it("resolves pane and tab targets by actual IDs or stable logical indices",()=>{
 const state=createInitialDesktopState("/workspace"),native=state.nativeWindows[0]!,tab=native.windows[0]!,a=tab.root,b=createPane("/workspace");tab.root={type:"split",id:"split",direction:"columns",ratio:.5,first:a,second:b};tab.paneOrder=[b.id,a.id];
 expect(commandTarget(native,".0",tab)).toEqual({windowId:tab.id,paneId:b.id});expect(commandTarget(native,`%${a.id}`,tab).paneId).toBe(a.id);
 expect(commandTarget(native,"0.1",tab).paneId).toBe(a.id);expect(commandTarget(native,`@${tab.id}`,tab).windowId).toBe(tab.id);
 expect(()=>commandTarget(native,".8",tab)).toThrow("Target not found");
});
