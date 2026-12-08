// SquillaRemote 桌面壳 —— 精简 Electron 主进程。
//
// 职责(与 Paradev apps/desktop 同形态,但只保留壳):
//   1. 深色窗口(1200x800,最小 900x600),加载 apps/web 前端;
//   2. 内嵌 127.0.0.1 HTTP 服务器(见 server.js):静态托管 web/dist +
//      /api/*、/ws/* 反代到中继,绕开 file:// 下相对路径 fetch 失效的问题;
//   3. 「设置」入口:修改中继地址,存 userData/config.json,重启生效;
//      优先级:环境变量 SQ_RELAY_URL > config.json > 默认值;
//   4. 精简菜单(默认自动隐藏,Alt 呼出),Ctrl+, 快速打开设置。
//
// 运行模式:
//   electron .                 正常启动:开发态若探测到 vite(localhost:5173)则直连,
//                               否则起内嵌服务器加载 web/dist;打包后固定内嵌服务器。
//   electron . --smoke         冒烟自检:启动→自检→打印日志→退出(npm run smoke)
//   SQ_DEV_SERVER_URL=...       强制加载指定 vite dev server(跳过探测与内嵌服务器;
//                               此时 /api 走 vite 自己的代理 → 127.0.0.1:8787 本地中继)
"use strict";

const {
	app,
	BrowserWindow,
	Menu,
	dialog,
	ipcMain,
	nativeTheme,
	shell,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");
const { startEmbeddedServer } = require("./server");

const DEFAULT_RELAY_URL = "https://sq.yanhuo888.top";
const PRODUCT_NAME = "SquillaRemote";
const BG = "#0b0d10"; // 与 apps/web 主题背景一致

// ---------- 日志:stdout + userData/desktop.log ----------
const LOG_FILE = path.join(app.getPath("userData"), "desktop.log");
try {
	fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
	if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1_000_000) {
		fs.rmSync(LOG_FILE);
	}
} catch {}
function log(msg) {
	const line = `[${new Date().toISOString()}] ${msg}`;
	console.log(line);
	try {
		fs.appendFileSync(LOG_FILE, `${line}\n`);
	} catch {}
}

// ---------- 配置 ----------
const CONFIG_FILE = path.join(app.getPath("userData"), "config.json");

function loadConfig() {
	try {
		return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
	} catch {
		return {};
	}
}

function saveConfig(relayUrl) {
	fs.writeFileSync(
		CONFIG_FILE,
		JSON.stringify({ relayUrl }, null, 2),
		"utf8",
	);
}

function normalizeRelayUrl(input) {
	const url = new URL(String(input || "").trim());
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("中继地址必须是 http:// 或 https:// 开头");
	}
	url.username = "";
	url.password = "";
	url.pathname = url.pathname.replace(/\/+$/, "");
	url.search = "";
	url.hash = "";
	return url.toString().replace(/\/+$/, "");
}

function relayState() {
	// 容错:config.json 被手改坏时不崩,退回默认值(启动不该被脏配置卡死)。
	const fallback = DEFAULT_RELAY_URL;
	const safeNormalize = (input) => {
		try {
			return normalizeRelayUrl(input);
		} catch {
			return fallback;
		}
	};
	const envUrl = (process.env.SQ_RELAY_URL || "").trim();
	const config = loadConfig();
	const saved = safeNormalize(config.relayUrl || fallback);
	return {
		relayUrl: envUrl ? safeNormalize(envUrl) : saved,
		saved,
		envOverridden: envUrl.length > 0,
	};
}

// ---------- 路径 ----------
const isPackaged = app.isPackaged;
const iconCandidates = [
	// 运行时图标(png 即可,Windows 接受);都不在就用 Electron 默认图标。
	isPackaged
		? path.join(app.getAppPath(), "build", "icon.png")
		: path.join(__dirname, "..", "build", "icon.png"),
	path.join(__dirname, "..", "..", "web", "public", "icons", "icon-512.png"),
];
const iconPath = iconCandidates.find((p) => {
	try {
		return fs.existsSync(p);
	} catch {
		return false;
	}
});
const webDist = isPackaged
	? path.join(process.resourcesPath, "web-dist")
	: path.join(__dirname, "..", "..", "web", "dist");
const smokeMode =
	process.argv.includes("--smoke") || process.env.SQ_SMOKE === "1";
const devServerUrl = (process.env.SQ_DEV_SERVER_URL || "").trim();
const DEFAULT_DEV_URL = "http://localhost:5173"; // apps/web 的 vite dev server

// 探测 vite dev server 是否在跑(仅开发态,700ms 超时)。
function probeDevServer(url) {
	return new Promise((resolve) => {
		const req = require("node:http").get(url, { timeout: 700 }, (res) => {
			res.resume();
			resolve(true);
		});
		req.on("timeout", () => {
			req.destroy();
			resolve(false);
		});
		req.on("error", () => resolve(false));
	});
}

