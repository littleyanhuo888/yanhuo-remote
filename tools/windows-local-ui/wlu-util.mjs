// Shared utilities for the windows-local-ui harness (WLU).
// Everything is configurable through WLU_* env vars so the main agent can
// re-run the same harness against the final Release-C build.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WLU_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(WLU_DIR, "..", "..");

export const RUN_ID = process.env.WLU_RUN_ID || crypto.randomBytes(4).toString("hex");

const DEFAULT_RC_DIR = path.join(
	REPO_ROOT,
	"paradev-build",
	"apps",
	"desktop",
	".cache",
	"yanhuo-electron-rc-b3-20261222",
);
export const RC_DIR = process.env.WLU_RC_DIR ? path.resolve(process.env.WLU_RC_DIR) : DEFAULT_RC_DIR;
export const PACKAGED_EXE = process.env.WLU_PACKAGED_EXE
	? path.resolve(process.env.WLU_PACKAGED_EXE)
	: path.join(RC_DIR, "release", "win-unpacked", "YanhuoRemote.exe");
export const EXPECTED_CONTROLD = process.env.WLU_CONTROLD_EXE
	? path.resolve(process.env.WLU_CONTROLD_EXE)
	: path.join(RC_DIR, "release", "win-unpacked", "resources", "resources", "bin", "controld.exe");
export const EXPECTED_RESOURCES_DIR = path.join(RC_DIR, "release", "win-unpacked", "resources", "resources");

const evidenceBase = process.env.WLU_EVIDENCE_DIR
	? path.resolve(process.env.WLU_EVIDENCE_DIR)
	: path.join(REPO_ROOT, "docs", "rc-c-final-evidence", "windows-local-ui-dev");
export const EVIDENCE_DIR = process.env.WLU_EVIDENCE_RUN_DIR
	? path.resolve(process.env.WLU_EVIDENCE_RUN_DIR)
	: path.join(evidenceBase, `run-${RUN_ID}`);
export const SHOTS_DIR = path.join(EVIDENCE_DIR, "screenshots");
export const MOCK_LOG = path.join(EVIDENCE_DIR, "mock-model-requests.jsonl");
export const REPORT_PATH = path.join(EVIDENCE_DIR, "wlu-report.json");
export const HARNESS_LOG = path.join(EVIDENCE_DIR, "harness-log.jsonl");

const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
export const TEST_ROOT = process.env.WLU_TEST_ROOT
	? path.resolve(process.env.WLU_TEST_ROOT)
	: path.join(LOCALAPPDATA, "YanhuoRcCWindowsUI");
export const HOME = path.join(TEST_ROOT, "home");
export const LOGS_DIR = path.join(TEST_ROOT, "logs");
export const PROJECTS_DIR = path.join(TEST_ROOT, "projects");

// The controld listen port is hardcoded to 4881 inside the packaged desktop
// (local-control-plane.ts). It is NOT configurable; the harness only probes it
// and refuses to start when a foreign process owns it.
export const CONTROL_PORT = Number(process.env.WLU_CONTROL_PORT ?? "4881");
export const CDP_PORT_BASE = Number(process.env.WLU_CDP_PORT ?? "19333");
export const MOCK_PORT_BASE = Number(process.env.WLU_MOCK_PORT ?? "47893");

export const ADMIN_EMAIL = "admin@local.test";
export const ADMIN_PASSWORD = process.env.WLU_ADMIN_PASSWORD || `wlu-${RUN_ID}-local-password`;

export const WINDOWS_YANHUO_CLI = process.env.WLU_YANHUO_CLI
	? path.resolve(process.env.WLU_YANHUO_CLI)
	: path.join(REPO_ROOT, "yanhuo-coder", "dist-candidate-20261219", "windows-x64", "yanhuo.exe");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let logStream = null;
export function openHarnessLog() {
	fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
	logStream = fs.createWriteStream(HARNESS_LOG, { flags: "a" });
}

export function logStep(msg, extra) {
	const line = `[wlu ${new Date().toISOString().slice(11, 19)}] ${msg}`;
	console.log(line);
	if (logStream) {
		logStream.write(`${JSON.stringify({ at: new Date().toISOString(), msg, extra: extra ?? null })}\n`);
	}
}

export function sha256File(filePath) {
	return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function sha256Text(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

export function portOpen(port) {
	return new Promise((resolve) => {
		const sock = net.connect(port, "127.0.0.1");
		sock.once("connect", () => {
			sock.destroy();
			resolve(true);
		});
		sock.once("error", () => resolve(false));
		sock.setTimeout(350, () => {
			sock.destroy();
			resolve(false);
		});
	});
}

export async function waitPort(port, label, timeoutMs = 45000, expectOpen = true) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await portOpen(port)) === expectOpen) return;
		await sleep(300);
	}
	throw new Error(`${label} port 127.0.0.1:${port} did not become ${expectOpen ? "open" : "closed"} within ${timeoutMs}ms`);
}

// Picks the first free port at or above `base` (probing up to base+40).
export async function pickFreePort(base, label) {
	for (let port = base; port < base + 40; port += 1) {
		if (!(await portOpen(port))) return port;
	}
	throw new Error(`No free port found for ${label} in range ${base}..${base + 39}`);
}

