// App-specific UI flows for the packaged YanhuoRemote desktop, all driven
// through real CDP input. Every function takes `ctx` — an object with at
// minimum { cdp, shot(name), logStep(msg) } so the harness controls evidence.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./wlu-util.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Native folder picker driver (controlled automation, external to the app)
// ---------------------------------------------------------------------------
export function driveFolderPicker(targetPath, { timeoutSec = 25 } = {}) {
	const script = path.join(MODULE_DIR, "wlu-folder-dialog.ps1");
	const driver = spawn(
		"powershell.exe",
		["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Path", targetPath, "-TimeoutSec", String(timeoutSec)],
		{ cwd: MODULE_DIR, windowsHide: true },
	);
	let out = "";
	let err = "";
	driver.stdout.on("data", (d) => (out += String(d)));
	driver.stderr.on("data", (d) => (err += String(d)));
	const done = new Promise((resolve) => {
		driver.on("exit", (code) => resolve({ code, out, err, pid: driver.pid }));
	});
	return { driver, done };
}

async function hash(cdp) {
	return await cdp.evaluate("location.hash");
}

// Click the sidebar "添加项目"/"Add project" button, then the menu item whose
// exact text matches one of itemTexts.
export async function openAddProjectMenuItem(ctx, itemTexts) {
	const { cdp } = ctx;
	const btnPos = await cdp.evaluate(`(() => {
		const b = [...document.querySelectorAll('button')].find((el) => {
			const aria = el.getAttribute('aria-label') || '';
			return aria === '添加项目' || aria === 'Add project';
		});
		if (!b) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (!btnPos) throw new Error("sidebar 添加项目/Add project button not found");
	await cdp.clickAt(btnPos.x, btnPos.y);
	await sleep(700);
	const itemPos = await cdp.evaluate(`(() => {
		const needles = ${JSON.stringify(itemTexts)};
		const el = [...document.querySelectorAll('[role="menuitem"]')].find((x) => {
			const text = (x.innerText || '').trim();
			const r = x.getBoundingClientRect();
			return r.width > 4 && r.height > 4 && needles.includes(text);
		});
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').trim() };
	})()`);
	if (!itemPos) {
		await ctx.shot("debug-add-project-menu-missing");
		throw new Error(`menu item not found: ${itemTexts.join("/")}`);
	}
	await cdp.clickAt(itemPos.x, itemPos.y);
	return itemPos;
}

// Full real-UI import flow for one folder:
// sidebar add-project -> 打开项目 -> native folder picker (automated externally)
// -> optional git-init confirm -> import -> navigation to new-workspace.
export async function importFolderThroughUI(ctx, folderPath, { expectGitInit = false, label }) {
	const { cdp } = ctx;
	await cdp.press("Escape");
	await sleep(400);

	const picker = driveFolderPicker(folderPath);
	await openAddProjectMenuItem(ctx, ["打开项目", "Open project"]);
	ctx.logStep(`[${label}] clicked 打开项目; native picker automation for ${folderPath}`);
	const driverResult = await picker.done;
	if (driverResult.code !== 0) {
		await ctx.shot(`debug-picker-${label}`);
		throw new Error(
			`folder picker automation failed: exit=${driverResult.code} out=${driverResult.out.slice(-300)} err=${driverResult.err.slice(0, 200)}`,
		);
	}

	let gitInitShown = false;
	const initDeadline = Date.now() + 9000;
	while (Date.now() < initDeadline) {
		const pos = await cdp.evaluate(`(() => {
			const dlg = [...document.querySelectorAll('[role="alertdialog"]')].find((el) => {
				const r = el.getBoundingClientRect();
				return r.width > 10 && r.height > 10;
			});
			if (!dlg) return null;
			const btn = [...dlg.querySelectorAll('button')].find((b) => /Initialize & import/i.test((b.innerText || '').trim()));
			if (!btn) return null;
			const r = btn.getBoundingClientRect();
			return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dlgText: (dlg.innerText || '').slice(0, 200) };
		})()`);
		if (pos) {
			gitInitShown = true;
			await cdp.clickAt(pos.x, pos.y);
			ctx.logStep(`[${label}] confirmed git-init dialog: ${pos.dlgText.split("\n")[0]}`);
			break;
		}
		if ((await hash(cdp)).includes("projectId=")) break;
		await sleep(300);
	}
	if (expectGitInit && !gitInitShown) {
		throw new Error(`[${label}] expected the git-init confirm dialog but it never appeared`);
	}

	const navDeadline = Date.now() + 30000;
	let navHash = "";
	while (Date.now() < navDeadline) {
		navHash = await hash(cdp);
		if (navHash.includes("projectId=")) break;
		const failure = await cdp.evaluate(`(() => {
			const body = document.body?.innerText || '';
			const m = body.match(/导入失败[^\\n]*/) || body.match(/Import failed[^\\n]*/);
			return m ? m[0] : null;
		})()`);
		if (failure) throw new Error(`[${label}] import failed in UI: ${failure}`);
		await sleep(400);
	}
	if (!navHash.includes("projectId=")) {
		await ctx.shot(`debug-import-nav-${label}`);
		throw new Error(`[${label}] no navigation to new-workspace?projectId= after import (hash=${navHash})`);
	}
	const projectId = /projectId=([0-9a-f-]{36})/.exec(navHash)?.[1] ?? null;
	ctx.logStep(`[${label}] imported projectId=${projectId}`);
	return { projectId, navHash, gitInitShown };
}

// Select the checkout mode on the new-workspace surface ("worktree" | "local").
export async function selectCheckout(ctx, mode) {
	const { cdp } = ctx;
	const current = await cdp.evaluate(`(() => {
		const b = [...document.querySelectorAll('button')].find((el) => {
			const aria = el.getAttribute('aria-label') || '';
			return aria.startsWith('检出') || aria.startsWith('Checkout');
		});
		if (!b) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), aria: b.getAttribute('aria-label') };
	})()`);
	if (!current) throw new Error("checkout picker pill not found");
	const isLocal = /Original folder|原始文件夹|本地文件夹/i.test(current.aria);
	if ((mode === "local") === isLocal) return { already: true, aria: current.aria };
	await cdp.clickAt(current.x, current.y);
	await sleep(600);
	const itemPos = await cdp.evaluate(`(() => {
		const wantLocal = ${mode === "local"};
		const items = [...document.querySelectorAll('[role="menuitem"]')].filter((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 4 && r.height > 4;
		});
		const el = items.find((x) => {
			const text = (x.innerText || '').trim();
			return wantLocal
				? /Original folder|原始文件夹|本地文件夹/i.test(text)
				: /Worktree/i.test(text);
		});
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').trim().slice(0, 90) };
	})()`);
	if (!itemPos) throw new Error(`checkout menu item for ${mode} not found`);
	await cdp.clickAt(itemPos.x, itemPos.y);
	// the dropdown must close after selection; if it stays open it swallows the
	// workspace-creation Ctrl+Enter (Radix captures keys while open)
	let menuClosed = false;
	for (let i = 0; i < 12; i += 1) {
		await sleep(250);
		const openItems = await cdp.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].filter((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 4 && r.height > 4;
		}).length`);
		if (openItems === 0) {
			menuClosed = true;
			break;
		}
	}
	if (!menuClosed) {
		await cdp.press("Escape");
		await sleep(500);
	}
	// verify the selection actually stuck on the pill
	const after = await cdp.evaluate(`(() => {
		const b = [...document.querySelectorAll('button')].find((el) => {
			const aria = el.getAttribute('aria-label') || '';
			return aria.startsWith('检出') || aria.startsWith('Checkout');
		});
		return b ? b.getAttribute('aria-label') : null;
	})()`);
	const nowLocal = /Original folder|原始文件夹|本地文件夹/i.test(after ?? "");
	return { already: false, picked: itemPos.text, menuClosed, ariaAfter: after, selectionStuck: (mode === "local") === nowLocal };
}

