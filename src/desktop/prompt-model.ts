import { textGraphemes, textWordCategory } from "./copy-model.js";

export interface PromptEffect { handled:boolean; submit?:boolean; cancel?:boolean; complete?:boolean; paste?:boolean; searchDirection?:number }
const viInsertKeys=new Set(["C-a","C-c","C-e","C-g","C-h","Tab","C-k","C-n","C-p","C-t","C-u","C-v","C-w","C-y","C-j","Enter","C-Left","C-Right","BSpace","DC","Down","End","Home","Left","Right","Up"]);
/** Single-line prompt editing, independent of DOM and of Agent execution. */
export class PromptTextModel {
  text="";
  start=0;
  end=0;
  entry=true;
  quoted=false;
  saved:string|undefined;
  historyIndex:number;
  private scratch="";
  constructor(public mode:"vi"|"emacs",readonly history:string[]=[]){this.historyIndex=history.length;}
  load(text:string,start:number,end=start):void{this.text=text;this.start=Math.max(0,Math.min(start,text.length));this.end=Math.max(this.start,Math.min(end,text.length));}
  reset():void{this.entry=true;this.quoted=false;this.historyIndex=this.history.length;}
  remember():void{if(this.text.trim()&&this.history.at(-1)!==this.text)this.history.push(this.text);this.historyIndex=this.history.length;}
  insert(text:string):void{this.text=this.text.slice(0,this.start)+text+this.text.slice(this.end);this.start+=text.length;this.end=this.start;}
  private position(index:number):void{this.start=this.end=Math.max(0,Math.min(index,this.text.length));}
  private segments():{chars:string[];index:number;offsets:number[]}{const chars=textGraphemes(this.text),offsets=[0];for(const char of chars)offsets.push(offsets.at(-1)!+char.length);const index=offsets.findIndex(offset=>offset>=this.start);return{chars,index:index<0?chars.length:index,offsets};}
  private left():void{const{index,offsets}=this.segments();this.position(offsets[Math.max(0,index-1)]!);}
  private right():void{const{chars,index,offsets}=this.segments();this.position(offsets[Math.min(chars.length,index+1)]!);}
  private remove(backward:boolean):void{
    if(this.end>this.start){this.insert("");return;}
    const original=this.start;if(backward){this.left();this.end=original;}else{this.right();this.end=this.start;this.start=original;}this.insert("");
  }
  private word(direction:number,style:"word"|"space"="word",end=false,vi=false):void{
    const parts=this.segments(),text=parts.chars,kind=(c:string|undefined)=>textWordCategory(c,style==="space");let i=parts.index;
    if(direction<0){i=Math.max(0,i-1);while(i>0&&kind(text[i])==="space")i--;const category=kind(text[i]);while(i>0&&kind(text[i-1])===category)i--;}
    else if(end){i=Math.min(text.length,i+1);while(i<text.length&&kind(text[i])==="space")i++;const category=kind(text[i]);while(i+1<text.length&&kind(text[i+1])===category)i++;}
    else{if(!vi)while(i<text.length&&kind(text[i])==="space")i++;const category=kind(text[i]);while(i<text.length&&kind(text[i])===category)i++;if(vi)while(i<text.length&&kind(text[i])==="space")i++;}
    this.position(parts.offsets[i]??this.text.length);
  }
  private historyStep(direction:number):void{
    if(this.historyIndex===this.history.length)this.scratch=this.text;
    this.historyIndex=Math.max(0,Math.min(this.history.length,this.historyIndex+direction));this.text=this.history[this.historyIndex]??this.scratch;this.position(this.text.length);
  }
  apply(key:string,rawKey?:string):PromptEffect{
    const done:PromptEffect={handled:true};
    if(this.quoted){
      const base=key.replace(/^(?:(?:C|M|Meta|S)-)+/,"");
      const literal=rawKey??base;
      let value=textGraphemes(literal).length===1?literal:base==="Space"?" ":base==="Enter"?"\r":base==="Tab"?"\t":base==="Escape"?"\u001b":base==="BSpace"?"\u007f":undefined;
      if(key.startsWith("C-")){if(base==="Space"||base==="@")value="\u0000";else if(base==="?")value="\u007f";else if(base.length===1&&"@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_".includes(base.toUpperCase()))value=String.fromCharCode(base.toUpperCase().charCodeAt(0)&31);}
      if(value!==undefined){this.insert(value);this.quoted=false;}return done;
    }
    if(key.startsWith("Meta-"))return{handled:false}; // Native desktop editing remains available.
    if(this.mode==="vi"){
      if(key==="Escape"){this.entry=!this.entry;return done;}
      if(!this.entry){
        switch(key){
          case"i":this.entry=true;return done;
          case"a":this.right();this.entry=true;return done;
          case"A":this.position(this.text.length);this.entry=true;return done;
          case"I":this.position(0);this.entry=true;return done;
          case"s":this.remove(false);this.entry=true;return done;
          case"S":this.text="";this.position(0);this.entry=true;return done;
          case"C":this.text=this.text.slice(0,this.start);this.end=this.start;this.entry=true;return done;
          case"d":this.text="";this.position(0);return done;
          case"D":this.text=this.text.slice(0,this.start);this.end=this.start;return done;
          case"x":case"DC":this.remove(false);return done;
          case"X":case"C-h":this.remove(true);return done;
          case"BSpace":case"h":case"Left":this.left();return done;
          case"l":case"Right":this.right();return done;
          case"j":case"Down":this.historyStep(1);return done;
          case"k":case"Up":this.historyStep(-1);return done;
          case"0":case"^":this.position(0);return done;
          case"$":this.position(this.text.length);return done;
          case"b":case"B":this.word(-1,key==="B"?"space":"word");return done;
          case"w":case"W":this.word(1,key==="W"?"space":"word",false,true);return done;
          case"e":case"E":this.word(1,key==="E"?"space":"word",true);return done;
          case"q":case"C-c":return{handled:true,cancel:true};
          case"Enter":case"C-j":this.remember();return{handled:true,submit:true};
          case"p":if(this.saved!==undefined){this.insert(this.saved);return done;}return{handled:true,paste:true};
          default:return done;
        }
      }
      if(!viInsertKeys.has(key))return{handled:key!=="Space"&&Array.from(key).length!==1};
    }
    switch(key){
      case"Left":case"C-b":this.left();break;
      case"Right":case"C-f":this.right();break;
      case"Home":case"C-a":this.position(0);break;
      case"End":case"C-e":this.position(this.text.length);break;
      case"BSpace":case"C-h":this.remove(true);break;
      case"DC":case"C-d":this.remove(false);break;
      case"C-u":this.text="";this.position(0);break;
      case"C-k":this.text=this.text.slice(0,this.start);this.end=this.start;break;
      case"C-w":{if(this.end>this.start){this.saved=this.text.slice(this.start,this.end);this.insert("");break;}const end=this.start;this.word(-1);this.saved=this.text.slice(this.start,end);this.end=end;this.insert("");break;}
      case"C-Left":case"M-b":this.word(-1);break;
      case"C-Right":case"M-f":this.word(1);break;
      case"Up":case"C-p":this.historyStep(-1);break;
      case"Down":case"C-n":this.historyStep(1);break;
      case"C-y":if(this.saved!==undefined)this.insert(this.saved);else return{handled:true,paste:true};break;
      case"C-t":{const{chars,index}=this.segments(),end=index<chars.length?index+1:index;if(end>=2){[chars[end-2],chars[end-1]]=[chars[end-1]!,chars[end-2]!];this.text=chars.join("");this.position(chars.slice(0,end).join("").length);}break;}
      case"Tab":return{handled:true,complete:true};
      case"Enter":case"C-j":this.remember();return{handled:true,submit:true};
      case"Escape":case"C-c":case"C-g":return{handled:true,cancel:true};
      case"C-r":return{handled:true,searchDirection:-1};
      case"C-s":return{handled:true,searchDirection:1};
      case"C-v":this.quoted=true;break;
      default:return{handled:false};
    }
    return done;
  }
}

/** Cocoa control navigation is not reconstructed by Electron's raw synthetic keys. */
export function composerPrefixSelection(key:string,text:string,start:number,end:number,apple:boolean,direction="none"):{start:number;end:number}|undefined{
  const at=(position:number)=>({start:position,end:position}),caret=direction==="backward"?start:end;
  if(key==="C-a")return apple?at(caret===0?0:text.lastIndexOf("\n",caret-1)+1):{start:0,end:text.length};
  if(key==="C-e"){const newline=text.indexOf("\n",caret);return at(newline<0?text.length:newline);}
  if(key==="C-b"||key==="C-f"){if(start!==end)return at(key==="C-b"?start:end);const boundaries=[0];for(const char of textGraphemes(text))boundaries.push(boundaries.at(-1)!+char.length);return at(key==="C-b"?boundaries.findLast(offset=>offset<start)??0:boundaries.find(offset=>offset>end)??text.length);}
  return undefined;
}