export function killTree(pid) {
	if (!pid) return;
	try {
		execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
	} catch {}
}

export function getProcessPathByName(exeName) {
	try {
		const out = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name='${exeName}'" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`,
			],
			{ encoding: "utf8", timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
		).trim();
		if (!out) return [];
		const parsed = JSON.parse(out);
		return Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		return [];
	}
}

export function listChildProcessesOf(pid) {
	try {
		const out = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(pid)}" | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress`,
			],
			{ encoding: "utf8", timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
		).trim();
		if (!out) return [];
		const parsed = JSON.parse(out);
		return Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		return [];
	}
}

export function processAlive(pid) {
	if (!pid) return false;
	try {
		const out = execFileSync(
			"powershell.exe",
			["-NoProfile", "-Command", `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) -ne $null`],
			{ encoding: "utf8", timeout: 8000 },
		).trim();
		return /true/i.test(out);
	} catch {
		return false;
	}
}

// Kills packaged helper processes (pty-daemon/host-service spawns reuse the
// YanhuoRemote.exe binary) — but ONLY ones whose executable is the exact
// packaged exe under test, so foreign instances are never disturbed.
export function cleanupPackagedHelperProcesses(packagedExe = PACKAGED_EXE) {
	const killed = [];
	const exeKey = path.resolve(packagedExe).toLowerCase();
	for (const p of getProcessPathByName("YanhuoRemote.exe")) {
		// WMI sometimes reports ExecutablePath as null for Electron-as-Node
		// children (pty-daemon/agent helpers) — fall back to the command line,
		// which always embeds the launching binary path as its first token
		const cmd = String(p.CommandLine ?? "");
		const sameBinary = p.ExecutablePath
			? path.resolve(p.ExecutablePath).toLowerCase() === exeKey
			: cmd.toLowerCase().includes(exeKey);
		const helper = /(?:pty-daemon|host-service)\.js|yanhuo-coder-acp\.mjs/.test(cmd);
		if (sameBinary && helper) {
			killTree(p.ProcessId);
			killed.push(p.ProcessId);
		}
	}
	return killed;
}

export function gitRunsInRepo(repoDir) {
	try {
		const top = execFileSync("git", ["-C", repoDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 8000 }).trim();
		return path.resolve(top).toLowerCase() === path.resolve(repoDir).toLowerCase();
	} catch {
		return false;
	}
}

// Independent Host Service tRPC client — verification only, never a substitute
// for real UI interaction.
export async function hostTrpcCall(baseUrl, authHeaders, procedure, input, method = "POST", prefix = "/trpc/") {
	const url = new URL(`${baseUrl}${prefix}${procedure}`);
	url.searchParams.set("batch", "1");
	const payload = prefix === "/chat-v3/trpc/" ? { "0": input ?? {} } : { "0": { json: input ?? {} } };
	const headers = { ...authHeaders };
	let body;
	if (method === "GET") {
		url.searchParams.set("input", JSON.stringify(payload));
	} else {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(payload);
	}
	const resp = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(15_000) });
	const text = await resp.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`Host tRPC ${procedure} HTTP ${resp.status}: ${text.slice(0, 300)}`);
	}
	const row = Array.isArray(json) ? json[0] : json;
	if (!resp.ok || row?.error) {
		const err = new Error(`Host tRPC ${procedure} HTTP ${resp.status}: ${JSON.stringify(row?.error ?? json).slice(0, 400)}`);
		err.status = resp.status;
		throw err;
	}
	return row?.result?.data?.json ?? row?.result?.data;
}

export function readLocalHostManifest(homeDir = HOME) {
	const hostRoot = path.join(homeDir, ".paradev", "host");
	if (!fs.existsSync(hostRoot)) return null;
	for (const orgDir of fs.readdirSync(hostRoot)) {
		const mf = path.join(hostRoot, orgDir, "manifest.json");
		if (fs.existsSync(mf)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(mf, "utf8"));
				if (parsed.endpoint && parsed.authToken) {
					return {
						organizationId: parsed.organizationId || orgDir,
						endpoint: parsed.endpoint,
						secret: parsed.authToken,
						pid: parsed.pid,
					};
				}
			} catch {}
		}
	}
	return null;
}

// Redact secrets from any string before it lands in evidence files.
export function redact(text, secrets = []) {
	let out = String(text);
	for (const secret of secrets) {
		if (!secret) continue;
		out = out.split(secret).join("<redacted>");
	}
	out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer <redacted>");
	return out;
}

// Deep-redacts selected object keys (token/secret/password) in evidence JSON.
export function redactSecretsDeep(value, keys = ["token", "secret", "password", "authToken", "jwt", "sessionToken"]) {
	if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item, keys));
	if (value && typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			if (keys.some((sensitive) => k.toLowerCase().includes(sensitive.toLowerCase())) && typeof v === "string") {
				out[k] = `<redacted len=${v.length} sha256-12=${sha256Text(v).slice(0, 12)}>`;
			} else {
				out[k] = redactSecretsDeep(v, keys);
			}
		}
		return out;
	}
	return value;
}

export function writeEvidenceJson(fileName, data) {
	fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
	fs.writeFileSync(path.join(EVIDENCE_DIR, fileName), `${JSON.stringify(redactSecretsDeep(data), null, 2)}\n`);
}
