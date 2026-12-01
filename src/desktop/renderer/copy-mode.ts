import { t } from "../i18n.js";
import { CopyTextModel, type TextPoint } from "../copy-model.js";
import { copyBindings,effectiveCopyBindings } from "../copy-bindings.js";
import { canonicalKey } from "../shortcuts.js";
import { textPrompt, showMenu } from "./workbench-dialogs.js";

interface CopyPane { element: HTMLElement; messages: HTMLElement; conversation: HTMLElement; prompt: HTMLTextAreaElement; copyMode: boolean; followTail: boolean; update(): void }
export class CopyModeView {
  readonly model: CopyTextModel;
  private readonly surface = document.createElement("section");
  private readonly viewport = document.createElement("div");
  private readonly content = document.createElement("div");
  private readonly status = document.createElement("span");
  private count = "";
  private busy = false;
  private dragging = false;
  private moved = false;
  private closed = false;
  private readonly lifetime=new AbortController();
  private lastPaintedTop = -1;
  private mouseCopyTimer: number | undefined;
  private dragFrame:number|undefined;
  private dragPoint:{x:number;y:number}|undefined;
  private readonly stopDrag=()=>{this.dragging=false;if(this.dragFrame!==undefined)cancelAnimationFrame(this.dragFrame);this.dragFrame=undefined;};
  private menuClose:(()=>void)|undefined;
  private readonly lineHeight = 22;
  private readonly resize: ResizeObserver;
  constructor(private readonly pane: CopyPane, private readonly options: { mode(): "vi" | "emacs"; bindings?():Record<string,string>; save(text: string, append: boolean): Promise<void | { copied: boolean }>; exited(): void; error(error: unknown): void }) {
    this.model = new CopyTextModel(this.readText());
    this.model.move({ row: Math.round((this.model.lines.length-1) * pane.conversation.scrollTop / Math.max(1,pane.conversation.scrollHeight-pane.conversation.clientHeight)), column: 0 });
    this.surface.className = "copy-surface"; this.surface.setAttribute("aria-label", t("Chat copy mode", "聊天文字复制模式"));
    const header=document.createElement("header"),title=document.createElement("strong");title.textContent=t("Copy and Search", "复制与查找");
    const button=(label:string,action:()=>void)=>{const b=document.createElement("button");b.type="button";b.textContent=label;b.addEventListener("click",action);return b;};
    header.append(title,button(t("Search", "查找"),()=>void this.perform("search-forward")),button(t("Rectangular Selection", "矩形选区"),()=>void this.perform("rectangle-toggle")),button(t("Copy and Save to Local Buffer", "复制并存入本机缓冲"),()=>void this.perform("copy-pipe-and-cancel")),button(t("Return to Chat", "返回聊天"),()=>this.close()));
    this.viewport.className="copy-viewport";this.viewport.tabIndex=0;this.viewport.setAttribute("role","textbox");this.viewport.setAttribute("aria-readonly","true");this.viewport.setAttribute("aria-label",t("Chat text. Use arrow keys to move, Space to start selecting, and q to return.", "聊天文字，方向键移动，空格开始选择，q返回"));
    this.content.className="copy-content";this.viewport.append(this.content);
    const footer=document.createElement("footer");footer.append(this.status);this.surface.append(header,this.viewport,footer);pane.element.append(this.surface);
    this.resize=new ResizeObserver(()=>{this.model.pageSize=Math.max(1,Math.floor(this.viewport.clientHeight/this.lineHeight));this.paint();});this.resize.observe(this.viewport);
    this.viewport.addEventListener("scroll",()=>{const top=Math.max(0,Math.floor(this.viewport.scrollTop/this.lineHeight));if(top!==this.lastPaintedTop){this.model.top=Math.min(this.model.lines.length-1,top);this.paint(false);}});
    this.viewport.addEventListener("pointerdown",event=>{
      if(event.button!==0)return;const point=this.pointAt(event.clientX,event.clientY);if(!point)return;event.preventDefault();this.focus();
      if(this.mouseCopyTimer)window.clearTimeout(this.mouseCopyTimer);
      if(!event.shiftKey||!this.model.anchor)this.model.anchor={...point};this.model.lineSelection=false;this.model.move(point);this.dragging=true;this.moved=false;this.viewport.setPointerCapture(event.pointerId);this.dragPoint={x:event.clientX,y:event.clientY};this.dragFrame=requestAnimationFrame(()=>this.dragScroll());this.paint();
    });
    this.viewport.addEventListener("pointermove",event=>{if(!this.dragging)return;this.dragPoint={x:event.clientX,y:event.clientY};const point=this.pointAt(event.clientX,event.clientY);if(point){this.moved ||= point.row!==this.model.cursor.row||point.column!==this.model.cursor.column;this.model.move(point);this.paint();}});
    this.viewport.addEventListener("pointerup",event=>{if(!this.dragging)return;this.stopDrag();if(this.viewport.hasPointerCapture(event.pointerId))this.viewport.releasePointerCapture(event.pointerId);if(this.moved&&this.model.selectedText().length>1)void this.perform("copy-pipe-and-cancel");});
    this.viewport.addEventListener("pointercancel",this.stopDrag);this.viewport.addEventListener("lostpointercapture",this.stopDrag);window.addEventListener("blur",this.stopDrag);
    this.viewport.addEventListener("dblclick",event=>{event.preventDefault();const point=this.pointAt(event.clientX,event.clientY);if(point)this.model.move(point);this.model.apply("select-word");this.paint();this.mouseCopyTimer=window.setTimeout(()=>void this.perform("copy-pipe-and-cancel"),300);});
    this.viewport.addEventListener("click",event=>{if(event.detail===3){if(this.mouseCopyTimer)window.clearTimeout(this.mouseCopyTimer);this.model.apply("select-line");this.paint();void this.perform("copy-pipe-and-cancel");}});
    this.viewport.addEventListener("contextmenu",event=>{event.preventDefault();this.menuClose?.();this.menuClose=showMenu([
      {key:"y",label:t("Copy Selection and Return", "复制选区并返回"),run:()=>this.perform("copy-pipe-and-cancel")},
      {key:"v",label:t("Toggle Rectangular Selection", "切换矩形选区"),run:()=>this.perform("rectangle-toggle")},
      {key:"/",label:t("Search", "查找"),run:()=>this.perform("search-forward")},
      {key:"q",label:t("Return to Chat", "返回聊天"),run:()=>this.close()},
    ],event.clientX,event.clientY);});
    pane.copyMode=true;pane.followTail=false;pane.update();this.paint();this.focus();
  }
  private readText(): string { return this.pane.messages.innerText || this.pane.messages.textContent || ""; }
  focus(): void { this.viewport.focus({preventScroll:true}); }
  close(restoreFocus=true): void {
    if(this.closed)return;this.closed=true;this.stopDrag();window.removeEventListener("blur",this.stopDrag);this.lifetime.abort();this.menuClose?.();if(this.mouseCopyTimer)window.clearTimeout(this.mouseCopyTimer);this.resize.disconnect();this.surface.remove();this.pane.copyMode=false;this.pane.update();if(restoreFocus)this.pane.prompt.focus({preventScroll:true});this.options.exited();
  }
  handle(event:KeyboardEvent):void {
    if(this.closed||event.isComposing||event.key==="Dead"||event.key==="Process")return;
    if(["Shift","Control","Alt","Meta","AltGraph","CapsLock"].includes(event.key))return;
    const key=canonicalKey({type:"keyDown",key:event.key,code:event.code,control:event.ctrlKey,alt:event.altKey,shift:event.shiftKey,meta:event.metaKey});
    if((event.metaKey||event.ctrlKey||event.altKey)&&!effectiveCopyBindings(this.options.mode(),this.options.bindings?.())[key])return;
    event.preventDefault();event.stopImmediatePropagation();
    void this.key(key).catch(this.options.error);
  }
  async key(key:string):Promise<void> {
    if(this.busy||this.closed)return;
    if(this.count && /^\d$/.test(key)){this.count=(this.count+key).slice(0,9);this.paint();return;}
    const spec=effectiveCopyBindings(this.options.mode(),this.options.bindings?.())[key];
    if(spec?.action==="repeat-count"){this.count=key.replace(/^M-/,"");this.paint();return;}
    const action=spec?.action;
    if(!action)return;
    const count=Math.max(1,Number(this.count)||1)*(spec?.count??1);this.count="";await this.perform(action,count);
  }
  async perform(action:string,count=1):Promise<void> {
    if(this.busy||this.closed)return;
    let value:string|undefined;
    const spec=Object.values(copyBindings).flatMap(table=>Object.values(table)).find(binding=>binding.action===action);
    if(spec?.prompt && action!=="repeat-count"){
      const original={...this.model.cursor},top=this.model.top,search=this.model.search,direction=this.model.searchDirection;
      const query=spec.prompt==="search",backwards=action.includes("backward"),incremental=action.endsWith("incremental");let previewMessage:string|undefined,previewed:string|undefined,effectiveDirection=backwards?-1:1;
      value=await textPrompt({signal:this.lifetime.signal,historyKey:query?"copy-search":spec.prompt==="character"?"copy-jump":"copy-line",title:query?(backwards?t("Search Forward", "向前查找"):t("Search Backward", "向后查找")):spec.prompt==="character"?t("Find Character in Line", "查找行内字符"):t("Go to Line", "跳到行"),value:query?this.model.search:"",singleCharacter:spec.prompt==="character",label:query?t("Search text", "查找文字"):spec.prompt==="character"?t("Enter one character", "输入一个字符"):t("Line number (starting at 1)", "行号（从1开始）"),
        validate:text=>spec.prompt==="number"&&!/^\d+$/.test(text)?t("Enter a line number", "请输入行号"):spec.prompt==="character"&&Array.from(new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(text)).length!==1?t("Enter one character", "请输入一个字符"):undefined,
        ...(incremental?{onInput:(text:string)=>{this.model.move(original);this.model.top=top;previewMessage=text&&!this.model.find(text,effectiveDirection,count)?t(`No match for ${text}`, `未找到：${text}`):undefined;previewed=text;this.paint();if(previewMessage)this.status.textContent=previewMessage;},onSearch:(text:string,direction:number)=>{const term=text||search;if(term){this.model.find(term,direction);previewed=term;effectiveDirection=direction;this.paint();}return term;}}:{})});
      if(this.closed)return;
      if(value===undefined){this.model.move(original);this.model.top=top;this.model.search=search;this.model.searchDirection=direction;this.paint();this.focus();return;}
      if(incremental&&previewed===value){this.model.search=value;this.model.searchDirection=effectiveDirection;this.paint();if(previewMessage)this.status.textContent=previewMessage;this.focus();return;}
      this.model.move(original);this.model.top=top;this.focus();
    }
    const effect=this.model.apply(action,count,value);
    if(effect.refresh){this.model.setText(this.readText());this.status.textContent=t("Content refreshed. Selection cleared.", "内容已刷新，选区已清除");}
    if(effect.copy){
      this.busy=true;this.status.textContent=t("Saving copied text…", "正在保存复制内容…");
      try{const result=await this.options.save(effect.copy,effect.append===true);if(result&&result.copied===false){this.busy=false;this.paint();this.status.textContent=t("Saved to the local buffer. A newer copy kept the system clipboard; the selection is still active.", "已存入本机缓冲；系统剪贴板使用了较新的复制内容，选区仍保留");return;}}catch(error){this.options.error(error);this.busy=false;this.paint();this.status.textContent=t("Could not save. The selection was kept so you can retry.", "保存失败，选区已保留，可重试");return;}
      this.busy=false;
    }
    if(effect.exit){this.close();return;}this.paint();
    if(action==="cursor-centre-horizontal") {const cursor=this.content.querySelector<HTMLElement>(".copy-cursor"),rect=cursor?.getBoundingClientRect(),viewport=this.viewport.getBoundingClientRect();if(rect)this.viewport.scrollLeft+=rect.left-viewport.left-viewport.width/2;}
    if(effect.message)this.status.textContent=effect.message;
    else if(effect.copy&&!effect.exit)this.status.textContent=t("Copied and saved. Copy mode and selection are still active.", "已复制并保存，复制模式和选区保留");
  }
  private paint(setScroll=true,revealCursor=true):void {
    if(this.closed)return;
    const top=Math.max(0,Math.min(this.model.lines.length-1,this.model.top)),start=Math.max(0,top-10),end=Math.min(this.model.lines.length,top+this.model.pageSize+15),nodes:HTMLElement[]=[];
    const spacer=(height:number)=>{const div=document.createElement("div");div.style.height=`${height}px`;return div;};nodes.push(spacer(start*this.lineHeight));
    for(let row=start;row<end;row++){
      const line=document.createElement("div"),text=this.model.lines[row]!,selection=this.model.selectedColumns(row);line.className="copy-text-line";line.dataset.row=String(row);line.style.height=`${this.lineHeight}px`;
      const boundaries=new Set([0,text.length]);if(selection){boundaries.add(Math.min(text.length,selection[0]));boundaries.add(Math.min(text.length,selection[1]));}
      if(row===this.model.cursor.row){boundaries.add(this.model.cursor.column);boundaries.add(Math.min(text.length,this.model.cursor.column+1));}
      const indexes=[...boundaries].sort((a,b)=>a-b);
      for(let i=0;i<indexes.length-1;i++){const from=indexes[i]!,to=indexes[i+1]!,span=document.createElement("span");span.textContent=text.slice(from,to).join("").replaceAll("\t","    ");if(selection&&from>=selection[0]&&from<selection[1])span.classList.add("copy-selected");if(row===this.model.cursor.row&&from===this.model.cursor.column)span.classList.add("copy-cursor");line.append(span);}
      if(row===this.model.cursor.row&&this.model.cursor.column===text.length){const cursor=document.createElement("span");cursor.textContent=" ";cursor.className="copy-cursor";line.append(cursor);}else if(!text.length)line.append(document.createTextNode(" "));
      nodes.push(line);
    }
    nodes.push(spacer((this.model.lines.length-end)*this.lineHeight));this.content.replaceChildren(...nodes);this.lastPaintedTop=top;
    if(setScroll)this.viewport.scrollTop=top*this.lineHeight;
    const cursor=this.content.querySelector<HTMLElement>(".copy-cursor"),rect=cursor?.getBoundingClientRect(),viewport=this.viewport.getBoundingClientRect();
    if(rect&&revealCursor){if(rect.left<viewport.left+12)this.viewport.scrollLeft-=viewport.left+12-rect.left;else if(rect.right>viewport.right-12)this.viewport.scrollLeft+=rect.right-viewport.right+12;}
    this.status.textContent=[this.options.mode(),this.model.showPosition?t(`${this.model.cursor.row+1}:${this.model.cursor.column+1} / ${this.model.lines.length} lines`, `${this.model.cursor.row+1}:${this.model.cursor.column+1} / ${this.model.lines.length}行`):"",this.count?t(`Count ${this.count}`, `计数 ${this.count}`):"",this.model.rectangle?t("Rectangular selection", "矩形选择"):"",this.model.anchor?t("Selecting", "正在选择"):t("Space starts selection", "空格开始选择"),this.model.search?t(`Search ${this.model.search}`, `查找 ${this.model.search}`):t("/ Search", "/ 查找"),t("y Copy · q Return", "y 复制 · q 返回")].filter(Boolean).join(" · ");
  }
  private dragScroll():void{
    if(!this.dragging||this.closed||!this.dragPoint)return;
    const {x,y}=this.dragPoint,rect=this.viewport.getBoundingClientRect(),vertical=y<rect.top+12?-1:y>rect.bottom-12?1:0,horizontal=x<rect.left+12?-1:x>rect.right-12?1:0;
    if(vertical||horizontal){
      this.model.top=Math.max(0,Math.min(this.model.lines.length-1,this.model.top+vertical));this.viewport.scrollLeft+=horizontal*24;this.paint(true,false);
      const point=this.pointAt(Math.max(rect.left+13,Math.min(rect.right-13,x)),Math.max(rect.top+2,Math.min(rect.bottom-2,y)));
      if(point){this.moved=true;this.model.move(point);this.paint();}
    }
    this.dragFrame=requestAnimationFrame(()=>this.dragScroll());
  }
  private pointAt(x:number,y:number):TextPoint|undefined {
    const range=document.caretRangeFromPoint(x,y),line=range?.startContainer.parentElement?.closest<HTMLElement>(".copy-text-line");
    if(!range||!line||!this.content.contains(line))return undefined;
    const before=document.createRange();before.selectNodeContents(line);before.setEnd(range.startContainer,range.startOffset);const offset=before.toString().length,row=Number(line.dataset.row);
    let used=0,column=0;for(const char of this.model.lines[row]??[]){const length=char==="\t"?4:char.length;if(used+length>offset)break;used+=length;column++;}
    return{row,column};
  }
}
