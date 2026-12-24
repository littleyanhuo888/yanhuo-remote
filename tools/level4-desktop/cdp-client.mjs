import crypto from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const PAGE_SETUP = ["Page.enable", "Runtime.enable", "DOM.enable", "Network.enable"];

const INPUT_RECORDER_SCRIPT = `(() => {
	if (window.__rcInputRecorderInstalled) return true;
	window.__rcInputRecorderInstalled = true;
	const events = window.__rcInputEvents = window.__rcInputEvents || [];
	let nextSeq = window.__rcInputEventSeq || 1;
	const describe = (el) => {
		if (!el || !(el instanceof Element)) return null;
		const rect = el.getBoundingClientRect();
		const isInput = el instanceof HTMLInputElement;
		const isTextArea = el instanceof HTMLTextAreaElement;
		const isSensitiveInput = isInput && /^password$/i.test(el.type);
		const visibleLabel = isInput || isTextArea
			? (el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.getAttribute("name") || "")
			: (el.innerText || "");
		return {
			tag: el.tagName,
			id: el.id || undefined,
			role: el.getAttribute("role") || undefined,
			aria: el.getAttribute("aria-label") || undefined,
			inputType: isInput ? el.type : undefined,
			text: isSensitiveInput ? "<redacted>" : visibleLabel.replace(/\\s+/g, " ").trim().slice(0, 120),
			x: Math.round(rect.x * 10) / 10,
			y: Math.round(rect.y * 10) / 10,
		};
	};
	const record = (event) => {
		const key = event.key
			? (event.key.length > 1 ? event.key : "<printable>")
			: undefined;
		const payload = {
			seq: nextSeq++,
			wallAt: Date.now(),
			pageAt: Math.round(performance.now() * 10) / 10,
			type: event.type,
			key,
			x: event.clientX || undefined,
			y: event.clientY || undefined,
			button: event.button,
			detail: event.detail,
			isTrusted: event.isTrusted,
			target: describe(event.target),
			active: describe(document.activeElement),
		};
		window.__rcInputEventSeq = nextSeq;
		events.push(payload);
		if (events.length > 5000) events.splice(0, events.length - 5000);
		try {
			if (typeof window.__rcRecordInputEvent === "function") {
				window.__rcRecordInputEvent(JSON.stringify(payload));
			}
		} catch {}
	};
	for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "keydown", "keyup", "focusin"]) {
		window.addEventListener(type, record, true);
	}
	return true;
})()`;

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
	const networkEvents = [];
	const inputBindingEvents = [];
	const inputEventKeys = new Set();
	const automationEvents = [];
	const listeners = new Set();
	const connectionLabel = options.connectionLabel ?? "renderer";
	const diagnosticSink = typeof options.onDiagnosticEvent === "function" ? options.onDiagnosticEvent : null;
	const emitDiagnostic = (channel, event) => {
		if (!diagnosticSink) return;
		try {
			diagnosticSink({
				...event,
				channel,
				connectionLabel,
				targetUrl: target.url,
				capturedAt: Date.now(),
			});
		} catch {}
	};
	const recordNetwork = (event) => {
		networkEvents.push(event);
		if (networkEvents.length > 4000) networkEvents.splice(0, networkEvents.length - 4000);
		emitDiagnostic("network", event);
	};
	const recordConsole = (event) => {
		consoleLines.push(event);
		if (consoleLines.length > 4000) consoleLines.splice(0, consoleLines.length - 4000);
		emitDiagnostic("console", event);
	};
	const inputEventKey = (event) => [
		event?.seq ?? "",
		event?.wallAt ?? "",
		event?.type ?? "",
		event?.key ?? "",
		event?.x ?? "",
		event?.y ?? "",
		event?.button ?? "",
		event?.target?.tag ?? "",
		event?.target?.text ?? "",
	].join("|");
	const rememberInputEvent = (event, captureSource) => {
		if (!event || typeof event !== "object") return;
		const normalized = { ...event, captureSource: event.captureSource ?? captureSource };
		const key = inputEventKey(normalized);
		if (inputEventKeys.has(key)) return;
		inputEventKeys.add(key);
		inputBindingEvents.push(normalized);
		if (inputBindingEvents.length > 8000) inputBindingEvents.splice(0, inputBindingEvents.length - 8000);
		emitDiagnostic("input", normalized);
	};
	const hashText = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
	const pushAutomationEvent = (event) => {
		automationEvents.push(event);
		if (automationEvents.length > 10000) automationEvents.splice(0, automationEvents.length - 10000);
		emitDiagnostic("automation", event);
	};
	const recordAutomationInput = (method, params) => {
		const printableKey = typeof params.key === "string" && params.key.length === 1;
		pushAutomationEvent({
			at: Date.now(),
			kind: "automation-input",
			source: "cdp-automation",
			cdpMethod: method,
			inputType: params.type,
			key: printableKey ? undefined : params.key,
			keyLength: printableKey ? params.key.length : undefined,
			keySha256: printableKey ? hashText(params.key) : undefined,
			code: params.code,
			x: params.x,
			y: params.y,
			button: params.button,
			clickCount: params.clickCount,
			modifiers: params.modifiers,
			textLength: typeof params.text === "string" ? params.text.length : undefined,
			textSha256: typeof params.text === "string" && params.text.length > 0 ? hashText(params.text) : undefined,
		});
	};
	const recordAutomationEvaluation = (expression) => {
		const actionPatterns = [
			/\.click\s*\(/.test(expression) ? "element-click" : null,
			/\.focus\s*\(/.test(expression) ? "element-focus" : null,
			/\.dispatchEvent\s*\(/.test(expression) ? "dom-dispatch-event" : null,
		].filter(Boolean);
		if (actionPatterns.length === 0) return;
		pushAutomationEvent({
			at: Date.now(),
			kind: "automation-evaluate",
			source: "cdp-automation-evaluate",
			actionPatterns,
			expressionLength: expression.length,
			expressionSha256: hashText(expression),
		});
	};
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data));
		if (message.id && pending.has(message.id)) {
			const { resolve, reject } = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
			else resolve(message.result);
			return;
		}
		if (message.method === "Network.requestWillBeSent") {
			const requestUrl = message.params.request?.url;
			const captureInitiator =
				typeof requestUrl === "string" &&
				(/listSessions|readFile|respondToApproval/.test(requestUrl));
			const initiator = message.params.initiator;
			recordNetwork({
				at: Date.now(),
				kind: "request",
				requestId: message.params.requestId,
				url: requestUrl,
				method: message.params.request?.method,
				resourceType: message.params.type,
				wallTime: message.params.wallTime,
				postData:
					typeof requestUrl === "string" && requestUrl.includes("respondToApproval")
						? message.params.request?.postData?.slice(0, 1000)
						: undefined,
				initiator: captureInitiator
					? {
							type: initiator?.type,
							url: initiator?.url,
							lineNumber: initiator?.lineNumber,
							columnNumber: initiator?.columnNumber,
							frames: initiator?.stack?.callFrames?.slice(0, 10).map((frame) => ({
								functionName: frame.functionName,
								url: frame.url,
								lineNumber: frame.lineNumber,
								columnNumber: frame.columnNumber,
							})),
						}
					: undefined,
			});
		} else if (message.method === "Network.responseReceived") {
			recordNetwork({
				at: Date.now(),
				kind: "response",
				requestId: message.params.requestId,
				url: message.params.response?.url,
				status: message.params.response?.status,
				mimeType: message.params.response?.mimeType,
				resourceType: message.params.type,
				wallTime: message.params.wallTime,
			});
		} else if (message.method === "Network.loadingFinished") {
			recordNetwork({
				at: Date.now(),
				kind: "finished",
				requestId: message.params.requestId,
				encodedDataLength: message.params.encodedDataLength,
				wallTime: message.params.wallTime,
			});
		} else if (message.method === "Network.loadingFailed") {
			recordNetwork({
				at: Date.now(),
				kind: "failed",
				requestId: message.params.requestId,
				errorText: message.params.errorText,
				blockedReason: message.params.blockedReason,
				wallTime: message.params.wallTime,
			});
		} else if (message.method === "Network.webSocketCreated") {
			recordNetwork({
				at: Date.now(),
				kind: "webSocketCreated",
				requestId: message.params.requestId,
				url: message.params.url,
			});
		} else if (message.method === "Network.webSocketHandshakeResponseReceived") {
			recordNetwork({
				at: Date.now(),
				kind: "webSocketHandshakeResponse",
				requestId: message.params.requestId,
				status: message.params.response?.status,
			});
		} else if (message.method === "Network.webSocketClosed") {
			recordNetwork({
				at: Date.now(),
				kind: "webSocketClosed",
				requestId: message.params.requestId,
				wallTime: message.params.wallTime,
			});
		}
		if (message.method === "Runtime.bindingCalled" && message.params?.name === "__rcRecordInputEvent") {
			try {
				rememberInputEvent(JSON.parse(String(message.params.payload ?? "{}")), "cdp-binding");
			} catch {}
		}
		if (networkEvents.length > 4000) networkEvents.splice(0, networkEvents.length - 4000);
		if (message.method === "Runtime.consoleAPICalled") {
			const text = (message.params.args ?? [])
				.map((arg) => (arg.value !== undefined ? String(arg.value) : (arg.description ?? arg.type)))
				.join(" ");
			recordConsole({ at: Date.now(), kind: message.params.type, text: text.slice(0, 500) });
		} else if (message.method === "Runtime.exceptionThrown") {
			const detail = message.params.exceptionDetails;
			recordConsole({
				at: Date.now(),
				kind: "exception",
				text: String(detail.exception?.description ?? detail.text ?? "exception").slice(0, 500),
			});
		}
		for (const listener of listeners) listener(message);
	});
	const send = (method, params = {}) => {
		if (method.startsWith("Input.")) recordAutomationInput(method, params);
		return new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	};
	for (const domain of PAGE_SETUP) await send(domain);
	await send("Runtime.addBinding", { name: "__rcRecordInputEvent" }).catch(() => undefined);
	await send("Page.addScriptToEvaluateOnNewDocument", { source: INPUT_RECORDER_SCRIPT }).catch(() => undefined);
	await send("Runtime.evaluate", {
		expression: INPUT_RECORDER_SCRIPT,
		awaitPromise: false,
		returnByValue: true,
	}).catch(() => undefined);

	const cdp = {
		target,
		ws,
		send,
		consoleLines,
		networkEvents,
		automationEvents,
		onEvent(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			ws.close();
		},
		async evaluate(expression, { awaitPromise = true } = {}) {
			recordAutomationEvaluation(expression);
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
		async rect(selector) {
			return cdp.evaluate(`(() => {
				const el = document.querySelector(${JSON.stringify(selector)});
				if (!el) return null;
				const r = el.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
			})()`);
		},
		async hover(selector) {
			const rect = await cdp.rect(selector);
			if (!rect) throw new Error(`hover: element not found ${selector}`);
			await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y, button: "none" });
			return rect;
		},
		async click(selector, { button = "left", clickCount = 1 } = {}) {
			const rect = await cdp.rect(selector);
			if (!rect) throw new Error(`click: element not found ${selector}`);
			await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y, button: "none" });
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button, clickCount });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button, clickCount });
			return rect;
		},
		async clickText(text, { scope = "body", exact = false, tag = "*", pick = "first" } = {}) {
			const found = await cdp.evaluate(`(() => {
				const scope = document.querySelector(${JSON.stringify(scope)}) ?? document.body;
				const nodes = [...scope.querySelectorAll(${JSON.stringify(tag)})].filter((el) => {
					const r = el.getBoundingClientRect();
					if (r.width === 0 || r.height === 0) return false;
					const label = (el.innerText ?? "").trim();
					const probe = ${JSON.stringify(text)};
					return ${exact ? "label === probe" : "label.includes(probe)"};
				});
				nodes.sort((a, b) => {
					const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
					return (ra.width * ra.height) - (rb.width * rb.height);
				});
				const el = ${pick === "last" ? "nodes[nodes.length - 1]" : "nodes[0]"};
				if (!el) return null;
				const r = el.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: (el.innerText ?? "").trim().slice(0, 80), tag: el.tagName };
			})()`);
			if (!found) throw new Error(`clickText: no element with text "${text}" inside ${scope}`);
			await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: found.x, y: found.y, button: "none" });
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x: found.x, y: found.y, button: "left", clickCount: 1 });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: found.x, y: found.y, button: "left", clickCount: 1 });
			return found;
		},
		async focus(selector) {
			await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("focus: not found"); el.focus(); return document.activeElement === el; })()`);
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
				a: { code: "KeyA", windowsVirtualKeyCode: 65, text: "a" },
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
		async screenshot(name) {
			if (!evidenceDir) throw new Error("screenshot: evidenceDir not configured");
			const result = await send("Page.captureScreenshot", { format: "png" });
			const file = path.join(evidenceDir, `${name}.png`);
			writeFileSync(file, Buffer.from(result.data, "base64"));
			return file;
		},
		async viewport() {
			return cdp.evaluate("({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })");
		},
		async text(selector = "body") {
			return cdp.evaluate(`(document.querySelector(${JSON.stringify(selector)})?.innerText ?? "").slice(0, 20000)`);
		},
		async count(selector) {
			return cdp.evaluate(
				`[...document.querySelectorAll(${JSON.stringify(selector)})].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length`,
			);
		},
		async flushConsole() {
			return consoleLines.splice(0, consoleLines.length);
		},
		async flushNetwork() {
			return networkEvents.splice(0, networkEvents.length);
		},
		async inputEvents() {
			const merged = [...inputBindingEvents];
			const keys = new Set(merged.map(inputEventKey));
			try {
				const pageEvents = await cdp.evaluate("window.__rcInputEvents ?? []");
				for (const event of Array.isArray(pageEvents) ? pageEvents : []) {
					const normalized = { ...event, captureSource: event.captureSource ?? "page-memory" };
					const key = inputEventKey(normalized);
					if (keys.has(key)) continue;
					keys.add(key);
					merged.push(normalized);
				}
			} catch {}
			return merged.sort((a, b) => (a.wallAt ?? 0) - (b.wallAt ?? 0) || (a.pageAt ?? 0) - (b.pageAt ?? 0));
		},
	};
	return cdp;
}

export function sanitize(text) {
	return String(text)
		.replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer <redacted>")
		.replace(/\b[a-f0-9]{40,}\b/gi, (match) => `<hex:${match.length}>`)
		.replace(/(token=)[^&\s]+/g, "$1<redacted>");
}
