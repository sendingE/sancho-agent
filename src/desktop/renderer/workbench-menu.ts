import { t } from "../i18n.js";
import { canonicalKey } from "../shortcuts.js";
const eventKey=(event:KeyboardEvent)=>canonicalKey({type:"keyDown",key:event.key,code:event.code,control:event.ctrlKey,alt:event.altKey,meta:event.metaKey,shift:event.shiftKey});
let dialogError:(error:unknown)=>void=error=>console.error(error instanceof Error?error.message:t("Interface operation failed", "界面操作失败"));
export function setDialogErrorHandler(handler:(error:unknown)=>void):void{dialogError=handler;}

export interface MenuAction { key: string; label: string; disabled?: boolean; run(): void | Promise<void> }
export function showMenu(items: MenuAction[], x?: number, y?: number,completion=false,onClosed?:()=>void): ()=>void {
  if(!items.length)return()=>undefined;
  const dialog = document.createElement("dialog"); dialog.className = "workbench-menu";dialog.setAttribute("role","menu");
  dialog.dataset.menuKeys="C-b C-f C-c C-g";
  let index = Math.max(0, items.findIndex(item => !item.disabled));
  if (x !== undefined) { dialog.style.margin = "0"; dialog.style.left = `${Math.min(x, window.innerWidth - 250)}px`; dialog.style.top = `${Math.min(y ?? 100, window.innerHeight - items.length * 36 - 20)}px`; }
  const render = () => dialog.replaceChildren(...items.map((item, i) => { const button = document.createElement("button"); button.type = "button";button.setAttribute("role","menuitem"); button.disabled = item.disabled === true; button.textContent = `${item.label}    ${item.key}`; button.classList.toggle("selected", i === index); button.addEventListener("pointerenter", () => { index = i; highlight(); }); button.addEventListener("click", () => execute(i)); return button; }));
  const highlight = () => { [...dialog.children].forEach((button, i) => button.classList.toggle("selected", i === index));(dialog.children[index]as HTMLElement|undefined)?.focus();};
  const execute = (i: number) => { const item = items[i]; if (!item || item.disabled) return; dialog.close(); void Promise.resolve().then(()=>item.run()).catch(dialogError); };
  dialog.addEventListener("keydown", event => {
    if (event.isComposing) return;
    const key=eventKey(event),hotkey = items.findIndex(item => item.key === key && !item.disabled);
    if (hotkey >= 0) { event.preventDefault(); execute(hotkey); return; }
    if (["Escape","q","C-c","C-g"].includes(key)) { event.preventDefault(); dialog.close(); return; }
    event.preventDefault();
    if(completion&&key==="BSpace"){dialog.close();return;}
    if(completion&&key==="Tab"){if(index===items.length-1){dialog.close();return;}index++;highlight();return;}
    const direction = ["Up","k","PPage","C-b","BTab"].includes(key) ? -1 : ["Down","j","NPage"].includes(key) ? 1 : 0;
    if (direction) { const paging=["PPage","NPage","C-b"].includes(key);let remaining = paging ? 5 : 1; for (let tries = 0; remaining && tries < items.length * 5; tries++) { const next=index+direction;if(paging&&(next<0||next>=items.length))break;index = (next + items.length) % items.length; if (!items[index]!.disabled) remaining--; } }
    else if (["Home","g"].includes(key)) index = Math.max(0, items.findIndex(item => !item.disabled));
    else if (["End","G"].includes(key)) index = items.findLastIndex(item => !item.disabled);
    else if (key === "Enter") { execute(index); return; }
    highlight();
  });
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => {dialog.remove();onClosed?.();}, { once: true }); document.body.append(dialog); render(); dialog.showModal();if(x!==undefined){const rect=dialog.getBoundingClientRect();dialog.style.left=`${Math.max(8,Math.min(x,window.innerWidth-rect.width-8))}px`;dialog.style.top=`${Math.max(8,Math.min(y??100,window.innerHeight-rect.height-8))}px`;} (dialog.children[index] as HTMLElement | undefined)?.focus();
  return()=>{if(dialog.open)dialog.close();else dialog.remove();};
}
