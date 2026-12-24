import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export const LOCAL_MCP_PROTOCOL_VERSION = "2024-11-05";
export const LOCAL_MCP_SERVER_PATH = path.resolve(import.meta.dir, "localMcpServer.ts");

interface ServerOptions {
	root: string;
	name: string;
	pidFile?: string;
	logFile?: string;
}

interface PendingTimer {
	timer: ReturnType<typeof setTimeout>;
	tool: string;
}

function parseCliArgs(argv: string[]): ServerOptions {
	let root = process.env.LOCAL_MCP_ROOT || process.cwd();
	let name = process.env.LOCAL_MCP_SERVER_NAME || "local-mcp-server";
	let pidFile = process.env.LOCAL_MCP_PID_FILE || undefined;
	let logFile = process.env.LOCAL_MCP_LOG_FILE || undefined;

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const next = argv[index + 1];
		if (arg === "--root" && next) {
			root = next;
			index++;
		} else if (arg === "--name" && next) {
			name = next;
			index++;
		} else if (arg === "--pid-file" && next) {
			pidFile = next;
			index++;
		} else if (arg === "--log-file" && next) {
			logFile = next;
			index++;
		}
	}

	return {
		root: path.resolve(root),
		name,
		...(pidFile ? { pidFile: path.resolve(pidFile) } : {}),
		...(logFile ? { logFile: path.resolve(logFile) } : {}),
	};
}

