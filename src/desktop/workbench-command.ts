import { t } from "./i18n.js";
import type { NativeWindowState, WorkspaceWindowState } from "./layout-state.js";
import { orderedPanes } from "./pane-layout.js";

/** Workbench command text, with no expansion, subprocesses or shell evaluation. */
export function commandTokens(text:string):string[]{
  const words:string[]=[];let word="",started=false,quote="",escaped=false;
  for(const char of text.trim().replace(/^:/,"")){
    if(escaped){word+=char;started=true;escaped=false;continue;}
    if(char==="\\"&&quote!=="'"){escaped=true;started=true;continue;}
    if(quote){if(char===quote)quote="";else word+=char;started=true;continue;}
    if(char==='"'||char==="'"){quote=char;started=true;continue;}
    if(/\s/.test(char)){if(started){words.push(word);word="";started=false;}continue;}
    if(char===";")throw new Error(t("Enter one workbench command at a time. Quote names containing a semicolon.", "每次输入一条工作台命令；名称中的分号请加引号。"));
    word+=char;started=true;
  }
  if(escaped||quote)throw new Error(escaped?t("The command ends with an incomplete escape.", "命令末尾缺少转义字符。"):t("The command contains an unclosed quote.", "命令的引号尚未闭合。"));
  if(started)words.push(word);return words;
}
const aliases:Record<string,string>={splitw:"split-window",split:"split-window",selectp:"select-pane",resizep:"resize-pane",selectw:"select-window",renamew:"rename-window",neww:"new-window",next:"next-window",prev:"previous-window",last:"last-window",lastp:"last-pane",breakp:"break-pane",joinp:"join-pane",swapp:"swap-pane",swapw:"swap-window",movew:"move-window",killp:"kill-pane",killw:"kill-window",rotatew:"rotate-window",selectl:"select-layout",nextl:"next-layout",prevl:"previous-layout",displayp:"display-panes",ls:"list-sessions",lsw:"list-windows",lsp:"list-panes",lsb:"list-buffers",showb:"show-buffer",pasteb:"paste-buffer",deleteb:"delete-buffer",setb:"set-buffer",renameb:"rename-buffer",set:"set-option",show:"show-options",bind:"bind-key",unbind:"unbind-key",lsk:"list-keys",clock:"clock-mode",refresh:"refresh-client",detach:"detach-client",rename:"rename-session"};
export const workbenchCommandNames=["split-window","select-pane","last-pane","resize-pane","select-window","rename-window","new-window","next-window","previous-window","last-window","break-pane","join-pane","swap-pane","rotate-window","move-window","swap-window","kill-pane","kill-window","select-layout","next-layout","previous-layout","display-panes","choose-tree","choose-session","choose-client","list-sessions","list-windows","list-panes","find-window","rename-session","next-session","previous-session","last-session","copy-mode","paste-buffer","list-buffers","choose-buffer","show-buffer","set-buffer","rename-buffer","delete-buffer","restore-buffer","set-option","show-options","bind-key","unbind-key","list-keys","customize-mode","clock-mode","display-message","show-messages","refresh-client","detach-client","suspend-client","save-layout","restore-layout","restore-view","send-prefix"];
const valueFlags=new Set(["t","s","b","n","T"]);
export interface WorkbenchCommand { name:string; args:string[]; flags:Record<string,string|true> }
export function parseWorkbenchCommand(text:string):WorkbenchCommand{
  const [raw,...tokens]=commandTokens(text);if(!raw)throw new Error(t("Enter a workbench command.", "请输入工作台命令。"));const name=aliases[raw]??raw;
  if(!workbenchCommandNames.includes(name))throw new Error(t(`Unknown workbench command: ${raw}. Press Tab for completions or enter list-keys for help.`, `未知工作台命令：${raw}。按 Tab 补全或输入 list-keys 查看帮助。`));
  const flags:Record<string,string|true>={},args:string[]=[];let literal=false;
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i]!;if(name==="bind-key"&&args.length){args.push(token);continue;}if(token==="--"&&!literal){literal=true;continue;}
    if(!literal&&/^-[A-Za-z]+$/.test(token)){
      const chars=token.slice(1);for(let j=0;j<chars.length;j++){
        const flag=chars[j]!;if(Object.hasOwn(flags,flag))throw new Error(t(`Duplicate flag: -${flag}`, `重复参数：-${flag}`));
        if(valueFlags.has(flag)){const value=chars.slice(j+1)||tokens[++i];if(value===undefined||!value.length)throw new Error(t(`-${flag} needs a value.`, `-${flag} 需要一个值。`));flags[flag]=value;break;}
        flags[flag]=true;
      }
    }else args.push(token);
  }
  return{name,args,flags};
}
export function validateCommand(command:WorkbenchCommand,allowedFlags:string,maxArgs=0,minArgs=0):void{
  for(const flag of Object.keys(command.flags))if(!allowedFlags.includes(flag))throw new Error(t(`${command.name} does not support -${flag}.`, `${command.name} 不支持 -${flag}。`));
  if(command.args.length<minArgs||command.args.length>maxArgs)throw new Error(t(`${command.name} has the wrong number of arguments.`, `${command.name} 参数数量不正确。`));
}
export function commandNumber(text:string|undefined,fallback:number,min=0,max=1000000):number{
  if(text===undefined)return fallback;const n=Number(text);if(!text.trim()||!Number.isInteger(n)||n<min||n>max)throw new Error(t(`Enter an integer from ${min} to ${max}.`, `请输入 ${min}–${max} 的整数。`));return n;
}
export function commandTarget(native:NativeWindowState,target:string|true|undefined,defaultWindow:WorkspaceWindowState):{windowId:string;paneId:string}{
  const current=()=>({windowId:defaultWindow.id,paneId:defaultWindow.activePaneId});if(target===undefined)return current();if(target===true)throw new Error(t("Specify a target.", "请指定目标。"));
  let tab:WorkspaceWindowState|undefined,paneId:string|undefined;
  if(target.startsWith("%")){paneId=target.slice(1);tab=native.windows.find(tab=>orderedPanes(tab).some(p=>p.id===paneId));}
  else if(target.startsWith("@")){tab=native.windows.find(tab=>tab.id===target.slice(1));paneId=tab?.activePaneId;}
  else {const match=/^(?:(\d+)\.)?(\d+)$/.exec(target);if(match){tab=match[1]===undefined?native.windows[Number(match[2])]:native.windows[Number(match[1])];paneId=match[1]===undefined?tab?.activePaneId:tab&&orderedPanes(tab)[Number(match[2])]?.id;}
    else if(/^\.\d+$/.test(target)){tab=defaultWindow;paneId=orderedPanes(tab)[Number(target.slice(1))]?.id;}
  }
  if(!tab||!paneId)throw new Error(t(`Target not found: ${target}. Use a tab number, 0.1, .1, @tab ID, or %pane ID.`, `目标不存在：${target}。支持标签编号、0.1、.1、@标签ID、%分屏ID。`));return{windowId:tab.id,paneId};
}