// Create a workspace from the new-workspace surface. Primary: click the
// composer send button (aria-label 提交/Submit — NOT type=submit, because the
// picker pills are implicit submit buttons inside the form); fallback Ctrl+Enter.
export async function createWorkspaceFromSurface(ctx, { label }) {
	const { cdp } = ctx;
	// any open dropdown swallows keyboard input — make sure none is open
	const openMenus = await cdp.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].filter((x) => {
		const r = x.getBoundingClientRect();
		return r.width > 4 && r.height > 4;
	}).length`);
	if (openMenus > 0) {
		await cdp.press("Escape");
		await sleep(600);
	}
	// Focus the composer input first. After any picker interaction Radix returns
	// focus to the trigger button, and Ctrl+Enter on a focused button is
	// preventDefaulted by the trigger (reopening its menu) before the window
	// submit handler ever sees it.
	const composerPos = await cdp.evaluate(`(() => {
		const ed = [...document.querySelectorAll('[contenteditable="true"], textarea')].find((e) => {
			if (e.classList.contains('cm-content') || e.classList.contains('xterm-helper-textarea')) return false;
			const r = e.getBoundingClientRect();
			return r.width > 120 && r.height > 18;
		});
		if (!ed) return null;
		const r = ed.getBoundingClientRect();
		return { x: Math.round(r.x + Math.min(r.width / 2, 120)), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (composerPos) {
		await cdp.clickAt(composerPos.x, composerPos.y);
		await sleep(300);
	}
	// Ctrl+Enter is the surface's documented global submit hotkey (window-level listener).
	await cdp.hotkey("Enter", "Enter", 13, 2); // Ctrl+Enter
	const deadline = Date.now() + 25000;
	let wsId = null;
	while (Date.now() < deadline) {
		const h = await hash(cdp);
		const m = /#\/workspace\/([0-9a-f-]{36})/.exec(h);
		if (m) {
			wsId = m[1];
			break;
		}
		await sleep(400);
	}
	if (!wsId) {
		await ctx.shot(`debug-ws-create-${label}`);
		throw new Error(`[${label}] workspace creation did not navigate (hash=${await hash(cdp)})`);
	}
	ctx.logStep(`[${label}] workspace created: ${wsId}`);
	await sleep(4000);
	return wsId;
}

// Open a workspace through the real sidebar row click. Workspace rows are
// grouped under their project header; since several of our workspaces share
// the default "New workspace" name, disambiguate by vertical position relative
// to the project header row.
export async function openWorkspaceInSidebar(ctx, wsNameOrId, { timeoutMs = 15000, projectName = null } = {}) {
	const { cdp } = ctx;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const pos = await cdp.evaluate(`(() => {
			const target = ${JSON.stringify(wsNameOrId)};
			const project = ${JSON.stringify(projectName)};
			const els = [...document.querySelectorAll('a, button, [role="treeitem"], [role="button"], div, span')];
			const exactRows = (text) => els.filter((el) => {
				if ((el.textContent || '').trim() !== text) return false;
				if (el.children.length > 2) return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && r.left < 380 && r.top > 30;
			}).map((el) => {
				const r = el.getBoundingClientRect();
				return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), top: r.top, left: r.left };
			}).sort((a, b) => a.top - b.top);
			const wsRows = exactRows(target);
			if (wsRows.length === 0) return null;
			if (!project || wsRows.length === 1) return wsRows[0];
			const projRows = exactRows(project);
			if (projRows.length === 0) return wsRows[0];
			const proj = projRows[0];
			// deepest-indented workspace row below its project header
			const below = wsRows.filter((row) => row.top > proj.top);
			return below[0] ?? wsRows[0];
		})()`);
		if (pos) {
			await cdp.clickAt(pos.x, pos.y);
			await sleep(1200);
			return { clicked: true, pos };
		}
		await sleep(300);
	}
	throw new Error(`sidebar workspace "${wsNameOrId}" not found`);
}

// Open the Files pane using the top-strip plus menu.
export async function ensureFilesPaneOpen(ctx) {
	const { cdp } = ctx;
	const hasTree = async () =>
		await cdp.evaluate(`(() => [...document.querySelectorAll('file-tree-container')].some((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]');
		}))()`);
	if (await hasTree()) return true;
	for (let attempt = 0; attempt < 5; attempt++) {
		const plus = await cdp.evaluate(`(() => {
			const hits = [...document.querySelectorAll('button')]
				.filter((button) => button.querySelector('svg.lucide-plus'))
				.map((button) => {
					const r = button.getBoundingClientRect();
					return r.width > 0 && r.height > 0 && r.top < 48
						? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), right: r.right }
						: null;
				})
				.filter(Boolean);
			hits.sort((a, b) => b.right - a.right);
			return hits[0] ?? null;
		})()`);
		if (plus) {
			await cdp.clickAt(plus.x, plus.y);
			await sleep(700);
		}
		const filesItem = await cdp.evaluate(`(() => {
			const hits = [...document.querySelectorAll('[role="menuitem"]')]
				.map((el) => {
					const r = el.getBoundingClientRect();
					const text = (el.innerText || '').trim().replace(/\\s+/g, ' ');
					return r.width > 0 && r.height > 0 && (text === '文件' || text === 'Files')
						? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text }
						: null;
				})
				.filter(Boolean);
			return hits[0] ?? null;
		})()`);
		if (filesItem) {
			await cdp.clickAt(filesItem.x, filesItem.y);
			const deadline = Date.now() + 6000;
			while (Date.now() < deadline) {
				if (await hasTree()) return true;
				await sleep(250);
			}
		}
		await sleep(400);
	}
	return false;
}

// Read the visible file tree text (shadow DOM aware).
export async function getFileTreeText(ctx) {
	const { cdp } = ctx;
	return await cdp.evaluate(`(() => {
		const parts = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 3) {
				const v = (n.nodeValue || '').trim();
				if (v) parts.push(v);
			} else if (n.nodeType === 1) {
				for (const attr of ['data-item-path', 'data-path', 'aria-label', 'title']) {
					const v = n.getAttribute && n.getAttribute(attr);
					if (v) parts.push(v);
				}
				if (n.shadowRoot) walk(n.shadowRoot);
			}
			for (const c of n.childNodes || []) walk(c);
		};
		const containers = [];
		const findContainers = (root) => {
			for (const el of root.querySelectorAll('file-tree-container')) containers.push(el);
			for (const el of root.querySelectorAll('*')) {
				if (el.shadowRoot) findContainers(el.shadowRoot);
			}
		};
		findContainers(document);
		for (const el of containers) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
			walk(el);
		}
		return parts.join('\\n');
	})()`);
}

export async function waitFileTree(ctx, needle, { timeoutMs = 25000, absent = null, label } = {}) {
	const deadline = Date.now() + timeoutMs;
	let text = "";
	while (Date.now() < deadline) {
		text = await getFileTreeText(ctx);
		if (text.includes(needle) && (!absent || !text.includes(absent))) return text;
		await sleep(300);
	}
	throw new Error(`file tree did not show "${needle}" (${label ?? ""}); tree=${JSON.stringify(text.slice(0, 300))}`);
}

function treeItemPosExpr(needle) {
	return `(() => {
		const target = ${JSON.stringify(needle)};
		const matches = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 1) {
				const p = (n.getAttribute && n.getAttribute('data-item-path')) || '';
				const t = (n.textContent || '').trim();
				if (p === target || p.endsWith('/' + target) || t === target) {
					const r = n.getBoundingClientRect();
					if (r.width > 0 && r.height > 0) {
						matches.push({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), area: r.width * r.height, hasPath: Boolean(p) });
					}
				}
				if (n.shadowRoot) walk(n.shadowRoot);
			}
			for (const c of n.childNodes || []) walk(c);
		};
		for (const host of document.querySelectorAll('file-tree-container')) walk(host);
		if (matches.length === 0) return null;
		matches.sort((a, b) => (b.hasPath - a.hasPath) || (a.area - b.area));
		return matches[0];
	})()`;
}

export async function clickFileTreeItem(ctx, needle) {
	const { cdp } = ctx;
	const pos = await cdp.evaluate(treeItemPosExpr(needle));
	if (!pos) throw new Error(`file tree item "${needle}" not found`);
	await cdp.clickAt(pos.x, pos.y);
	return pos;
}

export async function rightClickFileTreeItem(ctx, needle) {
	const { cdp } = ctx;
	const pos = await cdp.evaluate(treeItemPosExpr(needle));
	if (!pos) throw new Error(`file tree item "${needle}" not found for right-click`);
	await cdp.rightClickAt(pos.x, pos.y);
	return pos;
}

export async function waitEditorOpen(ctx, contentNeedle, { timeoutMs = 15000, label } = {}) {
	const { cdp } = ctx;
	return await cdp.waitFor(`(() => {
		const needle = ${JSON.stringify(contentNeedle)};
		return [...document.querySelectorAll('.cm-content')].some((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]') && (el.textContent || '').includes(needle);
		});
	})()`, { timeoutMs, intervalMs: 300, label: label ?? `editor contains ${contentNeedle.slice(0, 40)}` });
}

export async function focusVisibleEditor(ctx) {
	const { cdp } = ctx;
	const ok = await cdp.evaluate(`(() => {
		const cm = [...document.querySelectorAll('.cm-content')].find((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]');
		});
		if (!cm) return false;
		cm.focus();
		return document.activeElement === cm || cm.contains(document.activeElement);
	})()`);
	if (!ok) throw new Error("no visible CodeMirror editor to focus");
}

// Terminal helpers ------------------------------------------------------------

export async function sendCtrlShiftT(ctx) {
	const { cdp } = ctx;
	await cdp.hotkey("T", "KeyT", 84, 10); // Ctrl+Shift+T
}

export async function sendCtrlShiftW(ctx) {
	const { cdp } = ctx;
	await cdp.hotkey("W", "KeyW", 87, 10); // Ctrl+Shift+W
}

export async function sendChatHotkey(ctx) {
	const { cdp } = ctx;
	await cdp.hotkey("J", "KeyJ", 74, 11); // Ctrl+Alt+Shift+J
}

export async function sendChangesHotkey(ctx) {
	const { cdp } = ctx;
	await cdp.hotkey("G", "KeyG", 71, 11); // Ctrl+Alt+Shift+G
}

export async function getTerminalDiagnostics(ctx) {
	const { cdp } = ctx;
	return await cdp.evaluate(`(() => {
		const describeRect = (el) => {
			const r = el.getBoundingClientRect();
			return {
				x: Math.round(r.x),
				y: Math.round(r.y),
				width: Math.round(r.width),
				height: Math.round(r.height),
				visible: r.width > 0 && r.height > 0 && r.bottom >= 0 && r.right >= 0 && r.top < window.innerHeight && r.left < window.innerWidth,
				inParking: Boolean(el.closest('#terminal-parking')),
				inert: Boolean(el.closest('[inert]')),
			};
		};
		const xterms = [...document.querySelectorAll('.xterm')].map((el, index) => ({
			index,
			...describeRect(el),
			textTail: (el.innerText || '').slice(-240),
		}));
		const active = document.activeElement;
		return {
			hash: location.hash,
			activeElement: active ? {
				tag: active.tagName,
				className: String(active.className || ''),
				isXtermTextarea: active.classList ? active.classList.contains('xterm-helper-textarea') : false,
			} : null,
			xterms,
			visibleXtermCount: xterms.filter((x) => x.visible && !x.inParking && !x.inert).length,
		};
	})()`);
}

export async function focusVisibleTerminal(ctx) {
	const { cdp } = ctx;
	const pos = await cdp.evaluate(`(() => {
		const candidates = [...document.querySelectorAll('.xterm')].filter((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 80 && r.height > 40 && r.bottom >= 0 && r.right >= 0 && r.top < window.innerHeight && r.left < window.innerWidth && !el.closest('#terminal-parking') && !el.closest('[inert]');
		});
		const el = candidates[candidates.length - 1];
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return {
			x: Math.round(Math.min(Math.max(r.x + 80, r.x + 8), window.innerWidth - 4)),
			y: Math.round(Math.min(Math.max(r.y + 48, r.y + 8), window.innerHeight - 4)),
		};
	})()`);
	if (!pos) return { focused: false, reason: "no-visible-xterm" };
	await cdp.clickAt(pos.x, pos.y);
	await sleep(250);
	let state = await cdp.evaluate(`(() => {
		const active = document.activeElement;
		return {
			focused: Boolean(active && active.classList && active.classList.contains('xterm-helper-textarea') && !active.closest('#terminal-parking') && !active.closest('[inert]')),
		};
	})()`);
	if (!state.focused) {
		await cdp.evaluate(`(() => {
			const tas = [...document.querySelectorAll('.xterm-helper-textarea')].filter((el) => !el.closest('#terminal-parking') && !el.closest('[inert]'));
			const ta = tas[tas.length - 1];
			if (ta) ta.focus();
		})()`);
		await sleep(150);
		state = await cdp.evaluate(`(() => {
			const active = document.activeElement;
			return {
				focused: Boolean(active && active.classList && active.classList.contains('xterm-helper-textarea') && !active.closest('#terminal-parking') && !active.closest('[inert]')),
			};
		})()`);
	}
	return { ...state, click: pos };
}
