import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpClient, McpClientManager, makeMcpToolName } from "../../packages/mcp/src/index";
import { childHasExited, closeChildProcess, trackChildProcessIdentity, windowsStartKeyMatchesSpawnTimestamp } from "../../packages/mcp/src/process";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

function mockServerCommand() {
	return {
		command: process.execPath,
		args: [path.resolve("tests/helpers/mockMcpServer.ts")],
	};
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const oversizedServerScript = String.raw`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(message) { process.stdout.write(JSON.stringify(message) + "\n"); }
function oversize() {
	process.stdout.write('{"jsonrpc":"2.0","method":"oversize","params":{"text":"');
	let remaining = 8 * 1024 * 1024;
	const chunk = "🪿".repeat(64 * 1024);
	const write = () => {
		if (remaining <= 0) {
			process.stdout.write('"}} trailing-data-without-a-newline');
			return;
		}
		process.stdout.write(chunk);
		remaining -= Buffer.byteLength(chunk);
		setImmediate(write);
	};
	write();
}
rl.on("line", (line) => {
	let frame;
	try { frame = JSON.parse(line); } catch { return; }
	if (frame.id === undefined) return;
	if (frame.method === "initialize") {
		send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "oversize", version: "1" } } });
	} else if (frame.method === "hold") {
		oversize();
	} else {
		send({ jsonrpc: "2.0", id: frame.id, result: {} });
	}
});
`;

describe("MCP client", () => {
	test("connects over stdio, discovers tools, calls a tool, and closes the child process", async () => {
		const client = new McpClient({ name: "mock", ...mockServerCommand(), connectTimeoutMs: 5000, requestTimeoutMs: 5000 });
		cleanup.push(() => client.close({ stdinGraceMs: 20, termGraceMs: 50, killGraceMs: 50 }));
		const initialize = await client.connect();
		expect(initialize.serverInfo?.name).toBe("mock-mcp");
		expect(client.state).toBe("ready");

		const tools = await client.listTools({ timeoutMs: 5000 });
		expect(tools).toHaveLength(1);
		expect(tools[0]).toMatchObject({ name: "echo", description: "Echo text for integration tests" });

		const result = await client.callTool("echo", { text: "hello" }, { timeoutMs: 5000 });
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.content)).toContain("echo:hello");
		await client.close({ stdinGraceMs: 20, termGraceMs: 50, killGraceMs: 50 });
		expect(client.state).toBe("closed");
	});

	test("Windows child start-time validation accepts creation timing and rejects recycled/missing identity", () => {
		expect(windowsStartKeyMatchesSpawnTimestamp(10_000, "9950")).toBe(true);
		expect(windowsStartKeyMatchesSpawnTimestamp(10_000, "10050")).toBe(true);
		// A much older or much newer process at the same numeric PID cannot be
		// the child whose spawn was recorded by this client.
		expect(windowsStartKeyMatchesSpawnTimestamp(10_000, "7999")).toBe(false);
		expect(windowsStartKeyMatchesSpawnTimestamp(10_000, "10_101")).toBe(false);
		expect(windowsStartKeyMatchesSpawnTimestamp(10_000, null)).toBe(false);
		expect(windowsStartKeyMatchesSpawnTimestamp(10_000, "not-a-start-time")).toBe(false);
	});

	test("force-closes a stubborn Windows child through the creation-identity validated path", async () => {
		if (process.platform !== "win32") return;
		const child = spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Seconds 30"], {
			stdio: ["pipe", "ignore", "ignore"],
			windowsHide: true,
		});
		trackChildProcessIdentity(child);
		try {
			expect(child.pid).toBeTruthy();
			await closeChildProcess(child, { stdinGraceMs: 30, termGraceMs: 30, killGraceMs: 1000 });
			expect(childHasExited(child)).toBe(true);
		} finally {
			if (!childHasExited(child)) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
		}
	});

	test("manager allocates stable exposed names and normalizes structured results", async () => {
		const manager = new McpClientManager([{ name: "mock", ...mockServerCommand(), connectTimeoutMs: 5000, requestTimeoutMs: 5000 }]);
		cleanup.push(() => manager.closeAll());
		const discovery = await manager.discoverTools();
		expect(discovery.errors).toEqual([]);
		expect(discovery.tools).toHaveLength(1);
		const exposed = makeMcpToolName("mock", "echo");
		expect(discovery.tools[0]?.exposedName).toBe(exposed);
		const result = await manager.callTool(exposed, { text: "manager" }, { timeoutMs: 5000 });
		expect(result.text).toBe("echo:manager");
		expect(result.structuredContent).toEqual({ echoed: "manager" });
	});

	test("rejects and closes on an oversized unterminated UTF-8 frame without retaining later bytes", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-mcp-oversize-"));
		const scriptPath = path.join(dir, "oversize.mjs");
		fs.writeFileSync(scriptPath, oversizedServerScript, "utf8");
		cleanup.push(async () => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const client = new McpClient({
			name: "oversize",
			command: process.execPath,
			args: [scriptPath],
			connectTimeoutMs: 5000,
			requestTimeoutMs: 10000,
		});
		cleanup.push(() => client.close({ stdinGraceMs: 20, termGraceMs: 50, killGraceMs: 50 }));
		await client.connect();

		const pending = client.request("hold", {}, { timeoutMs: 10000 });
		const outcome = await pending.catch((error: unknown) => error);
		expect(outcome).toMatchObject({ kind: "protocol_error" });
		expect(client.state).toBe("failed");
		expect(client.lastError).toContain("8388608 bytes");

		await wait(250);
		expect(client.state).toBe("failed");
		const internals = client as unknown as { stdoutBuffer: Buffer; child: unknown | null; pending: Map<unknown, unknown> };
		expect(internals.stdoutBuffer.length).toBe(0);
		expect(internals.pending.size).toBe(0);
		expect(internals.child).toBeNull();
	});
});
