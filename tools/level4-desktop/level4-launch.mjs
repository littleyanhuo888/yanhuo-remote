import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const ROOT = path.resolve(
	argOf("--root", process.env.LEVEL4_ROOT ?? path.join(os.tmpdir(), "yanhuo-level4-isolated")),
);
const PACKAGED_EXE = argOf("--packaged", process.env.LEVEL4_PACKAGED_EXE ?? "");
const DESKTOP_DIR = argOf("--desktop", process.env.LEVEL4_DESKTOP_DIR ?? "");
const CDP_PORT = Number(argOf("--cdp", process.env.LEVEL4_CDP_PORT ?? "9229"));
const MOCK_PORT = Number(argOf("--mock-port", process.env.LEVEL4_MOCK_PORT ?? "47891"));
const SSH_HOST = argOf("--ssh-host", process.env.LEVEL4_SSH_HOST ?? "");
const SSH_PORT = Number(argOf("--ssh-port", process.env.LEVEL4_SSH_PORT ?? "22"));
const SSH_USER = argOf("--ssh-user", process.env.LEVEL4_SSH_USER ?? "");
const SSH_KEY = argOf("--ssh-key", process.env.LEVEL4_SSH_KEY ?? "");
const SSH_LABEL = argOf("--ssh-label", process.env.LEVEL4_SSH_LABEL ?? "Linux Cloud Test");
const REMOTE_WORKDIR = argOf("--remote-workdir", process.env.LEVEL4_REMOTE_WORKDIR ?? "/tmp");
const FORWARD_PORT = Number(argOf("--forward-port", process.env.LEVEL4_FORWARD_PORT ?? "0"));
const GATEWAY_ALIAS = argOf("--gateway-alias", process.env.LEVEL4_GATEWAY_ALIAS ?? "");
const ADMIN_PASSWORD = process.env.YH_CONTROLD_ADMIN_PASSWORD ?? "supersetdev";

if (!PACKAGED_EXE && !DESKTOP_DIR) {
	console.error("usage: node level4-launch.mjs --packaged <YanhuoRemote.exe> | --desktop <apps/desktop> [--root <dir>] [--cdp 9229] [--mock-port 47891]");
	process.exit(2);
}

const HOME = path.join(ROOT, "home");
const LOGS = path.join(ROOT, "logs");
const EVIDENCE = path.join(ROOT, "evidence");
for (const dir of [
	HOME,
	path.join(HOME, "AppData", "Roaming"),
	path.join(HOME, "AppData", "Local"),
	path.join(HOME, ".yanhuo"),
	LOGS,
	EVIDENCE,
]) {
	mkdirSync(dir, { recursive: true });
}

function writeJson(file, value) {
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

writeJson(path.join(HOME, ".yanhuo", "providers.json"), {
	version: 3,
	active: {
		providerId: "l4-loopback-mock",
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
			id: "l4-loopback-mock",
			name: "Loopback Mock Provider",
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

if (SSH_HOST && SSH_USER) {
	const targetHost = FORWARD_PORT > 0 ? "127.0.0.1" : SSH_HOST;
	const targetPort = FORWARD_PORT > 0 ? FORWARD_PORT : SSH_PORT;
	writeJson(path.join(HOME, ".yanhuo", "ssh-hosts.json"), {
		activeSshHostId: "l4-linux",
		hosts: [
			{
				id: "l4-linux",
				label: SSH_LABEL,
				host: targetHost,
				port: targetPort,
				username: SSH_USER,
				authType: "key",
				privateKeyPath: SSH_KEY,
				passphrase: "",
				password: "",
				remoteWorkdir: REMOTE_WORKDIR,
				proxyJump: "",
				keepaliveInterval: 30,
				connectTimeoutSeconds: 20,
				allowInsecureHostKey: true,
				localForwards: [],
				cloudBotPort: 4980,
				botSecret: "",
				source: "manual",
			},
		],
	});
	if (!existsSync(path.join(HOME, ".yanhuo", "remote-ide-connectors.json"))) {
		writeJson(path.join(HOME, ".yanhuo", "remote-ide-connectors.json"), {
			version: 1,
			hosts: { "l4-linux": { enabled: true } },
		});
	}
}

function portOpen(port) {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
		socket.setTimeout(400, () => {
			socket.destroy();
			resolve(false);
		});
	});
}

async function waitFor(port, label, timeoutMs, intervalMs = 500) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await portOpen(port)) return true;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(`${label} did not listen on 127.0.0.1:${port} within ${timeoutMs}ms`);
}

function logFile(name) {
	return openSync(path.join(LOGS, name), "a");
}

const children = [];
function start(name, command, commandArgs, options = {}) {
	const out = logFile(`${name}.out.log`);
	const err = logFile(`${name}.err.log`);
	const child = spawn(command, commandArgs, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		stdio: ["ignore", out, err],
		windowsHide: true,
		...options.spawn,
	});
	child.on("exit", (code, signal) => {
		console.log(`[launch] ${name} exited code=${code} signal=${signal}`);
	});
	children.push({ name, child });
	console.log(`[launch] ${name} pid=${child.pid}`);
	return child;
}

