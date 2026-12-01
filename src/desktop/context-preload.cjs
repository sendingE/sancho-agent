const {contextBridge,ipcRenderer,webUtils}=require("electron");
contextBridge.exposeInMainWorld("sancho",{
  request:(method,params={})=>ipcRenderer.invoke("sancho:request",method,params),
  desktopCommand:(command,params={})=>ipcRenderer.invoke("sancho:desktop-command",command,params),
  copyText:text=>ipcRenderer.invoke("sancho:copy-text",text),
  contextDrag:payload=>ipcRenderer.send("sancho:context-drag",payload),
  contextDragRead:text=>ipcRenderer.invoke("sancho:context-drag-read",text),
  contextFileDrag:id=>ipcRenderer.invoke("sancho:context-file-drag",id),
  contextFileDragRead:files=>ipcRenderer.invoke("sancho:context-file-drag-read",Array.from(files,file=>webUtils.getPathForFile(file))),
  onNotification:listener=>{const handler=(_event,message)=>listener(message);ipcRenderer.on("sancho:notification",handler);return()=>ipcRenderer.removeListener("sancho:notification",handler);},
});
