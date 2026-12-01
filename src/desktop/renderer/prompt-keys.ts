import { t } from "../i18n.js";
import { PromptTextModel } from "../prompt-model.js";
import { canonicalKey } from "../shortcuts.js";
import { showMenu } from "./workbench-menu.js";

interface PromptDefaults { mode():"vi"|"emacs"; paste():Promise<string>; error(error:unknown):void }
let defaults:PromptDefaults={mode:()=>"emacs",paste:async()=>"",error:error=>console.error(error instanceof Error?error.message:t("Input operation failed", "输入操作失败"))};
let saved:string|undefined;
export function configurePromptKeys(value:PromptDefaults):void{defaults=value;}
export interface PromptKeyOptions {
  history?:string[];
  complete?(text:string,cursor:number):Array<{label:string;value:string;start:number;end:number}>;
  search?(value:string,direction:number):string|undefined;
  submit?():void;
  cancel?():void;
  passKeys?:string[];
}
export function installPromptKeys(input:HTMLInputElement,options:PromptKeyOptions={}):()=>void{
  const model=new PromptTextModel(defaults.mode(),options.history??[]),dialog=input.closest("dialog"),baseKeys=dialog?.dataset.menuKeys??"";
  const menuKeys="C-a C-b C-c C-d C-e C-f C-g C-h C-j C-k C-n C-p C-r C-s C-t C-u C-v C-w C-y C-Left C-Right M-b M-f";
  let completionClose:(()=>void)|undefined;
  const load=()=>{model.load(input.value,input.selectionStart??input.value.length,input.selectionEnd??input.value.length);model.saved=saved;};
  const paint=()=>{
    input.dataset.promptMode=model.mode==="vi"?(model.entry?"insert":"command"):"emacs";
    input.title=model.quoted?t("Quoting the next key", "正在引用下一键"):model.mode==="vi"?(model.entry?t("vi insert mode · Esc enters command mode", "vi 插入态 · Esc切命令态"):t("vi command mode · i edits, q cancels", "vi 命令态 · i编辑，q取消")):t("Emacs command input · Ctrl+A/E moves to start/end, ↑↓ browses history, Tab completes", "Emacs命令输入 · Ctrl+A/E行首尾，↑↓历史，Tab补全");
    if(dialog){const keys=document.activeElement===input?(model.quoted?"*":[baseKeys,menuKeys].join(" ")):baseKeys;if(dialog.dataset.menuKeys!==keys)dialog.dataset.menuKeys=keys;}
  };
  const write=()=>{const changed=input.value!==model.text;input.value=model.text;input.setSelectionRange(model.start,model.end);saved=model.saved;paint();if(changed)input.dispatchEvent(new Event("input",{bubbles:true}));};
  const keydown=(event:KeyboardEvent)=>{
    if(event.isComposing||event.key==="Dead"||event.key==="Process"){model.quoted=false;paint();return;}
    if(["Shift","Control","Alt","Meta","CapsLock","AltGraph"].includes(event.key))return;
    const key=canonicalKey({type:"keyDown",key:event.key,code:event.code,control:event.ctrlKey,alt:event.altKey,shift:event.shiftKey,meta:event.metaKey});
    if(!model.quoted&&options.passKeys?.includes(key))return;
    const mode=defaults.mode();if(model.mode!==mode){model.mode=mode;model.reset();}
    load();
    // Option may produce a literal Unicode character on macOS. Physical Meta
    // normalization belongs to explicit command modes, not ordinary text entry.
    if(!model.quoted&&(model.mode!=="vi"||model.entry)&&event.altKey&&!event.ctrlKey&&!event.metaKey&&/[^\x00-\x7f]/.test(event.key))return;
    const effect=model.apply(key,event.key);if(!effect.handled||effect.complete&&!options.complete)return;
    event.preventDefault();event.stopImmediatePropagation();write();
    if(effect.cancel){if(options.cancel)options.cancel();else dialog?.close();return;}
    if(effect.submit){if(options.submit)options.submit();else input.form?.requestSubmit();return;}
    if(effect.searchDirection!==undefined){const replacement=options.search?.(input.value,effect.searchDirection);if(replacement!==undefined){input.value=replacement;input.setSelectionRange(replacement.length,replacement.length);}return;}
    if(effect.paste){const text=input.value,start=input.selectionStart,end=input.selectionEnd;void defaults.paste().then(value=>{if(!input.isConnected||input.value!==text||input.selectionStart!==start||input.selectionEnd!==end)return;load();model.insert(value);write();}).catch(defaults.error);}
    if(effect.complete&&options.complete){
      const text=input.value,choices=options.complete(text,input.selectionStart??text.length).slice(0,10),rect=input.getBoundingClientRect();
      const replace=(choice:typeof choices[number])=>{if(!input.isConnected||input.value!==text)return;input.focus();input.setRangeText(choice.value,choice.start,choice.end,"end");input.dispatchEvent(new Event("input",{bubbles:true}));};
      if(choices.length===1)replace(choices[0]!);
      else if(choices.length>1){completionClose?.();completionClose=showMenu(choices.map((choice,index)=>({key:String(index),label:choice.label,run:()=>replace(choice)})),rect.left,rect.bottom+4,true);}
    }
  };
  const composing=()=>{model.quoted=false;paint();};
  const focused=()=>paint();
  const blurred=()=>{model.quoted=false;paint();};
  const submitted=()=>{load();model.remember();};
  const closed=()=>{model.reset();paint();};
  input.addEventListener("keydown",keydown);input.addEventListener("focus",focused);input.addEventListener("blur",blurred);input.addEventListener("compositionstart",composing);input.form?.addEventListener("submit",submitted,{capture:true});dialog?.addEventListener("close",closed);paint();
  return()=>{completionClose?.();input.removeEventListener("keydown",keydown);input.removeEventListener("focus",focused);input.removeEventListener("blur",blurred);input.removeEventListener("compositionstart",composing);input.form?.removeEventListener("submit",submitted,{capture:true});dialog?.removeEventListener("close",closed);if(dialog)dialog.dataset.menuKeys=baseKeys;};
}