// ---------- 单实例 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	console.log("[main] another instance is running, quitting");
	app.exit(0);
}

let mainWindow = null;
let settingsWindow = null;

// ---------- 窗口 ----------
function createMainWindow(url) {
	const win = new BrowserWindow({
		width: 1200,
		height: 800,
		minWidth: 900,
		minHeight: 600,
		show: false,
		backgroundColor: BG,
		title: PRODUCT_NAME,
		icon: iconPath,
		autoHideMenuBar: true,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			// 主窗口也挂 preload,只为桌面端 OAuth 提供一个最小 IPC 面
			preload: path.join(__dirname, "preload.js"),
		},
	});
	win.once("ready-to-show", () => {
		win.show();
		log(`main window shown (id=${win.id}, ${win.getBounds().width}x${win.getBounds().height})`);
		if (smokeMode) void smokeChecks(win, url);
	});
	win.on("closed", () => {
		if (mainWindow === win) mainWindow = null;
	});

	// 外部链接走系统浏览器,站内导航限制在自己的来源。
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		const u = new URL(target);
		if (u.protocol === "http:" || u.protocol === "https:") {
			shell.openExternal(target);
		}
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", (event, target) => {
		if (!target.startsWith(url)) event.preventDefault();
	});
	// 渲染进程的报错转发到主进程日志,方便排查前端/preload 问题。
	// (Electron ≥ 42 的 console-message 回调收敛为单个 event 对象)
	win.webContents.on("console-message", (event) => {
		if (event.level >= 3) {
			log(`renderer error: ${event.message} (${event.sourceId}:${event.line})`);
		}
	});

	log(`main window created (id=${win.id}), loading ${url}`);
	win.loadURL(url);
	return win;
}

function createSettingsWindow(parent) {
	const win = new BrowserWindow({
		width: 520,
		height: 400,
		minWidth: 420,
		minHeight: 320,
		show: false,
		resizable: true,
		backgroundColor: BG,
		title: `设置 - ${PRODUCT_NAME}`,
		icon: iconPath,
		autoHideMenuBar: true,
		parent,
		modal: false,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			preload: path.join(__dirname, "preload.js"),
		},
	});
	win.once("ready-to-show", () => {
		win.show();
		log(`settings window shown (id=${win.id})`);
	});
	win.on("closed", () => {
		if (settingsWindow === win) settingsWindow = null;
	});
	win.webContents.on("console-message", (event) => {
		if (event.level >= 3) {
			log(`settings renderer error: ${event.message} (${event.sourceId}:${event.line})`);
		}
	});
	win.loadFile(path.join(__dirname, "..", "renderer", "settings.html"));
	return win;
}

