// wlu-harness.mjs — Windows Local UI acceptance harness for the packaged
// YanhuoRemote desktop build (Release-C harness, final target RC-C3).
//
// Drives the REAL packaged Electron UI over CDP: project import through the
// native folder picker (controlled automation), file/git/terminal operations,
// and the Yanhuo Coder loopback chain. Host APIs and the filesystem are used
// only for INDEPENDENT VERIFICATION, never as a substitute for UI interaction.
//
// Usage: node wlu-harness.mjs [--phases a,b,c]
// Env: see wlu-util.mjs (WLU_RC_DIR, WLU_CDP_PORT, WLU_MOCK_PORT, ...)
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
	ADMIN_EMAIL,
	ADMIN_PASSWORD,
	CDP_PORT_BASE,
	CONTROL_PORT,
	EVIDENCE_DIR,
	EXPECTED_CONTROLD,
	EXPECTED_RESOURCES_DIR,
	HOME,
	LOGS_DIR,
	MOCK_LOG,
	MOCK_PORT_BASE,
	PACKAGED_EXE,
	PROJECTS_DIR,
	RC_DIR,
	REPO_ROOT,
	RUN_ID,
	SHOTS_DIR,
	TEST_ROOT,
	WINDOWS_YANHUO_CLI,
	WLU_DIR,
	cleanupPackagedHelperProcesses,
	getProcessPathByName,
	gitRunsInRepo,
	hostTrpcCall,
	killTree,
	listChildProcessesOf,
	logStep,
	openHarnessLog,
	pickFreePort,
	portOpen,
	readLocalHostManifest,
	sha256File,
	sha256Text,
	sleep,
	waitPort,
	writeEvidenceJson,
} from "./wlu-util.mjs";
import { connectCdp } from "./wlu-cdp-client.mjs";
import {
	clickFileTreeItem,
	createWorkspaceFromSurface,
	ensureFilesPaneOpen,
	focusVisibleEditor,
	focusVisibleTerminal,
	getFileTreeText,
	getTerminalDiagnostics,
	importFolderThroughUI,
	openWorkspaceInSidebar,
	rightClickFileTreeItem,
	selectCheckout,
	sendChangesHotkey,
	sendChatHotkey,
	sendCtrlShiftT,
	sendCtrlShiftW,
	waitEditorOpen,
	waitFileTree,
} from "./wlu-app-ui.mjs";

// ---------------------------------------------------------------------------
// Test data model
// ---------------------------------------------------------------------------
const MARK = `WLU_${RUN_ID}`;
const RUN_TOKEN_HEX = Array.from(RUN_ID)
	.map((char) => char.charCodeAt(0).toString(16).padStart(2, "0"))
	.join("")
	.slice(0, 16);
const HIST_TOKEN = `HIST_${RUN_TOKEN_HEX}`;
const ENGINE_MODE = (process.env.WLU_ENGINE_MODE || "cli").toLowerCase();
if (!["cli", "builtin"].includes(ENGINE_MODE)) throw new Error(`unsupported WLU_ENGINE_MODE: ${ENGINE_MODE}`);
const P = {
	plain: path.join(PROJECTS_DIR, "plain-repo"),
	chinese: path.join(PROJECTS_DIR, "中文路径项目"),
	spaced: path.join(PROJECTS_DIR, "spaced path project"),
	empty: path.join(PROJECTS_DIR, "empty-repo"),
	dupA: path.join(PROJECTS_DIR, "dupname-a"),
	dupB: path.join(PROJECTS_DIR, "dupname-b"),
};

const report = {
	schemaVersion: 1,
	harness: "windows-local-ui",
	runId: RUN_ID,
	startedAt: new Date().toISOString(),
	packagedExe: PACKAGED_EXE,
	rcDir: RC_DIR,
	testRoot: TEST_ROOT,
	paidModelCalls: 0,
	realExternalMessagingPlatform: "NOT TESTED (forbidden)",
	steps: {},
};

function flushReport() {
	writeEvidenceJson("wlu-report.json", report);
}

function writeHarnessChainOfCustody() {
	fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
	const snapshotDir = path.join(EVIDENCE_DIR, "harness-snapshot");
	fs.mkdirSync(snapshotDir, { recursive: true });
	const harnessFiles = [
		"wlu-harness.mjs",
		"wlu-util.mjs",
		"wlu-cdp-client.mjs",
		"wlu-app-ui.mjs",
		"wlu-ui.mjs",
		"wlu-mock-model-server.mjs",
		"wlu-folder-dialog.ps1",
	].map((fileName) => {
		const sourcePath = path.join(WLU_DIR, fileName);
		const snapshotPath = path.join(snapshotDir, fileName);
		fs.copyFileSync(sourcePath, snapshotPath);
		const contents = fs.readFileSync(sourcePath);
		return {
			fileName,
			sourcePath: path.relative(REPO_ROOT, sourcePath).replace(/\\/g, "/"),
			bytes: contents.length,
			sha256: sha256File(sourcePath),
		};
	});
	const repositories = {};
	for (const [name, directory] of Object.entries({
		root: REPO_ROOT,
		paradevBuild: path.join(REPO_ROOT, "paradev-build"),
		yanhuoCoder: path.join(REPO_ROOT, "yanhuo-coder"),
		yanhuoRemoteV2: path.join(REPO_ROOT, "yanhuo-remote-v2"),
	})) {
		if (!fs.existsSync(path.join(directory, ".git"))) continue;
		try {
			const status = execFileSync(
				"git",
				["-C", directory, "status", "--porcelain=v1", "--untracked-files=all"],
				{ encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
			);
			const statusFile = `${name}.git-status.txt`;
			fs.writeFileSync(path.join(snapshotDir, statusFile), status);
			repositories[name] = {
				directory: path.relative(REPO_ROOT, directory).replace(/\\/g, "/") || ".",
				head: execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
				branch: execFileSync("git", ["-C", directory, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim(),
				statusFile: `harness-snapshot/${statusFile}`,
				statusSha256: sha256Text(status),
				statusEntries: status ? status.split(/\r?\n/).filter(Boolean).length : 0,
			};
		} catch (error) {
			repositories[name] = { error: String(error?.message || error) };
		}
	}
	const custody = {
		runId: RUN_ID,
		capturedAt: new Date().toISOString(),
		nodeVersion: process.version,
		engineMode: ENGINE_MODE,
		rcDir: RC_DIR,
		harnessFiles,
		repositories,
	};
	fs.writeFileSync(
		path.join(EVIDENCE_DIR, "runner-chain-of-custody.json"),
		`${JSON.stringify(custody, null, 2)}\n`,
	);
	report.chainOfCustody = {
		file: "runner-chain-of-custody.json",
		harnessFiles: Object.fromEntries(harnessFiles.map((file) => [file.fileName, file.sha256])),
	};
}

function stepDone(name, data) {
	report.steps[name] = { ...data, finishedAt: new Date().toISOString() };
	flushReport();
	logStep(`STEP ${name}: ${data.status}`);
}

function stepFail(name, error, extra = {}) {
	report.steps[name] = {
		status: "FAIL",
		error: String(error?.message ?? error).slice(0, 2000),
		...extra,
		finishedAt: new Date().toISOString(),
	};
	flushReport();
	logStep(`STEP ${name}: FAIL — ${error?.message ?? error}`);
}

// ---------------------------------------------------------------------------
// Shared runtime state
// ---------------------------------------------------------------------------
let cdpPort = null;
let mockPort = null;
let electronProc = null;
let mockProc = null;
let cdp = null;
let controlAuth = null;
let localManifest = null;
let localHeaders = null;
const projects = new Map(); // key -> {projectId, ...}
const workspaces = new Map(); // key -> {workspaceId, projectKey, checkout, name}

function git(dir, args) {
	execFileSync("git", args, { cwd: dir, stdio: "ignore" });
}

function gitOut(dir, args) {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

async function shot(name) {
	if (!cdp) return null;
	try {
		const file = await cdp.screenshot(name);
		const base = path.basename(file);
		logStep(`screenshot: ${base}`);
		return `screenshots/${base}`;
	} catch (error) {
		logStep(`screenshot ${name} failed: ${error.message}`);
		return null;
	}
}

const ui = { get cdp() { return cdp; }, shot, logStep };

async function hostWorkspaceList() {
	return await hostTrpcCall(localManifest.endpoint, localHeaders, "workspace.list", {}, "GET");
}

async function hostProjectList() {
	return await hostTrpcCall(localManifest.endpoint, localHeaders, "project.list", {}, "GET");
}

async function hostCallWhenReady(label, fn, timeoutMs = 25000) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			return await fn();
		} catch (error) {
			lastError = error;
			await sleep(500);
		}
	}
	throw lastError ?? new Error(`${label} did not become ready`);
}

async function hostTerminalList(workspaceId) {
	const result = await hostTrpcCall(localManifest.endpoint, localHeaders, "terminal.list", { workspaceId }, "GET");
	return result?.sessions ?? result;
}

async function hostTerminalTranscript(terminalId, workspaceId, maxChars = 4000) {
	const result = await hostTrpcCall(
		localManifest.endpoint,
		localHeaders,
		"terminal.transcript",
		{ terminalId, workspaceId, maxChars },
		"GET",
	);
	return result?.text ?? result?.transcript ?? JSON.stringify(result);
}

// Open a workspace through the real sidebar, disambiguated by its project group.
async function openWs(wsEntry) {
	// Sidebar clicks can silently miss (row re-render, scroll drift). Click,
	// and if the hash does not follow, click again — up to ~20s.
	const deadline = Date.now() + 20000;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			await openWorkspaceInSidebar(ui, wsEntry.hostRow.name, { projectName: wsEntry.projectName, timeoutMs: 6000 });
		} catch (error) {
			lastError = error;
		}
		for (let i = 0; i < 6; i++) {
			const h = await cdp.evaluate("location.hash");
			if (h.includes(wsEntry.workspaceId)) return { clicked: true, navigated: true };
			await sleep(400);
		}
	}
	throw lastError ?? new Error(`openWs ${wsEntry.hostRow.name}: navigation never happened`);
}

// ---------------------------------------------------------------------------
// PHASE: setup
// ---------------------------------------------------------------------------
async function setupPhase() {
	// Kill harness-owned leftovers from previous runs (controld with a data dir
	// inside TEST_ROOT, RC YanhuoRemote.exe instances, helper processes). Only a
	// FOREIGN owner of the control port is fatal.
	const leftovers = { controld: [], electron: [], helpers: [] };
	for (const p of getProcessPathByName("controld.exe")) {
		const cmd = String(p.CommandLine ?? "");
		if (cmd.includes(TEST_ROOT) || (p.ExecutablePath ?? "").includes("yanhuo-electron-rc")) {
			killTree(p.ProcessId);
			leftovers.controld.push(p.ProcessId);
		}
	}
	for (const p of getProcessPathByName("YanhuoRemote.exe")) {
		if (p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(PACKAGED_EXE).toLowerCase()) {
			killTree(p.ProcessId);
			leftovers.electron.push(p.ProcessId);
		}
	}
	try {
		leftovers.helpers = cleanupPackagedHelperProcesses();
	} catch {}
	if (leftovers.controld.length || leftovers.electron.length) {
		logStep(`killed leftovers: ${JSON.stringify(leftovers)}`);
		await sleep(2500);
	}
	if (await portOpen(CONTROL_PORT)) {
		throw new Error(`Control port ${CONTROL_PORT} is owned by a foreign process; the packaged app hardcodes it, aborting`);
	}
	cdpPort = await pickFreePort(CDP_PORT_BASE, "CDP");
	mockPort = await pickFreePort(MOCK_PORT_BASE, "mock model");
	logStep(`ports: cdp=${cdpPort} mock=${mockPort} control=${CONTROL_PORT} (control hardcoded by app)`);

	for (const sub of ["home/AppData", "home/.paradev", "home/.yanhuo", "projects"]) {
		fs.rmSync(path.join(TEST_ROOT, sub), { recursive: true, force: true });
	}
	for (const dir of [
		HOME,
		path.join(HOME, "Desktop"),
		path.join(HOME, "Documents"),
		path.join(HOME, "Downloads"),
		path.join(HOME, "Pictures"),
		path.join(HOME, "AppData", "Roaming"),
		path.join(HOME, "AppData", "Local"),
		path.join(HOME, ".yanhuo"),
		path.join(HOME, ".yanhuo-coder", "bin"),
		LOGS_DIR,
		SHOTS_DIR,
		PROJECTS_DIR,
	]) {
		fs.mkdirSync(dir, { recursive: true });
	}

	fs.writeFileSync(
		path.join(HOME, ".gitconfig"),
		"[user]\n\tname = WLU Test\n\temail = wlu@local.test\n[init]\n\tdefaultBranch = main\n[core]\n\tquotepath = false\n",
	);

	fs.writeFileSync(
		path.join(HOME, ".yanhuo", "providers.json"),
		JSON.stringify(
			{
				version: 3,
				active: { providerId: "wlu-loopback-mock", model: "mock-model-v3", reasoningEffort: "high" },
				defaultRuntime: { runtimeMode: "local", enableTools: true, allowUnsafeExec: false },
				providers: [
					{
						id: "wlu-loopback-mock",
						name: "WLU Loopback Mock",
						protocol: "openai",
						baseUrl: `http://127.0.0.1:${mockPort}`,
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
			},
			null,
			2,
		),
	);

	if (!fs.existsSync(WINDOWS_YANHUO_CLI)) throw new Error(`Windows yanhuo CLI missing: ${WINDOWS_YANHUO_CLI}`);
	const cliTarget = path.join(HOME, ".yanhuo-coder", "bin", "yanhuo.exe");
	fs.copyFileSync(WINDOWS_YANHUO_CLI, cliTarget);
	const cliSha = sha256File(WINDOWS_YANHUO_CLI);
	const cliManifestPath = path.join(path.dirname(WINDOWS_YANHUO_CLI), "build-manifest.json");
	const cliManifest = fs.existsSync(cliManifestPath) ? JSON.parse(fs.readFileSync(cliManifestPath, "utf8")) : null;

	// --- Test project data ---
	const wf = (file, content) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content, "utf8");
	};
	const gi = (dir, msg) => {
		git(dir, ["init", "-b", "main"]);
		git(dir, ["add", "."]);
		git(dir, ["-c", "user.name=WLU Test", "-c", "user.email=wlu@local.test", "commit", "-m", msg]);
	};

	wf(path.join(P.plain, "README.md"), `# plain-repo\n\nMain WLU test repository.\nmarker: ${MARK}\n`);
	wf(path.join(P.plain, "hello.txt"), `HELLO_WORLD\n${MARK}\n`);
	wf(path.join(P.plain, "shared.txt"), `PLAIN_SHARED\n${MARK}\n`);
	wf(path.join(P.plain, "src", "index.js"), `// plain-repo entry\nconsole.log("plain");\n`);
	wf(path.join(P.plain, "文档", "设计.md"), `# 设计文档\n\n中文文件名内容标记 ${MARK}\n`);
	wf(path.join(P.plain, " spaced file.txt"), `leading-space-filename\n`);
	gi(P.plain, "plain-repo init");

	wf(path.join(P.chinese, "说明.txt"), `中文路径说明文件\n${MARK}\n`);
	wf(path.join(P.chinese, "main.txt"), `CHINESE_PATH_MAIN\n${MARK}\n`);
	wf(path.join(P.chinese, "shared.txt"), `CHINESE_SHARED\n${MARK}\n`);
	// NOTE: chinese is intentionally NOT a git repo — exercises git-init confirm flow

	wf(path.join(P.spaced, "README.md"), `# spaced path project\n${MARK}\n`);
	wf(path.join(P.spaced, "shared.txt"), `SPACED_SHARED\n${MARK}\n`);
	wf(path.join(P.spaced, "sub dir", "space file.txt"), `file inside spaced dir\n`);
	gi(P.spaced, "spaced init");

	fs.mkdirSync(P.empty, { recursive: true });
	git(P.empty, ["init", "-b", "main"]);
	// zero commits — empty-repo edge case

	wf(path.join(P.dupA, "shared.txt"), `DUP_A_SHARED_CONTENT\n${MARK}\n`);
	wf(path.join(P.dupA, "common.txt"), `ONLY_IN_DUP_A\n`);
	wf(path.join(P.dupA, "a-marker.txt"), `A_MARKER_FILE\n`);
	gi(P.dupA, "dup-a init");
	wf(path.join(P.dupB, "shared.txt"), `DUP_B_SHARED_CONTENT\n${MARK}\n`);
	wf(path.join(P.dupB, "common.txt"), `ONLY_IN_DUP_B\n`);
	wf(path.join(P.dupB, "b-marker.txt"), `B_MARKER_FILE\n`);
	gi(P.dupB, "dup-b init");

	const gitVerify = {};
	for (const [key, dir] of Object.entries({ plain: P.plain, spaced: P.spaced, empty: P.empty, dupA: P.dupA, dupB: P.dupB })) {
		gitVerify[key] = { dir, toplevelIsSelf: gitRunsInRepo(dir) };
		if (!gitVerify[key].toplevelIsSelf) throw new Error(`git toplevel mismatch for ${key}: ${dir}`);
	}

	fs.writeFileSync(MOCK_LOG, "");
	mockProc = spawn(process.execPath, [path.join(WLU_DIR, "wlu-mock-model-server.mjs"), "--port", String(mockPort), "--log", MOCK_LOG], {
		stdio: "ignore",
		windowsHide: true,
	});
	await waitPort(mockPort, "loopback mock model", 15000, true);
	logStep(`mock model server pid=${mockProc.pid} on 127.0.0.1:${mockPort}`);

	stepDone("setup", {
		status: "PASS",
		cdpPort,
		mockPort,
		controlPort: CONTROL_PORT,
		cliSha256: cliSha,
		cliManifest,
		cliInstalledTo: cliTarget,
		gitVerify,
		projects: Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v])),
	});
}

