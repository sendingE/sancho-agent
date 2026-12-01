import{readFileSync}from"node:fs";
import vm from"node:vm";
import ts from"typescript";
import{expect,it}from"vitest";
it("a late disk save cannot replace a newer ordinary copy in Main or the clipboard",async()=>{
 const source=readFileSync(new URL("../src/desktop/main.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("main.ts",source,ts.ScriptTarget.Latest,true);
 const fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="runDesktopCommand")!;
 const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const context:any={copyRevision:0,temporaryCopy:undefined,copyBuffers:{save:async(text:string)=>{await gate;return{text};}},clipboard:{value:"",writeText(text:string){this.value=text;}},objectParams:(v:unknown)=>v,optionalString:(v:unknown)=>typeof v==="string"?v:undefined,requireDesktopState:()=>({}),requiredNativeWindow:()=>({}),requiredWorkspaceWindow:()=>({activePaneId:"pane"}),requirePane:()=>({sessionId:"a"})};
 vm.createContext(context);vm.runInContext(js+"\nthis.runDesktopCommand=runDesktopCommand;",context);
 const pending=context.runDesktopCommand("native","buffer_save",{text:"older A"});
 context.copyRevision++;context.temporaryCopy={id:"new-B",text:"new B"};context.clipboard.value="new B";release();await pending;
 expect(context.temporaryCopy.id).toBe("new-B");expect(context.clipboard.value).toBe("new B");
});

it("Main replays exactly one native prefix pair including a printable char, then captures the next prefix",async()=>{
 const{EventEmitter}=await import("node:events");const{ShortcutController,parseKeyboardSettings,canonicalKey,shortcutInputForKey,ownsCopyShortcut}=await import("../src/desktop/shortcuts.js");
 const source=readFileSync(new URL("../src/desktop/main.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("main.ts",source,ts.ScriptTarget.Latest,true);
 const names=["installShortcutCapture","resetKeyboard","runDesktopCommand"],body=ast.statements.filter(n=>ts.isFunctionDeclaration(n)&&names.includes(n.name?.text??"")).map(n=>n.getText(ast)).join("\n");
 const js=ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;
 const window:any=new EventEmitter(),contents:any=new EventEmitter(),notifications:any[]=[],delivered:any[]=[];window.webContents=contents;window.isDestroyed=()=>false;window.isFocused=()=>true;contents.setIgnoreMenuShortcuts=(value:boolean)=>{contents.menuIgnored=value;};contents.send=(_channel:string,message:unknown)=>notifications.push(message);
 const emit=(input:any)=>{let canceled=false;contents.emit("before-input-event",{preventDefault(){canceled=true}},input);if(!canceled)delivered.push(input);return canceled;};
 contents.sendInputEvent=(input:any)=>{const raw={...input,key:input.keyCode==="Space"?" ":input.keyCode,control:input.modifiers.includes("control"),alt:input.modifiers.includes("alt"),meta:input.modifiers.includes("meta"),shift:input.modifiers.includes("shift")};if(input.type==="char")delivered.push(raw);else emit(raw);};
 const owners=new Map(),context:any={ShortcutController,parseKeyboardSettings,canonicalKey,shortcutInputForKey,ownsCopyShortcut,keyboardOwners:owners,browserWindows:new Map([["native",window]]),requireDesktopState:()=>({keyboard:{prefix:"Space"}}),requiredNativeWindow:()=>({}),requiredWorkspaceWindow:()=>({activePaneId:"pane"}),desktopResult:()=>({}),objectParams:(v:unknown)=>v,optionalString:(v:unknown)=>typeof v==="string"?v:undefined,clearTimeout,setTimeout};
 vm.createContext(context);vm.runInContext(js+"\nthis.install=installShortcutCapture;this.command=runDesktopCommand;",context);context.install(window,"native");owners.get("native").ready=true;
 const space={type:"keyDown",key:" ",code:"Space"};expect(emit(space)).toBe(true);expect(emit(space)).toBe(true);emit({...space,type:"keyUp"});
 expect(notifications.some(m=>m.params?.action?.action==="send-prefix")).toBe(true);await context.command("native","send_prefix",{shortcutGeneration:owners.get("native").controller.generation});
 expect(delivered.filter(i=>i.type==="char").map(i=>i.key)).toEqual([" "]);expect(owners.get("native").replay).toBeUndefined();expect(owners.get("native").controller.armed).toBe(false);
 expect(emit(space)).toBe(true);expect(owners.get("native").controller.armed).toBe(true);
 context.reset=undefined;owners.get("native").controller.reset();delete owners.get("native").prefixInput;await context.command("native","send_prefix",{});expect(delivered.filter(i=>i.type==="char")).toHaveLength(2);
 const owner=owners.get("native");owner.copy=true;
 for(const key of ["q","w","v"]){expect(emit({type:"keyDown",key,meta:true})).toBe(false);expect(contents.menuIgnored).toBe(false);}
 for(const input of [{type:"keyDown",key:"c",meta:true},{type:"keyDown",key:"c",control:true}]){expect(emit(input)).toBe(false);expect(contents.menuIgnored).toBe(true);}
 owner.controller.settings.copyBindings={vi:{"Meta-c":""}};expect(emit({type:"keyDown",key:"c",meta:true})).toBe(false);expect(contents.menuIgnored).toBe(false);
 for(const key of ["q","w","v"]){expect(emit(space)).toBe(true);expect(emit({type:"keyDown",key,meta:true})).toBe(true);expect(owner.controller.armed).toBe(false);expect(contents.menuIgnored).toBe(false);}
});

it("zooming an explicit inactive pane makes its window and keyboard target active, and zoom toggles back",async()=>{
 const{createInitialDesktopState,createPane,createWorkspaceWindow,findPane,activateWorkspaceWindow}=await import("../src/desktop/layout-state.js"),{activatePane}=await import("../src/desktop/pane-layout.js");
 const state=createInitialDesktopState("/w"),native=state.nativeWindows[0]!,tab=native.windows[0]!,a=tab.root,b=createPane("/w");tab.root={type:"split",id:"split",direction:"columns",ratio:.5,first:a,second:b};const other=createWorkspaceWindow("/w");native.windows.push(other);
 const source=readFileSync(new URL("../src/desktop/main.ts",import.meta.url),"utf8"),ast=ts.createSourceFile("main.ts",source,ts.ScriptTarget.Latest,true),fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==="runDesktopCommand")!;
 const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.None}}).outputText;
 const context:any={objectParams:(v:unknown)=>v,optionalString:(v:unknown)=>typeof v==="string"?v:undefined,requireDesktopState:()=>state,requiredNativeWindow:()=>native,requiredWorkspaceWindow:(_:unknown,id:string)=>native.windows.find(w=>w.id===(id??native.activeWindowId)),requirePane:(w:any,id:string)=>{const p=findPane(w.root,id);if(!p)throw new Error("missing");return p;},activatePane,activateWorkspaceWindow,commitLayout(){},desktopResult:()=>({})};vm.createContext(context);vm.runInContext(js+"\nthis.run=runDesktopCommand;",context);
 context.run(native.id,"zoom_pane",{windowId:tab.id,paneId:b.id});expect(tab.activePaneId).toBe(b.id);expect(tab.zoomedPaneId).toBe(b.id);expect(tab.lastPaneId).toBe(a.id);
 context.run(native.id,"zoom_pane",{windowId:tab.id,paneId:b.id});expect(tab.zoomedPaneId).toBeNull();expect(tab.activePaneId).toBe(b.id);
 context.run(native.id,"zoom_pane",{windowId:other.id,paneId:other.activePaneId});expect(native.activeWindowId).toBe(other.id);expect(other.zoomedPaneId).toBe(other.activePaneId);
});
