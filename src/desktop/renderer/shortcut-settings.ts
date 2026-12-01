import { t } from "../i18n.js";
import { copyBindings, copyActionLabels, copyActionLabel, effectiveCopyBindings } from "../copy-bindings.js";
import { parseKeyboardSettings, validateKeyboardSettings, shortcutBindings, shortcutActionId,resolveShortcut,validShortcutKey, type KeyboardSettings } from "../shortcuts.js";

export function showShortcutSettings(current: KeyboardSettings, save: (settings: KeyboardSettings) => Promise<void>): Promise<void> {
  return new Promise(resolve => {
    let draft=structuredClone(current);
    const dialog=document.createElement("dialog");dialog.className="workbench-dialog shortcut-settings";
    const title=document.createElement("strong");title.textContent=t("Shortcuts and Keyboard Controls", "快捷键与键盘操作");
    const intro=document.createElement("p");intro.textContent=t("The workbench handles app shortcuts while the prefix is active. Esc, switching focus, and input method composition cancel it. System shortcuts still work.", "前缀期间由工作台接管应用快捷键。Esc、失焦或输入法组合会取消；系统级快捷键仍由系统处理。");
    const form=document.createElement("form");form.id=`shortcut-settings-${crypto.randomUUID()}`;const fields=document.createElement("div");fields.className="shortcut-setting-fields";
    const field=(label:string,input:HTMLElement)=>{const l=document.createElement("label");l.textContent=label;l.append(input);fields.append(l);};
    const prefix=document.createElement("input");prefix.value=draft.prefix;prefix.setAttribute("aria-label",t("Prefix key", "前缀键"));field(t("Prefix key (e.g. C-b, C-a)", "前缀键（如 C-b、C-a）"),prefix);
    const numeric=(value:number,label:string,max:number)=>{const input=document.createElement("input");input.type="number";input.min="0";input.max=String(max);input.step="1";input.value=String(value);field(label,input);return input;};
    const timeout=numeric(draft.prefixTimeout,t("Prefix timeout in ms (0 for no limit)", "前缀等待 · 毫秒（0=不限）"),60000),repeat=numeric(draft.repeatTime,t("Repeat navigation in ms (0 to disable)", "连续方向键 · 毫秒（0=关闭）"),5000);
    const mode=(value:"vi"|"emacs",label:string)=>{const select=document.createElement("select");for(const value of ["vi","emacs"]){const o=document.createElement("option");o.value=value;o.textContent=value;select.append(o);}select.value=value;field(label,select);return select;};
    const copyMode=mode(draft.modeKeys,t("Copy mode", "复制模式")),promptMode=mode(draft.statusKeys,t("Command input", "命令输入"));
    const filter=document.createElement("input");filter.type="search";filter.placeholder=t("Filter by key or action", "筛选按键或操作");filter.setAttribute("aria-label",t("Filter key bindings", "筛选键绑定"));
    const list=document.createElement("div");list.className="shortcut-bindings";
    const table=document.createElement("select");table.setAttribute("aria-label",t("Key table", "键表"));for(const[value,label]of [["prefix",t("Prefix Keys", "前缀键")],["vi",t("Copy Mode · vi", "复制模式 · vi")],["emacs",t("Copy Mode · emacs", "复制模式 · emacs")]]){const option=document.createElement("option");option.value=value!;option.textContent=label!;table.append(option);}
    const bindings=()=>table.value==="prefix"?draft.bindings:((draft.copyBindings??={})[table.value as "vi"|"emacs"]??={});
    const defaults=()=>table.value==="prefix"?Object.fromEntries([...new Set([draft.prefix,...shortcutBindings.map(binding=>binding.key)])].flatMap(key=>{const binding=resolveShortcut(key,{...draft,bindings:{}});return binding?[[key,{id:shortcutActionId(binding),label:binding.label}]]:[]})):Object.fromEntries(Object.entries(effectiveCopyBindings(table.value as "vi"|"emacs")).filter(([key])=>!/(?:Mouse|Click|Wheel)/.test(key)).map(([key,binding])=>[key,{id:binding.action,label:copyActionLabel(binding.action)}]));
    const actionOptions=()=>[...new Map(shortcutBindings.map(binding=>[shortcutActionId(binding),binding])).values()];
    const actionSelect=()=>{const select=document.createElement("select");for(const[id,label]of table.value==="prefix"?actionOptions().map(item=>[shortcutActionId(item),item.label]):Object.keys(copyActionLabels).map(id=>[id,copyActionLabel(id)])){const option=document.createElement("option");option.value=id!;option.textContent=label!;select.append(option);}return select;};
    const render=()=>{
      const map=defaults(),bound=bindings(),keys=[...new Set([...Object.keys(map),...Object.keys(bound)])],term=filter.value.toLocaleLowerCase();
      list.replaceChildren(...keys.filter(key=>`${key} ${map[key]?.label??""}`.toLocaleLowerCase().includes(term)).map(key=>{
        const row=document.createElement("label"),code=document.createElement("kbd"),select=actionSelect();row.className="shortcut-binding-row";code.textContent=key;
        const inherit=document.createElement("option");inherit.value="__default";inherit.textContent=t(`Default: ${map[key]?.label??t("Unbound", "未绑定")}`, `默认：${map[key]?.label??t("Unbound", "未绑定")}`);select.prepend(inherit);
        const unbound=document.createElement("option");unbound.value="";unbound.textContent=t("Unbound", "未绑定");select.append(unbound);
        select.value=Object.hasOwn(bound,key)?bound[key]!:"__default";select.setAttribute("aria-label",t(`Action for ${key}`, `${key} 对应操作`));
        select.addEventListener("change",()=>{if(select.value==="__default")delete bound[key];else Object.defineProperty(bound,key,{value:select.value,enumerable:true,configurable:true,writable:true});});row.append(code,select);return row;
      }));
    };
    filter.addEventListener("input",render);prefix.addEventListener("input",()=>{if(validShortcutKey(prefix.value.trim())){draft.prefix=prefix.value.trim();render();}});
    const add=document.createElement("div");add.className="shortcut-add-binding";
    const addKey=document.createElement("input");addKey.placeholder=t("New key, e.g. v or C-x", "新按键，如 v、C-x");addKey.setAttribute("aria-label",t("New key", "新增按键"));const addAction=actionSelect();addAction.setAttribute("aria-label",t("Action for new binding", "新增绑定的操作"));
    const addButton=document.createElement("button");addButton.type="button";addButton.textContent=t("Add Binding", "添加绑定");add.append(addKey,addAction,addButton);
    table.addEventListener("change",()=>{const select=actionSelect();addAction.replaceChildren(...select.childNodes);render();});
    const error=document.createElement("p");error.className="workbench-input-error";
    addButton.addEventListener("click",()=>{try{const key=addKey.value.trim();const bound=bindings(),had=Object.hasOwn(bound,key),previous=bound[key];Object.defineProperty(bound,key,{value:addAction.value,enumerable:true,configurable:true,writable:true});try{draft=validateKeyboardSettings(draft);}catch(error){if(had)bound[key]=previous!;else delete bound[key];throw error;}addKey.value="";error.textContent="";render();}catch(e){error.textContent=e instanceof Error?e.message:String(e);}});
    const buttons=document.createElement("div");buttons.className="workbench-dialog-actions";
    const reset=document.createElement("button"),cancel=document.createElement("button"),accept=document.createElement("button");reset.type=cancel.type="button";accept.type="submit";accept.setAttribute("form",form.id);reset.textContent=t("Restore Defaults", "恢复默认");cancel.textContent=t("Cancel", "取消");accept.textContent=t("Save", "保存");accept.className="primary-button";
    reset.addEventListener("click",()=>{draft=parseKeyboardSettings({});prefix.value=draft.prefix;timeout.value=String(draft.prefixTimeout);repeat.value=String(draft.repeatTime);copyMode.value=draft.modeKeys;promptMode.value=draft.statusKeys;render();});cancel.addEventListener("click",()=>dialog.close());buttons.append(reset,cancel,accept);
    form.append(fields,table,filter,list,add,error);dialog.append(title,intro,form,buttons);document.body.append(dialog);
    form.addEventListener("submit",event=>{event.preventDefault();void(async()=>{try{const settings=validateKeyboardSettings({...draft,prefix:prefix.value.trim(),prefixTimeout:Number(timeout.value),repeatTime:Number(repeat.value),modeKeys:copyMode.value,statusKeys:promptMode.value});accept.disabled=true;await save(settings);dialog.close();}catch(e){error.textContent=e instanceof Error?e.message:String(e);}finally{accept.disabled=false;}})();});
    dialog.addEventListener("close",()=>{dialog.remove();resolve();},{once:true});render();dialog.showModal();prefix.focus();
  });
}