// ---------------------------------------------------------------------------
// PHASE: launch — spawn packaged Electron isolated, verify authenticity
// ---------------------------------------------------------------------------
async function launchPhase(tag = "launch1") {
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	Object.assign(env, {
		USERPROFILE: HOME,
		HOME,
		APPDATA: path.join(HOME, "AppData", "Roaming"),
		LOCALAPPDATA: path.join(HOME, "AppData", "Local"),
		YANHUO_DESKTOP_HOME: HOME,
		YANHUO_ISOLATED_TEST_MODE: "1",
		YANHUO_ISOLATED_TEST_CDP_PORT: String(cdpPort),
		YH_CONTROLD_ADMIN_PASSWORD: ADMIN_PASSWORD,
	});
	const outFd = fs.openSync(path.join(LOGS_DIR, `electron-${tag}.out.log`), "a");
	const errFd = fs.openSync(path.join(LOGS_DIR, `electron-${tag}.err.log`), "a");
	electronProc = spawn(PACKAGED_EXE, [], { env, stdio: ["ignore", outFd, errFd], windowsHide: false });
	logStep(`packaged Electron pid=${electronProc.pid} (${tag})`);
	await waitPort(CONTROL_PORT, "packaged controld.exe", 45000, true);
	await waitPort(cdpPort, "packaged Electron CDP", 45000, true);
	await sleep(3000);

	let targets = null;
	for (let i = 0; i < 30 && !targets; i += 1) {
		try {
			targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
		} catch {
			await sleep(400);
		}
	}
	const pageTarget = targets?.find((t) => t.type === "page");
	if (!pageTarget || !pageTarget.url.startsWith("file://") || !pageTarget.url.includes("app.asar/dist/renderer/index.html")) {
		throw new Error(`packaged renderer authenticity failed: ${JSON.stringify(pageTarget)}`);
	}
	const controldProcs = getProcessPathByName("controld.exe");
	const matched = controldProcs.find(
		(p) => p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(EXPECTED_CONTROLD).toLowerCase(),
	);
	if (!matched) throw new Error(`running controld.exe does not match the RC binary: ${JSON.stringify(controldProcs)}`);
	const rcControldSha = sha256File(EXPECTED_CONTROLD);
	const rcAsarSha = sha256File(path.join(RC_DIR, "release", "win-unpacked", "resources", "app.asar"));

	cdp = await connectCdp({ port: cdpPort, evidenceDir: SHOTS_DIR });
	await cdp.send("Page.bringToFront");
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

	report.steps[`authenticity-${tag}`] = {
		status: "PASS",
		pageUrl: pageTarget.url,
		isFileProtocol: true,
		appAsarSha256: rcAsarSha,
		controldPid: matched.ProcessId,
		controldPath: matched.ExecutablePath,
		controldSha256: rcControldSha,
		electronPid: electronProc.pid,
		finishedAt: new Date().toISOString(),
	};
	flushReport();
	logStep(`authenticity verified: file:// asar renderer, controld pid=${matched.ProcessId} sha=${rcControldSha.slice(0, 12)}`);
}