function shutdown(reason) {
	console.log(`[launch] shutting down (${reason})`);
	for (const { child } of children) {
		if (child.pid && child.exitCode === null) {
			try {
				child.kill();
			} catch {}
		}
	}
	try {
		writeFileSync(path.join(ROOT, "launch-state.json"), JSON.stringify({ stoppedAt: new Date().toISOString(), reason }, null, 2));
	} catch {}
	setTimeout(() => process.exit(0), 1500);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => shutdown(signal));
}

async function main() {
	if (await portOpen(4881)) {
		throw new Error("127.0.0.1:4881 is already in use - refusing to collide with another control plane");
	}
	if (await portOpen(CDP_PORT)) {
		throw new Error(`127.0.0.1:${CDP_PORT} is already in use`);
	}
	if (FORWARD_PORT > 0 && GATEWAY_ALIAS) {
		if (await portOpen(FORWARD_PORT)) {
			console.log("[launch] hop-1 forward already listening; reusing");
		} else {
			start("ssh-hop1", "ssh.exe", [
				"-o", "BatchMode=yes",
				"-o", "ExitOnForwardFailure=yes",
				"-o", "ServerAliveInterval=15",
				"-o", "ServerAliveCountMax=12",
				"-N",
				"-L", `127.0.0.1:${FORWARD_PORT}:127.0.0.1:22`,
				GATEWAY_ALIAS,
			]);
			await waitFor(FORWARD_PORT, "ssh hop-1 forward", 30_000);
		}
	}
	if (await portOpen(MOCK_PORT)) {
		console.log("[launch] mock model already listening; reusing");
	} else {
		start("mock-model", process.execPath, [
			path.join(import.meta.dirname, "mock-model-server.mjs"),
			"--port", String(MOCK_PORT),
			"--log", path.join(EVIDENCE, "mock-model-requests.jsonl"),
		]);
		await waitFor(MOCK_PORT, "mock model", 15_000);
	}

	const env = { ...process.env };
	for (const name of Object.keys(env)) {
		if (
			/(_API_KEY|_API_TOKEN|SECRET|PASSWORD)$/i.test(name) &&
			/^(OPENAI|ANTHROPIC|YANHUO|DEEPSEEK|MOONSHOT|ZHIPU|GEMINI|GOOGLE|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)/i.test(name)
		) {
			delete env[name];
		}
	}
	delete env.ELECTRON_RUN_AS_NODE;
	env.HOME = HOME;
	env.USERPROFILE = HOME;
	env.YANHUO_DESKTOP_HOME = HOME;
	env.YH_CONTROLD_ADMIN_PASSWORD = ADMIN_PASSWORD;
	env.APPDATA = path.join(HOME, "AppData", "Roaming");
	env.LOCALAPPDATA = path.join(HOME, "AppData", "Local");
	env.SUPERSET_WORKSPACE_NAME = "yanhuo-level4-test";
	const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
	env[pathKey] = `C:\\Windows\\System32\\OpenSSH;${env[pathKey] ?? ""}`;

	if (PACKAGED_EXE) {
		if (!existsSync(PACKAGED_EXE)) throw new Error(`packaged executable missing: ${PACKAGED_EXE}`);
		env.YANHUO_ISOLATED_TEST_MODE = "1";
		env.YANHUO_ISOLATED_TEST_CDP_PORT = String(CDP_PORT);
		start("packaged-desktop", PACKAGED_EXE, [], { cwd: path.dirname(PACKAGED_EXE), env });
	} else {
		env.RENDERER_REMOTE_DEBUG_PORT = String(CDP_PORT);
		env.NODE_ENV = "development";
		env.NODE_OPTIONS = "--max-old-space-size=8192";
		const electronVite = path.join(DESKTOP_DIR, "node_modules", "electron-vite", "bin", "electron-vite.js");
		if (!existsSync(electronVite)) throw new Error(`electron-vite entry missing: ${electronVite}`);
		start("electron-vite", process.execPath, [electronVite, "dev"], { cwd: DESKTOP_DIR, env });
	}

	const state = {
		startedAt: new Date().toISOString(),
		mode: PACKAGED_EXE ? "packaged" : "dev",
		executable: PACKAGED_EXE || null,
		root: ROOT,
		home: HOME,
		forwardPort: FORWARD_PORT,
		cdpPort: CDP_PORT,
		mockPort: MOCK_PORT,
		remoteWorkdir: REMOTE_WORKDIR,
		pids: Object.fromEntries(children.map(({ name, child }) => [name, child.pid])),
	};
	writeFileSync(path.join(ROOT, "launch-state.json"), JSON.stringify(state, null, 2));
	const cdpReady = await waitFor(CDP_PORT, "CDP", 180_000, 1_000).then(
		() => true,
		(error) => {
			console.log(`[launch] ${error.message}`);
			return false;
		},
	);
	console.log(`[launch] cdpReady=${cdpReady}`);
}

main().catch((error) => {
	console.error(`[launch] FAILED: ${error.message}`);
	shutdown("launch-failed");
});
