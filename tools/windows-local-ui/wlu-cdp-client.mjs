// Standalone CDP client for the windows-local-ui harness.
// Derived from the approach in tools/level4-desktop/cdp-client.mjs (same IPC
// surface), reimplemented here so this harness is fully independent.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const PAGE_SETUP = ["Page.enable", "Runtime.enable", "DOM.enable"];

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function listTargets(port) {
	const response = await fetch(`http://127.0.0.1:${port}/json`);
	return response.json();
}

function isRendererTarget(target) {
	if (target.type !== "page" || !target.webSocketDebuggerUrl) return false;
	const url = String(target.url ?? "");
	if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) return true;
	if (/^file:\/\/\/.*dist\/renderer\/index\.html/i.test(url)) return true;
	return false;
}

export async function connectCdp(options) {
	const port = Number(options.port ?? 9229);
	const evidenceDir = options.evidenceDir;
	if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });
	const targets = await listTargets(port);
	const pages = targets.filter(isRendererTarget);
	const target = pages.find((item) => item.url.includes("#/")) ?? pages[0];
	if (!target) {
		throw new Error(
			`no renderer page target on :${port} (targets: ${targets.map((t) => `${t.type} ${t.url}`).join(" | ") || "none"})`,
		);
	}
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener(
			"error",
			(event) => reject(new Error(`cdp websocket error: ${event.message ?? event}`)),
			{ once: true },
		);
	});
	let nextId = 1;
	const pending = new Map();
	const consoleLines = [];
	const listeners = new Set();
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data));
		if (message.id && pending.has(message.id)) {
			const { resolve, reject } = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
			else resolve(message.result);
			return;
		}
		if (message.method === "Runtime.consoleAPICalled") {
			const text = (message.params.args ?? [])
				.map((arg) => (arg.value !== undefined ? String(arg.value) : (arg.description ?? arg.type)))
				.join(" ");
			consoleLines.push({ at: Date.now(), kind: message.params.type, text: text.slice(0, 500) });
		} else if (message.method === "Runtime.exceptionThrown") {
			const detail = message.params.exceptionDetails;
			consoleLines.push({
				at: Date.now(),
				kind: "exception",
				text: String(detail.exception?.description ?? detail.text ?? "exception").slice(0, 500),
			});
		}
		for (const listener of listeners) listener(message);
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	for (const domain of PAGE_SETUP) await send(domain);

	const cdp = {
		target,
		ws,
		send,
		consoleLines,
		onEvent(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			try {
				ws.close();
			} catch {}
		},
		async evaluate(expression, { awaitPromise = true } = {}) {
			const result = await send("Runtime.evaluate", {
				expression,
				awaitPromise,
				returnByValue: true,
				userGesture: true,
			});
			if (result.exceptionDetails) {
				throw new Error(
					`page threw: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
				);
			}
			return result.result?.value;
		},
		async evaluateSafe(expression, opts) {
			try {
				return await cdp.evaluate(expression, opts);
			} catch {
				return undefined;
			}
		},
		async waitFor(expression, { timeoutMs = 30_000, intervalMs = 400, label } = {}) {
			const deadline = Date.now() + timeoutMs;
			let lastError = null;
			while (Date.now() < deadline) {
				try {
					const value = await cdp.evaluate(expression);
					if (value) return value;
				} catch (error) {
					lastError = error;
				}
				await sleep(intervalMs);
			}
			throw new Error(`waitFor timed out: ${label ?? expression}${lastError ? ` (${lastError.message})` : ""}`);
		},
		async url() {
			return cdp.evaluate("location.href");
		},
		// Real-input mouse click at viewport coordinates.
		async clickAt(x, y, { button = "left", clickCount = 1 } = {}) {
			await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
		},
		async rightClickAt(x, y) {
			await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", clickCount: 1 });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", clickCount: 1 });
		},
		async type(text) {
			await send("Input.insertText", { text });
		},
		async press(key, { modifiers = 0 } = {}) {
			const map = {
				Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
				Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
				Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
				Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
				Delete: { code: "Delete", windowsVirtualKeyCode: 46 },
			};
			const info = map[key] ?? { code: key, windowsVirtualKeyCode: key.charCodeAt?.(0) };
			const base = {
				key,
				code: info.code,
				windowsVirtualKeyCode: info.windowsVirtualKeyCode,
				nativeVirtualKeyCode: info.windowsVirtualKeyCode,
				modifiers,
			};
			await send("Input.dispatchKeyEvent", {
				type: info.text ? "keyDown" : "rawKeyDown",
				...base,
				...(info.text ? { text: info.text } : {}),
			});
			await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
		},
		// modifiers: Alt=1 Ctrl=2 Meta=4 Shift=8
		async hotkey(key, code, windowsVirtualKeyCode, modifiers) {
			const base = { key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, modifiers };
			await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
			await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
		},
		async screenshot(name) {
			if (!evidenceDir) throw new Error("screenshot: evidenceDir not configured");
			// Page.captureScreenshot can stall for minutes when the compositor is
			// busy (multiple CodeMirror/xterm canvases, software GL). Never let a
			// capture block the harness: bounded attempts, honestly labeled.
			const attempt = async (params, timeoutMs) => {
				const result = await Promise.race([
					send("Page.captureScreenshot", params),
					new Promise((_, reject) => setTimeout(() => reject(new Error("captureScreenshot timeout")), timeoutMs)),
				]);
				return result;
			};
			const writeOut = (data, ext, suffix = "") => {
				const file = path.join(evidenceDir, `${name}${suffix}.${ext}`);
				writeFileSync(file, Buffer.from(data, "base64"));
				return file;
			};
			try {
				const result = await attempt({ format: "jpeg", quality: 75 }, 20000);
				return writeOut(result.data, "jpg");
			} catch {}
			try {
				const retry = await attempt({ format: "jpeg", quality: 75 }, 10000);
				return writeOut(retry.data, "jpg");
			} catch {}
			try {
				const fallback = await attempt({ format: "jpeg", quality: 60, fromSurface: false }, 8000);
				return writeOut(fallback.data, "jpg", "-nosurface");
			} catch (error) {
				throw new Error(`all screenshot attempts failed: ${error.message}`);
			}
		},
		async flushConsole() {
			return consoleLines.splice(0, consoleLines.length);
		},
	};
	return cdp;
}