// ---------------------------------------------------------------------------
// PHASE: signin
// ---------------------------------------------------------------------------
async function signinPhase() {
	// The packaged production sign-in UI only offers browser OAuth to an
	// external community service, which cannot run offline. Local-mode auth is
	// the controld password flow — the SAME mechanism the app's own dev sign-in
	// uses (POST /api/auth/sign-in/email then auth.persistToken through the
	// electronTRPC preload bridge). Everything after token persistence —
	// session recovery, navigation, shell rendering — happens in the real UI.
	const signInResp = await fetch(`http://127.0.0.1:${CONTROL_PORT}/api/auth/sign-in/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
	});
	const signInData = await signInResp.json();
	if (!signInResp.ok || !signInData.token) {
		throw new Error(`controld sign-in failed: ${signInResp.status} ${JSON.stringify(signInData).slice(0, 200)}`);
	}
	const token = signInData.token;
	const expiresAt = new Date(Date.now() + 30 * 86400 * 1000).toISOString();
	const persisted = await cdp.evaluate(`(async () => {
		if (!window.electronTRPC) return { error: 'no electronTRPC' };
		return await new Promise((resolve) => {
			const id = Math.floor(Math.random() * 1e9);
			const timer = setTimeout(() => resolve({ error: 'persistToken timeout' }), 10000);
			window.electronTRPC.onMessage((msg) => {
				if (msg && msg.id === id) {
					clearTimeout(timer);
					resolve(msg);
				}
			});
			window.electronTRPC.sendMessage({
				method: 'request',
				operation: {
					id,
					type: 'mutation',
					path: 'auth.persistToken',
					input: { json: { token: ${JSON.stringify(token)}, expiresAt: ${JSON.stringify(expiresAt)} } }
				}
			});
		});
	})()`);
	if (persisted?.error) throw new Error(`auth.persistToken failed: ${persisted.error}`);
	await cdp.evaluate(`window.location.hash = '#/new-workspace'; window.location.reload();`);
	await sleep(2500);
	await cdp.waitFor(
		`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null`,
		{ timeoutMs: 60000, intervalMs: 400, label: "authenticated shell" },
	);
	const shotSignin = await shot("01-signin-shell");

	const jwtResp = await fetch(`http://127.0.0.1:${CONTROL_PORT}/api/auth/token`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	const jwtData = await jwtResp.json();
	controlAuth = { sessionToken: token, jwt: jwtData.token, user: signInData.user };

	const mfDeadline = Date.now() + 45000;
	while (Date.now() < mfDeadline) {
		localManifest = readLocalHostManifest();
		if (localManifest) break;
		await sleep(400);
	}
	if (!localManifest) throw new Error("local host manifest did not appear in isolated profile");
	localHeaders = {
		Authorization: `Bearer ${localManifest.secret}`,
		"x-superset-host-secret": localManifest.secret,
	};

	const projectList = await hostProjectList();
	const cliTarget = path.join(HOME, ".yanhuo-coder", "bin", "yanhuo.exe");
	const engineBefore = await hostTrpcCall(localManifest.endpoint, localHeaders, "agents.yanhuoCoderEngineGet", {}, "GET");
	let engineAfter = engineBefore;
	let engineProbe = null;
	if (ENGINE_MODE === "cli") {
		engineAfter = await hostTrpcCall(localManifest.endpoint, localHeaders, "agents.yanhuoCoderEngineSet", { mode: "cli", customCliPath: cliTarget }, "POST");
		engineProbe = await hostTrpcCall(localManifest.endpoint, localHeaders, "agents.yanhuoCoderEngineProbe", { cliPath: cliTarget }, "POST");
		if (engineAfter.mode !== "cli" || engineAfter.resolvedCliPath?.toLowerCase() !== cliTarget.toLowerCase() || engineProbe?.ok !== true) {
			throw new Error(`standalone Yanhuo CLI engine setup failed: ${JSON.stringify({ engineAfter, probeOk: engineProbe?.ok, error: engineProbe?.error })}`);
		}
	}

	stepDone("signin", {
		status: "PASS",
		userId: signInData.user?.id ?? null,
		email: ADMIN_EMAIL,
		orgId: localManifest.organizationId,
		hostEndpoint: localManifest.endpoint,
		hostPid: localManifest.pid,
		initialProjectCount: Array.isArray(projectList) ? projectList.length : null,
		yanhuoCoderEngine: {
			requestedMode: ENGINE_MODE,
			before: engineBefore ? { mode: engineBefore.mode, resolvedCliPath: engineBefore.resolvedCliPath ?? null } : null,
			after: engineAfter ? { mode: engineAfter.mode, resolvedCliPath: engineAfter.resolvedCliPath ?? null } : null,
			probe: engineProbe ? { ok: engineProbe.ok, version: engineProbe.version ?? null, modelsCount: engineProbe.models?.length ?? null, sessionCreatable: engineProbe.sessionCreatable ?? null } : null,
			configurationNote: "engine selection is persisted host configuration; this harness configures it through the host API because the project-import UI flow, not settings automation, is the user-interface surface under test",
		},
		authNote: "controld password sign-in + app-owned electronTRPC persistToken (production UI only offers external browser OAuth)",
		screenshot: shotSignin,
	});
}

// ---------------------------------------------------------------------------
// PHASE: importProjects — all import cases through the real UI
// ---------------------------------------------------------------------------
async function importProjectsPhase() {
	const cases = [];
	const importCase = async (key, folder, opts) => {
		const before = await hostProjectList();
		const beforeCount = Array.isArray(before) ? before.length : null;
		const result = await importFolderThroughUI(ui, folder, { ...opts, label: key });
		await shot(`02-import-${key}`);
		const after = await hostProjectList();
		const afterCount = Array.isArray(after) ? after.length : null;
		const hostRow = Array.isArray(after) && result.projectId ? after.find((p) => p.id === result.projectId) : null;
		const entry = {
			key,
			folder,
			projectId: result.projectId,
			gitInitShown: result.gitInitShown,
			beforeCount,
			afterCount,
			hostRow: hostRow ? { id: hostRow.id, name: hostRow.name, mainRepoPath: hostRow.repoPath ?? hostRow.mainRepoPath } : null,
		};
		if (result.projectId && !projects.has(key)) projects.set(key, { projectId: result.projectId, key });
		cases.push(entry);
		return entry;
	};

	// 1. plain-repo (normal git repo) — the main testing ground
	const plain = await importCase("plain", P.plain, {});
	if (!plain.hostRow) throw new Error("plain-repo missing from host project.list after import");
	if (plain.hostRow.mainRepoPath && path.resolve(plain.hostRow.mainRepoPath) !== path.resolve(P.plain)) {
		logStep(`note: host mainRepoPath=${plain.hostRow.mainRepoPath}`);
	}

	// create main workspace for plain (worktree checkout, the default)
	const checkout1 = await selectCheckout(ui, "worktree");
	const wsPlainId = await createWorkspaceFromSurface(ui, { label: "plain-main" });
	workspaces.set("plain-main", { workspaceId: wsPlainId, projectKey: "plain", checkout: "worktree", projectName: "plain-repo" });
	await shot("03-workspace-plain-main");

	// 2. 中文路径项目 — NOT a git repo: must show git-init confirm dialog
	const chinese = await importCase("chinese", P.chinese, { expectGitInit: true });
	if (!chinese.gitInitShown) throw new Error("chinese: git-init dialog not shown for non-repo folder");
	// independent check: git init really happened inside the folder
	if (!fs.existsSync(path.join(P.chinese, ".git"))) throw new Error("chinese: .git missing after Initialize & import");
	const chineseCheckout = await selectCheckout(ui, "worktree");
	const wsChineseId = await createWorkspaceFromSurface(ui, { label: "chinese-main" });
	workspaces.set("chinese-main", { workspaceId: wsChineseId, projectKey: "chinese", checkout: "worktree", projectName: "中文路径项目" });

	// 3. spaced path project — git repo, use local checkout to cover direct mode
	const spaced = await importCase("spaced", P.spaced, {});
	const spacedCheckout = await selectCheckout(ui, "local");
	const wsSpacedId = await createWorkspaceFromSurface(ui, { label: "spaced-main" });
	workspaces.set("spaced-main", { workspaceId: wsSpacedId, projectKey: "spaced", checkout: "local", projectName: "spaced path project" });

	// 4. empty-repo — zero-commit git repo edge case
	const empty = await importCase("empty", P.empty, {});
	const emptyCheckout = await selectCheckout(ui, "local");
	const wsEmptyId = await createWorkspaceFromSurface(ui, { label: "empty-main" });
	workspaces.set("empty-main", { workspaceId: wsEmptyId, projectKey: "empty", checkout: "local", projectName: "empty-repo" });

	// 5. dupname-a + dupname-b — duplicate filenames across projects (isolation)
	const dupA = await importCase("dupA", P.dupA, {});
	const dupACheckout = await selectCheckout(ui, "local");
	const wsDupAId = await createWorkspaceFromSurface(ui, { label: "dupA-main" });
	workspaces.set("dupA-main", { workspaceId: wsDupAId, projectKey: "dupA", checkout: "local", projectName: "dupname-a" });

	const dupB = await importCase("dupB", P.dupB, {});
	const dupBCheckout = await selectCheckout(ui, "local");
	const wsDupBId = await createWorkspaceFromSurface(ui, { label: "dupB-main" });
	workspaces.set("dupB-main", { workspaceId: wsDupBId, projectKey: "dupB", checkout: "local", projectName: "dupname-b" });

	// 6. re-import plain-repo — already-imported case must NOT duplicate the project
	const reimport = await importCase("plain-reimport", P.plain, {});
	const reimportProjectCountAfter = Array.isArray(await hostProjectList()) ? (await hostProjectList()).length : null;
	const plainInstances = Array.isArray(await hostProjectList())
		? (await hostProjectList()).filter((p) => (p.repoPath ?? p.mainRepoPath) && path.resolve(p.repoPath ?? p.mainRepoPath) === path.resolve(P.plain))
		: [];
	const reimportOk = plainInstances.length === 1 && reimport.projectId === plain.projectId;
	// navigate away — we do not need another workspace
	await cdp.evaluate(`window.location.hash = '#/new-workspace'`);
	await sleep(800);

	const wsRows = await hostWorkspaceList();
	const wsVerify = {};
	for (const [key, ws] of workspaces) {
		const row = Array.isArray(wsRows) ? wsRows.find((r) => r.id === ws.workspaceId) : null;
		wsVerify[key] = row
			? {
					workspaceId: ws.workspaceId,
					name: row.name,
					branch: row.branch,
					worktreePath: row.worktreePath,
					projectId: row.projectId,
					type: row.type ?? null,
				}
			: null;
		ws.hostRow = wsVerify[key];
		if (!row) throw new Error(`workspace ${key} (${ws.workspaceId}) missing from host workspace.list`);
	}

	// Every workspace is auto-named "New workspace", which makes sidebar rows
	// indistinguishable (rows carry no workspace id in the DOM). Rename each
	// through the host API — test-fixture hygiene, not interaction under test —
	// so real-UI sidebar clicks in later phases are unambiguous. Names stay
	// short: long ones render truncated with ellipsis and exact-match breaks.
	const shortKeys = { "plain-main": "plain", "chinese-main": "zh", "spaced-main": "spc", "empty-main": "emp", "dupA-main": "dupA", "dupB-main": "dupB" };
	for (const [key, ws] of workspaces) {
		const uniqueName = `wlu-${shortKeys[key] ?? key.slice(0, 5)}-${RUN_ID.slice(0, 4)}`;
		try {
			await hostTrpcCall(localManifest.endpoint, localHeaders, "workspace.update", { id: ws.workspaceId, name: uniqueName }, "POST");
			ws.hostRow.name = uniqueName;
		} catch (error) {
			logStep(`warning: rename of ${key} failed (${String(error?.message ?? error).slice(0, 120)}) — sidebar disambiguation falls back to position`);
		}
	}
	await sleep(1500); // let the event bus propagate the renames to the sidebar

	stepDone("importProjects", {
		status: "PASS",
		cases: cases.map((c) => ({
			key: c.key,
			projectId: c.projectId,
			gitInitShown: c.gitInitShown,
			beforeCount: c.beforeCount,
			afterCount: c.afterCount,
			hostName: c.hostRow?.name ?? null,
		})),
		checkouts: { plain: checkout1, spaced: spacedCheckout, empty: emptyCheckout, dupA: dupACheckout, dupB: dupBCheckout },
		reimport: { ok: reimportOk, sameProjectId: reimport.projectId === plain.projectId, plainInstancesInHost: plainInstances.length },
		workspaces: wsVerify,
	});
}

// ---------------------------------------------------------------------------
// PHASE: fileOps — real-UI file operations in the main workspace
// ---------------------------------------------------------------------------
async function fileOpsPhase() {
	const evidence = { ops: [] };
	const rec = (op, data) => {
		evidence.ops.push({ op, ...data });
		logStep(`fileOps/${op}: ${JSON.stringify(data).slice(0, 150)}`);
	};

	const wsPlain = workspaces.get("plain-main");
	await openWs(wsPlain);
	await cdp.waitFor(
		`location.hash.includes(${JSON.stringify(wsPlain.workspaceId)})`,
		{ timeoutMs: 15000, label: "navigated to plain-main workspace" },
	);
	await shot("10-fileops-workspace");
	rec("openWorkspace", { workspaceId: wsPlain.workspaceId, name: wsPlain.hostRow.name, worktreePath: wsPlain.hostRow.worktreePath });

	const wt = wsPlain.hostRow.worktreePath;

	// --- 1. open + edit + save hello.txt through the editor ---
	const filesOpen = await ensureFilesPaneOpen(ui);
	if (!filesOpen) throw new Error("Files pane did not open");
	await waitFileTree(ui, "hello.txt", { timeoutMs: 20000, label: "initial tree" });
	await shot("11-fileops-tree");
	rec("treeVisible", { helloVisible: true });

	await clickFileTreeItem(ui, "hello.txt");
	await waitEditorOpen(ui, "HELLO_WORLD", { label: "hello.txt open" });
	rec("openFile", { file: "hello.txt", sawContent: true });

	await focusVisibleEditor(ui);
	await cdp.hotkey("End", "End", 35, 2); // Ctrl+End — move to file end
	await cdp.type(`\nEDITED_BY_UI\n`);
	await sleep(300);
	await cdp.hotkey("S", "KeyS", 83, 2); // Ctrl+S save
	await sleep(1200);

	const helloOnDisk = fs.readFileSync(path.join(wt, "hello.txt"), "utf8");
	const helloOriginalOnDisk = fs.readFileSync(path.join(P.plain, "hello.txt"), "utf8");
	if (!helloOnDisk.includes("EDITED_BY_UI")) {
		await shot("debug-save-hello");
		throw new Error(`edit not persisted to worktree file: ${JSON.stringify(helloOnDisk.slice(-120))}`);
	}
	const isolationOk = !helloOriginalOnDisk.includes("EDITED_BY_UI");
	rec("editSave", {
		file: "hello.txt",
		markerInWorktree: helloOnDisk.includes("EDITED_BY_UI"),
		originalUntouched: isolationOk,
		worktreeFile: path.join(wt, "hello.txt"),
		originalFile: path.join(P.plain, "hello.txt"),
	});
	if (!isolationOk) throw new Error("worktree edit leaked into the original checkout — severe isolation violation");

	// --- 2. open the Chinese-named file 文档/设计.md (expand the folder first) ---
	const treeNow = await getFileTreeText(ui);
	if (!treeNow.includes("设计.md")) {
		await clickFileTreeItem(ui, "文档");
		await waitFileTree(ui, "设计.md", { timeoutMs: 8000, label: "文档 folder expanded" });
	}
	await clickFileTreeItem(ui, "设计.md");
	// markdown files open in the markdown PREVIEW view (rendered HTML), not
	// CodeMirror — verify through the unique content marker in visible text
	await cdp.waitFor(
		`(document.body?.innerText || '').includes('中文文件名内容标记')`,
		{ timeoutMs: 15000, intervalMs: 300, label: "设计.md preview open" },
	);
	rec("openChineseFile", { file: "文档/设计.md", sawContent: true, viewType: "markdown-preview" });
	await shot("12-fileops-chinese-file");

	// --- 3. open file with leading-space name ---
	await clickFileTreeItem(ui, " spaced file.txt");
	await waitEditorOpen(ui, "leading-space-filename", { label: "spaced file open" });
	rec("openSpacedFile", { file: " spaced file.txt", sawContent: true });

	// --- 4. multi-tab: hello.txt + 设计.md + spaced file all open ---
	const tabNames = await cdp.evaluate(`(() => {
		const tabs = [...document.querySelectorAll('[role="tab"], [class*="tab"]')]
			.map((el) => (el.innerText || '').trim())
			.filter((t) => t && t.length < 60);
		return [...new Set(tabs)].slice(0, 30);
	})()`);
	rec("multiTab", { tabs: tabNames });
	await shot("13-fileops-multitab");

	// --- 5. workspace switch restore: switch to dupA-main and back ---
	const wsDupA = workspaces.get("dupA-main");
	await openWs(wsDupA);
	await cdp.waitFor(`location.hash.includes(${JSON.stringify(wsDupA.workspaceId)})`, { timeoutMs: 15000, label: "switched to dupA" });
	await sleep(2000);
	await openWs(wsPlain);
	await cdp.waitFor(`location.hash.includes(${JSON.stringify(wsPlain.workspaceId)})`, { timeoutMs: 15000, label: "switched back to plain" });
	await sleep(2500);
	const editorStillThere = await cdp.evaluate(`document.querySelectorAll('.cm-content').length`);
	rec("workspaceSwitchRestore", { editorCountAfterRestore: editorStillThere });
	await shot("14-fileops-restore");

	// --- 6. file tree reflects out-of-band change ---
	const oobFile = `oob-created-${RUN_ID}.txt`;
	fs.writeFileSync(path.join(wt, oobFile), `created out of band\n`);
	await waitFileTree(ui, oobFile, { timeoutMs: 20000, label: "tree refresh for oob file" });
	rec("treeReflectsExternalChange", { file: oobFile });
	fs.rmSync(path.join(wt, oobFile), { force: true });

	// --- 7. new file through the UI context menu (New File lives on FOLDERS) ---
	let newFileOk = false;
	let createdOnDiskRel = null;
	const newName = `ui-created-${RUN_ID}.md`;
	const renamed = `ui-renamed-${RUN_ID}.md`;
	const createdRelPath = path.join("src", newName);
	try {
		await rightClickFileTreeItem(ui, "src");
		await sleep(800);
		const menuShot = await cdp.evaluate(`(() => {
			const items = [...document.querySelectorAll('[role="menuitem"]')].map((el) => (el.innerText || '').trim().replace(/\\s+/g,' ')).filter(Boolean);
			return items.slice(0, 20);
		})()`);
		rec("contextMenuItems", { items: menuShot });
		const newFilePos = await cdp.evaluate(`(() => {
			const el = [...document.querySelectorAll('[role="menuitem"]')].find((x) => {
				const text = (x.innerText || '').trim();
				return /新建文件|New File/i.test(text);
			});
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').trim() };
		})()`);
		if (!newFilePos) throw new Error(`no 新建文件/New File menu item; menu=${JSON.stringify(menuShot)}`);
		await cdp.clickAt(newFilePos.x, newFilePos.y);
		await sleep(900);
		await shot("15a-fileops-newfile-input");
		// the inline name input autofocuses inside the tree (possibly shadow DOM)
		await cdp.type(newName);
		await cdp.press("Enter");
		await waitFileTree(ui, newName, { timeoutMs: 15000, label: "new ui file in tree" });
		// the file should land in src/ — but a mistargeted right-click can create
		// it at the worktree root instead; find where it actually went (the disk
		// write can also lag the optimistic tree row slightly, so retry briefly)
		let actualRel = null;
		const diskDeadline = Date.now() + 8000;
		while (Date.now() < diskDeadline && !actualRel) {
			for (const candidate of [createdRelPath, newName]) {
				if (fs.existsSync(path.join(wt, candidate))) {
					actualRel = candidate;
					break;
				}
			}
			if (!actualRel) await sleep(350);
		}
		if (!actualRel) throw new Error(`UI-created file missing on disk (looked for ${createdRelPath} and ${newName} in ${wt})`);
		createdOnDiskRel = actualRel;
		newFileOk = true;
		rec("createFileViaUI", { file: actualRel, intended: createdRelPath, onDisk: true, menuItem: newFilePos.text });
	} catch (error) {
		rec("createFileViaUI", { error: String(error?.message ?? error) });
		await cdp.press("Escape");
	}
	await shot("15-fileops-newfile");

	// --- 8. rename through the UI context menu ---
	let renameOk = false;
	try {
		if (!newFileOk) throw new Error("skipped — new-file creation failed");
		await rightClickFileTreeItem(ui, newName);
		await sleep(800);
		const renamePos = await cdp.evaluate(`(() => {
			const el = [...document.querySelectorAll('[role="menuitem"]')].find((x) => {
				const text = (x.innerText || '').trim();
				return /重命名|Rename/i.test(text);
			});
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').trim() };
		})()`);
		if (!renamePos) throw new Error("no 重命名/Rename menu item");
		await cdp.clickAt(renamePos.x, renamePos.y);
		await sleep(900);
		// inline rename input autofocuses with the current name selected
		await cdp.hotkey("A", "KeyA", 65, 2);
		await cdp.type(renamed);
		await cdp.press("Enter");
		await waitFileTree(ui, renamed, { timeoutMs: 15000, label: "renamed file in tree" });
		// the renamed file lands next to wherever the created file actually is
		const actualDir = path.dirname(createdOnDiskRel ?? createdRelPath);
		const expectedRenamedRel = path.join(actualDir, renamed);
		let onDisk = false;
		const renameDeadline = Date.now() + 8000;
		while (Date.now() < renameDeadline) {
			onDisk = fs.existsSync(path.join(wt, expectedRenamedRel)) && !fs.existsSync(path.join(wt, createdOnDiskRel ?? createdRelPath));
			if (onDisk) break;
			await sleep(350);
		}
		if (!onDisk) throw new Error(`rename not reflected on disk (expected ${expectedRenamedRel})`);
		renameOk = true;
		rec("renameFileViaUI", { from: createdOnDiskRel, to: expectedRenamedRel, onDisk });
	} catch (error) {
		rec("renameFileViaUI", { error: String(error?.message ?? error) });
		await cdp.press("Escape");
	}

	stepDone("fileOps", {
		status: newFileOk && renameOk ? "PASS" : "PARTIAL",
		worktreePath: wt,
		evidence,
	});
}

// ---------------------------------------------------------------------------
// PHASE: gitOps — Changes pane + branch/worktree independent verification
// ---------------------------------------------------------------------------
async function gitOpsPhase() {
	const evidence = {};
	const wsPlain = workspaces.get("plain-main");
	const wt = wsPlain.hostRow.worktreePath;

	// We're still in plain-main after fileOps. Independent ground truth from git:
	const gitStatus = gitOut(wt, ["status", "--porcelain"]);
	const gitBranch = gitOut(wt, ["branch", "--show-current"]);
	evidence.groundTruth = { gitStatus, gitBranch, worktreePath: wt };
	// hello.txt should be modified (edited in fileOps); ui-renamed file untracked
	if (!/M\s+hello\.txt|MM?\s+hello\.txt/.test(gitStatus) && !gitStatus.includes("hello.txt")) {
		throw new Error(`git ground truth unexpected — hello.txt not modified: ${gitStatus}`);
	}

	// Open the Changes pane through the real hotkey
	await sendChangesHotkey(ui);
	await sleep(2500);
	const changesBody = await cdp.evaluate(`document.body.innerText`);
	const seesHello = changesBody.includes("hello.txt");
	evidence.changesPane = { seesHelloTxt: seesHello };
	await shot("20-gitops-changes");
	if (!seesHello) {
		// retry once — panes sometimes need a second open
		await sendChangesHotkey(ui);
		await sleep(2500);
		const retry = await cdp.evaluate(`document.body.innerText`);
		evidence.changesPane.seesHelloTxt = retry.includes("hello.txt");
		evidence.changesPane.retried = true;
		await shot("21-gitops-changes-retry");
	}

	// Branch verification: workspace branch exists and is checked out in worktree
	const expectedBranch = wsPlain.hostRow.branch;
	evidence.branch = {
		expected: expectedBranch,
		actualInWorktree: gitBranch,
		match: expectedBranch ? gitBranch === expectedBranch : null,
	};

	// Worktree verification: worktree is a real git worktree of the project repo
	const worktreeList = gitOut(P.plain, ["worktree", "list", "--porcelain"]);
	evidence.worktree = {
		registeredInMainRepo: worktreeList.includes(wt.replace(/\\/g, "/")) || worktreeList.includes(wt),
		listOutput: worktreeList.slice(0, 600),
	};

	// Click hello.txt in the Changes pane to open the diff view (real UI).
	// The row must come from the changes panel itself — the workspace file
	// tree also shows a hello.txt row, and clicking that one opens the file
	// instead of the diff (this exact mix-up produced a false negative once).
	let diffOk = false;
	try {
		// is the pane genuinely open? distinctive section headers the file
		// tree never shows
		const paneOpen = await cdp.evaluate(`(() => {
			const t = document.body.innerText;
			return /未暂存|Unstaged|Against base|对比/.test(t);
		})()`);
		evidence.changesPaneDistinctiveHeaders = paneOpen;
		// the pane renders an inline diff preview per changed file inside
		// <diffs-container> shadow roots — innerText never pierces shadow DOM,
		// so diff content must be queried inside the shadow roots directly
		// (verified live: HELLO_WORLD/EDITED_BY_UI both present there while
		// absent from document.body.innerText)
		const shadowDiffProbe = `(() => {
			const containers = [...document.querySelectorAll('diffs-container')];
			const texts = containers.map((c) => c.shadowRoot ? (c.shadowRoot.textContent || '') : '');
			return {
				containerCount: containers.length,
				hasHelloWorld: texts.some((t) => t.includes('HELLO_WORLD')),
				hasEditedByUi: texts.some((t) => t.includes('EDITED_BY_UI')),
				hasRunMark: texts.some((t) => t.includes(${JSON.stringify(MARK)})),
			};
		})()`;
		// diff data loads asynchronously — poll until previews render
		let inlineProbe = await cdp.evaluate(shadowDiffProbe);
		const inlineDeadline = Date.now() + 8000;
		while (Date.now() < inlineDeadline && !(inlineProbe.hasEditedByUi && inlineProbe.hasHelloWorld)) {
			await sleep(500);
			inlineProbe = await cdp.evaluate(shadowDiffProbe);
		}
		evidence.inlineDiffPreviewVisible = inlineProbe.hasHelloWorld;
		evidence.inlineDiffPreviewDetail = inlineProbe;
		// the authoritative diff-content evidence is the inline preview probe
		// above: it machine-verifies that the committed original (HELLO_WORLD),
		// the UI-added line (EDITED_BY_UI) and the run marker all render in the
		// real changes pane. Clicking the file row is exercised below as a UI
		// interaction, but the product answers it by opening the file in a tab
		// and closing the pane — so its outcome is recorded informationally.
		diffOk = inlineProbe.hasEditedByUi && inlineProbe.hasHelloWorld;
		evidence.diffContentVerified = diffOk;
		const pos = await cdp.evaluate(`(() => {
			// find the hello.txt row whose ancestors include the changes-panel
			// section markers (未暂存/Unstaged), not the file tree
			const rows = [...document.querySelectorAll('div, span, a, button, [role="treeitem"]')].filter((el) => {
				if ((el.textContent || '').trim() !== 'hello.txt') return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && r.left > 100;
			});
			for (const el of rows) {
				let node = el;
				for (let depth = 0; node && depth < 14; depth += 1, node = node.parentElement) {
					const text = (node.innerText || '');
					if (/未暂存|Unstaged|Against base/.test(text)) {
						const r = el.getBoundingClientRect();
						return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), scoped: true };
					}
				}
			}
			if (rows.length > 0) {
				const r = rows[0].getBoundingClientRect();
				return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), scoped: false };
			}
			return null;
		})()`);
		if (pos) {
			await cdp.clickAt(pos.x, pos.y);
			await sleep(2500);
			const after = await cdp.evaluate(`(() => ({
				paneStillOpen: /未暂存|Unstaged/.test(document.body.innerText),
				helloTabPresent: document.body.innerText.includes('hello.txt'),
			}))()`);
			evidence.diffRowClick = {
				clicked: true,
				scopedToChangesPane: pos.scoped,
				observed: after,
				note: "product behaviour: clicking the row opens the file and the pane closes — informational, not pass/fail",
			};
			await shot("22-gitops-diff");
		} else {
			evidence.diffRowClick = { clicked: false, reason: "hello.txt row not found in changes pane" };
		}
	} catch (error) {
		evidence.diffRowClick = { clicked: false, error: String(error?.message ?? error) };
	}

	const pass = evidence.changesPane.seesHelloTxt && evidence.branch.match !== false && evidence.worktree.registeredInMainRepo;
	stepDone("gitOps", {
		status: pass ? "PASS" : "PARTIAL",
		evidence,
	});
}

// ---------------------------------------------------------------------------
// PHASE: terminal — real xterm terminal operations
// ---------------------------------------------------------------------------
async function terminalPhase() {
	const evidence = {};
	const wsPlain = workspaces.get("plain-main");
	const wt = wsPlain.hostRow.worktreePath;

	// make sure we're in the plain-main workspace
	const h = await cdp.evaluate("location.hash");
	if (!h.includes(wsPlain.workspaceId)) {
		await openWs(wsPlain);
		await cdp.waitFor(`location.hash.includes(${JSON.stringify(wsPlain.workspaceId)})`, { timeoutMs: 15000, label: "terminal phase nav" });
		await sleep(2000);
	}

	// Output verification through the host terminal.transcript API — independent
	// of xterm rendering, it proves what the PTY actually received and output.
	// (Input still goes through the real xterm UI.)
	const readTermText = async () => {
		try {
			const sessions = await hostTerminalList(wsPlain.workspaceId);
			if (!Array.isArray(sessions) || sessions.length === 0) return "";
			const parts = [];
			for (const s of sessions) {
				try {
					parts.push(await hostTerminalTranscript(s.terminalId, wsPlain.workspaceId));
				} catch {}
			}
			return parts.join("\n---\n");
		} catch {
			return "";
		}
	};
	const waitTermOutput = async (needle, timeoutMs = 9000) => {
		const deadline = Date.now() + timeoutMs;
		let text = "";
		while (Date.now() < deadline) {
			text = await readTermText();
			if (text.includes(needle)) return { seen: true, text };
			await sleep(500);
		}
		return { seen: false, text };
	};

	// --- 1. open terminal through real Ctrl+Shift+T ---
	await focusVisibleTerminal(ui).catch(() => {});
	await sendCtrlShiftT(ui);
	await sleep(3000);
	let focus = await focusVisibleTerminal(ui);
	evidence.open = { focused: focus.focused, diag: await getTerminalDiagnostics(ui) };
	if (!focus.focused) {
		// maybe the hotkey closed an existing one — toggle again
		await sendCtrlShiftT(ui);
		await sleep(2500);
		focus = await focusVisibleTerminal(ui);
		evidence.open.retried = true;
		evidence.open.focused = focus.focused;
	}
	if (!focus.focused) throw new Error("terminal did not focus after Ctrl+Shift+T");
	await shot("30-terminal-open");

	const marker1 = `TERM_OK_${RUN_ID}`;
	// cmd.exe is the shell on Windows — use cmd syntax
	await cdp.type(`echo ${marker1}> wlu_term1.txt`);
	await cdp.press("Enter");
	await sleep(1500);
	const termFile = path.join(wt, "wlu_term1.txt");
	evidence.cwdIsWorktree = {
		fileExistsInWorktree: fs.existsSync(termFile),
		workspacePath: wt,
		content: fs.existsSync(termFile) ? fs.readFileSync(termFile, "utf8").trim() : null,
	};
	if (!evidence.cwdIsWorktree.fileExistsInWorktree) {
		await shot("debug-terminal-cwd");
		throw new Error(`terminal command did not create file in worktree; cwd wrong? file=${termFile}`);
	}
	// verify NOT created in the original checkout or home
	evidence.cwdIsWorktree.notInOriginal = !fs.existsSync(path.join(P.plain, "wlu_term1.txt"));
	evidence.cwdIsWorktree.notInHome = !fs.existsSync(path.join(HOME, "wlu_term1.txt"));

	// --- 2. visible output roundtrip: echo a unique marker, verify PTY output ---
	const marker2 = `VISIBLE_${RUN_ID}_XYZ`;
	await cdp.type(`echo ${marker2}`);
	await cdp.press("Enter");
	const echoResult = await waitTermOutput(marker2);
	// rendering proof: the desktop xterm uses the WebGL addon, so glyphs are
	// GPU-rasterized and never exist in the DOM — machine proof of output is
	// the host PTY transcript, visual proof of rendering is the screenshot
	const xtermUsesCanvas = await cdp.evaluate(`(() => {
		const rows = document.querySelector('.xterm-rows');
		const canvas = document.querySelector('.xterm canvas, xterm canvas');
		return { hasCanvas: Boolean(canvas), rowsTextLen: rows ? (rows.innerText ?? '').length : 0 };
	})()`);
	evidence.visibleOutput = {
		marker: marker2,
		seen: echoResult.seen,
		channel: "host-transcript",
		xtermRenderer: xtermUsesCanvas,
		renderingProof: "screenshot 31-terminal-echo.jpg shows the marker painted in the xterm viewport",
	};
	await shot("31-terminal-echo");

	// --- 3. 中文 content roundtrip through the terminal ---
	const cnMarker = `中文测试_${RUN_ID}`;
	await cdp.type(`echo ${cnMarker}> wlu_cn.txt`);
	await cdp.press("Enter");
	await sleep(1200);
	const cnFile = path.join(wt, "wlu_cn.txt");
	evidence.chineseCommand = {
		fileExists: fs.existsSync(cnFile),
		contentHex: fs.existsSync(cnFile) ? fs.readFileSync(cnFile).toString("hex").slice(0, 80) : null,
		contentUtf8: fs.existsSync(cnFile) ? fs.readFileSync(cnFile, "utf8").trim() : null,
	};
	// cd /d into a 中文 subdirectory? create one first for the cwd-中文 test
	// (main goal: 中文 chars survive the input pipeline into the PTY)

	// --- 4. multiline / long command execution ---
	await cdp.type(`echo LINE1& echo LINE2& echo LINE3`);
	await cdp.press("Enter");
	const multiResult = await waitTermOutput("LINE3");
	evidence.multiCommand = {
		line1: multiResult.text.includes("LINE1"),
		line2: multiResult.text.includes("LINE2"),
		line3: multiResult.text.includes("LINE3"),
	};

	// --- 5. long-running command + Ctrl+C interrupt, then shell still alive ---
	await cdp.type(`ping -n 30 127.0.0.1`);
	await cdp.press("Enter");
	await sleep(2500);
	await cdp.hotkey("C", "KeyC", 67, 2); // Ctrl+C interrupt
	await sleep(1200);
	// proof the interrupt worked AND the shell survived: run a follow-up command
	const afterCtrlCMarker = `AFTER_CTRLC_${RUN_ID}`;
	await cdp.type(`echo ${afterCtrlCMarker}`);
	await cdp.press("Enter");
	const ctrlCResult = await waitTermOutput(afterCtrlCMarker);
	const transcriptCtrlC = ctrlCResult.text;
	evidence.ctrlC = {
		interruptSent: true,
		pingStarted: /ping|Pinging|正在/i.test(transcriptCtrlC),
		shellAliveAfterInterrupt: ctrlCResult.seen,
		// a full 30-ping run would print many replies; an interrupted one few
		pingReplyCount: (transcriptCtrlC.match(/TTL=|时间=|time=/gi) ?? []).length,
	};
	await shot("32-terminal-ctrlc");

	// --- 6. cwd with 中文 path: cd into 文档 dir and write a file there ---
	fs.mkdirSync(path.join(wt, "文档"), { recursive: true });
	await cdp.type(`cd 文档`);
	await cdp.press("Enter");
	await sleep(800);
	await cdp.type(`echo CN_DIR_${RUN_ID}> cn_dir_probe.txt`);
	await cdp.press("Enter");
	await sleep(1200);
	evidence.chineseCwd = {
		probeInChineseDir: fs.existsSync(path.join(wt, "文档", "cn_dir_probe.txt")),
	};
	await cdp.type(`cd ..`);
	await cdp.press("Enter");
	await sleep(600);

	// --- 7. host-side terminal session state (independent verification) ---
	const termList1 = await hostTerminalList(wsPlain.workspaceId);
	evidence.hostSessions = {
		count: Array.isArray(termList1) ? termList1.length : null,
		sessions: Array.isArray(termList1)
			? termList1.map((s) => ({ terminalId: s.terminalId, title: s.title, exited: s.exited, attached: s.attached }))
			: null,
	};

	// --- 8. close the terminal tab (Ctrl+Shift+W) then reopen ---
	const before = await getTerminalDiagnostics(ui);
	const sessionsBeforeClose = await hostTerminalList(wsPlain.workspaceId);
	await sendCtrlShiftW(ui);
	await sleep(1500);
	const afterClose = await getTerminalDiagnostics(ui);
	evidence.closeReopen = {
		visibleBefore: before.visibleXtermCount,
		visibleAfterClose: afterClose.visibleXtermCount,
		hostSessionsBeforeClose: Array.isArray(sessionsBeforeClose) ? sessionsBeforeClose.length : null,
	};
	await shot("33-terminal-closed");
	// reopen
	await sendCtrlShiftT(ui);
	await sleep(3000);
	const afterReopen = await getTerminalDiagnostics(ui);
	evidence.closeReopen.visibleAfterReopen = afterReopen.visibleXtermCount;
	const focusReopen = await focusVisibleTerminal(ui);
	evidence.closeReopen.focusedAfterReopen = focusReopen.focused;
	// type a probe — the terminal must accept input and produce output
	const marker3 = `REOPEN_${RUN_ID}`;
	await cdp.type(`echo ${marker3}`);
	await cdp.press("Enter");
	const reopenResult = await waitTermOutput(marker3);
	evidence.closeReopen.sessionAliveAfterReopen = reopenResult.seen;
	// same PTY or fresh session? old markers present => session survived parking
	evidence.closeReopen.oldMarkersPresent = reopenResult.text.includes(marker1);
	const sessionsAfterReopen = await hostTerminalList(wsPlain.workspaceId);
	evidence.closeReopen.hostSessionsAfterReopen = Array.isArray(sessionsAfterReopen) ? sessionsAfterReopen.length : null;
	await shot("34-terminal-reopened");

	// --- 9. second terminal: Ctrl+Shift+T again, verify 2 independent sessions ---
	const sessionsBeforeSecond = Array.isArray(sessionsAfterReopen) ? sessionsAfterReopen.length : null;
	await sendCtrlShiftT(ui);
	await sleep(3000);
	const diag2 = await getTerminalDiagnostics(ui);
	const sessionsAfterSecond = await hostTerminalList(wsPlain.workspaceId);
	const marker4 = `TERM2_${RUN_ID}`;
	await focusVisibleTerminal(ui);
	await cdp.type(`echo ${marker4}> wlu_term2.txt`);
	await cdp.press("Enter");
	await sleep(1500);
	evidence.multi = {
		term2FileExists: fs.existsSync(path.join(wt, "wlu_term2.txt")),
		xtermCount: diag2.xterms.length,
		hostSessionsBefore: sessionsBeforeSecond,
		hostSessionsAfter: Array.isArray(sessionsAfterSecond) ? sessionsAfterSecond.length : null,
		sessionCountIncreased: Array.isArray(sessionsAfterSecond) && sessionsBeforeSecond !== null ? sessionsAfterSecond.length > sessionsBeforeSecond : null,
	};

	// --- 10. terminal cleanup verification at host level ---
	const termList2 = await hostTerminalList(wsPlain.workspaceId);
	evidence.finalHostSessions = Array.isArray(termList2)
		? termList2.map((s) => ({ terminalId: s.terminalId, title: s.title, exited: s.exited, attached: s.attached }))
		: null;

	// cleanup probe files
	for (const f of ["wlu_term1.txt", "wlu_term2.txt", "wlu_cn.txt", path.join("文档", "cn_dir_probe.txt")]) {
		fs.rmSync(path.join(wt, f), { force: true });
	}

	const pass =
		evidence.cwdIsWorktree.fileExistsInWorktree &&
		evidence.cwdIsWorktree.notInOriginal &&
		evidence.visibleOutput.seen &&
		evidence.closeReopen.sessionAliveAfterReopen;
	stepDone("terminal", { status: pass ? "PASS" : "PARTIAL", evidence });
}

// ---------------------------------------------------------------------------
// PHASE: coder — Yanhuo Coder loopback through the real chat UI
// ---------------------------------------------------------------------------
async function chatHostCall(procedure, input, method = "POST") {
	return await hostTrpcCall(localManifest.endpoint, localHeaders, procedure, input, method, "/chat-v3/trpc/");
}

// Adapted from tools/level4-desktop/rc-packaged-e2e.mjs — the composer agent /
// model picker is a tabbed panel: button[data-footer-label] trigger,
// [role="tablist"] with one tab per agent, [role="tabpanel"] rows of models.
async function selectYanhuoCoderInComposer() {
	const visiblePickerTrigger = async () =>
		await cdp.evaluate(`(() => {
			const visible = (el) => {
				const r = el.getBoundingClientRect();
				return r.width > 3 && r.height > 3 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
			};
			// The ModePicker and ModelPicker are both button[data-footer-label] in
			// the same composer row, so vertical ordering cannot tell them apart.
			// The mode pill always shows a known permission-mode title — exclude it.
			const MODE_TITLES = /^(完全访问|Full access|请求批准|Ask for approval|为我批准|Approve for me|批准编辑|Approve edits)(\\n|$)/;
			const triggers = [...document.querySelectorAll('button[data-footer-label]')]
				.filter(visible)
				.map((el) => {
					const r = el.getBoundingClientRect();
					return {
						x: r.left + r.width / 2,
						y: r.top + r.height / 2,
						text: (el.innerText ?? '').trim().slice(0, 100),
						title: el.getAttribute('title') ?? '',
						top: Math.round(r.top),
						isMode: MODE_TITLES.test((el.innerText ?? '').trim()),
					};
				});
			const nonMode = triggers.filter((t) => !t.isMode).sort((a, b) => b.top - a.top);
			return nonMode[0] ?? null;
		})()`);
	const panelState = async () =>
		await cdp.evaluate(`(() => {
			const visible = (el) => {
				const r = el.getBoundingClientRect();
				return r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
			};
			const labelOf = (el) => [
				(el.innerText ?? '').trim(),
				el.getAttribute('aria-label') ?? '',
				el.getAttribute('title') ?? '',
			].filter(Boolean).join(' | ');
			const tablist = [...document.querySelectorAll('[role="tablist"]')].find(visible);
			const tabs = tablist ? [...tablist.querySelectorAll('[role="tab"]')].filter(visible).map((el) => {
				const r = el.getBoundingClientRect();
				return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: labelOf(el).slice(0, 140), selected: el.getAttribute('aria-selected') };
			}) : [];
			const yanhuoTab = tabs.find((tab) => /yanhuo|烟火/i.test(tab.label)) ?? null;
			return { hasTablist: Boolean(tablist), tabs, yanhuoTab };
		})()`);

	let trigger = null;
	for (let i = 0; i < 40 && !trigger; i += 1) {
		trigger = await visiblePickerTrigger();
		if (!trigger) await sleep(250);
	}
	if (!trigger) return { ok: false, stage: "footer-picker-not-visible" };
	await cdp.clickAt(trigger.x, trigger.y);
	let panel = null;
	for (let i = 0; i < 24; i += 1) {
		panel = await panelState();
		if (panel?.hasTablist) break;
		await sleep(200);
	}
	if (!panel?.hasTablist) {
		await cdp.press("Escape").catch(() => {});
		return { ok: false, stage: "model-panel-not-open", trigger };
	}
	if (!panel.yanhuoTab) {
		await cdp.press("Escape").catch(() => {});
		return { ok: false, stage: "yanhuo-tab-missing", tabs: panel.tabs };
	}

	let rowState = null;
	for (let i = 0; i < 60; i += 1) {
		const yanhuoSelected = (rowState?.selectedTab ?? []).some((tab) => /yanhuo|烟火/i.test(tab.label));
		if (i === 0 || !rowState?.hasPanel || !yanhuoSelected) {
			let currentPanel = await panelState();
			if (!currentPanel?.hasTablist) {
				const freshTrigger = await visiblePickerTrigger();
				if (freshTrigger) await cdp.clickAt(freshTrigger.x, freshTrigger.y);
				await sleep(350);
				currentPanel = await panelState();
			}
			if (currentPanel?.yanhuoTab) {
				// atomic click: the tab strip can scroll/shift, making captured
				// coordinates stale before the CDP input events land
				await cdp.evaluate(`(() => {
					const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
					const tab = [...document.querySelectorAll('[role="tab"]')].filter(vis).find((el) => /yanhuo|烟火/i.test((el.getAttribute('aria-label') ?? '') + (el.innerText ?? '')));
					if (tab) { tab.click(); return true; }
					return false;
				})()`);
			}
			await sleep(i === 0 ? 800 : 500);
		}
		rowState = await cdp.evaluate(`(() => {
			const visible = (el) => {
				const r = el.getBoundingClientRect();
				return r.width > 10 && r.height > 8 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
			};
			const panel = [...document.querySelectorAll('[role="tabpanel"]')].find(visible);
			if (!panel) return { hasPanel: false, rows: [] };
			const rows = [...panel.querySelectorAll('[role="menuitem"]')]
				.filter((el) => visible(el) && el.getAttribute('aria-disabled') !== 'true')
				.map((el) => {
					const r = el.getBoundingClientRect();
					return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (el.innerText ?? el.textContent ?? '').trim().slice(0, 160) };
				});
			const selectedTab = [...document.querySelectorAll('[role="tab"]')]
				.filter(visible)
				.map((el) => ({
					label: [(el.innerText ?? '').trim(), el.getAttribute('aria-label') ?? '', el.getAttribute('title') ?? ''].filter(Boolean).join(' | '),
					selected: el.getAttribute('aria-selected'),
				}))
				.filter((tab) => tab.selected === 'true');
			const container = panel.parentElement;
			const loading = Boolean(container?.querySelector('.animate-spin')) || /Loading\.\.\.|加载中\.\.\./i.test(container?.innerText ?? '');
			return { hasPanel: true, rows, selectedTab, loading, panelText: (panel.innerText ?? '').slice(0, 300) };
		})()`);
		const yanhuoNow = (rowState?.selectedTab ?? []).some((tab) => /yanhuo|烟火/i.test(tab.label));
		if (rowState?.rows?.length && yanhuoNow && !rowState?.loading) break;
		await sleep(250);
	}

	const row = rowState?.rows?.find((candidate) => candidate.text.includes("mock-model-v3")) ?? null;
	if (!row) {
		await cdp.press("Escape").catch(() => {});
		return {
			ok: false,
			stage: "mock-model-row-missing",
			rowState: rowState
				? {
						hasPanel: rowState.hasPanel,
						rows: (rowState.rows ?? []).map((r) => r.text).slice(0, 12),
						selectedTab: rowState.selectedTab,
						loading: rowState.loading,
						panelText: rowState.panelText,
					}
				: null,
		};
	}
	// Atomic find+click: row coordinates captured in an earlier evaluate go
	// stale because the model list re-renders while runtime rows load — a
	// coordinate click then misses the panel entirely. Prefer the dedicated
	// model row over the Default row so the exact model is exercised.
	const atomicClick = await cdp.evaluate(`(() => {
		const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
		const panel = [...document.querySelectorAll('[role="tabpanel"]')].filter(vis)[0];
		if (!panel) return { error: 'panel gone before click' };
		const rows = [...panel.querySelectorAll('[role="menuitem"]')].filter((el) => vis(el) && el.getAttribute('aria-disabled') !== 'true');
		const row = rows.find((el) => (el.innerText ?? '').trim().startsWith('mock-model-v3'))
			?? rows.find((el) => (el.innerText ?? '').includes('mock-model-v3'));
		if (!row) return { error: 'row vanished before click' };
		const text = (row.innerText ?? '').trim().slice(0, 80);
		row.click();
		return { clicked: true, text };
	})()`);
	if (!atomicClick?.clicked) {
		await cdp.press("Escape").catch(() => {});
		return { ok: false, stage: "row-atomic-click-failed", atomicClick };
	}
	await sleep(1500);

	// agent switch may surface a "Start fresh/重新开始" confirm dialog
	const confirmation = await cdp.evaluate(`(() => {
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0;
		};
		const dialogs = [...document.querySelectorAll('[role="alertdialog"], [role="dialog"]')].filter(visible);
		for (const dialog of dialogs) {
			const button = [...dialog.querySelectorAll('button')].filter(visible).find((el) => /(Start fresh|重新开始)/i.test((el.innerText ?? '').trim()));
			if (button) {
				const r = button.getBoundingClientRect();
				return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (button.innerText ?? '').trim().slice(0, 100) };
			}
		}
		return null;
	})()`);
	if (confirmation) {
		await cdp.clickAt(confirmation.x, confirmation.y);
		await sleep(800);
	}
	return { ok: true, row: atomicClick.text, confirmation };
}

async function focusChatComposer() {
	const pos = await cdp.evaluate(`(() => {
		const ed = [...document.querySelectorAll('[contenteditable="true"], textarea')].find((e) => {
			if (e.classList.contains('cm-content') || e.classList.contains('xterm-helper-textarea')) return false;
			const r = e.getBoundingClientRect();
			return r.width > 120 && r.height > 18;
		});
		if (!ed) return null;
		const r = ed.getBoundingClientRect();
		return { x: Math.round(r.x + Math.min(r.width / 2, 120)), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (!pos) throw new Error("chat composer not found");
	await cdp.clickAt(pos.x, pos.y);
	await sleep(250);
}

async function sendChatMessage(text) {
	// A typed message can silently vanish (composer not focused, busy state).
	// Verify the user row actually renders in the transcript; retry otherwise.
	for (let attempt = 0; attempt < 3; attempt++) {
		await focusChatComposer();
		await cdp.type(text);
		await sleep(250);
		await cdp.press("Enter");
		const deadline = Date.now() + 6000;
		while (Date.now() < deadline) {
			const sent = await cdp.evaluate(`(() => {
				const needle = ${JSON.stringify(text)};
				// the composer must be empty (message consumed) AND the text present somewhere
				const ed = [...document.querySelectorAll('[contenteditable="true"], textarea')].find((e) => {
					if (e.classList.contains('cm-content') || e.classList.contains('xterm-helper-textarea')) return false;
					const r = e.getBoundingClientRect();
					return r.width > 120 && r.height > 18;
				});
				const composerText = ed ? (ed.innerText ?? ed.value ?? '') : '';
				const bodyHas = (document.body.innerText ?? '').includes(needle);
				return { composerHasNeedle: composerText.includes(needle), bodyHas };
			})()`);
			if (!sent.composerHasNeedle && sent.bodyHas) return;
			await sleep(400);
		}
		logStep(`sendChatMessage attempt ${attempt + 1} did not confirm — retrying`);
	}
	throw new Error(`chat message never appeared in transcript after 3 attempts: ${text.slice(0, 60)}`);
}

async function waitChatText(needle, { timeoutMs = 30000, label } = {}) {
	return await cdp.waitFor(`(document.body?.innerText || '').includes(${JSON.stringify(needle)})`, {
		timeoutMs,
		intervalMs: 400,
		label: label ?? `chat shows ${needle.slice(0, 50)}`,
	});
}

// Find and click an approval option button in the visible transcript.
// kind: "allow" clicks the Allow once primary; "deny" clicks Deny.
// Uses atomic in-page element.click() — transcript rows shift as streaming
// content renders above them, so coordinate clicks can land stale.
async function respondToApproval(kind) {
	const deadline = Date.now() + 30000;
	let lastButtons = [];
	while (Date.now() < deadline) {
		const result = await cdp.evaluate(`(() => {
			const wantDeny = ${kind === "deny"};
			const buttons = [...document.querySelectorAll('button')].filter((b) => {
				const r = b.getBoundingClientRect();
				return r.width > 20 && r.height > 12 && !b.closest('[inert]');
			});
			const labels = buttons.map((b) => (b.innerText || '').trim());
			const findBtn = (re) => buttons.find((b) => re.test((b.innerText || '').trim()) && re.test(b.getAttribute('title') || (b.innerText || '')));
			const target = wantDeny
				? (findBtn(/^Deny$/) ?? findBtn(/deny|拒绝/i))
				: (findBtn(/^Allow once$/) ?? findBtn(/allow once|允许一次|允许$/i) ?? findBtn(/^Allow/));
			if (!target) return { labels: labels.filter((l) => l && l.length < 60).slice(-30) };
			const text = (target.innerText || '').trim();
			target.click();
			return { clicked: true, text };
		})()`);
		if (result?.clicked) {
			return { clicked: true, text: result.text };
		}
		lastButtons = result?.labels ?? [];
		await sleep(500);
	}
	throw new Error(`approval button for ${kind} never appeared; visible buttons=${JSON.stringify(lastButtons)}`);
}

async function openFreshChatTab() {
	// Ctrl+Alt+Shift+J opens a new native chat tab in the workspace
	await sendChatHotkey(ui);
	await sleep(2000);
	await cdp.waitFor(
		`(() => {
			const ed = [...document.querySelectorAll('[contenteditable="true"], textarea')].find((e) => {
				if (e.classList.contains('cm-content') || e.classList.contains('xterm-helper-textarea')) return false;
				const r = e.getBoundingClientRect();
				return r.width > 120 && r.height > 18;
			});
			return Boolean(ed);
		})()`,
		{ timeoutMs: 20000, intervalMs: 300, label: "chat composer visible" },
	);
}

async function listChatSessions(workspaceId) {
	try {
		const result = await chatHostCall("listSessions", { workspaceId }, "GET");
		return Array.isArray(result) ? result : (result?.sessions ?? []);
	} catch (error) {
		logStep(`listSessions failed: ${error.message}`);
		return [];
	}
}

async function coderPhase() {
	const evidence = {};
	const wsPlain = workspaces.get("plain-main");
	const wt = wsPlain.hostRow.worktreePath;

	// make sure we're in plain-main
	const h0 = await cdp.evaluate("location.hash");
	if (!h0.includes(wsPlain.workspaceId)) {
		await openWs(wsPlain);
		await cdp.waitFor(`location.hash.includes(${JSON.stringify(wsPlain.workspaceId)})`, { timeoutMs: 15000, label: "coder nav" });
		await sleep(2000);
	}

	const sessionsBefore = await listChatSessions(wsPlain.workspaceId);
	const beforeIds = new Set(sessionsBefore.map((s) => s.id || s.sessionId));

	// --- 1. open chat + select Yanhuo Coder with the loopback mock model ---
	await openFreshChatTab();
	await shot("40-coder-chat-open");
	const selection = await selectYanhuoCoderInComposer();
	evidence.agentSelection = selection;
	logStep(`agent selection: ${JSON.stringify(selection).slice(0, 300)}`);
	await shot("41-coder-agent-selected");
	if (!selection.ok) throw new Error(`Yanhuo Coder selection failed: ${JSON.stringify(selection).slice(0, 800)}`);

	// verify the composer really ended up on the loopback mock — a silent
	// wrong-agent/wrong-model selection must fail here, not downstream
	const verifyDeadline = Date.now() + 15000;
	let composerState = null;
	while (Date.now() < verifyDeadline) {
		composerState = await cdp.evaluate(`(() => {
			const pills = [...document.querySelectorAll('button[data-footer-label]')].map((el) => (el.innerText ?? '').trim().replace(/\\s+/g, ' ').slice(0, 80));
			const statusbar = document.body.innerText.includes('wlu-loopback-mock');
			const paneTitles = [...document.querySelectorAll('button, div, span')]
				.filter((el) => {
					const r = el.getBoundingClientRect();
					return r.width > 30 && r.height > 8 && r.top < 120 && (el.innerText ?? '').trim().length < 40;
				})
				.map((el) => (el.innerText ?? '').trim())
				.filter((t) => /coder|claude|烟火|yanhuo/i.test(t))
				.slice(0, 5);
			return { pills, loopbackInStatusbar: statusbar, paneTitles: [...new Set(paneTitles)] };
		})()`);
		if (composerState.loopbackInStatusbar || composerState.pills.some((p) => p.includes("mock-model-v3"))) break;
		await sleep(500);
	}
	evidence.composerAfterSelection = composerState;
	if (!composerState.loopbackInStatusbar && !composerState.pills.some((p) => p.includes("mock-model-v3"))) {
		throw new Error(`composer did not settle on the loopback mock after selection: ${JSON.stringify(composerState).slice(0, 400)}`);
	}

	// --- 2. REMEMBER roundtrip: first message of the fresh session ---
	const histToken = HIST_TOKEN;
	await sendChatMessage(`REMEMBER ${histToken}`);
	// independent: a new yanhuo-coder session appears on the host
	let sessionRow = null;
	let harnessSessionId = "";
	const sessDeadline = Date.now() + 60000;
	while (Date.now() < sessDeadline) {
		const sessions = await listChatSessions(wsPlain.workspaceId);
		const created = sessions
			.filter((s) => !beforeIds.has(s.id || s.sessionId))
			.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))[0];
		if (created) {
			sessionRow = created;
			if (created.harnessSessionId) harnessSessionId = created.harnessSessionId;
			if (harnessSessionId) break;
		}
		await sleep(600);
	}
	if (!sessionRow) throw new Error("no new chat session appeared on the host after sending REMEMBER");
	evidence.session = {
		chatSessionId: sessionRow.id || sessionRow.sessionId,
		harnessSessionId,
		harness: sessionRow.harness ?? null,
		agentConfigId: sessionRow.agentConfigId ?? null,
		status: sessionRow.status ?? null,
	};
	logStep(`chat session on host: ${JSON.stringify(evidence.session)}`);

	await waitChatText(`REMEMBERED:${histToken}`, { timeoutMs: 45000, label: "REMEMBERED reply streaming into UI" });
	evidence.rememberRoundtrip = { token: histToken, seen: true };
	await shot("42-coder-remembered");

	// verify streaming was real: the mock streamed in chunks — check the mock log for the request
	const mockLog = fs.existsSync(MOCK_LOG) ? fs.readFileSync(MOCK_LOG, "utf8") : "";
	evidence.mockSawRequest = {
		logLines: mockLog.trim().split("\n").filter(Boolean).length,
		sawModel: mockLog.includes("mock-model-v3"),
	};
	if (!mockLog.includes("mock-model-v3")) {
		throw new Error("loopback mock never received a request for mock-model-v3 — the CLI did not use the loopback provider");
	}

	// --- 3. CLI identity: the spawned agent process is OUR installed yanhuo.exe ---
	const cliTarget = path.join(HOME, ".yanhuo-coder", "bin", "yanhuo.exe");
	const yanhuoProcs = getProcessPathByName("yanhuo.exe");
	const ourCli = yanhuoProcs.find((p) => p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(cliTarget).toLowerCase());
	evidence.cliIdentity = {
		processes: yanhuoProcs.map((p) => ({ pid: p.ProcessId, path: p.ExecutablePath })),
		installedCliPath: cliTarget,
		installedCliRunning: Boolean(ourCli),
		runningPid: ourCli?.ProcessId ?? null,
	};
	if (!ourCli) {
		// non-fatal at this point: the CLI may exit when idle. Record and continue.
		logStep("warning: installed yanhuo.exe not currently running (may be idle-exited)");
	}

	// --- 4. history continuity across turns in the same session ---
	const histToken2 = `HIST_b${RUN_TOKEN_HEX.slice(0, 12)}`;
	await sendChatMessage(`REMEMBER ${histToken2}`);
	await waitChatText(`REMEMBERED:${histToken2}`, { timeoutMs: 45000, label: "second REMEMBERED" });
	evidence.secondTurn = { token: histToken2, seen: true };
	await shot("43-coder-second-turn");

	// CLI identity re-check while a session is definitely live — capture the
	// host-service process tree, which reveals whatever engine (builtin ACP
	// script or standalone CLI) actually runs the agent.
	const yanhuoProcs2 = getProcessPathByName("yanhuo.exe");
	const ourCli2 = yanhuoProcs2.find((p) => p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(cliTarget).toLowerCase());
	const hostPid = localManifest?.pid;
	const hostChildren = hostPid ? listChildProcessesOf(hostPid) : [];
	const childRows = hostChildren.map((p) => ({
		pid: p.ProcessId,
		name: p.Name,
		path: p.ExecutablePath ?? null,
		cmd: String(p.CommandLine ?? "").slice(0, 900),
	}));
	const agentProc = childRows.find((row) => row.cmd.includes("yanhuo-coder-acp.mjs"));
	const standaloneChild = ourCli2 ? childRows.find((row) => row.pid === ourCli2.ProcessId) : null;
	const cliIdentityPass = ENGINE_MODE === "cli" ? Boolean(ourCli2 && standaloneChild) : Boolean(agentProc);
	evidence.cliIdentityLive = {
		engineMode: ENGINE_MODE,
		processes: yanhuoProcs2.map((p) => ({ pid: p.ProcessId, path: p.ExecutablePath })),
		installedCliRunning: Boolean(ourCli2),
		runningPid: ourCli2?.ProcessId ?? null,
		runningCliPidIsHostServiceChild: Boolean(standaloneChild),
		hostServicePid: hostPid,
		hostServiceChildren: childRows,
		standaloneAgentProcess: standaloneChild
			? {
					pid: standaloneChild.pid,
					path: standaloneChild.path,
					hostedByHostService: true,
					cmdIncludesAcpMode: standaloneChild.cmd.includes(" acp"),
				}
			: null,
		builtinAgentProcess: agentProc
			? {
					pid: agentProc.pid,
					runsBundledAcpBundle: true,
					hostedByPackagedElectronBinary: Boolean(agentProc.path && path.resolve(agentProc.path).toLowerCase() === path.resolve(PACKAGED_EXE).toLowerCase()),
					cmdIncludesAcpBundle: true,
				}
			: null,
		identityPass: cliIdentityPass,
		engineNote: ENGINE_MODE === "cli"
			? "engine mode is 'cli': the desktop must spawn the installed standalone yanhuo.exe in ACP mode as a child of the packaged host-service"
			: "engine mode is 'builtin': the desktop launches resources/bin/yanhuo-coder-acp.mjs with the Electron binary as Node — no external yanhuo.exe is expected",
	};
	if (!cliIdentityPass) {
		throw new Error(`Yanhuo Coder ${ENGINE_MODE} engine identity verification failed: ${JSON.stringify({ runningPid: ourCli2?.ProcessId ?? null, hostPid, standaloneChild: Boolean(standaloneChild), builtinPid: agentProc?.pid ?? null })}`);
	}

	stepDone("coder", {
		status: evidence.rememberRoundtrip?.seen && evidence.secondTurn?.seen && evidence.mockSawRequest?.sawModel && cliIdentityPass ? "PASS" : "PARTIAL",
		evidence,
	});
}

// Switch the chat composer's permission mode to "Ask for approval" (请求批准)
// through the real mode picker — required for the tool-approval tests, since
// the default can be 完全访问 (full access), which never prompts.
//
// Event-mechanics note (hard-won): the picker is a Radix DropdownMenu whose
// trigger opens on POINTERDOWN, so a bare in-page element.click() never opens
// the menu at all, while CDP coordinate clicks race against layout shifts and
// silently miss. What works is an in-page full pointer sequence
// (pointerdown/mousedown/pointerup/mouseup/click — Radix does not check
// isTrusted), with a fresh-coordinate CDP click as fallback. Every step is
// verified before moving on.
async function ensureApprovalMode() {
	const MODE_RE = "^(完全访问|Full access|请求批准|Ask for approval|为我批准|Approve for me|批准编辑|Approve edits)$";
	// dispatches a full pointer+mouse sequence on the mode pill in-page; returns
	// the pill text or null when absent. Factored as a string so both the open
	// step and its fallback share the exact same element lookup.
	const fireFullSequenceOnPill = `(() => {
		const re = new RegExp(${JSON.stringify(MODE_RE)});
		const b = [...document.querySelectorAll('button')].find((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 10 && r.height > 10 && !x.closest('[inert]') && re.test((x.innerText || '').trim());
		});
		if (!b) return null;
		const r = b.getBoundingClientRect();
		const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
		const base = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1, clientX: cx, clientY: cy, view: window };
		b.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerType: 'mouse', isPrimary: true }));
		b.dispatchEvent(new MouseEvent('mousedown', base));
		b.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, pointerType: 'mouse', isPrimary: true }));
		b.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
		b.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
		return (b.innerText || '').trim();
	})()`;
	const readPillText = `(() => {
		const re = new RegExp(${JSON.stringify(MODE_RE)});
		const b = [...document.querySelectorAll('button')].find((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 10 && r.height > 10 && !x.closest('[inert]') && re.test((x.innerText || '').trim());
		});
		return b ? (b.innerText || '').trim() : null;
	})()`;
	const pillCenter = `(() => {
		const re = new RegExp(${JSON.stringify(MODE_RE)});
		const b = [...document.querySelectorAll('button')].find((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 10 && r.height > 10 && !x.closest('[inert]') && re.test((x.innerText || '').trim());
		});
		if (!b) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`;
	const menuItemPresent = `(() => {
		const candidates = [...document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-collection-item]')];
		return candidates.some((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 4 && r.height > 4 && /请求批准|Ask for approval/.test((x.innerText || '').trim());
		});
	})()`;
	const clickMenuItemFullSequence = `(() => {
		const candidates = [...document.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-collection-item]')];
		const el = candidates.find((x) => {
			const r = x.getBoundingClientRect();
			return r.width > 4 && r.height > 4 && /请求批准|Ask for approval/.test((x.innerText || '').trim());
		});
		if (!el) return null;
		const r = el.getBoundingClientRect();
		const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
		const base = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1, clientX: cx, clientY: cy, view: window };
		el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerType: 'mouse', isPrimary: true }));
		el.dispatchEvent(new MouseEvent('mousedown', base));
		el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, pointerType: 'mouse', isPrimary: true }));
		el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
		el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
		return (el.innerText || '').trim().slice(0, 80);
	})()`;

	// the pill renders slightly after the composer — poll for it
	let before = null;
	const pillDeadline = Date.now() + 8000;
	while (Date.now() < pillDeadline && !before) {
		before = await cdp.evaluate(readPillText);
		if (!before) await sleep(400);
	}
	if (!before) return { switched: false, reason: "mode pill not found within 8s of composer visibility" };
	if (/请求批准|Ask for approval/.test(before)) return { switched: false, already: true, text: before };

	const attempts = [];
	for (let attempt = 1; attempt <= 3; attempt++) {
		const record = { attempt };
		// strategy 1: full in-page pointer sequence on the trigger
		const firedOn = await cdp.evaluate(fireFullSequenceOnPill);
		record.triggerFired = Boolean(firedOn);
		// poll for the menu; if it never opens, strategy 2: real CDP input at
		// freshly captured coordinates (trusted events, minimal staleness window)
		let menuOpen = false;
		for (let i = 0; i < 5 && !menuOpen; i += 1) {
			await sleep(250);
			menuOpen = await cdp.evaluate(menuItemPresent);
		}
		if (!menuOpen) {
			const center = await cdp.evaluate(pillCenter);
			if (center) {
				await cdp.clickAt(center.x, center.y);
				record.cdpFallbackClick = true;
				for (let i = 0; i < 5 && !menuOpen; i += 1) {
					await sleep(250);
					menuOpen = await cdp.evaluate(menuItemPresent);
				}
			}
		}
		record.menuOpen = menuOpen;
		if (!menuOpen) {
			record.result = "menu never rendered after both strategies";
			attempts.push(record);
			await cdp.press("Escape");
			await sleep(300);
			continue;
		}
		// click the approval item with the full sequence — item selection in
		// Radix fires on click, and in-page dispatch cannot coordinate-miss
		const itemText = await cdp.evaluate(clickMenuItemFullSequence);
		record.itemText = itemText;
		await sleep(800);
		await cdp.press("Escape");
		await sleep(300);
		const after = await cdp.evaluate(readPillText);
		record.after = after;
		attempts.push(record);
		if (after && /请求批准|Ask for approval/.test(after)) {
			return { switched: true, before, after, itemText, attempts };
		}
		await cdp.press("Escape");
		await sleep(400);
	}
	const finalText = await cdp.evaluate(readPillText);
	return { switched: false, reason: "mode did not change after 3 verified attempts", before, finalText, attempts };
}

// Each ACTION_* test needs a FRESH session: the loopback mock keys the action
// off the first user message of the conversation.
async function coderToolTestsPhase() {
	const evidence = {};
	const wsPlain = workspaces.get("plain-main");
	const wt = wsPlain.hostRow.worktreePath;

	const freshSession = async () => {
		const before = new Set((await listChatSessions(wsPlain.workspaceId)).map((s) => s.id || s.sessionId));
		await openFreshChatTab();
		// the permission mode must be "Ask for approval" or tools run without
		// prompting (the default can be 完全访问/full access)
		const mode = await ensureApprovalMode();
		evidence[`modeSwitch${Object.keys(evidence).filter((k) => k.startsWith("modeSwitch")).length}`] = mode;
		const modeOk =
			mode.already === true ||
			(mode.switched === true && /请求批准|Ask for approval/.test(mode.after ?? ""));
		if (!modeOk) {
			await shot("debug-mode-switch-failed");
			throw new Error(`composer could not be switched to approval mode: ${JSON.stringify(mode).slice(0, 300)}`);
		}
		return { before };
	};
	const waitNewSession = async (before, timeoutMs = 60000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const sessions = await listChatSessions(wsPlain.workspaceId);
			const created = sessions
				.filter((s) => !before.has(s.id || s.sessionId))
				.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))[0];
			if (created?.harnessSessionId) return created;
			await sleep(500);
		}
		throw new Error("no new chat session appeared on host");
	};

	// --- A. write_file approval through the real UI: Allow once ---
	{
		const { before } = await freshSession();
		const targetRel = `wlu_agent_allow_${RUN_ID.slice(0, 8)}.txt`;
		const contentToken = `AGENT_WROTE_${RUN_ID.slice(0, 8)}`;
		await sendChatMessage(`ACTION_WRITE_ALLOW ${targetRel} ${contentToken}`);
		const session = await waitNewSession(before);
		evidence.allowSession = { id: session.id || session.sessionId, harness: session.harness ?? null };
		// approval row appears -> click "Allow once"
		const approval = await respondToApproval("allow");
		evidence.allowApprovalClick = approval;
		await shot("50-coder-approval-allow");
		// the file must appear in the worktree (written by the agent process)
		const fileDeadline = Date.now() + 20000;
		let fileContent = null;
		while (Date.now() < fileDeadline) {
			const fp = path.join(wt, targetRel);
			if (fs.existsSync(fp)) {
				fileContent = fs.readFileSync(fp, "utf8");
				break;
			}
			await sleep(400);
		}
		evidence.allowFile = {
			relPath: targetRel,
			exists: fileContent !== null,
			contentMatches: fileContent?.includes(contentToken) ?? false,
			path: path.join(wt, targetRel),
		};
		if (!evidence.allowFile.exists || !evidence.allowFile.contentMatches) {
			await shot("debug-coder-allow-file");
			throw new Error(`approved write_file did not produce ${targetRel} with expected content`);
		}
		await waitChatText(`WRITE_CONFIRMED:${targetRel}`, { timeoutMs: 30000, label: "WRITE_CONFIRMED reply" });
		evidence.allowConfirmed = true;
		await shot("51-coder-write-confirmed");
	}

	// --- B. write_file DENY through the real UI ---
	{
		const { before } = await freshSession();
		const targetRel = `wlu_agent_deny_${RUN_ID.slice(0, 8)}.txt`;
		await sendChatMessage(`ACTION_WRITE_DENY ${targetRel}`);
		await waitNewSession(before);
		const approval = await respondToApproval("deny");
		evidence.denyApprovalClick = approval;
		await shot("52-coder-approval-deny");
		await sleep(4000);
		evidence.denyFile = {
			relPath: targetRel,
			exists: fs.existsSync(path.join(wt, targetRel)),
		};
		if (evidence.denyFile.exists) {
			throw new Error(`denied write_file still created ${targetRel} — approval bypass!`);
		}
		// the CLI reports the denial back to the model; the mock replies DENY_CONFIRMED
		try {
			await waitChatText("DENY_CONFIRMED", { timeoutMs: 25000, label: "DENY_CONFIRMED reply" });
			evidence.denyConfirmed = true;
		} catch {
			evidence.denyConfirmed = false;
			logStep("note: DENY_CONFIRMED not seen — denial UX may surface differently");
		}
		await shot("53-coder-deny-result");
	}

	// --- C. run_command sysinfo through approval: verifies shell execution.
	// The bundled builtin engine executes run_command through PowerShell with an
	// explicit UTF-8 output prefix in Release-C. Probe files are decoded independently as UTF-8, never
	// assumed to be transcript text.
	{
		const { before } = await freshSession();
		const stem = `wlu_sysinfo_${RUN_ID.slice(0, 8)}`;
		await sendChatMessage(`ACTION_SYSINFO ${stem}`);
		await waitNewSession(before);
		const approval = await respondToApproval("allow");
		evidence.sysinfoApprovalClick = approval;
		await waitChatText("CMD_RESULT:", { timeoutMs: 45000, label: "CMD_RESULT reply" });
		await sleep(1500);
		const body = await cdp.evaluate("document.body.innerText");
		const probeDecoder = new TextDecoder("utf8");
		const decodeProbe = (file) => (fs.existsSync(file) ? probeDecoder.decode(fs.readFileSync(file)).replace(/^\uFEFF/, "").trim() : null);
		const cwdProbe = path.join(wt, `${stem}.cwd.txt`);
		const cjkProbe = path.join(wt, `${stem}.cjk.txt`);
		const cwdProbeText = decodeProbe(cwdProbe);
		const cjkProbeText = decodeProbe(cjkProbe);
		const normPath = (p) => String(p ?? "").replace(/\//g, "\\").replace(/\\+$/g, "").toLowerCase();
		evidence.sysinfo = {
			sawResult: body.includes("CMD_RESULT:"),
			exitZero: /exit(?: code:)? 0/.test(body),
			sawComputer: /computer=/i.test(body),
			sawEndMarker: body.includes("WLU_SYSINFO_END"),
			cwdProbe: {
				path: cwdProbe,
				exists: cwdProbeText !== null,
				decoded: cwdProbeText,
				matchesWorktree: cwdProbeText !== null && normPath(cwdProbeText) === normPath(wt),
			},
			cjkProbe: {
				path: cjkProbe,
				exists: cjkProbeText !== null,
				decoded: cjkProbeText,
				matchesExpected: cjkProbeText === "中文输出测试_WLU",
			},
			transcriptChineseMangled: !body.includes("中文输出测试"),
			excerpt: (body.match(/CMD_RESULT:[\s\S]{0,400}/) ?? [null])[0]?.slice(0, 400) ?? null,
		};
		await shot("54-coder-sysinfo");
	}

	// --- D. cancel a slow stream mid-flight through the real UI ---
	{
		const { before } = await freshSession();
		await sendChatMessage("ACTION_SLOW_STREAM");
		await waitNewSession(before);
		// wait for the first ticks to appear
		await waitChatText("STREAM_TICK_1", { timeoutMs: 30000, label: "slow stream started" });
		await shot("55-coder-streaming");
		// find the stop/cancel button — during streaming the composer send button
		// becomes a stop control
		const stopPos = await cdp.evaluate(`(() => {
			const buttons = [...document.querySelectorAll('button')].filter((b) => {
				const r = b.getBoundingClientRect();
				return r.width > 10 && r.height > 10 && !b.closest('[inert]');
			});
			const target = buttons.find((b) => {
				const aria = (b.getAttribute('aria-label') || '').toLowerCase();
				const title = (b.getAttribute('title') || '').toLowerCase();
				return /stop|取消|停止|cancel/.test(aria) || /stop|取消|停止|cancel/.test(title);
			}) ?? buttons.find((b) => b.querySelector('svg.lucide-square'));
			if (!target) return null;
			const r = target.getBoundingClientRect();
			return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), aria: target.getAttribute('aria-label'), title: target.getAttribute('title') };
		})()`);
		if (!stopPos) {
			evidence.cancel = { error: "stop button not found during streaming" };
		} else {
			await cdp.clickAt(stopPos.x, stopPos.y);
			await sleep(2500);
			// after cancel, streaming stops: tick count freezes
			const text1 = await cdp.evaluate("document.body.innerText");
			const ticks1 = (text1.match(/STREAM_TICK_(\d+)/g) ?? []).length;
			await sleep(4000);
			const text2 = await cdp.evaluate("document.body.innerText");
			const ticks2 = (text2.match(/STREAM_TICK_(\d+)/g) ?? []).length;
			evidence.cancel = {
				stopButton: { aria: stopPos.aria, title: stopPos.title },
				ticksAtCancel: ticks1,
				ticksAfterWait: ticks2,
				streamStopped: ticks2 - ticks1 <= 2,
			};
		}
		await shot("56-coder-cancelled");
	}

	const sysinfoTranscriptOk = evidence.sysinfo?.transcriptChineseMangled === false;
	const sysinfoOk =
		evidence.sysinfo?.sawResult &&
		evidence.sysinfo?.exitZero &&
		evidence.sysinfo?.sawEndMarker &&
		evidence.sysinfo?.cwdProbe?.matchesWorktree &&
		evidence.sysinfo?.cjkProbe?.matchesExpected &&
		sysinfoTranscriptOk;
	stepDone("coderToolTests", {
		status: evidence.allowConfirmed && evidence.denyFile?.exists === false && sysinfoOk && evidence.cancel?.streamStopped ? "PASS" : "PARTIAL",
		evidence,
	});
}

// ---------------------------------------------------------------------------
// PHASE: relaunch — close the app, relaunch, verify restoration
// ---------------------------------------------------------------------------
async function relaunchPhase() {
	const evidence = {};
	const wsPlain = workspaces.get("plain-main");

	// capture pre-close state
	const sessionsBefore = await listChatSessions(wsPlain.workspaceId);
	evidence.sessionsBeforeRelaunch = sessionsBefore.length;

	// close the packaged app
	logStep("closing packaged Electron for relaunch test...");
	const electronPid = electronProc?.pid;
	try {
		electronProc?.kill();
	} catch {}
	if (electronPid) {
		const children = listChildProcessesOf(electronPid);
		for (const child of children) killTree(child.ProcessId);
		killTree(electronPid);
	}
	try {
		cdp.close();
	} catch {}
	cdp = null;
	// controld/host-service can outlive the electron parent as orphans — kill
	// anything harness-owned so the relaunch does not collide on port 4881
	await sleep(1500);
	for (const p of getProcessPathByName("controld.exe")) {
		if (String(p.CommandLine ?? "").includes(TEST_ROOT)) killTree(p.ProcessId);
	}
	try {
		cleanupPackagedHelperProcesses();
	} catch {}
	// wait for control port to be released
	await waitPort(CONTROL_PORT, "controld shutdown", 20000, false);
	evidence.closedCleanly = true;

	// relaunch — the token persists in the isolated profile, so the app must
	// boot straight into the authenticated shell without sign-in
	await launchPhase("launch2");
	await cdp.waitFor(
		`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null`,
		{ timeoutMs: 60000, intervalMs: 400, label: "relaunch authenticated shell" },
	);
	evidence.relaunchShellReached = true;
	await shot("60-relaunch-shell");

	// local manifest may have been rewritten — refresh
	const mfDeadline = Date.now() + 30000;
	localManifest = null;
	while (Date.now() < mfDeadline) {
		localManifest = readLocalHostManifest();
		if (localManifest) break;
		await sleep(400);
	}
	if (!localManifest) throw new Error("local host manifest missing after relaunch");
	localHeaders = {
		Authorization: `Bearer ${localManifest.secret}`,
		"x-superset-host-secret": localManifest.secret,
	};

	const projectsAfter = await hostCallWhenReady("project.list", hostProjectList);
	const wsAfter = await hostCallWhenReady("workspace.list", hostWorkspaceList);
	evidence.persistence = {
		projectCount: Array.isArray(projectsAfter) ? projectsAfter.length : null,
		workspaceCount: Array.isArray(wsAfter) ? wsAfter.length : null,
		plainWorkspacePresent: Array.isArray(wsAfter) ? wsAfter.some((w) => w.id === wsPlain.workspaceId) : false,
	};
	if (!evidence.persistence.plainWorkspacePresent) {
		throw new Error("plain-main workspace missing from host after relaunch");
	}

	const sessionsAfter = await hostCallWhenReady("chat sessions", () => listChatSessions(wsPlain.workspaceId));
	evidence.sessionsAfterRelaunch = sessionsAfter.length;
	evidence.sessionsPersisted = sessionsAfter.length >= evidence.sessionsBeforeRelaunch;

	// open the workspace through the sidebar; chat pane should restore
	await openWs(wsPlain);
	await cdp.waitFor(`location.hash.includes(${JSON.stringify(wsPlain.workspaceId)})`, { timeoutMs: 15000, label: "relaunch open workspace" });
	await sleep(4000);
	await shot("61-relaunch-workspace");

	// transcript restore: the REMEMBERED token from before relaunch should be
	// visible in the restored chat tab (layout restore) — if the chat tabs did
	// not auto-restore, open the chat history through the pane and verify there.
	const histToken = HIST_TOKEN;
	let transcriptVisible = await cdp.evaluate(`(document.body?.innerText || '').includes(${JSON.stringify(`REMEMBERED:${histToken}`)})`);
	evidence.transcriptRestoredImmediately = transcriptVisible;
	if (!transcriptVisible) {
		// the layout restores the session TABS but not necessarily with the
		// REMEMBER session active — its tab is titled after the first message
		// (REMEMBER HIST_… → truncated "REME…"). Activating that tab is the
		// direct real-UI path to the restored transcript.
		const tabClicked = await cdp.evaluate(`(() => {
			const candidates = [...document.querySelectorAll('[role="tab"], button, div')].filter((el) => {
				const r = el.getBoundingClientRect();
				if (!(r.width > 20 && r.width < 220 && r.height > 8 && r.height < 60 && r.top < 60)) return false;
				const label = (el.getAttribute('title') || '') + '|' + (el.getAttribute('aria-label') || '') + '|' + (el.innerText || '');
				return /REMEMBER/i.test(label);
			});
			// pick the innermost (smallest) match to hit the tab itself
			candidates.sort((a, b) => {
				const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
				return ra.width * ra.height - rb.width * rb.height;
			});
			const tab = candidates[0];
			if (!tab) return null;
			tab.click();
			return (tab.innerText || tab.getAttribute('title') || '').trim().slice(0, 60);
		})()`);
		if (tabClicked) {
			evidence.transcriptTabActivated = tabClicked;
			await sleep(2500);
			transcriptVisible = await cdp.evaluate(`(document.body?.innerText || '').includes(${JSON.stringify(`REMEMBERED:${histToken}`)})`);
		}
	}
	if (!transcriptVisible) {
		// last resort: open chat history through the chat pane title menu
		try {
			await openChatSessionThroughHistoryUi(histToken);
			transcriptVisible = await cdp.evaluate(`(document.body?.innerText || '').includes(${JSON.stringify(`REMEMBERED:${histToken}`)})`);
			evidence.transcriptOpenedThroughHistory = transcriptVisible;
		} catch (error) {
			evidence.historyOpenError = String(error?.message ?? error).slice(0, 300);
		}
	}
	evidence.transcriptVisible = transcriptVisible;
	await shot("62-relaunch-transcript");

	stepDone("relaunch", {
		status: evidence.relaunchShellReached && evidence.persistence.plainWorkspacePresent && evidence.sessionsPersisted ? "PASS" : "PARTIAL",
		evidence,
	});
}

// Open an existing chat session through the chat pane title menu → search.
async function openChatSessionThroughHistoryUi(visibleNeedle) {
	let chatTrigger = await cdp.evaluate(`(() => {
		const buttons = [...document.querySelectorAll('button')].map((b) => {
			const r = b.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: r.width, height: r.height, top: r.top, text: (b.innerText || '').trim() };
		}).filter((b) => b.width > 18 && b.height > 10 && b.top > 20 && b.top < 145 && /^(Chat|聊天|Yanhuo Coder|Claude Code)/i.test(b.text));
		return buttons[0] ?? null;
	})()`);
	if (!chatTrigger) throw new Error("chat pane title menu trigger not found");
	await cdp.clickAt(chatTrigger.x, chatTrigger.y);
	await cdp.waitFor(
		`[...document.querySelectorAll('[role="menuitem"]')].some((el) => (el.innerText || '').includes('Search all chats') || (el.innerText || '').includes('搜索所有聊天'))`,
		{ timeoutMs: 8000, label: "chat title dropdown menu" },
	);
	const searchItem = await cdp.evaluate(`(() => {
		const el = [...document.querySelectorAll('[role="menuitem"]')].find((item) => (item.innerText || '').includes('Search all chats') || (item.innerText || '').includes('搜索所有聊天'));
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
	})()`);
	await cdp.clickAt(searchItem.x, searchItem.y);
	await cdp.waitFor(
		`(() => {
			const input = [...document.querySelectorAll('input')].find((el) => {
				const r = el.getBoundingClientRect();
				const label = (el.getAttribute('aria-label') || '') + '|' + (el.getAttribute('placeholder') || '');
				return r.width > 80 && r.height > 12 && (label.includes('Search chats') || label.includes('搜索聊天'));
			});
			return Boolean(input);
		})()`,
		{ timeoutMs: 8000, label: "chat history search input" },
	);
	const inputPos = await cdp.evaluate(`(() => {
		const input = [...document.querySelectorAll('input')].find((el) => {
			const r = el.getBoundingClientRect();
			const label = (el.getAttribute('aria-label') || '') + '|' + (el.getAttribute('placeholder') || '');
			return r.width > 80 && r.height > 12 && (label.includes('Search chats') || label.includes('搜索聊天'));
		});
		if (!input) return null;
		const r = input.getBoundingClientRect();
		return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
	})()`);
	await cdp.clickAt(inputPos.x, inputPos.y);
	await cdp.type("REMEMBERED");
	await sleep(1800);
	const resultPos = await cdp.evaluate(`(() => {
		const needle = ${JSON.stringify(visibleNeedle)};
		const els = [...document.querySelectorAll('[role="option"], [role="menuitem"], div, button')];
		for (const el of els) {
			if ((el.innerText || '').includes(needle) || (el.innerText || '').includes('REMEMBERED')) {
				const r = el.getBoundingClientRect();
				if (r.width > 60 && r.height > 14) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			}
		}
		return null;
	})()`);
	if (!resultPos) throw new Error("chat history search produced no clickable result");
	await cdp.clickAt(resultPos.x, resultPos.y);
	await sleep(2500);
}

// ---------------------------------------------------------------------------
// main orchestrator
// ---------------------------------------------------------------------------
async function main() {
	writeHarnessChainOfCustody();
	openHarnessLog();
	const onlyPhases = process.argv.includes("--phases")
		? process.argv[process.argv.indexOf("--phases") + 1]?.split(",") ?? null
		: null;
	const should = (name) => !onlyPhases || onlyPhases.includes(name);
	logStep(`wlu-harness run ${RUN_ID} — test root ${TEST_ROOT}`);

	const fatal = [];
	const runPhase = async (name, fn, { fatalOnError = true } = {}) => {
		if (!should(name)) {
			logStep(`skipping phase ${name} (not in --phases)`);
			return;
		}
		try {
			await fn();
		} catch (error) {
			if (!report.steps[name]) stepFail(name, error);
			else if (report.steps[name].status !== "FAIL") stepFail(name, error, { priorPartial: report.steps[name] });
			if (fatalOnError) {
				fatal.push(name);
				throw error;
			}
			logStep(`phase ${name} failed but is non-fatal — continuing`);
		}
	};

	try {
		await runPhase("setup", setupPhase);
		await runPhase("launch", () => launchPhase("launch1"));
		await runPhase("signin", signinPhase);
		await runPhase("importProjects", importProjectsPhase);
		await runPhase("fileOps", fileOpsPhase, { fatalOnError: false });
		await runPhase("gitOps", gitOpsPhase, { fatalOnError: false });
		await runPhase("terminal", terminalPhase, { fatalOnError: false });
		await runPhase("coder", coderPhase, { fatalOnError: false });
		await runPhase("coderToolTests", coderToolTestsPhase, { fatalOnError: false });
		await runPhase("relaunch", relaunchPhase, { fatalOnError: false });
	} catch (error) {
		logStep(`harness aborted: ${error?.message ?? error}`);
		report.abortReason = String(error?.message ?? error).slice(0, 500);
	} finally {
		// final summary + cleanup
		const summary = {};
		for (const [name, step] of Object.entries(report.steps)) {
			summary[name] = step.status;
		}
		report.summary = summary;
		const passCount = Object.values(summary).filter((s) => s === "PASS").length;
		const failCount = Object.values(summary).filter((s) => s === "FAIL").length;
		const partialCount = Object.values(summary).filter((s) => s === "PARTIAL").length;
		report.overall = failCount === 0 && partialCount === 0 ? "PASS" : failCount > 0 ? "FAIL" : "PARTIAL";
		report.finishedAt = new Date().toISOString();
		flushReport();

		logStep(`harness finished: overall=${report.overall} pass=${passCount} partial=${partialCount} fail=${failCount}`);
		if (process.env.WLU_NO_TEARDOWN === "1") {
			logStep("WLU_NO_TEARDOWN=1 — leaving app, host, controld and mock running for interactive probing");
			report.cleanup = { skipped: true, at: new Date().toISOString() };
			flushReport();
			return;
		}
		logStep("cleaning up processes...");
		try {
			if (electronProc?.pid) {
				for (const child of listChildProcessesOf(electronProc.pid)) killTree(child.ProcessId);
				killTree(electronProc.pid);
			}
		} catch {}
		try {
			cleanupPackagedHelperProcesses();
		} catch {}
		try {
			if (mockProc?.pid) killTree(mockProc.pid);
		} catch {}
		report.cleanup = { attempted: true, at: new Date().toISOString() };
		flushReport();
	}
}

main().catch((error) => {
	console.error(`[wlu-harness] fatal: ${error?.stack ?? error}`);
	report.fatalError = String(error?.stack ?? error).slice(0, 3000);
	flushReport();
	process.exitCode = 1;
});
