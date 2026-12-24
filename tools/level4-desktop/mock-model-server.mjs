import http from "node:http";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const PORT = Number(argOf("--port", process.env.MOCK_MODEL_PORT ?? "47891"));
const LOG = argOf("--log", process.env.MOCK_MODEL_LOG ?? "");
const MODEL_ID = process.env.MOCK_MODEL_ID ?? "mock-model-v3";

const requests = [];
let requestSeq = 0;
const held = new Set();

function record(entry) {
	requests.push(entry);
	if (LOG) {
		try {
			appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
		} catch {}
	}
}

function sse(res, payload) {
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunk(delta, finish = null) {
	return {
		id: `chatcmpl-mock-${requestSeq}`,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model: MODEL_ID,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("");
	}
	return "";
}

async function streamText(res, text, { chunks = 6, gapMs = 80 } = {}) {
	const size = Math.max(1, Math.ceil(text.length / chunks));
	for (let i = 0; i < chunks; i += 1) {
		const piece = text.slice(i * size, (i + 1) * size);
		if (!piece) break;
		sse(res, chunk({ content: piece }));
		await sleep(gapMs);
	}
	sse(res, chunk({}, "stop"));
	sse(res, {
		id: `chatcmpl-mock-${requestSeq}`,
		object: "chat.completion.chunk",
		choices: [],
		usage: { prompt_tokens: 0, completion_tokens: chunks, total_tokens: chunks },
	});
	res.write("data: [DONE]\n\n");
	res.end();
}

function streamToolCall(res, id, name, toolArgs) {
	sse(
		res,
		chunk({
			tool_calls: [
				{
					index: 0,
					id,
					type: "function",
					function: { name, arguments: "" },
				},
			],
		}),
	);
	sse(
		res,
		chunk({
			tool_calls: [{ index: 0, function: { arguments: JSON.stringify(toolArgs) } }],
		}),
	);
	sse(res, chunk({}, "tool_calls"));
	res.write("data: [DONE]\n\n");
	res.end();
}

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
	if (req.method === "GET" && url.pathname === "/__requests") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ count: requests.length, requests }));
		return;
	}
	if (req.method === "POST" && url.pathname === "/__release") {
		for (const release of held) release();
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
		return;
	}
	if (req.method === "GET" && url.pathname === "/v1/models") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				object: "list",
				data: [{ id: MODEL_ID, object: "model", created: 0, owned_by: "loopback-mock" }],
			}),
		);
		return;
	}
	if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "not found" } }));
		return;
	}
	let raw = "";
	req.setEncoding("utf8");
	req.on("data", (part) => {
		raw += part;
	});
	req.on("end", async () => {
		requestSeq += 1;
		let body = {};
		try {
			body = raw ? JSON.parse(raw) : {};
		} catch {}
		const messages = Array.isArray(body.messages) ? body.messages : [];
		const lastUser = [...messages].reverse().find((m) => m.role === "user");
		const lastUserText = textOf(lastUser?.content);
		const lastMsg = messages[messages.length - 1];
		record({
			seq: requestSeq,
			at: new Date().toISOString(),
			model: body.model ?? null,
			reasoningEffort: body.reasoning_effort ?? null,
			stream: body.stream ?? null,
			messageCount: messages.length,
			lastRole: lastMsg?.role ?? null,
			lastUserText: lastUserText.slice(0, 200),
		});
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-store",
			connection: "keep-alive",
		});
		res.flushHeaders?.();
		try {
			if (lastUserText.includes("ACTION_VERIFY_HISTORY")) {
				const prior = JSON.stringify(messages.slice(0, -1));
				const tokens = [...new Set(prior.match(/HIST_[a-f0-9]{8,32}/g) ?? [])];
				const toolMessages = messages
					.slice(0, -1)
					.filter((m) => m.role === "tool" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0))
					.length;
				await streamText(
					res,
					tokens.length > 0
						? `HISTORY_VERIFIED:${tokens.join(",")}:TOOLS=${toolMessages}:MODEL=${body.model ?? ""}`
						: `HISTORY_MISSING_ERROR:tools=${toolMessages}`,
				);
				return;
			}
			const remember = /REMEMBER\s+(HIST_[a-f0-9]{8,32})/.exec(lastUserText);
			if (remember) {
				await streamText(res, `REMEMBERED:${remember[1]}`);
				return;
			}
			if (lastUserText.includes("ACTION_DENY_WRITE")) {
				if (lastMsg?.role === "tool") {
					await streamText(res, `DENY_CONFIRMED:${textOf(lastMsg.content).slice(0, 160)}`);
				} else {
					streamToolCall(res, `call-deny-${requestSeq}`, "write_file", {
						path: "denied.txt",
						content: "MUST_NOT_EXIST\n",
					});
				}
				return;
			}
			if (lastUserText.includes("ACTION_ALLOW_WRITE")) {
				if (lastMsg?.role === "tool") {
					await streamText(res, "WRITE_CONFIRMED");
				} else {
					const marker = lastUserText.split("ACTION_ALLOW_WRITE")[1]?.trim() || "allowed";
					streamToolCall(res, `call-allow-${requestSeq}`, "write_file", {
						path: "cloud-marker.txt",
						content: `${marker}\n`,
					});
				}
				return;
			}
			const counterMatch = /ACTION_COUNTER_LONG\s+([^\s]+)(?:\s+(\d+))?/.exec(lastUserText);
			if (counterMatch) {
				if (lastMsg?.role === "tool") {
					await streamText(res, `COUNTER_RESULT:${textOf(lastMsg.content).slice(0, 200)}`);
				} else {
					const targetFile = counterMatch[1];
					const maxTicks = Math.min(300, Math.max(30, Number(counterMatch[2] ?? "240")));
					const cmd = `echo "PID=$$" > "${targetFile}.pid"; i=1; while [ "$i" -le ${maxTicks} ]; do printf "%d %s pid=%d\\n" "$i" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$$" >> "${targetFile}"; i=$((i+1)); sleep 1; done; echo COUNTER_DONE`;
					streamToolCall(res, `call-counter-${requestSeq}`, "run_command", {
						command: cmd,
						timeout_ms: (maxTicks + 60) * 1000,
					});
				}
				return;
			}
			if (lastUserText.includes("ACTION_RUN_LONG")) {
				if (lastMsg?.role === "tool") {
					await streamText(res, `LONG_RESULT:${textOf(lastMsg.content).slice(0, 160)}`);
				} else {
					streamToolCall(res, `call-long-${requestSeq}`, "run_command", {
						command: "sleep 240; echo LONG_DONE",
						timeout_ms: 300000,
					});
				}
				return;
			}
			if (lastUserText.includes("ACTION_UNAME")) {
				if (lastMsg?.role === "tool") {
					await streamText(res, `CMD_RESULT:${textOf(lastMsg.content).slice(0, 300)}`);
				} else {
					streamToolCall(res, `call-uname-${requestSeq}`, "run_command", {
						command: "uname -srm && hostname && pwd",
					});
				}
				return;
			}
			if (lastUserText.includes("ACTION_SLOW_STREAM")) {
				let released = false;
				const release = () => {
					released = true;
				};
				held.add(release);
				res.once("close", release);
				for (let tick = 1; tick <= 60; tick += 1) {
					if (released || res.writableEnded || res.destroyed) break;
					sse(res, chunk({ content: `STREAM_TICK_${tick} ` }));
					await sleep(1000);
				}
				held.delete(release);
				if (!res.writableEnded) {
					sse(res, chunk({}, "stop"));
					res.write("data: [DONE]\n\n");
					res.end();
				}
				return;
			}
			await streamText(
				res,
				`Loopback mock (${MODEL_ID}) reply #${requestSeq}, messages=${messages.length}. STREAM_END`,
			);
		} catch (error) {
			if (!res.writableEnded) res.end();
			console.error("[mock-model] stream failed", error);
		}
	});
});

server.listen(PORT, "127.0.0.1", () => {
	console.log(`[mock-model] listening http://127.0.0.1:${PORT}/v1 model=${MODEL_ID} log=${LOG || "(none)"}`);
});
