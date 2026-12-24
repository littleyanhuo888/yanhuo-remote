// UI interaction helpers shared by the harness. All interactions go through
// real CDP input events (mouse/key), never DOM .click() except where noted as
// a diagnostic fallback.
import { sleep } from "./wlu-util.mjs";

// Serializes a JS body for Runtime.evaluate.
function expr(body) {
	return body;
}

// Find visible elements matching text/aria-label. Returns array of
// {x,y,width,height,text,aria,tag} centers suitable for clickAt.
export async function findElements(cdp, { texts = [], arias = [], roles = [], tags = ["button", "a", "[role='menuitem']", "[role='menuitemradio']", "[cmdk-item]", "div", "span"], exact = false, maxResults = 20 } = {}) {
	const spec = JSON.stringify({ texts, arias, roles, tags, exact, maxResults });
	return await cdp.evaluate(expr(`(() => {
		const spec = ${spec};
		const out = [];
		const seen = new Set();
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			if (r.width <= 2 || r.height <= 2) return false;
			if (el.closest('[inert]')) return false;
			const style = window.getComputedStyle(el);
			return style.display !== 'none' && style.visibility !== 'hidden';
		};
		const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
		for (const tag of spec.tags) {
			for (const el of document.querySelectorAll(tag)) {
				if (out.length >= spec.maxResults) break;
				if (!visible(el) || seen.has(el)) continue;
				const text = norm(el.innerText || el.textContent);
				const aria = el.getAttribute('aria-label') || '';
				const title = el.getAttribute('title') || '';
				const role = el.getAttribute('role') || '';
				const textHit = spec.texts.some((needle) => (spec.exact ? text === needle : text.includes(needle)));
				const ariaHit = spec.arias.some((needle) => (spec.exact ? aria === needle || title === needle : aria.includes(needle) || title.includes(needle)));
				const roleHit = spec.roles.length === 0 || spec.roles.includes(role);
				if ((textHit || ariaHit) && roleHit) {
					seen.add(el);
					const r = el.getBoundingClientRect();
					out.push({
						x: Math.round(r.x + r.width / 2),
						y: Math.round(r.y + r.height / 2),
						width: Math.round(r.width),
						height: Math.round(r.height),
						top: Math.round(r.top),
						left: Math.round(r.left),
						text: text.slice(0, 120),
						aria: aria.slice(0, 120),
						title,
						role,
						tag: el.tagName,
					});
				}
			}
		}
		return out;
	})()`));
}

export async function clickFirst(cdp, query, { label, timeoutMs = 10000, pick } = {}) {
	const deadline = Date.now() + timeoutMs;
	let lastFound = [];
	while (Date.now() < deadline) {
		const found = await findElements(cdp, query);
		lastFound = found;
		if (found.length > 0) {
			const chosen = pick ? pick(found) : found[0];
			if (chosen) {
				await cdp.clickAt(chosen.x, chosen.y);
				return chosen;
			}
		}
		await sleep(250);
	}
	throw new Error(`clickFirst: no element for ${label ?? JSON.stringify(query)} (found=${JSON.stringify(lastFound).slice(0, 400)})`);
}

// Smallest enclosing clickable element by exact text — prefer the tightest
// element whose own text equals the needle.
export async function findExactText(cdp, needle, { tags = ["button", "a", "span", "div", "[role='treeitem']", "[role='option']"], region } = {}) {
	const spec = JSON.stringify({ needle, tags, region });
	return await cdp.evaluate(expr(`(() => {
		const spec = ${spec};
		const matches = [];
		for (const tag of spec.tags) {
			for (const el of document.querySelectorAll(tag)) {
				const text = (el.innerText || '').trim();
				if (text !== spec.needle) continue;
				const r = el.getBoundingClientRect();
				if (r.width <= 2 || r.height <= 2 || el.closest('[inert]')) continue;
				if (spec.region) {
					if (spec.region.left !== undefined && r.left > spec.region.left) continue;
					if (spec.region.right !== undefined && r.right < spec.region.right) continue;
					if (spec.region.top !== undefined && r.top > spec.region.top) continue;
				}
				matches.push({
					x: Math.round(r.x + r.width / 2),
					y: Math.round(r.y + r.height / 2),
					area: r.width * r.height,
					left: Math.round(r.left),
					top: Math.round(r.top),
					text: text.slice(0, 100),
					tag: el.tagName,
				});
			}
		}
		matches.sort((a, b) => a.area - b.area);
		return matches;
	})()`));
}

export async function clickExactText(cdp, needle, { label, timeoutMs = 10000, region, tags } = {}) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const matches = await findExactText(cdp, needle, { region, tags });
		if (matches.length > 0) {
			await cdp.clickAt(matches[0].x, matches[0].y);
			return matches[0];
		}
		await sleep(250);
	}
	throw new Error(`clickExactText: "${needle}" not found (${label ?? ""})`);
}

export async function bodyText(cdp, limit = 12000) {
	return await cdp.evaluate(`(document.body?.innerText || '').slice(0, ${limit})`);
}

export async function waitBodyText(cdp, needle, { timeoutMs = 15000, label } = {}) {
	return await cdp.waitFor(`(document.body?.innerText || '').includes(${JSON.stringify(needle)})`, {
		timeoutMs,
		intervalMs: 300,
		label: label ?? `body contains ${needle.slice(0, 60)}`,
	});
}

export async function hash(cdp) {
	return await cdp.evaluate("location.hash");
}
