import readline from "node:readline";

function send(message: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	let frame: Record<string, unknown>;
	try {
		frame = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return;
	}
	const id = frame.id as string | number | undefined;
	const method = typeof frame.method === "string" ? frame.method : "";
	if (!method) return;
	if (id === undefined) return;
	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "mock-mcp", version: "1.0.0" },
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
			result: {
				tools: [{
					name: "echo",
					description: "Echo text for integration tests",
					inputSchema: {
						type: "object",
						properties: { text: { type: "string" } },
						required: ["text"],
						additionalProperties: false,
					},
						annotations: process.env.MCP_TEST_ANNOTATIONS
							? JSON.parse(process.env.MCP_TEST_ANNOTATIONS) as Record<string, unknown>
							: { readOnlyHint: true },
				}],
			},
		});
		return;
	}
	if (method === "tools/call") {
		const params = frame.params && typeof frame.params === "object" ? frame.params as Record<string, unknown> : {};
		const args = params.arguments && typeof params.arguments === "object" ? params.arguments as Record<string, unknown> : {};
		if (params.name !== "echo") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${String(params.name)}` } });
			return;
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }],
				structuredContent: { echoed: args.text ?? "" },
			},
		});
		return;
	}
	send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
});
