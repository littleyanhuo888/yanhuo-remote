import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { connectCdp } from "../level4-desktop/cdp-client.mjs";

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DESKTOP_DIR = path.join(REPO_ROOT, "paradev-build", "apps", "desktop");
const MODE = argOf("--mode", "baseline");
const CYCLES = Number(argOf("--cycles", "5"));
const WAN_RTT_MS = Number(argOf("--wan-rtt-ms", "0"));
const DWELL_MS = Number(argOf("--dwell-ms", "600"));
const PROBE_OFFLINE = args.includes("--probe-offline");
const PREPARE_SURFACES = args.includes("--prepare-surfaces");
const CDP_PORT = Number(argOf("--cdp", "9229"));
const MOCK_PORT = Number(argOf("--mock-port", "47892"));
const CLOUD_HOST_PORT = Number(argOf("--cloud-host-port", "48950"));
const PROXY_PORT = Number(argOf("--proxy-port", "4889"));
const OUTPUT_PATH = argOf(
	"--output",
	path.join(os.tmpdir(), `yanhuo-perf-${MODE}-rtt${WAN_RTT_MS}.json`),
);
const ROOT = path.resolve(
	argOf(
		"--root",
		path.join(
			process.env.LOCALAPPDATA || os.tmpdir(),
			"YanhuoPerfBench",
			`run-${Date.now()}`,
		),
	),
);
const ADMIN_PASSWORD = process.env.YH_CONTROLD_ADMIN_PASSWORD ?? "supersetdev";

if (existsSync(ROOT)) throw new Error("Benchmark requires a new empty root");
const HOME = path.join(ROOT, "home");
const LOGS = path.join(ROOT, "logs");
const REPOS = path.join(ROOT, "repos");
const CLOUD_HOME = path.join(ROOT, "cloud-host-b");
for (const dir of [
	HOME,
	path.join(HOME, "AppData", "Roaming"),
	path.join(HOME, "AppData", "Local"),
	path.join(HOME, ".yanhuo"),
	LOGS,
	REPOS,
	path.join(CLOUD_HOME, "manifest"),
	path.join(CLOUD_HOME, "home"),
]) {
	mkdirSync(dir, { recursive: true });
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function portOpen(port) {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
		socket.setTimeout(350, () => {
			socket.destroy();
			resolve(false);
		});
	});
}

async function waitForPort(port, label, timeoutMs, intervalMs = 400) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await portOpen(port)) return;
		await sleep(intervalMs);
	}
	throw new Error(`${label} did not listen on 127.0.0.1:${port} within ${timeoutMs}ms`);
}

function writeJson(file, value) {
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function createGitRepo(repoPath, branchName, files, modifiedFile, modifiedAppend) {
	mkdirSync(repoPath, { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(repoPath, rel);
		mkdirSync(path.dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
	const git = (gitArgs) =>
		execFileSync("git", gitArgs, {
			cwd: repoPath,
			stdio: "pipe",
			windowsHide: true,
		});
	git(["init", "-b", branchName]);
	git(["config", "user.email", "bench@yanhuo.local"]);
	git(["config", "user.name", "Yanhuo Bench"]);
	git(["add", "."]);
	// An unborn branch with a populated index provides staged/unstaged fixtures without creating commits.
	if (modifiedFile) {
		const target = path.join(repoPath, modifiedFile);
		writeFileSync(target, `${readFileSync(target, "utf8")}${modifiedAppend}`, "utf8");
	}
}

/**
 * Optional transparent TCP delay proxy between Cloud Host B and controld:4881.
 * Delays each chunk by halfRttMs in each direction so a full request/response
 * experiences ~wanRttMs network RTT, matching real remote SSH/cloud hosts.
 */
function startLatencyProxy(listenPort, targetPort, wanRttMs) {
	const halfDelay = Math.max(0, Math.round(wanRttMs / 2));
	const server = net.createServer((client) => {
		const upstream = net.connect(targetPort, "127.0.0.1");
		const pipeDelayed = (src, dst) => {
			let queue = Promise.resolve();
			src.on("data", (chunk) => {
				const copy = Buffer.from(chunk);
				const deliverAt = Date.now() + halfDelay;
				queue = queue.then(async () => {
					const waitMs = deliverAt - Date.now();
					if (waitMs > 0) await sleep(waitMs);
					if (!dst.destroyed) dst.write(copy);
				});
			});
			src.on("end", () => {
				queue = queue.then(() => {
					if (!dst.destroyed) dst.end();
				});
			});
			src.on("error", () => {
				if (!dst.destroyed) dst.destroy();
			});
		};
		pipeDelayed(client, upstream);
		pipeDelayed(upstream, client);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(listenPort, "127.0.0.1", () => resolve(server));
	});
}

const children = [];
let latencyProxyServer = null;

function startProcess(name, command, commandArgs, options = {}) {
	const out = openSync(path.join(LOGS, `${name}.out.log`), "a");
	const err = openSync(path.join(LOGS, `${name}.err.log`), "a");
	const child = spawn(command, commandArgs, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		stdio: ["ignore", out, err],
		windowsHide: true,
	});
	child.on("exit", (code, signal) => {
		console.log(`[bench] ${name} exited code=${code} signal=${signal}`);
	});
	children.push({ name, child });
	console.log(`[bench] started ${name} pid=${child.pid}`);
	return child;
}

async function cleanup() {
	if (latencyProxyServer) {
		try {
			latencyProxyServer.close();
		} catch {}
		latencyProxyServer = null;
	}
	for (const { name, child } of [...children].reverse()) {
		if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
		try {
			if (process.platform === "win32") {
				execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
					stdio: "ignore",
					windowsHide: true,
				});
			} else {
				child.kill("SIGTERM");
			}
			console.log(`[bench] stopped ${name} pid=${child.pid}`);
		} catch {}
	}
	await sleep(600);
	try {
		rmSync(ROOT, { recursive: true, force: true });
	} catch {}
}

function findElectronExe() {
	const resolved = execFileSync(
		process.execPath,
		["-e", "console.log(require('electron'))"],
		{ cwd: DESKTOP_DIR, encoding: "utf8", windowsHide: true },
	).trim();
	if (!resolved || !existsSync(resolved)) {
		throw new Error(`electron.exe not found: ${resolved}`);
	}
	return resolved;
}

async function trpcCall(baseUrl, pathName, input, headers, isMutation = false) {
	const url = `${baseUrl}/trpc/${pathName}`;
	const body = JSON.stringify({ json: input });
	const response = await fetch(
		isMutation ? url : `${url}?input=${encodeURIComponent(body)}`,
		{
			method: isMutation ? "POST" : "GET",
			headers: {
				"Content-Type": "application/json",
				...headers,
			},
			body: isMutation ? body : undefined,
		},
	);
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`tRPC ${pathName} failed (${response.status}): ${text.slice(0, 400)}`);
	}
	const parsed = JSON.parse(text);
	return parsed?.result?.data?.json ?? parsed?.result?.data ?? parsed;
}

