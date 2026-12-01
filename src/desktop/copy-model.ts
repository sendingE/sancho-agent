import { t } from "./i18n.js";
export interface TextPoint { row: number; column: number }
export interface CopyEffect { exit?: boolean; copy?: string; append?: boolean; refresh?: boolean; message?: string }
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const chars = (text: string) => Array.from(segmenter.segment(text), part => part.segment);
export const textGraphemes=chars;
export const defaultWordSeparators="!\"#$%&'()*+,-./:;<=>?@[\\]^`{|}~";
export const textWordCategory=(value:string|undefined,spaceOnly=false)=>!value||/^\s+$/u.test(value)?"space":!spaceOnly&&defaultWordSeparators.includes(value)?"separator":"word";
const compare = (a: TextPoint, b: TextPoint) => a.row - b.row || a.column - b.column;

/** A snapshot of rendered chat text; never edits the messages, draft or original media. */
export class CopyTextModel {
  lines: string[][] = [[]];
  cursor: TextPoint = { row: 0, column: 0 };
  anchor: TextPoint | undefined;
  mark: TextPoint | undefined;
  rectangle = false;
  lineSelection = false;
  showPosition = true;
  top = 0;
  pageSize = 25;
  horizontal = 0;
  search = "";
  searchDirection = 1;
  private size = 0;
  private lastJump: { value: string; direction: number; before: boolean } | undefined;
  constructor(text: string) { this.setText(text); }
  setText(text: string): void { this.lines = text.split("\n").map(chars); this.size = text.length + this.lines.length; this.cursor = this.clamp(this.cursor); this.anchor = undefined; this.top = Math.min(this.top, this.lines.length - 1); }
  get text(): string { return this.lines.map(line => line.join("")).join("\n"); }
  private clamp(point: TextPoint): TextPoint { const row = Math.max(0, Math.min(this.lines.length - 1, point.row)); return { row, column: Math.max(0, Math.min(this.lines[row]!.length, point.column)) }; }
  move(point: TextPoint): void { this.cursor = this.clamp(point); this.reveal(); }
  reveal(): void { if (this.cursor.row < this.top) this.top = this.cursor.row; if (this.cursor.row >= this.top + this.pageSize) this.top = this.cursor.row - this.pageSize + 1; this.top = Math.max(0, this.top); }
  selectedColumns(row: number): [number, number] | undefined {
    if (!this.anchor) return undefined;
    const [start,end] = compare(this.anchor,this.cursor) <= 0 ? [this.anchor,this.cursor] : [this.cursor,this.anchor];
    if (row < start.row || row > end.row) return undefined;
    if (this.lineSelection) return [0,this.lines[row]!.length];
    if (this.rectangle) return [Math.min(this.anchor.column,this.cursor.column),Math.max(this.anchor.column,this.cursor.column)+1];
    return [row === start.row ? start.column : 0, row === end.row ? end.column+1 : this.lines[row]!.length];
  }
  selectedText(): string {
    if (!this.anchor) return "";
    const first = Math.min(this.anchor.row,this.cursor.row), last = Math.max(this.anchor.row,this.cursor.row), selected: string[] = [];
    for (let row=first;row<=last;row++) { const range = this.selectedColumns(row)!; selected.push(this.lines[row]!.slice(range[0],range[1]).join("")); }
    return selected.join("\n") + (this.lineSelection && last < this.lines.length-1 ? "\n" : "");
  }
  private flat(): string[] { return this.lines.flatMap((line,index) => index < this.lines.length-1 ? [...line,"\n"] : line); }
  private offset(point = this.cursor): number { return this.lines.slice(0,point.row).reduce((sum,line) => sum+line.length+1,0)+point.column; }
  private fromOffset(offset: number): TextPoint {
    let remaining = Math.max(0,offset);
    for (let row=0;row<this.lines.length;row++) { const length=this.lines[row]!.length; if (remaining<=length || row===this.lines.length-1) return this.clamp({row,column:remaining}); remaining-=length+1; }
    return this.clamp({row:this.lines.length-1,column:0});
  }
  private word(action: string, count: number): void {
    const text=this.flat(), space=action.includes("space"), backwards=action.startsWith("previous"), end=action.endsWith("end");
    const category=(value: string|undefined) => textWordCategory(value,space);
    let index=this.offset();
    for (let n=0;n<count;n++) {
      const previous=index;
      if (backwards) { index=Math.max(0,index-1); while(index>0 && category(text[index])==="space") index--; const kind=category(text[index]); while(index>0 && category(text[index-1])===kind) index--; }
      else if (end) { index=Math.min(text.length,index+1); while(index<text.length && category(text[index])==="space") index++; const kind=category(text[index]); while(index+1<text.length && category(text[index+1])===kind) index++; }
      else { const kind=category(text[index]); while(index<text.length && category(text[index])===kind) index++; while(index<text.length && category(text[index])==="space") index++; }
      if(index===previous)break;
    }
    this.move(this.fromOffset(index));
  }
  private jump(value: string, direction: number, before: boolean, count: number): boolean {
    const line=this.lines[this.cursor.row]!, term=chars(value)[0]; if (!term) return false;
    let index=this.cursor.column;
    for(let n=0;n<count;n++) { let found=-1; for(let i=index+direction;i>=0 && i<line.length;i+=direction) if(line[i]===term){found=i;break;} if(found<0)return false; index=found; }
    this.move({row:this.cursor.row,column:index-(before?direction:0)}); return true;
  }
  find(query: string, direction = 1, count = 1): boolean {
    if (!query) return false;
    this.search=query; this.searchDirection=direction;
    const text=this.text, prefix=this.lines.slice(0,this.cursor.row).map(line=>line.join("")).join("\n");
    const currentOffset=prefix.length+(this.cursor.row?1:0)+this.lines[this.cursor.row]!.slice(0,this.cursor.column).join("").length;
    const matches:number[]=[];
    for(let at=text.indexOf(query);at>=0;at=text.indexOf(query,at+1))matches.push(at);
    if(!matches.length)return false;
    let start=direction>0 ? matches.findIndex(at=>at>currentOffset) : matches.findLastIndex(at=>at<currentOffset);
    if(start<0)start=direction>0?0:matches.length-1;
    const index=((start+(count-1)*direction)%matches.length+matches.length)%matches.length,offset=matches[index]!;
    const before=text.slice(0,offset).split("\n"), row=before.length-1;
    this.move({row,column:chars(before.at(-1)!).length}); return true;
  }
  apply(action: string, requestedCount = 1, value?: string): CopyEffect {
    const count=Math.max(1,Math.min(Math.trunc(requestedCount)||1,this.size+1));
    const {row,column}=this.cursor, end=this.lines[row]!.length;
    switch(action) {
      case "cancel": return {exit:true};
      case "clear-selection": this.anchor=undefined;this.lineSelection=false;break;
      case "begin-selection":this.anchor={...this.cursor};this.lineSelection=false;break;
      case "rectangle-toggle":this.rectangle=!this.rectangle;break;
      case "select-line":this.anchor={row,column:0};this.lineSelection=true;this.cursor={row:Math.min(this.lines.length-1,row+count-1),column:0};break;
      case "select-word": {
        const line=this.lines[row]!,category=(c:string|undefined)=>textWordCategory(c);
        let first=Math.min(column,Math.max(0,end-1)),last=first;const kind=category(line[first]);
        while(first>0&&category(line[first-1])===kind)first--;while(last+1<end&&category(line[last+1])===kind)last++;
        this.anchor={row,column:first};this.cursor={row,column:last};this.lineSelection=false;this.rectangle=false;break;
      }
      case "cursor-up":this.move({row:row-count,column});break;
      case "cursor-down":this.move({row:row+count,column});break;
      case "cursor-left":this.move(this.fromOffset(this.offset()-count));break;
      case "cursor-right":this.move(this.fromOffset(this.offset()+count));break;
      case "start-of-line":this.move({row,column:0});break;
      case "end-of-line":this.move({row:Math.min(this.lines.length-1,row+count-1),column:this.lines[Math.min(this.lines.length-1,row+count-1)]!.length});break;
      case "back-to-indentation":this.move({row,column:this.lines[row]!.findIndex(c=>!/^\s+$/u.test(c))<0?0:this.lines[row]!.findIndex(c=>!/^\s+$/u.test(c))});break;
      case "history-top":this.move({row:0,column});break;
      case "history-bottom":this.move({row:this.lines.length-1,column});break;
      case "top-line":this.move({row:this.top,column});break;
      case "middle-line":this.move({row:this.top+Math.floor(this.pageSize/2),column});break;
      case "bottom-line":this.move({row:this.top+this.pageSize-1,column});break;
      case "page-up":case "page-down":case "halfpage-up":case "halfpage-down": {
        const amount=(action.startsWith("half")?Math.max(1,Math.floor(this.pageSize/2)):this.pageSize)*count*(action.endsWith("up")?-1:1);
        this.top=Math.max(0,Math.min(this.lines.length-1,this.top+amount));this.move({row:row+amount,column});break;
      }
      case "scroll-up":case "scroll-down":this.top=Math.max(0,Math.min(this.lines.length-1,this.top+(action.endsWith("up")?-count:count)));this.cursor=this.clamp({row:Math.max(this.top,Math.min(row,this.top+this.pageSize-1)),column});break;
      case "scroll-middle":case "cursor-centre-vertical":this.top=Math.max(0,row-Math.floor(this.pageSize/2));break;
      case "cursor-centre-horizontal":this.horizontal=Math.max(0,column-40);break;
      case "previous-word":case "next-word":case "next-word-end":case "previous-space":case "next-space":case "next-space-end":this.word(action,count);break;
      case "next-paragraph":case "previous-paragraph": {
        const direction=action.startsWith("next")?1:-1;let target=row;
        for(let n=0;n<count;n++){const previous=target;target=Math.max(0,Math.min(this.lines.length-1,target+direction));while(target>0&&target<this.lines.length-1&&this.lines[target]!.some(c=>!/\s/u.test(c)))target+=direction;while(target>0&&target<this.lines.length-1&&!this.lines[target]!.some(c=>!/\s/u.test(c)))target+=direction;if(previous===target)break;}
        this.move({row:target,column:0});break;
      }
      case "set-mark":this.mark={...this.cursor};break;
      case "jump-to-mark":if(this.mark)this.move(this.mark);break;
      case "other-end":if(this.anchor){const old=this.cursor;this.cursor=this.anchor;this.anchor=old;this.reveal();}break;
      case "toggle-position":this.showPosition=!this.showPosition;break;
      case "goto-line":if(value!==undefined && /^\d+$/.test(value))this.move({row:Math.max(0,Number(value)-1),column});break;
      case "jump-forward":case "jump-backward":case "jump-to-forward":case "jump-to-backward": {
        if(!value)break;const direction=action.endsWith("backward")?-1:1,before=action.startsWith("jump-to");
        this.lastJump={value,direction,before};if(!this.jump(value,direction,before,count))return{message:t("No matching character on this line", "此行没有匹配字符")};break;
      }
      case "jump-again":case "jump-reverse":if(this.lastJump && !this.jump(this.lastJump.value,this.lastJump.direction*(action==="jump-reverse"?-1:1),this.lastJump.before,count))return{message:t("No matching character on this line", "此行没有匹配字符")};break;
      case "search-forward":case "search-backward":case "search-forward-incremental":case "search-backward-incremental":
        if(value && !this.find(value,action.includes("backward")?-1:1,count))return{message:t("No matching text found", "未找到匹配文字")};break;
      case "search-again":case "search-reverse":{const direction=this.searchDirection;const found=!this.search||this.find(this.search,direction*(action==="search-reverse"?-1:1),count);this.searchDirection=direction;if(!found)return{message:t("No matching text found", "未找到匹配文字")};break;}
      case "next-matching-bracket":case "previous-matching-bracket": {
        const text=this.flat(),direction=action.startsWith("next")?1:-1,pairs:Record<string,string>={"(":")","[":"]","{":"}",")":"(","]":"[","}":"{"};let index=this.offset();
        while(index>=0&&index<text.length&&!pairs[text[index]!])index+=direction;
        const initial=text[index];if(!initial)break;const opening="([{<".includes(initial),step=opening?1:-1,target=pairs[initial];let depth=1;
        for(let i=index+step;i>=0&&i<text.length;i+=step){if(text[i]===initial)depth++;else if(text[i]===target&&!--depth){this.move(this.fromOffset(i));break;}}break;
      }
      case "copy-pipe-end-of-line-and-cancel":this.anchor={...this.cursor};this.lineSelection=false;this.rectangle=false;this.cursor={row:Math.min(this.lines.length-1,row+count-1),column:this.lines[Math.min(this.lines.length-1,row+count-1)]!.length};return{copy:this.selectedText(),exit:true};
      case "copy-selection":return{copy:this.selectedText()};
      case "copy-pipe-and-cancel":case "append-selection-and-cancel":return{copy:this.selectedText(),exit:true,...(action.startsWith("append")?{append:true}:{})};
      case "refresh-from-pane":return{refresh:true};
      case "repeat-count":return{};
      case "select-pane":return{};
      default:throw new Error(t(`Unsupported copy action: ${action}`, `未实现的复制动作：${action}`));
    }
    return{};
  }
}
