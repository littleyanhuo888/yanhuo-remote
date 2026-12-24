// Loopback mock OpenAI-compatible model server for the windows-local-ui harness.
// Windows-aware: run_command payloads target powershell.exe (the Yanhuo CLI
// default shell on Windows). No real model is ever contacted.
import http from "node:http";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const PORT = Number(argOf("--port", process.env.WLU_MOCK_PORT ?? "47893"));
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

// The first user message carries the harness ACTION instruction; follow-up
// user messages in later turns re-carry it. Tool results arrive as role=tool.
function firstUserText(messages) {
	const first = messages.find((m) => m.role === "user");
	return textOf(first?.content);
}

function lastToolText(messages) {
	const tools = messages.filter((m) => m.role === "tool");
	if (tools.length === 0) return "";
	return textOf(tools[tools.length - 1]?.content);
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
		const instruction = firstUserText(messages) || lastUserText;
		const lastMsg = messages[messages.length - 1];
		const hasToolResult = lastMsg?.role === "tool";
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
			if (instruction.includes("ACTION_VERIFY_HISTORY")) {
				const prior = JSON.stringify(messages.slice(0, -1));
				const tokens = [...new Set(prior.match(/HIST_[a-f0-9]{8,32}/g) ?? [])];
				const toolMessages = messages
					.slice(0, -1)
					.filter((m) => m.role === "tool" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)).length;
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
			// write_file that the harness approves through the real UI.
			const allowMatch = /ACTION_WRITE_ALLOW\s+(\S+)\s+(\S+)/.exec(instruction);
			if (allowMatch) {
				if (hasToolResult) {
					await streamText(res, `WRITE_CONFIRMED:${allowMatch[1]}`);
				} else {
					streamToolCall(res, `call-allow-${requestSeq}`, "write_file", {
						path: allowMatch[1],
						content: `${allowMatch[2]}\n`,
					});
				}
				return;
			}
			// write_file that the harness DENIES through the real UI.
			const denyMatch = /ACTION_WRITE_DENY\s+(\S+)/.exec(instruction);
			if (denyMatch) {
				if (hasToolResult) {
					await streamText(res, `DENY_CONFIRMED:${lastToolText(messages).slice(0, 160)}`);
				} else {
					streamToolCall(res, `call-deny-${requestSeq}`, "write_file", {
						path: denyMatch[1],
						content: "MUST_NOT_EXIST\n",
					});
				}
				return;
			}
			// shell command printing Windows sysinfo. Release-C uses PowerShell
			// with explicit UTF-8 output in both the builtin lightweight engine
			// and the standalone CLI; write cwd/CJK probe files for independent decode.
			const sysinfoMatch = /ACTION_SYSINFO(?:\s+(\S+))?/.exec(instruction);
			if (sysinfoMatch) {
				if (hasToolResult) {
					await streamText(res, `CMD_RESULT:${lastToolText(messages).slice(0, 400)}`);
				} else {
					const stem = sysinfoMatch[1] ?? "wlu_sysinfo";
					const command = `echo WLU_SYSINFO_START; echo "computer=$env:COMPUTERNAME"; [System.Environment]::OSVersion.VersionString; echo '中文输出测试_WLU'; $PWD.Path | Out-File -FilePath '${stem}.cwd.txt' -Encoding utf8; '中文输出测试_WLU' | Out-File -FilePath '${stem}.cjk.txt' -Encoding utf8; echo WLU_SYSINFO_END`;
					streamToolCall(res, `call-sysinfo-${requestSeq}`, "run_command", { command });
				}
				return;
			}
			// Long-running counter: foreground powershell loop, externally
			// observable through the output file and the recorded PID.
			const counterMatch = /ACTION_COUNTER_LONG\s+(\S+)(?:\s+(\d+))?/.exec(instruction);
			if (counterMatch) {
				if (hasToolResult) {
					await streamText(res, `COUNTER_RESULT:${lastToolText(messages).slice(0, 200)}`);
				} else {
					const targetFile = counterMatch[1];
					const maxTicks = Math.min(600, Math.max(30, Number(counterMatch[2] ?? "240")));
					const cmd =
						`"PID=$PID" | Out-File -FilePath '${targetFile}.pid' -Encoding ascii;` +
						`1..${maxTicks} | ForEach-Object {` +
						`"$_ $(Get-Date -Format o) pid=$PID" | Out-File -FilePath '${targetFile}' -Append -Encoding ascii;` +
						`Start-Sleep -Seconds 1` +
						`}; Write-Output COUNTER_DONE`;
					streamToolCall(res, `call-counter-${requestSeq}`, "run_command", {
						command: cmd,
						timeout_ms: (maxTicks + 120) * 1000,
					});
				}
				return;
			}
			// Slow stream for cancel-mid-stream testing: trickle tokens once a second.
			if (instruction.includes("ACTION_SLOW_STREAM")) {
				let released = false;
				const release = () => {
					released = true;
				};
				held.add(release);
				res.once("close", release);
				for (let tick = 1; tick <= 90; tick += 1) {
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
			console.error("[wlu-mock] stream failed", error);
		}
	});
});

server.listen(PORT, "127.0.0.1", () => {
	console.log(`[wlu-mock] listening http://127.0.0.1:${PORT}/v1 model=${MODEL_ID} log=${LOG || "(none)"}`);
});
