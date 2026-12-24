import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const ROOT = process.env.LEVEL4_ROOT ?? path.join(os.tmpdir(), "yanhuo-level4-isolated");
const SSH_ALIAS = process.env.LEVEL4_SSH_ALIAS;
const EVIDENCE = path.join(ROOT, "evidence");
mkdirSync(EVIDENCE, { recursive: true });

if (!SSH_ALIAS) {
	console.error("LEVEL4_SSH_ALIAS environment variable is required");
	process.exit(2);
}

let [label, command] = process.argv.slice(2);
if (label === "--file") {
	[, , , label, command] = process.argv;
	command = readFileSync(command, "utf8");
}
if (!label || !command) {
	console.error("usage: LEVEL4_SSH_ALIAS=<alias> node level4-remote.mjs <label> '<command>'");
	process.exit(2);
}

const startedAt = Date.now();
const encoded = Buffer.from(command, "utf8").toString("base64");
const result = spawnSync(
	"ssh.exe",
	["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", SSH_ALIAS, `echo ${encoded} | base64 -d | sh`],
	{ encoding: "utf8", timeout: 120_000, windowsHide: true },
);
const redact = (text) =>
	String(text)
		.replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer <redacted>")
		.replace(
			/((?:HOST_SERVICE_SECRET|AUTH_TOKEN|apiKey|api_key|token|password|PASSWORD)\s*[=:]\s*)["']?[^\s"',}]+/gi,
			"$1<redacted>",
		);
const record = {
	label,
	at: new Date().toISOString(),
	durationMs: Date.now() - startedAt,
	command,
	exitCode: result.status,
	stdout: redact(result.stdout ?? "").trim(),
	stderr: redact(result.stderr ?? "").trim().slice(0, 2000),
};
appendFileSync(path.join(EVIDENCE, "remote-readbacks.jsonl"), `${JSON.stringify(record)}\n`);
console.log(`[remote:${label}] exit=${record.exitCode} (${record.durationMs}ms)`);
console.log(record.stdout);
if (record.stderr) console.error(`stderr: ${record.stderr}`);
process.exit(result.status === 0 ? 0 : 1);