// ---------- 桌面端 OAuth:系统浏览器授权 + loopback 回调 ----------
// 中继 /auth/yanhuo/start?loopback=<port> 授权完成后把一次性 ticket
// 重定向到 127.0.0.1:<port>/oauth/callback;这里拿 ticket 换 JWT 交给渲染进程。
function startOAuthLogin() {
	return new Promise((resolve) => {
		const { relayUrl } = relayState();
		let settled = false;
		const finish = (token) => {
			if (settled) return;
			settled = true;
			try {
				server.close();
			} catch {}
			resolve(token);
		};
		const server = require("node:http").createServer(async (req, res) => {
			const u = new URL(req.url || "/", "http://127.0.0.1");
			if (u.pathname !== "/oauth/callback") {
				res.writeHead(404);
				res.end();
				return;
			}
			const ticket = u.searchParams.get("oauth_ticket");
			const err = u.searchParams.get("oauth_error");
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>SquillaRemote</title>` +
					`<body style="margin:0;font-family:system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;background:#151110;color:#eae8e6;display:grid;place-items:center;height:100vh">` +
					`<div style="text-align:center"><h2 style="margin:0 0 8px">${err ? "登录未完成" : "登录成功"}</h2>` +
					`<p style="margin:0;color:#a8a5a3">${err ? "请回到 SquillaRemote 重试" : "可以关闭此窗口，返回 SquillaRemote"}</p></div></body></html>`,
			);
			if (err || !ticket) return finish(null);
			try {
				const r = await fetch(`${relayUrl}/api/oauth/exchange`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ ticket }),
				});
				if (!r.ok) return finish(null);
				const data = await r.json();
				finish(typeof data.token === "string" ? data.token : null);
			} catch {
				finish(null);
			}
		});
		const timer = setTimeout(() => finish(null), 180_000);
		server.on("close", () => clearTimeout(timer));
		server.on("error", () => finish(null));
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			const target = `${relayUrl}/auth/yanhuo/start?loopback=${port}`;
			log(`oauth: opening browser -> ${target}`);
			shell.openExternal(target);
		});
	});
}

// ---------- 设置 IPC ----------
function registerIpc() {
	ipcMain.handle("config:get", () => {
		const { relayUrl, saved, envOverridden } = relayState();
		return {
			relayUrl,
			saved,
			envOverridden,
			configFile: CONFIG_FILE,
			firstRun: !fs.existsSync(CONFIG_FILE),
			defaultRelayUrl: DEFAULT_RELAY_URL,
			version: app.getVersion(),
		};
	});
	ipcMain.handle("config:save", (_event, relayUrl) => {
		const normalized = normalizeRelayUrl(relayUrl);
		saveConfig(normalized);
		const { relayUrl: effective } = relayState();
		log(`config saved: relayUrl=${normalized} (effective=${effective})`);
		return { ok: true, relayUrl: normalized, effective };
	});
	ipcMain.handle("config:reveal", () => {
		shell.showItemInFolder(CONFIG_FILE);
		return { ok: true };
	});
	ipcMain.handle("oauth:start", () => startOAuthLogin());
	ipcMain.handle("app:relaunch", () => {
		log("relaunching app to apply config");
		app.relaunch();
		app.exit(0);
		return { ok: true };
	});
}

// ---------- 冒烟自检 ----------
async function smokeChecks(win, url) {
	const origin = new URL(url).origin;
	const results = [];
	// 1. 静态首页可访问
	try {
		const res = await fetch(origin);
		results.push(`GET / -> ${res.status} ${res.headers.get("content-type")}`);
	} catch (err) {
		results.push(`GET / -> ERROR ${err.message}`);
	}
	// 2. 代理链路通不通(中继不可达时 502 也算"代理本身工作")
	try {
		const res = await fetch(`${origin}/api/hosts`);
		results.push(
			`GET /api/hosts -> ${res.status} ${res.statusText ?? ""}`.trim(),
		);
	} catch (err) {
		results.push(`GET /api/hosts -> ERROR ${err.message}`);
	}
	results.push(`window title=${JSON.stringify(win.getTitle())}`);
	for (const line of results) log(`SMOKE: ${line}`);
	log("SMOKE: OK, quitting");
	setTimeout(() => app.quit(), 300);
}

// ---------- 菜单(精简,自动隐藏) ----------
function setupMenu() {
	const template = [
		{
			label: PRODUCT_NAME,
			submenu: [
				{
					label: "设置…",
					accelerator: "CmdOrCtrl+,",
					click: () => {
						settingsWindow ??= createSettingsWindow(mainWindow);
						settingsWindow.focus();
					},
				},
				{ type: "separator" },
				{ role: "reload", label: "刷新" },
				{ role: "toggleDevTools", label: "开发者工具" },
				{ type: "separator" },
				{ role: "quit", label: "退出" },
			],
		},
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 启动 ----------
async function bootstrap() {
	const firstRun = !fs.existsSync(CONFIG_FILE);
	const { relayUrl, envOverridden } = relayState();

	let targetUrl;
	if (devServerUrl) {
		log(`SQ_DEV_SERVER_URL set, loading ${devServerUrl} (embedded server skipped)`);
		targetUrl = devServerUrl;
	} else if (!isPackaged && (await probeDevServer(DEFAULT_DEV_URL))) {
		// 开发态优先连 vite(此时 /api 走 vite 自己的代理 → 127.0.0.1:8787 本地中继)。
		log(`vite dev server detected at ${DEFAULT_DEV_URL}, loading it`);
		targetUrl = DEFAULT_DEV_URL;
	} else {
		const { origin } = await startEmbeddedServer({
			staticRoot: webDist,
			relayUrl,
			log,
		});
		targetUrl = origin;
	}
	mainWindow = createMainWindow(targetUrl);

	if (firstRun && !smokeMode) {
		log("first run detected, opening settings window");
		settingsWindow = createSettingsWindow(mainWindow);
	}
	log(
		`bootstrap done (relay=${relayUrl}${envOverridden ? " [SQ_RELAY_URL]" : ""}` +
			`, dist=${fs.existsSync(path.join(webDist, "index.html")) ? "found" : "MISSING"})`,
	);
}

app.setAppUserModelId("top.yanhuo.squilla"); // Windows 任务栏分组/通知用
nativeTheme.themeSource = "dark"; // Windows 深色标题栏

if (gotLock) {
	app.on("second-instance", () => {
		log("second instance requested, focusing main window");
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.focus();
		}
	});

	app.whenReady().then(() => {
		log(`SquillaRemote desktop starting (electron ${process.versions.electron}, node ${process.versions.node})`);
		log(`userData=${app.getPath("userData")}`);
		setupMenu();
		registerIpc();
		bootstrap().catch((err) => {
			log(`bootstrap failed: ${err.stack}`);
			dialog.showErrorBox(PRODUCT_NAME, String(err?.stack ?? err));
			app.quit();
		});
	});

	app.on("window-all-closed", () => {
		log("all windows closed, quitting");
		app.quit();
	});
}
