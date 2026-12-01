import { t } from "../i18n.js";
import { canonicalKey,validShortcutKey } from "../shortcuts.js";
import { showMenu } from "./workbench-menu.js";
import { installPromptKeys } from "./prompt-keys.js";
export { showMenu, setDialogErrorHandler, type MenuAction } from "./workbench-menu.js";
const eventKey=(event:KeyboardEvent)=>canonicalKey({type:"keyDown",key:event.key,code:event.code,control:event.ctrlKey,alt:event.altKey,meta:event.metaKey,shift:event.shiftKey});
export interface TextPromptOptions { title: string; historyKey?:string;label?: string; value?: string; multiline?: boolean; singleCharacter?:boolean; signal?: AbortSignal; onInput?: (value: string) => void; onSearch?:(value:string,direction:number)=>string|undefined; validate?: (value: string) => string | undefined }
const promptHistories=new Map<string,string[]>();
export function textPrompt(options: TextPromptOptions): Promise<string | undefined> {
  return new Promise(resolve => {
    if(options.signal?.aborted){resolve(undefined);return;}
    const dialog = document.createElement("dialog"); dialog.className = "workbench-dialog command-dialog";
    const heading = document.createElement("strong"); heading.textContent = options.title;
    const form = document.createElement("form"), input = document.createElement(options.multiline ? "textarea" : "input"), label = document.createElement("label"), error = document.createElement("p"), buttons = document.createElement("div");
    input.value = options.value ?? ""; input.setAttribute("aria-label", options.label ?? options.title); input.spellcheck = false;
    label.textContent = options.label ?? options.title; label.append(input); error.className = "workbench-input-error";
    const cancel = document.createElement("button"), accept = document.createElement("button"); cancel.type = "button"; cancel.textContent = t("Cancel", "取消"); accept.type = "submit"; accept.textContent = t("OK", "确定"); accept.className = "primary-button";
    buttons.className = "workbench-dialog-actions"; buttons.append(cancel, accept); form.append(label, error, buttons); dialog.append(heading, form); document.body.append(dialog);
    let result: string | undefined;
    const history=promptHistories.get(options.historyKey??options.title)??[];promptHistories.set(options.historyKey??options.title,history);
    const disposeKeys=!options.multiline?installPromptKeys(input as HTMLInputElement,{history,...(options.onSearch?{search:options.onSearch}:{})}):()=>undefined;
    const abort=()=>dialog.close();
    const finish = () => { disposeKeys();options.signal?.removeEventListener("abort",abort); dialog.remove(); resolve(result); };
    options.signal?.addEventListener("abort",abort,{once:true});
    dialog.addEventListener("close", finish, { once: true }); cancel.addEventListener("click", () => dialog.close());
    let composing=false;const maybeSubmit=()=>{if(options.singleCharacter&&!composing&&dialog.open&&Array.from(new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(input.value)).length===1)form.requestSubmit();};
    input.addEventListener("compositionstart",()=>{composing=true;});input.addEventListener("compositionend",()=>{composing=false;maybeSubmit();});
    input.addEventListener("input", () => { error.textContent = ""; options.onInput?.(input.value);maybeSubmit(); });
    if(options.multiline)input.addEventListener("keydown",event=>{const key=event as KeyboardEvent;if((key.ctrlKey||key.metaKey)&&key.key==="Enter"){event.preventDefault();form.requestSubmit();}});
    form.addEventListener("submit", event => { event.preventDefault(); const message = options.validate?.(input.value); if (message) { error.textContent = message; return; } result = input.value; dialog.close(); });
    dialog.showModal(); input.focus(); input.select();
  });
}
/** A dedicated recorder shields application accelerators while reading one key. */
export async function keyPrompt(title=t("Look Up a Shortcut", "查询快捷键")):Promise<string|undefined>{
  let manual=false;
  const captured=await new Promise<string|undefined>(resolve=>{
    const dialog=document.createElement("dialog");dialog.className="workbench-dialog";dialog.dataset.menuKeys="*";
    const heading=document.createElement("strong"),hint=document.createElement("p"),key=document.createElement("kbd"),buttons=document.createElement("div");heading.textContent=title;hint.textContent=t("Press the entire key combination. Esc cancels. C=Ctrl, M=Alt/Option, Meta=⌘.", "按下要查询的完整组合键；Esc取消。C=Ctrl，M=Alt/Option，Meta=⌘。");key.textContent=t("Waiting for key…", "等待按键…");key.className="workbench-key-recorder";buttons.className="workbench-dialog-actions";
    const typed=document.createElement("button"),cancel=document.createElement("button");typed.textContent=t("Enter Key Name", "手动输入键名");cancel.textContent=t("Cancel", "取消");typed.type=cancel.type="button";buttons.append(typed,cancel);dialog.append(heading,hint,key,buttons);document.body.append(dialog);let result:string|undefined;
    typed.addEventListener("click",()=>{manual=true;dialog.close();});cancel.addEventListener("click",()=>dialog.close());
    dialog.addEventListener("keydown",event=>{if(event.isComposing||["Dead","Process","Shift","Control","Alt","Meta","AltGraph","CapsLock"].includes(event.key))return;if(eventKey(event)==="Escape"){event.preventDefault();dialog.close();return;}event.preventDefault();event.stopImmediatePropagation();result=eventKey(event);dialog.close();});
    dialog.addEventListener("close",()=>{dialog.remove();resolve(result);},{once:true});dialog.showModal();
  });
  return manual?textPrompt({title,label:t("Key name in standard notation, e.g. X, C-Up, or M-1", "规范键名，例如 X、C-Up、M-1"),validate:value=>validShortcutKey(value)?undefined:t("Enter a key in standard notation, e.g. C-Up or M-1", "请输入规范键名，例如 C-Up、M-1")}):captured;
}
export interface ChoiceItem { id: string; label: string; detail?: string; group?: string; parentId?: string; searchText?: string; disabled?: boolean }
export interface ChoiceOptions {
  title: string; items: ChoiceItem[]; search?: string; multiple?: boolean; id?:string;
  currentId?:string;
  previewHorizontal?:boolean;
  acceptLabel?:string;
  acceptOnClick?: boolean;
  actions?: Array<{ key: string; aliases?:string[]; label: string; close?: boolean; current?:boolean; requiresSelection?:boolean; run(ids: string[]): void | Promise<void> }>;
  preview?: (id: string) => string;
}
/** Search retains an active row separate from the input; tagging never deletes source data. */
export function chooseItems(options: ChoiceOptions): Promise<string[] | undefined> {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog"); dialog.className = "workbench-dialog workbench-chooser";
    if(options.id)dialog.id=options.id;
    dialog.dataset.menuKeys="C-n C-p C-b C-f C-t C-g C-s";
    const title = document.createElement("strong"); title.textContent = options.title;
    const close = document.createElement("button"); close.textContent = "×"; close.setAttribute("aria-label", t("Close", "关闭")); close.className = "workbench-dialog-close";
    const input = document.createElement("input"); input.type = "search"; input.placeholder = t("Search… · ↑↓ Select, Enter Open, Esc Back", "搜索… · ↑↓ 选择，Enter 打开，Esc 返回"); input.value = options.search ?? ""; input.setAttribute("aria-label", t("Filter list", "筛选列表"));
    const list = document.createElement("div"); list.className = "workbench-choice-list"; list.tabIndex = 0; list.setAttribute("role", "listbox"); list.setAttribute("aria-label", options.title);
    const preview = document.createElement("pre"); preview.className = "workbench-choice-preview";
    const footer = document.createElement("p"); footer.className = "workbench-chooser-hint";
    const actions = document.createElement("div"); actions.className = "workbench-dialog-actions";
    dialog.append(title, close, input, list, preview, actions, footer); document.body.append(dialog);
    const lifetime=new AbortController();let busy=false;
    let result: string[] | undefined, index = 0, reverse = false, sort = false, previewState = 1, filtered: ChoiceItem[] = [], preferred=options.currentId,searchTerm="";const choicePrefix=crypto.randomUUID();
    const tagged = new Set<string>();
    const collapsed=new Set<string>();
    const ancestors=(item:ChoiceItem):string[]=>{const result:string[]=[];let id=item.parentId;while(id&&!result.includes(id)){result.push(id);id=options.items.find(parent=>parent.id===id)?.parentId;}return result;};
    const descendants=(id:string)=>options.items.filter(item=>ancestors(item).includes(id));
    const toggleTag=(item:ChoiceItem)=>{if(tagged.has(item.id)){tagged.delete(item.id);return;}for(const id of ancestors(item))tagged.delete(id);for(const child of descendants(item.id))tagged.delete(child.id);tagged.add(item.id);};
    const selected = () => tagged.size ? [...tagged] : filtered[index] ? [filtered[index]!.id] : [];
    const perform = async (action: NonNullable<ChoiceOptions["actions"]>[number]) => { if(busy)return;busy=true;try {const current=filtered[index]?.id,ids=action.current?(current?[current]:[]):selected();if(!ids.length&&action.requiresSelection!==false){footer.textContent=t("Select an item first", "请先选择一个项目");return;} await action.run(ids); if(action.close)dialog.close();else{preferred=current;render();} } catch(error){render();footer.textContent=error instanceof Error?error.message:String(error);}finally{busy=false;} };
    const render = () => {
      for(const id of tagged)if(!options.items.some(item=>item.id===id&&!item.disabled))tagged.delete(id);
      const term = input.value.toLocaleLowerCase(),matches=options.items.filter(item => `${item.label} ${item.detail ?? ""} ${item.group ?? ""} ${item.searchText??""}`.toLocaleLowerCase().includes(term)),visible=new Set(matches.flatMap(item=>[item.id,...ancestors(item)]));
      filtered=options.items.filter(item=>visible.has(item.id)&&(Boolean(term)||!ancestors(item).some(id=>collapsed.has(id))));
      if(!options.items.some(item=>item.parentId)){if (sort) filtered.sort((a,b) => a.label.localeCompare(b.label)); if (reverse) filtered.reverse();}
      else if(sort||reverse){const visit=(parent?:string):ChoiceItem[]=>{let children=filtered.filter(item=>item.parentId===parent);if(sort)children.sort((a,b)=>a.label.localeCompare(b.label));if(reverse)children.reverse();return children.flatMap(item=>[item,...visit(item.id)]);};filtered=visit();}
      if(preferred){const selected=filtered.findIndex(item=>item.id===preferred);if(selected>=0)index=selected;preferred=undefined;}
      index = Math.max(0, Math.min(index, filtered.length - 1));
      list.replaceChildren(...filtered.map((item, i) => {
        const button = document.createElement("button"); button.type = "button"; button.tabIndex=-1;button.id=`choice-${choicePrefix}-${i}`;button.className = `workbench-choice${i === index ? " selected" : ""}`; button.disabled = item.disabled === true;
        button.dataset.id = item.id; button.setAttribute("role", "option"); button.setAttribute("aria-selected", String(i === index));
        const label = document.createElement("span"),children=options.items.some(child=>child.parentId===item.id);label.className="workbench-choice-label";const shortcut=document.createElement("kbd");shortcut.className="workbench-choice-key";shortcut.textContent=i<10?String(i):i<36?`Alt+${String.fromCharCode(97+i-10)}`:"";if(shortcut.textContent)label.append(shortcut);label.append(document.createTextNode(`${children?(collapsed.has(item.id)?"▸ ":"▾ "):""}${tagged.has(item.id)?"✓ ":""}${item.label}`));button.style.paddingLeft=`${12+ancestors(item).length*16}px`;
        const detail = document.createElement("small"); detail.textContent = [item.group, item.detail].filter(Boolean).join(" · "); button.append(label, detail);
        if (options.acceptOnClick && item.detail) button.title = item.detail;
        button.addEventListener("click", () => {
          index = i;
          if (options.acceptOnClick) accept();
          else { list.focus(); render(); }
        });
        button.addEventListener("dblclick", () => accept());
        button.addEventListener("contextmenu", event => { event.preventDefault(); index = i; render(); {childMenuClose?.();childMenuClose=showMenu([{key:"Enter",label:options.acceptLabel??t("Open Item", "打开此项"),disabled:item.disabled===true,run:accept},...(options.actions??[]).map(action => ({ key: action.key, label: action.label, run: () => perform(action) })),{key:"q",label:t("Back", "返回"),run:()=>dialog.close()}], event.clientX, event.clientY,false,()=>list.focus());} });
        return button;
      }));
      preview.hidden = !options.preview || !previewState;preview.style.maxHeight=previewState===2?"35vh":"18vh";list.style.maxHeight=previewState===2?"25vh":"40vh"; preview.textContent = filtered[index] && options.preview ? options.preview(filtered[index]!.id) : "";
      footer.textContent = [
        t(`Items: ${filtered.length}`, `${filtered.length} 项`),
        sort ? t("Name order", "按名称排序") : t("Default order", "默认顺序"),
        reverse ? t("Reverse", "逆序") : "",
        tagged.size ? t(`Selected: ${tagged.size}`, `已选 ${tagged.size} 项`) : "",
        options.multiple ? t("t Mark, Ctrl+t Select All, T Clear", "t 标记，Ctrl+t 全选，T 清除") : "",
        searchTerm ? t(`Search ${searchTerm}`, `查找 ${searchTerm}`) : "",
        t("/ Search, f Filter, q Back", "/ 查找，f 筛选，q 返回"),
      ].filter(Boolean).join(" · ");
      for (const button of actions.querySelectorAll<HTMLButtonElement>("button")) button.disabled = button.dataset.requiresSelection!=="false"&&!selected().length;
      list.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
      list.setAttribute("aria-activedescendant",list.querySelector<HTMLElement>(".selected")?.id??"");
    };
    const accept = () => { if (filtered[index] && !filtered[index]!.disabled) { result = [filtered[index]!.id]; dialog.close(); } };
    close.addEventListener("click", () => dialog.close());
    for (const action of options.actions ?? []) { const button = document.createElement("button"); button.type = "button";button.dataset.requiresSelection=String(action.requiresSelection!==false); button.textContent = `${action.label} (${action.key})`; button.addEventListener("click", () => { void perform(action); }); actions.append(button); }
    input.addEventListener("input", () => { index = 0; render(); });
    const scrollPreview=(direction:number)=>{preview.style.whiteSpace="pre";preview.scrollLeft+=direction*80;};
    preview.addEventListener("contextmenu",event=>{event.preventDefault();childMenuClose?.();childMenuClose=showMenu([...(options.previewHorizontal?[{key:"<",label:t("Scroll Preview Left", "预览向左"),run:()=>scrollPreview(-1)},{key:">",label:t("Scroll Preview Right", "预览向右"),run:()=>scrollPreview(1)}]:[]),{key:"q",label:t("Back", "返回"),run:()=>dialog.close()}],event.clientX,event.clientY,false,()=>list.focus());});
    const find=(direction:number)=>{if(!searchTerm||!filtered.length)return;for(let n=1;n<=filtered.length;n++){const at=(index+direction*n+filtered.length)%filtered.length,item=filtered[at]!;if(`${item.label} ${item.detail??""} ${item.searchText??""}`.toLocaleLowerCase().includes(searchTerm.toLocaleLowerCase())){index=at;render();return;}}footer.textContent=t("No matching items", "未找到匹配项目");};
    dialog.addEventListener("keydown", event => {
      if (event.isComposing) return;
      const editing = event.target === input, key = eventKey(event);
      if (key === "Escape") return;
      if (key === "Tab"||key==="BTab") return;
      if (event.target === close && (key === "Enter" || key === "Space")) return;
      if (key === "Enter") { event.preventDefault(); accept(); return; }
      if (key === "Down" || key === "Up" || (!editing && ["j","k"].includes(key)) || ["C-n","C-p"].includes(key)) {
        event.preventDefault(); index += ["Down","j","C-n"].includes(key) ? 1 : -1; render(); return;
      }
      if (editing) return;
      event.preventDefault();
      if(options.previewHorizontal&&(key==="<"||key===">")){scrollPreview(key==="<"?-1:1);return;}
      if (key === "q" || key==="C-g") { dialog.close(); return; }
      if (key==="f") { input.focus(); input.select(); return; }
      if (["/","?","C-s"].includes(key)) {void textPrompt({signal:lifetime.signal,title:t("Search List Items", "查找列表项目"),value:searchTerm}).then(value=>{if(!dialog.isConnected)return;if(value!==undefined){searchTerm=value;find(1);}list.focus();});return;}
      if(key==="n"||key==="N"){find(key==="n"?1:-1);return;}
      if (["NPage","PPage","C-b","C-f"].includes(key)) { const size=Math.max(1,Math.floor(list.clientHeight/Math.max(1,list.firstElementChild?.getBoundingClientRect().height??40)));index += ["NPage","C-f"].includes(key) ? size : -size; render(); return; }
      const item=filtered[index];
      if(item&&["Left","h","-"].includes(key)){if(options.items.some(child=>child.parentId===item.id)&&!collapsed.has(item.id))collapsed.add(item.id);else if(item.parentId){preferred=item.parentId;}else index=Math.max(0,index-1);render();return;}
      if(item&&["Right","l","+"].includes(key)){if(collapsed.has(item.id))collapsed.delete(item.id);else {const child=options.items.find(child=>child.parentId===item.id);if(child)preferred=child.id;else index=Math.min(filtered.length-1,index+1);}render();return;}
      if(key==="M--"||key==="M-+"){for(const root of options.items.filter(item=>!item.parentId)){if(key==="M--")collapsed.add(root.id);else collapsed.delete(root.id);}render();return;}
      if (["g","Home"].includes(key)) index = 0;
      else if (["G","End"].includes(key)) index = filtered.length - 1;
      else if (options.multiple && key === "C-t") for (const item of filtered.filter(item=>!item.parentId)) tagged.add(item.id);
      else if (options.multiple && key === "t" && filtered[index]) toggleTag(filtered[index]!);
      else if (key === "T") tagged.clear();
      else if (key === "O") {preferred=filtered[index]?.id;sort = !sort;}
      else if (key === "r") {preferred=filtered[index]?.id;reverse = !reverse;}
      else if (key === "v") previewState=(previewState+1)%3;
      else if(key==="H"&&options.currentId){input.value="";collapsed.clear();preferred=options.currentId;}
      else if (/^[0-9]$/.test(key)) { index = Number(key); if (index < filtered.length) accept(); return; }
      else if (/^M-[a-z]$/.test(key)) { index = key.charCodeAt(2) - 97 + 10; if (index < filtered.length) accept(); return; }
      else { const action = options.actions?.find(action => action.key === key||action.aliases?.includes(key)); if (action) void perform(action); }
      render();
    });
    let childMenuClose:(()=>void)|undefined;
    const disposeFilter=installPromptKeys(input,{passKeys:["Up","Down","C-n","C-p","Enter","Tab","BTab"]});
    dialog.addEventListener("close", () => { lifetime.abort();disposeFilter();childMenuClose?.();dialog.remove(); resolve(result); }, { once: true });
    render(); dialog.showModal(); if(options.search!==undefined)input.focus();else list.focus();list.querySelector(".selected")?.scrollIntoView({block:"nearest"});
  });
}
