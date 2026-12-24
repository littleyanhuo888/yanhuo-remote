import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectCdp, sanitize } from "./cdp-client.mjs";

const ROOT = process.env.LEVEL4_ROOT ?? path.join(os.tmpdir(), "yanhuo-level4-isolated");
const EVIDENCE = path.join(ROOT, "evidence");
mkdirSync(EVIDENCE, { recursive: true });
const state = JSON.parse(readFileSync(path.join(ROOT, "launch-state.json"), "utf8"));
const [command, ...rest] = process.argv.slice(2);

const cdp = await connectCdp({ port: state.cdpPort, evidenceDir: EVIDENCE });
try {
	switch (command) {
		case "targets": {
			const { listTargets } = await import("./cdp-client.mjs");
			console.log(JSON.stringify(await listTargets(state.cdpPort), null, 2));
			break;
		}
		case "front": {
			await cdp.send("Page.bringToFront");
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
			await new Promise((resolve) => setTimeout(resolve, 600));
			console.log(JSON.stringify(await cdp.evaluate("({ visibility: document.visibilityState, focus: document.hasFocus() })")));
			break;
		}
		case "screenshot": {
			await cdp.send("Page.bringToFront");
			await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 700, y: 500, button: "none" });
			const file = await cdp.screenshot(rest[0] ?? `shot-${Date.now()}`);
			console.log(file);
			break;
		}
		case "text": {
			console.log(sanitize(await cdp.text(rest[0] ?? "body")));
			break;
		}
		case "evalfile": {
			console.log(JSON.stringify(await cdp.evaluate(readFileSync(rest[0], "utf8")), null, 2));
			break;
		}
		case "eval": {
			console.log(JSON.stringify(await cdp.evaluate(rest[0]), null, 2));
			break;
		}
		case "console": {
			const lines = await cdp.flushConsole();
			for (const line of lines) {
				appendFileSync(path.join(EVIDENCE, "console.jsonl"), `${JSON.stringify({ ...line, text: sanitize(line.text) })}\n`);
			}
			console.log(`flushed ${lines.length} console lines`);
			break;
		}
		case "click": {
			console.log(JSON.stringify(await cdp.click(rest[0])));
			break;
		}
		case "clickxy": {
			const x = Number(rest[0]);
			const y = Number(rest[1]);
			await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
			await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
			await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
			console.log(`clicked ${x},${y}`);
			break;
		}
		case "clicktext": {
			const scope = rest[1] && rest[1] !== "first" && rest[1] !== "last" ? rest[1] : "body";
			const pick = rest.includes("last") ? "last" : "first";
			console.log(JSON.stringify(await cdp.clickText(rest[0], { scope, pick })));
			break;
		}
		case "type": {
			await cdp.type(rest.join(" "));
			console.log("typed");
			break;
		}
		case "press": {
			await cdp.press(rest[0] ?? "Enter");
			console.log("pressed");
			break;
		}
		case "wait": {
			const value = await cdp.waitFor(rest[0], { timeoutMs: Number(rest[1] ?? 30000), label: rest[0] });
			console.log(JSON.stringify(value));
			break;
		}
		default:
			console.log("usage: screenshot|text|eval|evalfile|targets|console|click|clickxy|clicktext|type|press|wait");
	}
} finally {
	cdp.close();
}
