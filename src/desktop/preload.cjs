const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("sancho", {
  request: (method, params = {}) => ipcRenderer.invoke("sancho:request", method, params),
  desktopState: () => ipcRenderer.invoke("sancho:desktop-state"),
  desktopCommand: (command, params = {}) => ipcRenderer.invoke("sancho:desktop-command", command, params),
  selectWorkspace: () => ipcRenderer.invoke("sancho:select-workspace"),
  openExternal: (url) => ipcRenderer.invoke("sancho:open-external", url),
  openWebLink: (url) => ipcRenderer.invoke("sancho:open-web-link", url),
  openChatGptUsage: () => ipcRenderer.invoke("sancho:open-chatgpt-usage"),
  copyText: (text) => ipcRenderer.invoke("sancho:copy-text", text),
  keyboardContext: (flags) => ipcRenderer.send("sancho:keyboard-context", flags),
  syncDiagnostic: (event) => ipcRenderer.send("sancho:sync-diagnostic", event),
  contextDrag: (payload) => ipcRenderer.send("sancho:context-drag", payload),
  contextDragRead: (text) => ipcRenderer.invoke("sancho:context-drag-read", text),
  contextFileDrag: (id) => ipcRenderer.invoke("sancho:context-file-drag", id),
  contextFileDragRead: (files) => ipcRenderer.invoke("sancho:context-file-drag-read", Array.from(files, file => webUtils.getPathForFile(file))),
  onNotification: (listener) => {
    const handler = (_event, message) => listener(message);
    ipcRenderer.on("sancho:notification", handler);
    return () => ipcRenderer.removeListener("sancho:notification", handler);
  },
  onDesktopState: (listener) => {
    const handler = (_event, value) => listener(value);
    ipcRenderer.on("sancho:desktop-state-changed", handler);
    return () => ipcRenderer.removeListener("sancho:desktop-state-changed", handler);
  },
});
