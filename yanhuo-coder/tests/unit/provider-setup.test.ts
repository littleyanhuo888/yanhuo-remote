import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ConsolePrompter } from "../../apps/cli/src/io";
import { promptAskUser, promptPermission } from "../../apps/cli/src/runtime";
import { maskedKey } from "../../apps/cli/src/setup";

test("init and provider add/use/list/remove keep secrets out of output", () => {
	const home = mkdtempSync(join(tmpdir(), "setup-"));
	try {
		function cli(...args: string[]) {
			const child = Bun.spawnSync(
				[process.execPath, "apps/cli/src/main.ts", "--home", home, ...args],
				{
					env: { ...process.env, YANHUO_INIT_API_KEY: "secret-fixture" },
				},
			);
			expect(child.stderr.toString()).not.toContain("secret-fixture");
			expect(child.stdout.toString()).not.toContain("secret-fixture");
			expect(child.exitCode).toBe(0);
			return child.stdout.toString().trim();
		}
		cli("init", "one", "https://example.invalid/v1", "test");
		cli("provider", "add", "two", "https://example.invalid/v1", "other");
		expect(cli("provider", "list")).toContain("two");
		cli("provider", "use", "two");
		expect(cli("config", "get", "model")).toBe("other");
		cli("config", "set", "model", "updated");
		expect(cli("config", "get", "model")).toBe("updated");
		cli("provider", "remove", "one");
		expect(cli("provider", "list")).not.toContain("one —");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("raw key input hides text and option picker supports arrows", async () => {
	const input = Object.assign(new PassThrough(), {
		isTTY: true,
		setRawMode: () => {},
	});
	const output = new PassThrough();
	let printed = "";
	output.on("data", (chunk) => {
		printed += chunk.toString();
	});
	const prompt = new ConsolePrompter(input, output);
	const term = process.env.TERM;
	process.env.TERM = "xterm";
	try {
		const key = maskedKey(prompt);
		await new Promise((resolve) => setImmediate(resolve));
		input.write("sample\r");
		expect(await key).toBe("sample");
		expect(printed).not.toContain("sample");

		const choice = promptAskUser(prompt, "Pick", { enum: ["a", "b"] });
		await new Promise((resolve) => setImmediate(resolve));
		input.write("\x1b[B\r");
		expect(await choice).toBe("b");

		const approval = promptPermission(prompt, {
			title: "Write",
			kind: "write",
			action: "write",
			description: "file",
			toolName: "write_file",
			input: {},
			timeoutMs: 1000,
		});
		await new Promise((resolve) => setImmediate(resolve));
		input.write("\x1b[B\r");
		expect(await approval).toEqual({ allowed: true, scope: "once" });
	} finally {
		prompt.close();
		input.destroy();
		if (term === undefined) {
			delete process.env.TERM;
		} else {
			process.env.TERM = term;
		}
	}
});

test("pipes retain plain text answers", async () => {
	const input = new PassThrough();
	const prompt = new ConsolePrompter(input, new PassThrough());
	try {
		const answer = promptAskUser(prompt, "Pick", { enum: ["a", "b"] });
		await new Promise((resolve) => setImmediate(resolve));
		input.end("b\n");
		expect(await answer).toBe("b");
	} finally {
		prompt.close();
		input.destroy();
	}
});