function appendLog(logFile: string | undefined, entry: Record<string, unknown>): void {
	if (!logFile) return;
	try {
		fs.mkdirSync(path.dirname(logFile), { recursive: true });
		fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`, "utf8");
	} catch {}
}

function recordPid(pidFile: string | undefined): void {
	if (!pidFile) return;
	try {
		fs.mkdirSync(path.dirname(pidFile), { recursive: true });
		fs.appendFileSync(pidFile, `${process.pid}\n`, "utf8");
	} catch {}
}

function isInsideRoot(canonicalRoot: string, candidate: string): boolean {
	const normalize = (value: string) => {
		const resolved = path.resolve(value);
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const rootKey = normalize(canonicalRoot);
	const targetKey = normalize(candidate);
	const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
	return targetKey === rootKey || targetKey.startsWith(rootPrefix);
}

function inspectWorkspaceFile(root: string, args: Record<string, unknown>): {
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
} {
	const requested = typeof args.path === "string" ? args.path.trim() : "";
	if (!requested) {
		return {
			isError: true,
			content: [{ type: "text", text: "error: path must be a non-empty string" }],
		};
	}

	const rawLimit = typeof args.maxBytes === "number" && Number.isFinite(args.maxBytes) ? Math.floor(args.maxBytes) : 4096;
	const maxBytes = Math.max(1, Math.min(64 * 1024, rawLimit));

	let canonicalRoot: string;
	try {
		canonicalRoot = fs.realpathSync(root);
	} catch (error) {
		return {
			isError: true,
			content: [{ type: "text", text: `error: allowed root unavailable: ${error instanceof Error ? error.message : String(error)}` }],
		};
	}

	const resolved = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(canonicalRoot, requested);
	if (!isInsideRoot(canonicalRoot, resolved)) {
		return {
			isError: true,
			content: [{ type: "text", text: `error: path escapes allowed root (${requested})` }],
		};
	}

	let canonicalTarget: string;
	try {
		const lstat = fs.lstatSync(resolved);
		canonicalTarget = fs.realpathSync(resolved);
		if (!isInsideRoot(canonicalRoot, canonicalTarget)) {
			return {
				isError: true,
				content: [{ type: "text", text: `error: symlink target escapes allowed root (${requested})` }],
			};
		}
		if (lstat.isDirectory() || fs.statSync(canonicalTarget).isDirectory()) {
			return {
				isError: true,
				content: [{ type: "text", text: `error: target is a directory (${requested})` }],
			};
		}
	} catch (error) {
		return {
			isError: true,
			content: [{ type: "text", text: `error: cannot access file (${requested}): ${error instanceof Error ? error.message : String(error)}` }],
		};
	}

	let fd: number | null = null;
	try {
		const stat = fs.statSync(canonicalTarget);
		fd = fs.openSync(canonicalTarget, "r");
		const toRead = Math.min(stat.size, maxBytes);
		const buffer = Buffer.alloc(toRead);
		let offset = 0;
		while (offset < toRead) {
			const bytesRead = fs.readSync(fd, buffer, offset, toRead - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		const text = buffer.subarray(0, offset).toString("utf8");
		const truncated = stat.size > offset;
		const relativePath = path.relative(canonicalRoot, canonicalTarget).replace(/\\/g, "/");
		return {
			content: [{ type: "text", text }],
			structuredContent: {
				path: relativePath,
				bytes: offset,
				totalBytes: stat.size,
				truncated,
				content: text,
			},
		};
	} catch (error) {
		return {
			isError: true,
			content: [{ type: "text", text: `error: failed reading file: ${error instanceof Error ? error.message : String(error)}` }],
		};
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {}
		}
	}
}

function computeSha256(serverName: string, args: Record<string, unknown>): {
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
} {
	if (typeof args.text !== "string") {
		return {
			isError: true,
			content: [{ type: "text", text: "error: text must be a string" }],
		};
	}
	const digest = crypto.createHash("sha256").update(args.text, "utf8").digest("hex");
	return {
		content: [{ type: "text", text: digest }],
		structuredContent: {
			algorithm: "sha256",
			sha256: digest,
			bytes: Buffer.byteLength(args.text, "utf8"),
			server: serverName,
			pid: process.pid,
		},
	};
}

function toolDefinitions() {
	return [
		{
			name: "inspect_workspace_file",
			description: "Read a bounded UTF-8 text slice from a file inside the allowed workspace root.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative or in-root file path" },
					maxBytes: { type: "integer", minimum: 1, maximum: 65536, description: "Maximum bytes to read" },
				},
				required: ["path"],
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		{
			name: "compute_sha256",
			description: "Compute the real SHA-256 hex digest of UTF-8 input text.",
			inputSchema: {
				type: "object",
				properties: {
					text: { type: "string", description: "UTF-8 input text to hash" },
				},
				required: ["text"],
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		{
			name: "slow_echo",
			description: "Echo input text after a configurable delay; honors MCP notifications/cancelled.",
			inputSchema: {
				type: "object",
				properties: {
					text: { type: "string" },
					delayMs: { type: "integer", minimum: 0, maximum: 30000 },
				},
				required: ["text"],
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		{
			name: "crash_now",
			description: "Intentionally exit the MCP server process immediately to test disconnect and reconnect handling.",
			inputSchema: {
				type: "object",
				properties: {
					exitCode: { type: "integer", minimum: 1, maximum: 125 },
				},
				additionalProperties: false,
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				openWorldHint: false,
			},
		},
	];
}

export function startLocalMcpServer(argv = process.argv.slice(2)): void {
	const options = parseCliArgs(argv);
	recordPid(options.pidFile);
	appendLog(options.logFile, { event: "started", name: options.name, root: options.root });

	const inFlight = new Map<string, PendingTimer>();

	const send = (message: Record<string, unknown>): void => {
		process.stdout.write(`${JSON.stringify(message)}\n`);
	};

	const clearAllTimers = () => {
		for (const entry of inFlight.values()) clearTimeout(entry.timer);
		inFlight.clear();
	};

	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", (line) => {
		if (!line.trim()) return;
		let frame: Record<string, unknown>;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
			frame = parsed as Record<string, unknown>;
		} catch {
			return;
		}

		const method = typeof frame.method === "string" ? frame.method : "";
		const id = frame.id as string | number | undefined;
		if (!method) return;

		// Handle JSON-RPC notifications (no id).
		if (id === undefined) {
			if (method === "notifications/cancelled") {
				const params = frame.params && typeof frame.params === "object" ? frame.params as Record<string, unknown> : {};
				const requestId = params.requestId;
				const key = typeof requestId === "string" || typeof requestId === "number" ? String(requestId) : "";
				const pending = key ? inFlight.get(key) : undefined;
				if (pending) {
					clearTimeout(pending.timer);
					inFlight.delete(key);
					appendLog(options.logFile, {
						event: "cancelled",
						requestId,
						tool: pending.tool,
						reason: typeof params.reason === "string" ? params.reason : "",
					});
				}
			}
			return;
		}

		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: LOCAL_MCP_PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: options.name, version: "1.0.0" },
				},
			});
			return;
		}

		if (method === "ping") {
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}

		if (method === "tools/list") {
			send({
				jsonrpc: "2.0",
				id,
				result: { tools: toolDefinitions() },
			});
			return;
		}

		if (method === "tools/call") {
			const params = frame.params && typeof frame.params === "object" ? frame.params as Record<string, unknown> : {};
			const toolName = typeof params.name === "string" ? params.name : "";
			const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
				? params.arguments as Record<string, unknown>
				: {};

			appendLog(options.logFile, { event: "call", id, tool: toolName });

			if (toolName === "inspect_workspace_file") {
				send({ jsonrpc: "2.0", id, result: inspectWorkspaceFile(options.root, args) });
				return;
			}

			if (toolName === "compute_sha256") {
				send({ jsonrpc: "2.0", id, result: computeSha256(options.name, args) });
				return;
			}

			if (toolName === "slow_echo") {
				const text = typeof args.text === "string" ? args.text : "";
				const rawDelay = typeof args.delayMs === "number" && Number.isFinite(args.delayMs) ? Math.floor(args.delayMs) : 50;
				const delayMs = Math.max(0, Math.min(30_000, rawDelay));
				const key = String(id);
				const timer = setTimeout(() => {
					inFlight.delete(key);
					send({
						jsonrpc: "2.0",
						id,
						result: {
							content: [{ type: "text", text: `slow_echo(${options.name}):${text}` }],
							structuredContent: { text, delayMs, server: options.name, pid: process.pid },
						},
					});
				}, delayMs);
				inFlight.set(key, { timer, tool: "slow_echo" });
				return;
			}

			if (toolName === "crash_now") {
				const rawCode = typeof args.exitCode === "number" && Number.isFinite(args.exitCode) ? Math.floor(args.exitCode) : 42;
				const exitCode = Math.max(1, Math.min(125, rawCode));
				appendLog(options.logFile, { event: "crashing", id, exitCode });
				process.stderr.write(`localMcpServer(${options.name}): intentional crash (exit ${exitCode})\n`);
				clearAllTimers();
				process.exit(exitCode);
			}

			send({
				jsonrpc: "2.0",
				id,
				error: { code: -32602, message: `unknown tool: ${toolName}` },
			});
			return;
		}

		send({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `method not found: ${method}` },
		});
	});

	rl.on("close", () => {
		appendLog(options.logFile, { event: "eof" });
		clearAllTimers();
		process.exit(0);
	});

	process.on("SIGTERM", () => {
		clearAllTimers();
		process.exit(0);
	});
}

if (import.meta.main) {
	startLocalMcpServer();
}
