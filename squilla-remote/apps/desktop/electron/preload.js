// 设置窗口的 preload:只暴露最小 IPC 面,settings.html 里通过
// window.squillaDesktop 调用。主窗口不挂 preload(纯网页,零特权)。
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("squillaDesktop", {
	getConfig: () => ipcRenderer.invoke("config:get"),
	saveConfig: (relayUrl) => ipcRenderer.invoke("config:save", relayUrl),
	revealConfig: () => ipcRenderer.invoke("config:reveal"),
	relaunch: () => ipcRenderer.invoke("app:relaunch"),
	// 桌面端 OAuth:系统浏览器授权,主进程用 loopback 回调换回 JWT
	startOAuth: () => ipcRenderer.invoke("oauth:start"),
});
