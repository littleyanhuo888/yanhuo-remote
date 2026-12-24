import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectCdp } from "./cdp-client.mjs";

const ROOT = process.env.LEVEL4_ROOT ?? path.join(os.tmpdir(), "yanhuo-level4-isolated");
const state = JSON.parse(readFileSync(path.join(ROOT, "launch-state.json"), "utf8"));
const which = process.argv[2] ?? "local";
const expectedNeedle = process.argv[3] ?? "";
const cdp = await connectCdp({ port: state.cdpPort });

const clickAt = async (x, y) => {
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
	await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};

try {
	const before = await cdp.evaluate("location.hash");
	const envBtn = await cdp.evaluate(`(() => {
		const b = document.querySelector('button[aria-label="执行环境"], button[aria-label="Environment"]');
		if (!b) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (!envBtn) throw new Error("environment switcher button not found");
	await clickAt(envBtn.x, envBtn.y);
	await new Promise((r) => setTimeout(r, 250));
	const item = await cdp.evaluate(`(() => {
		const needles = ${JSON.stringify(which === "local" ? ["本机环境", "Local"] : ["Linux", "Cloud", "云端"])};
		const items = [...document.querySelectorAll('[role="menuitem"], [cmdk-item]')];
		const el = items.find((x) => needles.some((n) => (x.innerText || "").includes(n)) && x.getBoundingClientRect().width > 0);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: el.innerText.replace(/\\n/g, " | ").slice(0, 80) };
	})()`);
	if (!item) throw new Error(`menu item not found for target=${which}`);

	const t0 = Date.now();
	await clickAt(item.x, item.y);
	let routeChangedMs = -1;
	let interactiveMs = -1;
	let hash = before;
	while (Date.now() - t0 < 20_000) {
		const snap = await cdp.evaluate(`(() => ({
			hash: location.hash,
			bodyLen: (document.body.innerText || "").length,
			text: (document.body.innerText || "").slice(0, 2000),
		}))()`);
		hash = snap.hash;
		if (routeChangedMs < 0 && hash !== before && hash.includes("/workspace/")) {
			routeChangedMs = Date.now() - t0;
		}
		if (
			routeChangedMs >= 0 &&
			interactiveMs < 0 &&
			(!expectedNeedle || snap.text.includes(expectedNeedle))
		) {
			interactiveMs = Date.now() - t0;
			break;
		}
		await new Promise((r) => setTimeout(r, 50));
	}
	console.log(
		JSON.stringify({ which, before, after: hash, routeChangedMs, interactiveMs, item: item.text }, null, 2),
	);
} finally {
	cdp.close();
}