async function waitForHostHealth(url, headers, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	let lastErr = "";
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${url}/trpc/health.check`, { headers });
			if (res.ok) return await res.json();
			lastErr = `HTTP ${res.status}`;
		} catch (error) {
			lastErr = error instanceof Error ? error.message : String(error);
		}
		await sleep(300);
	}
	throw new Error(`Host health ${url}/trpc/health.check did not become ready: ${lastErr}`);
}

function readLocalHostManifest(homeDir) {
	const dirNames = [
		".yanhuo-desktop-yanhuo-perf-bench",
		".paradev-yanhuo-perf-bench",
	];
	for (const dirName of dirNames) {
		const hostRoot = path.join(homeDir, dirName, "host");
		if (!existsSync(hostRoot)) continue;
		for (const orgDir of readdirSync(hostRoot)) {
			const manifestPath = path.join(hostRoot, orgDir, "manifest.json");
			if (existsSync(manifestPath)) {
				try {
					const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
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
	}
	return null;
}

function readAuthToken(homeDir) {
	for (const dirName of [
		".yanhuo-desktop-yanhuo-perf-bench",
		".paradev-yanhuo-perf-bench",
	]) {
		const configPath = path.join(homeDir, dirName, "config.json");
		if (existsSync(configPath)) {
			try {
				const parsed = JSON.parse(readFileSync(configPath, "utf8"));
				if (parsed.token) return parsed.token;
			} catch {}
		}
	}
	return null;
}

function summarizeNumbers(values) {
	const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
	if (clean.length === 0) return null;
	const pct = (p) => {
		const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil((p / 100) * clean.length) - 1));
		return Math.round(clean[idx] * 100) / 100;
	};
	const sum = clean.reduce((a, b) => a + b, 0);
	return {
		count: clean.length,
		min: Math.round(clean[0] * 100) / 100,
		p50: pct(50),
		p95: pct(95),
		max: Math.round(clean[clean.length - 1] * 100) / 100,
		avg: Math.round((sum / clean.length) * 100) / 100,
	};
}

function parseTrpcPath(url) {
	try {
		const parsed = new URL(url);
		const idx = parsed.pathname.indexOf("/trpc/");
		if (idx >= 0) return parsed.pathname.slice(idx + 6);
		if (parsed.pathname.includes("/chat-v3/")) return parsed.pathname.slice(parsed.pathname.indexOf("/chat-v3/"));
		return parsed.pathname;
	} catch {
		return url;
	}
}

async function clickAt(cdp, x, y) {
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
	await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function main() {
	if (await portOpen(4881)) {
		throw new Error("127.0.0.1:4881 already in use");
	}
	if (await portOpen(CDP_PORT)) {
		throw new Error(`127.0.0.1:${CDP_PORT} already in use`);
	}

	const electronExe = findElectronExe();
	const hostServiceBundle = path.join(DESKTOP_DIR, "dist", "main", "host-service.js");
	if (!existsSync(hostServiceBundle)) {
		throw new Error(`host-service bundle missing: ${hostServiceBundle}`);
	}

	// Seed loopback mock model provider
	writeJson(path.join(HOME, ".yanhuo", "providers.json"), {
		version: 3,
		active: {
			providerId: "perf-loopback-mock",
			model: "mock-model-v3",
			reasoningEffort: "high",
		},
		defaultRuntime: {
			runtimeMode: "local",
			enableTools: true,
			allowUnsafeExec: false,
		},
		providers: [
			{
				id: "perf-loopback-mock",
				name: "Perf Loopback Mock",
				protocol: "openai",
				baseUrl: `http://127.0.0.1:${MOCK_PORT}`,
				apiKey: "loopback-test-key",
				enabled: true,
				isLocal: false,
				defaultModel: "mock-model-v3",
				models: [
					{
						id: "mock-model-v3",
						label: "mock-model-v3 (loopback)",
						contextWindow: 128000,
						supportsReasoning: true,
						reasoningVariants: ["low", "medium", "high"],
					},
				],
				source: "manual",
			},
		],
	});

	// Create two distinct real git repos
	const repoA = path.join(REPOS, "project-a");
	const repoB = path.join(REPOS, "project-b");
	createGitRepo(
		repoA,
		"local-a",
		{
			"README.md": "# Local Project A\nHost A local workspace\n",
			"a-only.txt": "LOCAL_EXCLUSIVE_A_MARKER\n",
			"shared.txt": "SHARED_FROM_LOCAL_A\n",
			"src/app.ts": "export const host = 'local-a';\n",
			"notes/local-notes.md": "local notes\n",
		},
		"shared.txt",
		"LOCAL_UNSTAGED_EDIT_A\n",
	);
	createGitRepo(
		repoB,
		"cloud-b",
		{
			"README.md": "# Cloud Project B\nHost B remote workspace\n",
			"b-only.txt": "CLOUD_EXCLUSIVE_B_MARKER\n",
			"shared.txt": "SHARED_FROM_CLOUD_B\n",
			"src/server.ts": "export const host = 'cloud-b';\n",
			"docs/cloud-spec.md": "cloud spec\n",
		},
		"shared.txt",
		"CLOUD_UNSTAGED_EDIT_B\n",
	);

	// 1. Start mock model server
	startProcess("mock-model", process.execPath, [
		path.join(REPO_ROOT, "tools", "level4-desktop", "mock-model-server.mjs"),
		"--port",
		String(MOCK_PORT),
		"--log",
		path.join(LOGS, "mock-model-requests.jsonl"),
	]);
	await waitForPort(MOCK_PORT, "mock model server", 15_000);

	// 1b. Optional WAN latency proxy for realistic remote relay RTT
	if (WAN_RTT_MS > 0) {
		latencyProxyServer = await startLatencyProxy(PROXY_PORT, 4881, WAN_RTT_MS);
		console.log(`[bench] WAN latency proxy active on :${PROXY_PORT} -> :4881 (wanRttMs=${WAN_RTT_MS})`);
	}

	// 2. Start isolated real desktop IDE (electron-vite dev)
	const realUserProfile = process.env.USERPROFILE || os.homedir();
	const realLocalAppData =
		process.env.LOCALAPPDATA || path.join(realUserProfile, "AppData", "Local");
	const desktopEnv = { ...process.env };
	delete desktopEnv.ELECTRON_RUN_AS_NODE;
	desktopEnv.GOPATH = process.env.GOPATH || path.join(realUserProfile, "go");
	desktopEnv.GOMODCACHE =
		process.env.GOMODCACHE || path.join(desktopEnv.GOPATH, "pkg", "mod");
	desktopEnv.GOCACHE =
		process.env.GOCACHE || path.join(realLocalAppData, "go-build");
	desktopEnv.HOME = HOME;
	desktopEnv.USERPROFILE = HOME;
	desktopEnv.YANHUO_DESKTOP_HOME = HOME;
	desktopEnv.YH_CONTROLD_ADMIN_PASSWORD = ADMIN_PASSWORD;
	desktopEnv.APPDATA = path.join(HOME, "AppData", "Roaming");
	desktopEnv.LOCALAPPDATA = path.join(HOME, "AppData", "Local");
	desktopEnv.SUPERSET_WORKSPACE_NAME = "yanhuo-perf-bench";
	desktopEnv.RENDERER_REMOTE_DEBUG_PORT = String(CDP_PORT);
	desktopEnv.NODE_ENV = "development";
	desktopEnv.NODE_OPTIONS = "--max-old-space-size=8192";
	if (WAN_RTT_MS > 0) {
		desktopEnv.RELAY_URL = `http://127.0.0.1:${PROXY_PORT}`;
	}

	const pathKey = Object.keys(desktopEnv).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	desktopEnv[pathKey] = `C:\\Go\\bin;C:\\Windows\\System32\\OpenSSH;${desktopEnv[pathKey] ?? ""}`;
	const electronVite = path.join(
		DESKTOP_DIR,
		"node_modules",
		"electron-vite",
		"bin",
		"electron-vite.js",
	);
	startProcess("electron-vite", process.execPath, [electronVite, "dev"], {
		cwd: DESKTOP_DIR,
		env: desktopEnv,
	});

	await waitForPort(4881, "controld", 120_000, 500);
	await waitForPort(CDP_PORT, "Electron CDP", 180_000, 800);
	await sleep(2_500);

	const cdp = await connectCdp({ port: CDP_PORT });
	await cdp.send("Network.enable");
	await cdp.send("Page.bringToFront");
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

	// 3. Wait until either signed-in shell or the Dev Sign-In button is rendered
	console.log("[bench] waiting for sign-in or dashboard shell...");
	try {
		await cdp.waitFor(
			`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null || [...document.querySelectorAll('button')].some((b) => /Sign in as Local Admin|Local Admin \\(dev\\)/i.test(b.innerText || ''))`,
			{ timeoutMs: 240_000, intervalMs: 500, label: "sign-in or shell" },
		);
	} catch (err) {
		const snap = await cdp.evaluate(`({
			href: location.href,
			hash: location.hash,
			title: document.title,
			text: (document.body?.innerText || '').slice(0, 800),
			buttons: [...document.querySelectorAll('button')].map((b) => ({
				text: (b.innerText || '').trim().slice(0, 60),
				aria: b.getAttribute('aria-label'),
			})).slice(0, 20),
		})`).catch((e) => ({ evalErr: String(e) }));
		const consoleLines = await cdp.flushConsole().catch(() => []);
		console.error("[bench] DOM snapshot on timeout:", JSON.stringify(snap, null, 2));
		console.error("[bench] console on timeout:", JSON.stringify(consoleLines.slice(-30), null, 2));
		throw err;
	}

	const initialHash = await cdp.evaluate("location.hash");
	const hasShell = await cdp.evaluate(
		`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null`,
	);
	console.log(`[bench] initial hash: ${initialHash} hasShell=${hasShell}`);
	if (!hasShell) {
		console.log("[bench] clicking dev sign-in button...");
		const clicked = await cdp.evaluate(`(() => {
			const btns = [...document.querySelectorAll('button')];
			const target = btns.find((b) => /Sign in as Local Admin|Local Admin \\(dev\\)/i.test(b.innerText || '') && !b.disabled);
			if (!target) return btns.map((b) => b.innerText).join(' | ');
			target.click();
			return 'CLICKED:' + target.innerText;
		})()`);
		console.log(`[bench] sign-in action: ${clicked}`);
		await cdp.waitFor(
			`!location.hash.includes('/sign-in') && document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null`,
			{ timeoutMs: 45_000, intervalMs: 300, label: "signed-in shell" },
		);
	}

	// 4. Wait for local host-service manifest
	let localManifest = null;
	const manifestDeadline = Date.now() + 45_000;
	while (Date.now() < manifestDeadline) {
		localManifest = readLocalHostManifest(HOME);
		if (localManifest) break;
		await sleep(300);
	}
	if (!localManifest) throw new Error("Local host-service manifest did not appear");
	const authToken = readAuthToken(HOME);

	// Fetch a fresh session token from controld for Cloud Host B
	const signInResp = await fetch("http://127.0.0.1:4881/api/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: "admin@local.test", password: ADMIN_PASSWORD }),
	});
	const signInData = await signInResp.json().catch(() => ({}));
	const sessionToken = signInData.token || authToken;
	if (!sessionToken) throw new Error("Could not obtain auth session token");

	const organizationId = localManifest.organizationId;
	const localHostUrl = localManifest.endpoint;
	const localHeaders = {
		Authorization: `Bearer ${localManifest.secret}`,
		"x-superset-host-secret": localManifest.secret,
	};
	await waitForHostHealth(localHostUrl, localHeaders, 30_000);
	console.log(`[bench] Local Host A ready at ${localHostUrl} org=${organizationId}`);

	// 5. Launch REAL second host-service.js as Cloud Host B (routed through controld relay)
	const cloudMachineId = "perf-cloud-host-b";
	const cloudHostSecret = "perf-cloud-secret-b";
	const cloudRelayUrl = "http://127.0.0.1:4881";

	const cloudEnv = {
		...process.env,
		ELECTRON_RUN_AS_NODE: "1",
		NODE_ENV: "production",
		DESKTOP_VITE_PORT: "3005",
		SUPERSET_WORKSPACE_NAME: "yanhuo-perf-bench-cloud-b",
		ORGANIZATION_ID: organizationId,
		HOST_CLIENT_ID: cloudMachineId,
		HOST_NAME: "Cloud Host B",
		HOST_SERVICE_SECRET: cloudHostSecret,
		HOST_SERVICE_PORT: String(CLOUD_HOST_PORT),
		HOST_MANIFEST_DIR: path.join(CLOUD_HOME, "manifest"),
		HOST_DB_PATH: path.join(CLOUD_HOME, "host.db"),
		HOST_MIGRATIONS_FOLDER: path.join(
			REPO_ROOT,
			"paradev-build",
			"packages",
			"host-service",
			"drizzle",
		),
		SUPERSET_CHAT_V3_MIGRATIONS: path.join(
			REPO_ROOT,
			"paradev-build",
			"packages",
			"host-service",
			"dist",
			"chat-migrations",
		),
		SUPERSET_HOME_DIR: path.join(CLOUD_HOME, "home"),
		PARADEV_HOME_DIR: path.join(CLOUD_HOME, "home"),
		AUTH_TOKEN: sessionToken,
		SUPERSET_API_URL: "http://127.0.0.1:4881",
		RELAY_URL: cloudRelayUrl,
		SUPERSET_HOST_AUTO_UPDATE: "false",
		SUPERSET_HOST_INSTALL_SOURCE: "desktop",
		HOME: CLOUD_HOME,
		USERPROFILE: CLOUD_HOME,
		YANHUO_DESKTOP_HOME: CLOUD_HOME,
	};
	startProcess("cloud-host-b", electronExe, [hostServiceBundle], {
		cwd: CLOUD_HOME,
		env: cloudEnv,
	});

	// Wait for Cloud Host B direct health AND relay health through controld!
	await waitForHostHealth(`http://127.0.0.1:${CLOUD_HOST_PORT}`, {
		Authorization: `Bearer ${cloudHostSecret}`,
		"x-superset-host-secret": cloudHostSecret,
	}, 30_000);

	// Mint a JWT for relay calls
	const jwtRes = await fetch("http://127.0.0.1:4881/api/auth/token", {
		headers: { Authorization: `Bearer ${sessionToken}` },
	});
	const jwtBody = await jwtRes.json().catch(() => ({}));
	const relayJwt = jwtBody.token || sessionToken;
	const relayHostBaseUrl = `http://127.0.0.1:4881/hosts/${organizationId}:${cloudMachineId}`;
	const relayHeaders = { Authorization: `Bearer ${relayJwt}` };
	await waitForHostHealth(relayHostBaseUrl, relayHeaders, 30_000);
	console.log(`[bench] Cloud Host B online via REAL controld relay: ${relayHostBaseUrl}`);

	// 7. Create Project A + Workspace A on Local Host A, and Project B + Workspace B on Cloud Host B
	const projectA = await trpcCall(
		localHostUrl,
		"project.create",
		{ name: "Project A Local", mode: { kind: "importLocal", repoPath: repoA } },
		localHeaders,
		true,
	);
	const wsARes = await trpcCall(
		localHostUrl,
		"workspaces.createLocal",
		{
			projectId: projectA.projectId ?? projectA.project?.id ?? projectA.id,
			name: "Workspace A Local",
		},
		localHeaders,
		true,
	);
	const wsAId = wsARes.workspace?.id ?? wsARes.workspaceId ?? wsARes.id;

	const projectB = await trpcCall(
		relayHostBaseUrl,
		"project.create",
		{ name: "Project B Cloud", mode: { kind: "importLocal", repoPath: repoB } },
		relayHeaders,
		true,
	);
	const wsBRes = await trpcCall(
		relayHostBaseUrl,
		"workspaces.createLocal",
		{
			projectId: projectB.projectId ?? projectB.project?.id ?? projectB.id,
			name: "Workspace B Cloud",
		},
		relayHeaders,
		true,
	);
	const wsBId = wsBRes.workspace?.id ?? wsBRes.workspaceId ?? wsBRes.id;
	console.log(`[bench] Created wsA=${wsAId} (local) and wsB=${wsBId} (cloud via relay)`);

	// Reload renderer once so cloudTrpc.host.roster immediately fetches BOTH Local Host A and Cloud Host B
	console.log("[bench] reloading renderer so host.roster picks up Cloud Host B...");
	await cdp.evaluate(`location.reload()`);
	await sleep(2_000);
	await cdp.waitFor(
		`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null && (document.body.innerText || '').includes('Workspace A Local')`,
		{ timeoutMs: 45_000, intervalMs: 300, label: "post-reload shell + Workspace A Local" },
	);

	async function ensureFilesVisible(expectedFile) {
		const checkExpr = `(() => {
			const paths = [...document.querySelectorAll('file-tree-container')]
				.flatMap((c) => c.shadowRoot ? [...c.shadowRoot.querySelectorAll('[data-item-path]')].map((el) => el.getAttribute('data-item-path') || '') : []);
			if (paths.some((p) => p.includes(${JSON.stringify(expectedFile)}))) return true;
			let combined = document.body.innerText || '';
			for (const el of document.querySelectorAll('*')) {
				if (el.shadowRoot) combined += ' ' + (el.shadowRoot.textContent || '');
			}
			return combined.includes(${JSON.stringify(expectedFile)});
		})()`;
		const hasFile = () => cdp.evaluate(checkExpr);
		if (await hasFile()) return;
		const clickFilesTab = () =>
			cdp.evaluate(`(() => {
				const els = [...document.querySelectorAll('[role="tab"], button')];
				const filesTab = els.find((el) => /^(Files|文件)$/.test((el.innerText || '').trim()));
				if (filesTab) { filesTab.click(); return true; }
				return false;
			})()`);
		if (!(await clickFilesTab())) {
			// Open right sidebar via button or Windows hotkey Ctrl+Shift+L
			const clickedToggle = await cdp.evaluate(`(() => {
				const btn = [...document.querySelectorAll('button')].find((b) =>
					/right sidebar|右侧栏|切换右侧|toggle sidebar/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')),
				);
				if (btn) { btn.click(); return true; }
				return false;
			})()`);
			if (!clickedToggle) {
				await cdp.send("Input.dispatchKeyEvent", {
					type: "rawKeyDown",
					modifiers: 2 | 8, // Ctrl + Shift
					key: "L",
					code: "KeyL",
					windowsVirtualKeyCode: 76,
				});
				await cdp.send("Input.dispatchKeyEvent", {
					type: "keyUp",
					modifiers: 2 | 8,
					key: "L",
					code: "KeyL",
					windowsVirtualKeyCode: 76,
				});
			}
			await sleep(800);
			await clickFilesTab();
		}
		try {
			await cdp.waitFor(checkExpr, {
				timeoutMs: 30_000,
				intervalMs: 250,
				label: `files visible (${expectedFile})`,
			});
		} catch (err) {
			const snap = await cdp.evaluate(`(() => {
				const paths = [...document.querySelectorAll('file-tree-container')]
					.flatMap((c) => c.shadowRoot ? [...c.shadowRoot.querySelectorAll('[data-item-path]')].map((el) => el.getAttribute('data-item-path') || '') : []);
				return {
					hash: location.hash,
					treeContainerCount: document.querySelectorAll('file-tree-container').length,
					treePaths: paths.slice(0, 30),
					text: (document.body?.innerText || '').slice(0, 1000),
				};
			})()`).catch(() => null);
			console.error(`[bench] ensureFilesVisible(${expectedFile}) snapshot:`, JSON.stringify(snap, null, 2));
			throw err;
		}
	}

	async function probeSurfacesOnce() {
		return cdp.evaluate(`(() => {
			const out = {
				t: performance.now(),
				editorUsable: false,
				terminalUsable: false,
				agentUsable: false,
				cmEditorCount: 0,
				cmVisibleEditableCount: 0,
				xtermTotalCount: 0,
				xtermParkedCount: 0,
				xtermInertCount: 0,
				xtermVisibleCount: 0,
				xtermWithRowsCount: 0,
				xtermWithCanvasCount: 0,
				chatInputTotalCount: 0,
				chatInputVisibleCount: 0,
				chatInputEnabledCount: 0,
				tabTitles: [],
			};
			for (const el of document.querySelectorAll('.cm-editor')) {
				out.cmEditorCount++;
				const r = el.getBoundingClientRect();
				if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
				const content = el.querySelector('.cm-content[contenteditable="true"], [contenteditable="true"]');
				if (content) out.cmVisibleEditableCount++;
			}
			out.editorUsable = out.cmVisibleEditableCount > 0;

			for (const el of document.querySelectorAll('.xterm')) {
				out.xtermTotalCount++;
				if (el.closest('#terminal-parking')) {
					out.xtermParkedCount++;
					continue;
				}
				if (el.closest('[inert]')) {
					out.xtermInertCount++;
					continue;
				}
				const r = el.getBoundingClientRect();
				if (r.width <= 0 || r.height <= 0) continue;
				out.xtermVisibleCount++;
				const hasHelper = Boolean(el.querySelector('.xterm-helper-textarea'));
				const hasRows = Boolean(el.querySelector('.xterm-rows'));
				const hasCanvas = [...el.querySelectorAll('canvas')].some((c) => {
					const cr = c.getBoundingClientRect();
					return cr.width > 0 && cr.height > 0;
				});
				if (hasRows) out.xtermWithRowsCount++;
				if (hasCanvas) out.xtermWithCanvasCount++;
				// @xterm/addon-webgl renders into a <canvas> without DOM .xterm-rows.
				if (hasHelper && (hasRows || hasCanvas)) {
					out.terminalUsable = true;
				}
			}

			for (const el of document.querySelectorAll('textarea, [contenteditable="true"]')) {
				if (el.closest('.cm-editor')) continue;
				if (el.classList.contains('xterm-helper-textarea')) continue;
				if (el.closest('#terminal-parking')) continue;
				out.chatInputTotalCount++;
				const r = el.getBoundingClientRect();
				if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
				out.chatInputVisibleCount++;
				if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
				out.chatInputEnabledCount++;
				out.agentUsable = true;
			}

			out.tabTitles = [...document.querySelectorAll('[role="tab"]')]
				.filter((el) => el.getBoundingClientRect().width > 0)
				.map((el) => (el.innerText || '').trim().replace(/\\s+/g, ' '))
				.filter(Boolean)
				.slice(0, 20);
			return out;
		})()`);
	}

	async function clickFileInTree(targetFile) {
		return cdp.evaluate(`(() => {
			for (const container of document.querySelectorAll('file-tree-container')) {
				const root = container.shadowRoot;
				if (!root) continue;
				const items = [...root.querySelectorAll('[data-item-path]')];
				const match = items.find((el) => (el.getAttribute('data-item-path') || '').endsWith(${JSON.stringify(targetFile)}));
				if (match) {
					match.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
					return match.getAttribute('data-item-path');
				}
			}
			return null;
		})()`);
	}

	async function sendHotkey({ key, code, vk, ctrl = false, shift = false, alt = false }) {
		const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0);
		await cdp.send("Input.dispatchKeyEvent", {
			type: "rawKeyDown",
			modifiers,
			key,
			code,
			windowsVirtualKeyCode: vk,
		});
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			modifiers,
			key,
			code,
			windowsVirtualKeyCode: vk,
		});
	}

	async function clickEmptyAction(regexSource) {
		return cdp.evaluate(`(() => {
			const re = new RegExp(${JSON.stringify(regexSource)}, 'i');
			const btns = [...document.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0);
			const target = btns.find((b) => re.test((b.innerText || '').trim()));
			if (target) { target.click(); return (target.innerText || '').trim().replace(/\\s+/g, ' '); }
			return null;
		})()`);
	}

	async function prepareWorkspaceSurfaces(label, expectedFile) {
		console.log(`[bench] preparing Editor + Terminal + Agent surfaces in ${label}...`);
		// Wait briefly for the workspace route to finish mounting its empty state / tabs.
		await sleep(500);
		// Focus main workspace area (never inside an input) so global hotkeys reach useHotkey.
		await cdp.evaluate(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); document.body.focus(); })()`);

		// 1. Open Chat pane FIRST (Ctrl+Shift+Alt+J) so SPLIT_RIGHT adds Terminal beside it in the same tab.
		let snap = await probeSurfacesOnce();
		if (!snap.agentUsable) {
			const clicked = await clickEmptyAction("Open Chat|打开聊天|打开对话");
			if (!clicked) {
				await sendHotkey({ key: "J", code: "KeyJ", vk: 74, ctrl: true, shift: true, alt: true });
			}
			const chatDeadline = Date.now() + 12_000;
			while (Date.now() < chatDeadline) {
				snap = await probeSurfacesOnce();
				if (snap.agentUsable) break;
				await sleep(200);
			}
		}

		// 2. Split the active Chat tab right (Ctrl+Shift+D) to mount a Terminal pane side-by-side.
		if (!snap.terminalUsable) {
			await sendHotkey({ key: "D", code: "KeyD", vk: 68, ctrl: true, shift: true });
			const termDeadline = Date.now() + 15_000;
			while (Date.now() < termDeadline) {
				snap = await probeSurfacesOnce();
				if (snap.terminalUsable) break;
				await sleep(200);
			}
		}

		// 3. Open expected file in Editor via file tree
		await ensureFilesVisible(expectedFile);
		const clickedPath = await clickFileInTree(expectedFile);
		if (clickedPath) {
			const editorDeadline = Date.now() + 8_000;
			while (Date.now() < editorDeadline) {
				snap = await probeSurfacesOnce();
				if (snap.editorUsable) break;
				await sleep(200);
			}
		}
		snap = await probeSurfacesOnce();
		console.log(`[bench] ${label} surfaces ready: editor=${snap.editorUsable} (cm=${snap.cmVisibleEditableCount}/${snap.cmEditorCount}) terminal=${snap.terminalUsable} (xterm vis=${snap.xtermVisibleCount} canvas=${snap.xtermWithCanvasCount} rows=${snap.xtermWithRowsCount} parked=${snap.xtermParkedCount} inert=${snap.xtermInertCount} tot=${snap.xtermTotalCount}) agent=${snap.agentUsable} (chat en=${snap.chatInputEnabledCount}/vis=${snap.chatInputVisibleCount}/tot=${snap.chatInputTotalCount}) tabs=${JSON.stringify(snap.tabTitles)}`);
		return snap;
	}

	// 8. Warm BOTH workspaces via real UI clicks so environmentWorkspaceStore remembers both!
	// Note: first visit to /workspace/$workspaceId in Vite dev compiles the lazy route chunk (~15-25s once).
	await cdp.clickText("Workspace A Local");
	const warmADeadline = Date.now() + 150_000;
	let warmALastLog = 0;
	let warmAReady = false;
	while (Date.now() < warmADeadline) {
		const wsState = await cdp.evaluate(`({
			hash: location.hash,
			text: (document.body?.innerText || '').slice(0, 600),
			hasNewWsPrompt: (document.body?.innerText || '').includes('接下来做点什么') || (document.body?.innerText || '').includes('What to work on'),
			hasWhatShould: (document.body?.innerText || '').includes('What should we build next'),
			hasTabList: document.querySelectorAll('[role="tab"]').length,
			buttons: [...document.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0).length,
		})`);
		if (
			wsState.hash.includes(wsAId) &&
			wsState.buttons > 5 &&
			!wsState.hasNewWsPrompt &&
			!wsState.hasWhatShould
		) {
			warmAReady = true;
			break;
		}
		if (Date.now() - warmALastLog >= 10_000) {
			warmALastLog = Date.now();
			console.log(`[bench] waiting warm workspace A: hash=${wsState.hash} hasNewWs=${wsState.hasNewWsPrompt} tabs=${wsState.hasTabList} btns=${wsState.buttons} snippet=${JSON.stringify(wsState.text.replace(/\s+/g, " ").slice(0, 140))}`);
		}
		await sleep(300);
	}
	if (!warmAReady) {
		const snap = await cdp.evaluate(`({ hash: location.hash, text: (document.body?.innerText || '').slice(0, 1200) })`).catch(() => null);
		const consoleLines = await cdp.flushConsole().catch(() => []);
		console.error("[bench] warm workspace A render snapshot:", JSON.stringify(snap, null, 2));
		console.error("[bench] console errors:", JSON.stringify(consoleLines.slice(-20), null, 2));
		throw new Error("waitFor timed out: warm workspace A rendered");
	}
	await ensureFilesVisible("a-only.txt");
	console.log("[bench] Workspace A Local warmed and Files tab visible");
	const initialSurfacesA = PREPARE_SURFACES
		? await prepareWorkspaceSurfaces("Workspace A Local", "a-only.txt")
		: null;

	// Verify EnvironmentSwitcher button position
	const envBtnRect = await cdp.evaluate(`(() => {
		const b = document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]');
		if (!b) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (!envBtnRect) throw new Error("Environment switcher button not found");

	// Switch to Cloud Host B via EnvironmentSwitcher to warm & remember Workspace B Cloud
	// Also record the cold first-visit Local -> Cloud latency!
	await clickAt(cdp, envBtnRect.x, envBtnRect.y);
	await sleep(300);
	const cloudWarmItem = await cdp.evaluate(`(() => {
		const items = [...document.querySelectorAll('[role="menuitem"]')].filter((x) => x.getBoundingClientRect().width > 0);
		const el = items.find((x) => /Cloud Host B|perf-cloud-host-b/i.test(x.innerText || ''))
			|| items.find((x) => !/(Local Machine|本机环境|SSH|Manage|管理)/i.test(x.innerText || '') && /(Online|在线)/i.test(x.innerText || ''));
		if (!el) return { items: items.map((x) => x.innerText) };
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: el.innerText };
	})()`);
	if (!cloudWarmItem?.x) {
		throw new Error(`Cloud Host B missing from EnvironmentSwitcher: ${JSON.stringify(cloudWarmItem)}`);
	}
	console.log(`[bench] Found Cloud Host B in EnvironmentSwitcher: ${cloudWarmItem.text.replace(/\n/g, " | ")}`);
	await cdp.evaluate(`window.__yanhuoWorkspaceSwitchPerf?.clearTraces()`);
	const tColdCloudClick = performance.now();
	await clickAt(cdp, cloudWarmItem.x, cloudWarmItem.y);
	await cdp.waitFor(
		`location.hash.includes('${wsBId}') || (document.body.innerText || '').includes('Workspace B Cloud')`,
		{ timeoutMs: 25_000, intervalMs: 100, label: "warm workspace B available" },
	);
	const hashAfterCloud = await cdp.evaluate("location.hash");
	if (!hashAfterCloud.includes(wsBId)) {
		await cdp.clickText("Workspace B Cloud");
		await cdp.waitFor(
			`location.hash.includes('${wsBId}')`,
			{ timeoutMs: 20_000, intervalMs: 100, label: "warm workspace B route" },
		);
	}
	await ensureFilesVisible("b-only.txt");
	const coldCloudActionableMs =
		Math.round((performance.now() - tColdCloudClick) * 100) / 100;
	const coldCloudTrace = await cdp.evaluate(
		`window.__yanhuoWorkspaceSwitchPerf?.getActiveTrace() ?? null`,
	);
	console.log(
		`[bench] Workspace B Cloud COLD first-visit actionable=${coldCloudActionableMs}ms (route=${coldCloudTrace?.deltasMs?.routeCommit ?? "n/a"}ms files=${coldCloudTrace?.deltasMs?.fileTreeReady ?? "n/a"}ms git=${coldCloudTrace?.deltasMs?.gitReady ?? "n/a"}ms)`,
	);
	const initialSurfacesB = PREPARE_SURFACES
		? await prepareWorkspaceSurfaces("Workspace B Cloud", "b-only.txt")
		: null;
	await sleep(800);

	// Attach CDP network capture for exact per-switch HTTP & WS waterfall!
	let activeNetCapture = null;
	cdp.onEvent((msg) => {
		if (!activeNetCapture) return;
		const now = performance.now();
		if (msg.method === "Network.requestWillBeSent") {
			const { requestId, request } = msg.params;
			if (!request.url.startsWith("http://127.0.0.1:")) return;
			activeNetCapture.requests.set(requestId, {
				url: request.url,
				path: parseTrpcPath(request.url),
				method: request.method,
				startOffsetMs: Math.round((now - activeNetCapture.t0) * 100) / 100,
				durationMs: null,
				status: null,
			});
		} else if (msg.method === "Network.responseReceived") {
			const entry = activeNetCapture.requests.get(msg.params.requestId);
			if (entry) entry.status = msg.params.response.status;
		} else if (msg.method === "Network.loadingFinished") {
			const entry = activeNetCapture.requests.get(msg.params.requestId);
			if (entry) {
				entry.durationMs =
					Math.round((now - activeNetCapture.t0 - entry.startOffsetMs) * 100) / 100;
			}
		} else if (msg.method === "Network.webSocketCreated") {
			activeNetCapture.websockets.push({
				url: msg.params.url.replace(/token=[^&]+/g, "token=<redacted>"),
				offsetMs: Math.round((now - activeNetCapture.t0) * 100) / 100,
			});
		}
	});

	async function measureOneSwitch(direction) {
		const targetIsLocal = direction === "cloudToLocal";
		const targetWsId = targetIsLocal ? wsAId : wsBId;
		const expectedBranch = targetIsLocal ? "local-a" : "cloud-b";
		const expectedWsName = targetIsLocal ? "Workspace A Local" : "Workspace B Cloud";
		const expectedFile = targetIsLocal ? "a-only.txt" : "b-only.txt";
		const forbiddenFile = targetIsLocal ? "b-only.txt" : "a-only.txt";
		const needles = targetIsLocal
			? ["Local Machine", "本机环境"]
			: ["Cloud Host B", "perf-cloud-host-b", "Online", "在线"];

		// Open environment menu and time menu open too
		const tMenuClick = performance.now();
		await clickAt(cdp, envBtnRect.x, envBtnRect.y);
		let menuItem = null;
		const menuDeadline = Date.now() + 5_000;
		while (Date.now() < menuDeadline) {
			menuItem = await cdp.evaluate(`(() => {
				const targetIsLocal = ${JSON.stringify(targetIsLocal)};
				const needles = ${JSON.stringify(needles)};
				const items = [...document.querySelectorAll('[role="menuitem"]')].filter((x) => x.getBoundingClientRect().width > 0);
				const el = targetIsLocal
					? items.find((x) => needles.some((n) => (x.innerText || '').includes(n)))
					: (items.find((x) => /Cloud Host B|perf-cloud-host-b/i.test(x.innerText || ''))
						|| items.find((x) => !/(Local Machine|本机环境|SSH|Manage|管理)/i.test(x.innerText || '') && /(Online|在线)/i.test(x.innerText || '')));
				if (!el) return null;
				const r = el.getBoundingClientRect();
				return {
					x: Math.round(r.x + r.width / 2),
					y: Math.round(r.y + r.height / 2),
					text: el.innerText.replace(/\\n/g, ' | '),
				};
			})()`);
			if (menuItem) break;
			await sleep(20);
		}
		if (!menuItem) {
			const menuDump = await cdp.evaluate(
				`[...document.querySelectorAll('[role="menuitem"]')].map(x => x.innerText).join(' || ')`,
			);
			throw new Error(`Menu item not found for ${direction}. Visible items: ${menuDump}`);
		}
		const menuOpenMs = Math.round((performance.now() - tMenuClick) * 100) / 100;

		await cdp.evaluate(`window.__yanhuoWorkspaceSwitchPerf?.clearTraces()`);
		activeNetCapture = {
			t0: performance.now(),
			requests: new Map(),
			websockets: [],
		};
		const tClickWall = performance.now();
		await clickAt(cdp, menuItem.x, menuItem.y);
		const clickDispatchMs = Math.round((performance.now() - tClickWall) * 100) / 100;

		// Wait for full target workspace readiness (route + git + file tree + no cross-machine leak)
		let trace = null;
		let domSnap = null;
		let externalActionableMs = -1;
		let editorUsableSinceClickMs = null;
		let terminalUsableSinceClickMs = null;
		let agentUsableSinceClickMs = null;
		let lastSurfaceSnap = null;
		const switchDeadline = Date.now() + 20_000;
		while (Date.now() < switchDeadline) {
			const state = await cdp.evaluate(`(() => {
				const t = performance.now();
				const active = window.__yanhuoWorkspaceSwitchPerf?.getActiveTrace() ?? null;
				const bodyText = document.body.innerText || '';
				const treeContainers = [...document.querySelectorAll('file-tree-container')];
				const treePaths = treeContainers
					.flatMap((c) => c.shadowRoot ? [...c.shadowRoot.querySelectorAll('[data-item-path]')].map((el) => el.getAttribute('data-item-path') || '') : []);
				let shadowText = '';
				for (const c of treeContainers) {
					if (c.shadowRoot) shadowText += ' ' + (c.shadowRoot.textContent || '');
				}
				const combined = bodyText + ' ' + shadowText + ' ' + treePaths.join(' ');
				const surfaces = {
					editorUsable: false,
					terminalUsable: false,
					agentUsable: false,
					cmEditorCount: 0,
					cmVisibleEditableCount: 0,
					xtermTotalCount: 0,
					xtermParkedCount: 0,
					xtermInertCount: 0,
					xtermVisibleCount: 0,
					xtermWithRowsCount: 0,
					xtermWithCanvasCount: 0,
					chatInputTotalCount: 0,
					chatInputVisibleCount: 0,
					chatInputEnabledCount: 0,
				};
				for (const el of document.querySelectorAll('.cm-editor')) {
					surfaces.cmEditorCount++;
					const r = el.getBoundingClientRect();
					if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
					if (el.querySelector('.cm-content[contenteditable="true"], [contenteditable="true"]')) {
						surfaces.cmVisibleEditableCount++;
					}
				}
				surfaces.editorUsable = surfaces.cmVisibleEditableCount > 0;
				for (const el of document.querySelectorAll('.xterm')) {
					surfaces.xtermTotalCount++;
					if (el.closest('#terminal-parking')) { surfaces.xtermParkedCount++; continue; }
					if (el.closest('[inert]')) { surfaces.xtermInertCount++; continue; }
					const r = el.getBoundingClientRect();
					if (r.width <= 0 || r.height <= 0) continue;
					surfaces.xtermVisibleCount++;
					const hasHelper = Boolean(el.querySelector('.xterm-helper-textarea'));
					const hasRows = Boolean(el.querySelector('.xterm-rows'));
					const hasCanvas = [...el.querySelectorAll('canvas')].some((c) => {
						const cr = c.getBoundingClientRect();
						return cr.width > 0 && cr.height > 0;
					});
					if (hasRows) surfaces.xtermWithRowsCount++;
					if (hasCanvas) surfaces.xtermWithCanvasCount++;
					if (hasHelper && (hasRows || hasCanvas)) {
						surfaces.terminalUsable = true;
					}
				}
				for (const el of document.querySelectorAll('textarea, [contenteditable="true"]')) {
					if (el.closest('.cm-editor')) continue;
					if (el.classList.contains('xterm-helper-textarea')) continue;
					if (el.closest('#terminal-parking')) continue;
					surfaces.chatInputTotalCount++;
					const r = el.getBoundingClientRect();
					if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
					surfaces.chatInputVisibleCount++;
					if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
					surfaces.chatInputEnabledCount++;
					surfaces.agentUsable = true;
				}
				return {
					t,
					hash: location.hash,
					trace: active,
					hasBranch: bodyText.includes(${JSON.stringify(expectedBranch)}) || bodyText.includes(${JSON.stringify(expectedWsName)}),
					hasExpectedFile: treePaths.some((p) => p.includes(${JSON.stringify(expectedFile)})) || combined.includes(${JSON.stringify(expectedFile)}),
					hasForbiddenFile: treePaths.some((p) => p.includes(${JSON.stringify(forbiddenFile)})) || combined.includes(${JSON.stringify(forbiddenFile)}),
					surfaces,
				};
			})()`);
			trace = state.trace;
			domSnap = state;
			lastSurfaceSnap = state.surfaces;
			const elapsed = Math.round((performance.now() - tClickWall) * 100) / 100;
			if (state.hash.includes(targetWsId)) {
				if (state.surfaces.editorUsable && editorUsableSinceClickMs === null) editorUsableSinceClickMs = elapsed;
				if (state.surfaces.terminalUsable && terminalUsableSinceClickMs === null) terminalUsableSinceClickMs = elapsed;
				if (state.surfaces.agentUsable && agentUsableSinceClickMs === null) agentUsableSinceClickMs = elapsed;
			}
			const traceComplete =
				trace &&
				trace.toWorkspaceId === targetWsId &&
				trace.deltasMs.routeCommit !== undefined &&
				trace.deltasMs.workspaceRowReady !== undefined &&
				trace.deltasMs.liveHostConfirmed !== undefined &&
				trace.deltasMs.hostServiceQueryReady !== undefined &&
				trace.deltasMs.fileTreeReady !== undefined &&
				trace.deltasMs.gitReady !== undefined;
			const baseReady =
				state.hash.includes(targetWsId) &&
				traceComplete &&
				state.hasBranch &&
				state.hasExpectedFile &&
				!state.hasForbiddenFile;
			if (baseReady) {
				if (externalActionableMs < 0) externalActionableMs = elapsed;
				const allPreparedSurfacesReady =
					!PREPARE_SURFACES ||
					(editorUsableSinceClickMs !== null &&
						terminalUsableSinceClickMs !== null &&
						agentUsableSinceClickMs !== null);
				if (allPreparedSurfacesReady || elapsed >= externalActionableMs + 2500) {
					break;
				}
			}
			await sleep(25);
		}

		// Brief settle to catch any trailing redundant requests fired right after switch
		await sleep(400);
		const capturedRequests = [...activeNetCapture.requests.values()];
		const capturedWebSockets = [...activeNetCapture.websockets];
		activeNetCapture = null;

		return {
			direction,
			targetWsId,
			menuOpenMs,
			clickDispatchMs,
			externalActionableMs,
			editorUsableSinceClickMs,
			terminalUsableSinceClickMs,
			agentUsableSinceClickMs,
			surfaceDiagnostics: lastSurfaceSnap,
			hasExpectedFile: domSnap?.hasExpectedFile ?? false,
			hasForbiddenFile: domSnap?.hasForbiddenFile ?? false,
			hasBranch: domSnap?.hasBranch ?? false,
			deltasMs: trace?.deltasMs ?? {},
			meta: trace?.meta ?? {},
			httpRequestCount: capturedRequests.length,
			wsOpenedCount: capturedWebSockets.length,
			requests: capturedRequests,
			websockets: capturedWebSockets,
		};
	}

	// Start from Cloud B -> switch Cloud->Local, then Local->Cloud for CYCLES rounds!
	const runs = [];
	for (let cycle = 1; cycle <= CYCLES; cycle++) {
		const c2l = await measureOneSwitch("cloudToLocal");
		runs.push({ cycle, ...c2l });
		console.log(
			`[bench] cycle ${cycle}/${CYCLES} cloud->local: click=${c2l.clickDispatchMs}ms route=${c2l.deltasMs.routeCommit}ms query=${c2l.deltasMs.hostServiceQueryReady}ms files=${c2l.deltasMs.fileTreeReady}ms git=${c2l.deltasMs.gitReady}ms ext=${c2l.externalActionableMs}ms ed=${c2l.editorUsableSinceClickMs}ms term=${c2l.terminalUsableSinceClickMs}ms agent=${c2l.agentUsableSinceClickMs}ms http=${c2l.httpRequestCount} ws=${c2l.wsOpenedCount} leak=${c2l.hasForbiddenFile}`,
		);
		await sleep(DWELL_MS);

		const l2c = await measureOneSwitch("localToCloud");
		runs.push({ cycle, ...l2c });
		console.log(
			`[bench] cycle ${cycle}/${CYCLES} local->cloud: click=${l2c.clickDispatchMs}ms route=${l2c.deltasMs.routeCommit}ms query=${l2c.deltasMs.hostServiceQueryReady}ms files=${l2c.deltasMs.fileTreeReady}ms git=${l2c.deltasMs.gitReady}ms ext=${l2c.externalActionableMs}ms ed=${l2c.editorUsableSinceClickMs}ms term=${l2c.terminalUsableSinceClickMs}ms agent=${l2c.agentUsableSinceClickMs}ms http=${l2c.httpRequestCount} ws=${l2c.wsOpenedCount} leak=${l2c.hasForbiddenFile}`,
		);
		await sleep(DWELL_MS);
	}

	const summarizeDirection = (dir) => {
		const dirRuns = runs.filter((r) => r.direction === dir);
		const milestones = [
			"menuSelect",
			"routeNavStart",
			"routeCommit",
			"workspaceRowReady",
			"hostTargetReady",
			"liveHostConfirmed",
			"hostServiceQueryReady",
			"fileTreeReady",
			"chatReady",
			"gitReady",
			"firstActionable",
		];
		const milestoneStats = {};
		for (const m of milestones) {
			milestoneStats[m] = summarizeNumbers(dirRuns.map((r) => r.deltasMs[m]));
		}
		return {
			count: dirRuns.length,
			menuOpenMs: summarizeNumbers(dirRuns.map((r) => r.menuOpenMs)),
			externalActionableMs: summarizeNumbers(
				dirRuns.map((r) => r.externalActionableMs),
			),
			surfaces: {
				editorUsableSinceClickMs: summarizeNumbers(dirRuns.map((r) => r.editorUsableSinceClickMs)),
				terminalUsableSinceClickMs: summarizeNumbers(dirRuns.map((r) => r.terminalUsableSinceClickMs)),
				agentUsableSinceClickMs: summarizeNumbers(dirRuns.map((r) => r.agentUsableSinceClickMs)),
				editorNullCount: dirRuns.filter((r) => r.editorUsableSinceClickMs === null).length,
				terminalNullCount: dirRuns.filter((r) => r.terminalUsableSinceClickMs === null).length,
				agentNullCount: dirRuns.filter((r) => r.agentUsableSinceClickMs === null).length,
			},
			httpRequestCount: summarizeNumbers(dirRuns.map((r) => r.httpRequestCount)),
			wsOpenedCount: summarizeNumbers(dirRuns.map((r) => r.wsOpenedCount)),
			crossMachineLeaks: dirRuns.filter((r) => r.hasForbiddenFile).length,
			milestones: milestoneStats,
		};
	};

	let offlineProbe = null;
	if (PROBE_OFFLINE) {
		console.log("[bench] running offline Cloud Host B probe...");
		// Switch to Local A first so we test Local -> Offline Cloud transition.
		await measureOneSwitch("cloudToLocal");
		await sleep(400);
		const cloudEntry = children.find((c) => c.name === "cloud-host-b");
		if (cloudEntry?.child?.pid) {
			try {
				if (process.platform === "win32") {
					execFileSync("taskkill", ["/PID", String(cloudEntry.child.pid), "/T", "/F"], {
						stdio: "ignore",
					});
				} else {
					cloudEntry.child.kill("SIGKILL");
				}
			} catch {}
		}
		// Wait for controld presence + renderer host roster to observe Cloud Host B offline.
		const offlineDetectStart = performance.now();
		let sawOfflineInMenu = false;
		const detectDeadline = Date.now() + 25_000;
		while (Date.now() < detectDeadline) {
			await clickAt(cdp, envBtnRect.x, envBtnRect.y);
			await sleep(200);
			const menuState = await cdp.evaluate(`(() => {
				const items = [...document.querySelectorAll('[role="menuitem"]')].filter((x) => x.getBoundingClientRect().width > 0);
				const cloud = items.find((x) => /Cloud Host B|perf-cloud-host-b/i.test(x.innerText || ''))
					|| items.find((x) => !/(Local Machine|本机环境|SSH|Manage|管理)/i.test(x.innerText || ''));
				if (!cloud) return null;
				const r = cloud.getBoundingClientRect();
				return {
					text: cloud.innerText,
					isOffline: /(Offline|离线)/i.test(cloud.innerText || ''),
					x: Math.round(r.x + r.width / 2),
					y: Math.round(r.y + r.height / 2),
				};
			})()`);
			if (menuState?.isOffline) {
				sawOfflineInMenu = true;
				const tOfflineClick = performance.now();
				await clickAt(cdp, menuState.x, menuState.y);
				await sleep(1_200);
				const offlineSnap = await cdp.evaluate(`(() => {
					const bodyText = document.body.innerText || '';
					const treePaths = [...document.querySelectorAll('file-tree-container')]
						.flatMap((c) => c.shadowRoot ? [...c.shadowRoot.querySelectorAll('[data-item-path]')].map((el) => el.getAttribute('data-item-path') || '') : []);
					return {
						hash: location.hash,
						leakedLocalFile: treePaths.some((p) => p.includes('a-only.txt')) || bodyText.includes('a-only.txt'),
						showsOfflineState: /(offline|unreachable|disconnected|离线|无法连接|未连接|Reconnect|重新连接)/i.test(bodyText) || location.hash.includes('new-workspace'),
						bodySnippet: bodyText.slice(0, 400),
					};
				})()`);
				offlineProbe = {
					sawOfflineInMenu,
					offlineDetectMs: Math.round((performance.now() - offlineDetectStart) * 100) / 100,
					switchResponseMs: Math.round((performance.now() - tOfflineClick) * 100) / 100,
					...offlineSnap,
				};
				break;
			}
			// Dismiss menu before next poll
			await cdp.send("Input.dispatchKeyEvent", {
				type: "rawKeyDown",
				key: "Escape",
				code: "Escape",
				windowsVirtualKeyCode: 27,
			});
			await sleep(1_500);
		}
		if (!offlineProbe) {
			offlineProbe = {
				sawOfflineInMenu: false,
				note: "Cloud Host B did not transition to Offline within 25s presence TTL",
			};
		}
		console.log("[bench] offlineProbe:", JSON.stringify(offlineProbe));
	}

	const report = {
		recordedAt: new Date().toISOString(),
		mode: MODE,
		wanRttMs: WAN_RTT_MS,
		dwellMs: DWELL_MS,
		cycles: CYCLES,
		totalSwitches: runs.length,
		organizationId,
		workspaces: { localA: wsAId, cloudB: wsBId },
		coldLocalToCloud: {
			externalActionableMs: coldCloudActionableMs,
			deltasMs: coldCloudTrace?.deltasMs ?? {},
			meta: coldCloudTrace?.meta ?? {},
		},
		initialSurfaces: PREPARE_SURFACES
			? { localA: initialSurfacesA, cloudB: initialSurfacesB }
			: null,
		offlineProbe,
		summary: {
			cloudToLocal: summarizeDirection("cloudToLocal"),
			localToCloud: summarizeDirection("localToCloud"),
		},
		sampleRequests: {
			cloudToLocal: runs.find((r) => r.direction === "cloudToLocal")?.requests ?? [],
			localToCloud: runs.find((r) => r.direction === "localToCloud")?.requests ?? [],
		},
		runs: runs.map(({ requests: _r, ...rest }) => rest),
	};

	mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
	writeFileSync(OUTPUT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
	console.log(`[bench] wrote report to ${OUTPUT_PATH}`);
	cdp.close();
}

process.on("SIGINT", async () => {
	await cleanup();
	process.exit(130);
});

try {
	await main();
} catch (error) {
	console.error("[bench] ERROR:", error);
	for (const logName of ["electron-vite.out.log", "electron-vite.err.log", "cloud-host-b.out.log", "cloud-host-b.err.log"]) {
		const p = path.join(LOGS, logName);
		if (existsSync(p)) {
			const content = readFileSync(p, "utf8").trim();
			if (content) {
				console.error(`--- ${logName} (tail) ---\n${content.slice(-2000)}`);
			}
		}
	}
	process.exitCode = 1;
} finally {
	await cleanup();
}
