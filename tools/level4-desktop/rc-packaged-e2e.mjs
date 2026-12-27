import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectCdp, sanitize } from "./cdp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const RUN_ID = process.env.RC_RUN_ID || crypto.randomBytes(4).toString("hex");
const DEFAULT_RC_DIR = path.join(
	REPO_ROOT,
	"paradev-build",
	"apps",
	"desktop",
	".cache",
	"yanhuo-electron-rc-20261220",
);
const RC_DIR = process.env.RC_DIR ? path.resolve(process.env.RC_DIR) : DEFAULT_RC_DIR;
const PACKAGED_EXE = path.join(RC_DIR, "release", "win-unpacked", "YanhuoRemote.exe");
const EXPECTED_CONTROLD = path.join(
	RC_DIR,
	"release",
	"win-unpacked",
	"resources",
	"resources",
	"bin",
	"controld.exe",
);
const EVIDENCE_DIR = process.env.RC_EVIDENCE_DIR
	? path.resolve(process.env.RC_EVIDENCE_DIR)
	: path.join(REPO_ROOT, "docs", "rc-final-evidence", RUN_ID);
const SHOTS_DIR = path.join(EVIDENCE_DIR, "screenshots");
const MOCK_LOG = path.join(EVIDENCE_DIR, "mock-model-requests.jsonl");
const REPORT_PATH = path.join(EVIDENCE_DIR, "rc-final-e2e-report.json");

const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const TEST_ROOT = path.join(LOCALAPPDATA, "YanhuoRcPhase4");
const HOME = path.join(TEST_ROOT, "home");
const LOGS_DIR = path.join(TEST_ROOT, "logs");
const PROJECT_A_SRC = path.join(TEST_ROOT, "project-a-src");
const SOURCE_L4_YANHUO = path.join(LOCALAPPDATA, "YanhuoLevel4Test", "home", ".yanhuo");

const CDP_PORT = 19222;
const CONTROL_PORT = 4881;
const MOCK_PORT = 47891;
const HOP1_PORT = 39475;
const SSH_BIN = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
const SSH_CONFIG = path.join(os.homedir(), ".ssh", "config");
const SSH_ALIAS = process.env.RC_SSH_ALIAS || "yanhuo001.boxd";
const REMOTE_MACHINE_ID = "ef99a23beb8f0c656e728a459e1d82bd";
const REMOTE_CLI_PATH = "/home/boxd/.yanhuo-ide/bin/yanhuo";
const LOCAL_LINUX_CLI_MANIFEST = process.env.RC_YANHUO_CLI_MANIFEST
	? path.resolve(process.env.RC_YANHUO_CLI_MANIFEST)
	: path.join(REPO_ROOT, "yanhuo-coder", "dist-candidate-20261219", "linux-x64", "build-manifest.json");
const EXPECTED_PTY_DAEMON_VERSION = JSON.parse(
	fs.readFileSync(path.join(REPO_ROOT, "paradev-build", "packages", "pty-daemon", "package.json"), "utf8"),
).version;
const ADMIN_EMAIL = "admin@local.test";
const ADMIN_PASSWORD = "rcphase4-local-password";

const HIST_TOKEN = `HIST_${crypto.randomBytes(6).toString("hex")}`;
const LOCAL_MARKER = `RC_LOCAL_A_${RUN_ID}`;
const CLOUD_EDIT_MARKER = `RC_PACKAGED_EDIT_${RUN_ID}`;
const COUNTER_FILE = `/tmp/yanhuo-rc-counter-${RUN_ID}.log`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function logStep(msg) {
	console.log(`[rc-e2e ${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

function redactEvidenceText(value) {
	return sanitize(value).replace(/([?&](?:token|jwt|secret|password|key)=)[^&\\s]+/gi, "$1<redacted>");
}

const RENDERER_DIAGNOSTICS_JSONL = path.join(EVIDENCE_DIR, "renderer-diagnostic-events.jsonl");
const rendererDiagnosticInputKeys = new Set();
let rendererDiagnosticEventSeq = 0;
let rendererPhase = "prelaunch";

const CORRELATION_KEYS = [
	"approvalId",
	"turnId",
	"sessionId",
	"chatSessionId",
	"harnessSessionId",
	"machineId",
	"workspaceId",
	"projectId",
	"hostPid",
	"cliPid",
	"toolPid",
	"counterPid",
];

function redactEvidenceValue(value) {
	if (typeof value === "string") return redactEvidenceText(value);
	if (Array.isArray(value)) return value.map((item) => redactEvidenceValue(item));
	if (!value || typeof value !== "object") return value;
	const out = {};
	for (const [key, item] of Object.entries(value)) {
		if (/^(authorization|cookie|set-cookie|x-api-key|apikey|api_key|token|jwt|secret|password|sessiontoken)$/i.test(key)) {
			out[key] = "<redacted>";
		} else {
			out[key] = redactEvidenceValue(item);
		}
	}
	return out;
}

function rendererInputKey(event) {
	return [
		event?.seq ?? "",
		event?.wallAt ?? "",
		event?.type ?? "",
		event?.key ?? "",
		event?.x ?? "",
		event?.y ?? "",
		event?.button ?? "",
		event?.target?.tag ?? "",
		event?.target?.text ?? "",
	].join("|");
}

function appendRendererDiagnosticEvent(event) {
	try {
		rendererDiagnosticEventSeq += 1;
		const enriched = redactEvidenceValue({
			...event,
			connectionLabel: event.connectionLabel ?? rendererPhase,
			evidenceSeq: rendererDiagnosticEventSeq,
		});
		if (enriched.channel === "input") {
			const key = rendererInputKey(enriched);
			if (rendererDiagnosticInputKeys.has(key)) return;
			rendererDiagnosticInputKeys.add(key);
		}
		fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
		fs.appendFileSync(RENDERER_DIAGNOSTICS_JSONL, `${JSON.stringify(enriched)}\n`);
	} catch {}
}

function pickCorrelation(details) {
	const correlation = {};
	for (const key of CORRELATION_KEYS) {
		if (details?.[key] !== undefined && details?.[key] !== null && details?.[key] !== "") correlation[key] = details[key];
	}
	return correlation;
}

function recordHarnessEvidenceEvent(kind, details = {}) {
	appendRendererDiagnosticEvent({
		at: Date.now(),
		channel: "harness",
		kind,
		connectionLabel: rendererPhase,
		correlation: pickCorrelation(details),
		details,
	});
}

async function connectEvidenceCdp(label) {
	rendererPhase = label;
	recordHarnessEvidenceEvent("renderer-connect-start", { phase: label });
	const connection = await connectCdp({
		port: CDP_PORT,
		evidenceDir: SHOTS_DIR,
		connectionLabel: label,
		onDiagnosticEvent: appendRendererDiagnosticEvent,
	});
	recordHarnessEvidenceEvent("renderer-connected", { phase: label, targetUrl: connection.target?.url });
	return connection;
}

async function harvestRendererInputEvents(label) {
	if (!cdp || typeof cdp.inputEvents !== "function") return 0;
	let events = [];
	try {
		events = await cdp.inputEvents();
	} catch {
		return 0;
	}
	let added = 0;
	for (const event of events) {
		const before = rendererDiagnosticInputKeys.size;
		appendRendererDiagnosticEvent({
			...event,
			channel: "input",
			connectionLabel: label,
			captureSource: event.captureSource ?? "page-memory-harvest",
			harvestedAt: Date.now(),
		});
		if (rendererDiagnosticInputKeys.size > before) added += 1;
	}
	return added;
}

function readRendererDiagnosticEvents() {
	try {
		if (!fs.existsSync(RENDERER_DIAGNOSTICS_JSONL)) return [];
		return fs
			.readFileSync(RENDERER_DIAGNOSTICS_JSONL, "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return null;
				}
			})
			.filter(Boolean);
	} catch {
		return [];
	}
}

function scanCorrelationValue(value, correlation) {
	if (value === undefined || value === null) return;
	if (typeof value === "string") {
		if ((value.startsWith("{") || value.startsWith("[")) && value.length < 10000) {
			try {
				scanCorrelationValue(JSON.parse(value), correlation);
			} catch {}
		}
		const jsonKeyPattern = /"(approvalId|turnId|sessionId|chatSessionId|harnessSessionId|workspaceId|machineId|projectId)"\s*:\s*"([^"]+)"/g;
		for (const match of value.matchAll(jsonKeyPattern)) {
			if (!correlation[match[1]]) correlation[match[1]] = match[2];
		}
		const queryPattern = /[?&](approvalId|turnId|sessionId|chatSessionId|harnessSessionId|workspaceId|machineId|projectId)=([^&\s]+)/g;
		for (const match of value.matchAll(queryPattern)) {
			if (!correlation[match[1]]) correlation[match[1]] = decodeURIComponent(match[2]);
		}
		if (!correlation.approvalId) {
			const approvalMatch = /\b(approval:[A-Za-z0-9][A-Za-z0-9:_-]*)\b/.exec(value);
			if (approvalMatch) correlation.approvalId = approvalMatch[1];
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) scanCorrelationValue(item, correlation);
		return;
	}
	if (typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			if (CORRELATION_KEYS.includes(key) && ["string", "number"].includes(typeof item) && !correlation[key]) {
				correlation[key] = item;
			}
			scanCorrelationValue(item, correlation);
		}
	}
}

function extractEventCorrelation(event) {
	const correlation = { ...(event?.correlation ?? {}) };
	scanCorrelationValue(event?.postData, correlation);
	scanCorrelationValue(event?.url, correlation);
	scanCorrelationValue(event?.details, correlation);
	return correlation;
}

function diagnosticTimeMs(event) {
	const value = event?.at ?? event?.wallAt ?? event?.capturedAt ?? 0;
	return Number.isFinite(Number(value)) ? Number(value) : 0;
}

function isoAt(ms) {
	return ms > 0 ? new Date(ms).toISOString() : null;
}

function classifyInputEvents(inputEvents, automationEvents) {
	const annotations = new Map();
	for (const event of inputEvents) {
		const at = diagnosticTimeMs(event);
		let match = null;
		for (const automation of automationEvents) {
			const delta = Math.abs(diagnosticTimeMs(automation) - at);
			if (delta > 220) continue;
			const mouseTypes = new Set(["pointerdown", "pointerup", "mousedown", "mouseup", "click"]);
			if (mouseTypes.has(event.type) && automation.cdpMethod === "Input.dispatchMouseEvent") {
				const coordinateMatch =
					event.x === undefined ||
					automation.x === undefined ||
					(Math.abs(Number(event.x) - Number(automation.x)) <= 3 && Math.abs(Number(event.y) - Number(automation.y)) <= 3);
				if (coordinateMatch) {
					match = automation;
					break;
				}
			}
			if (["keydown", "keyup"].includes(event.type) && automation.cdpMethod === "Input.dispatchKeyEvent") {
				const directionMatches =
					(event.type === "keydown" && ["keyDown", "rawKeyDown"].includes(automation.inputType)) ||
					(event.type === "keyup" && automation.inputType === "keyUp");
				const keyMatches = !event.key || !automation.key || event.key === automation.key || event.key === "<printable>";
				if (directionMatches && keyMatches) {
					match = automation;
					break;
				}
			}
			if (event.type === "focusin" && automation.cdpMethod === "Input.dispatchMouseEvent") {
				match = automation;
				break;
			}
			if (event.isTrusted === false && automation.kind === "automation-evaluate") {
				match = automation;
				break;
			}
		}
		const classification = match
			? match.kind === "automation-evaluate"
				? "automation-cdp-evaluate"
				: "automation-cdp"
			: event.isTrusted === false
				? "programmatic-or-untrusted"
				: "unattributed-trusted-input";
		annotations.set(event.evidenceSeq, {
			classification,
			matchedAutomationEvidenceSeq: match?.evidenceSeq,
			matchDeltaMs: match ? Math.round(Math.abs(diagnosticTimeMs(match) - at) * 10) / 10 : undefined,
		});
	}
	return annotations;
}

function parseApprovalPostData(postData) {
	try {
		const parsed = JSON.parse(postData);
		const body = parsed?.["0"] ?? parsed ?? {};
		return {
			commandId: body.commandId,
			sessionId: body.sessionId,
			approvalId: body.approvalId,
			decisionType: body.decision?.type,
			decision: body.decision?.optionId ?? body.decision?.id ?? body.decision,
		};
	} catch {
		return {};
	}
}

function diagnosticSummary(event) {
	if (event.channel === "network") {
		return {
			kind: event.kind,
			method: event.method,
			status: event.status,
			url: typeof event.url === "string" ? redactEvidenceText(event.url).slice(0, 500) : undefined,
			requestId: event.requestId,
		};
	}
	if (event.channel === "input") {
		return {
			type: event.type,
			key: event.key,
			x: event.x,
			y: event.y,
			isTrusted: event.isTrusted,
			target: event.target,
			inputSource: event.inputSourceClassification,
		};
	}
	if (event.channel === "automation") {
		return {
			kind: event.kind,
			cdpMethod: event.cdpMethod,
			inputType: event.inputType,
			actionPatterns: event.actionPatterns,
			x: event.x,
			y: event.y,
			key: event.key,
			keyLength: event.keyLength,
			textLength: event.textLength,
		};
	}
	if (event.channel === "console") return { kind: event.kind, text: redactEvidenceText(event.text ?? "").slice(0, 300) };
	return { kind: event.kind, details: event.details };
}

async function writeRendererDiagnostics(phaseLabel = rendererPhase) {
	try {
		fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
		if (cdp) await harvestRendererInputEvents(phaseLabel);
		const events = readRendererDiagnosticEvents();
		const phases = [...new Set(events.map((event) => event.connectionLabel ?? "unassigned"))];
		const inputAnnotations = classifyInputEvents(
			events.filter((event) => event.channel === "input"),
			events.filter((event) => event.channel === "automation"),
		);
		for (const event of events) {
			if (event.channel === "input") {
				const annotation = inputAnnotations.get(event.evidenceSeq);
				if (annotation) {
					event.inputSourceClassification = annotation.classification;
					event.matchedAutomationEvidenceSeq = annotation.matchedAutomationEvidenceSeq;
					event.inputAutomationMatchDeltaMs = annotation.matchDeltaMs;
				}
			}
			event.correlation = extractEventCorrelation(event);
		}
		const safePhase = (value) => String(value).replace(/[^A-Za-z0-9_.-]+/g, "-");
		const writeJson = (fileName, payload) => {
			fs.writeFileSync(path.join(EVIDENCE_DIR, fileName), `${JSON.stringify(payload, null, 2)}\n`);
		};
		const writeChannel = (baseName, channel, collectionKey) => {
			const channelEvents = events.filter((event) => event.channel === channel);
			writeJson(`${baseName}.json`, {
				capturedAt: new Date().toISOString(),
				crossRestartPreserved: true,
				phases,
				count: channelEvents.length,
				[collectionKey]: channelEvents,
			});
			for (const phase of phases) {
				const phaseEvents = channelEvents.filter((event) => (event.connectionLabel ?? "unassigned") === phase);
				writeJson(`${baseName}-${safePhase(phase)}.json`, {
					capturedAt: new Date().toISOString(),
					phase,
					count: phaseEvents.length,
					[collectionKey]: phaseEvents,
				});
			}
		};
		writeChannel("renderer-network-events", "network", "events");
		writeChannel("renderer-console-lines", "console", "lines");
		writeChannel("renderer-input-events", "input", "events");
		writeChannel("renderer-automation-input", "automation", "events");
		writeChannel("renderer-harness-events", "harness", "events");

		const timeline = events
			.map((event) => {
				const at = diagnosticTimeMs(event);
				return {
					at,
					iso: isoAt(at),
					phase: event.connectionLabel ?? "unassigned",
					channel: event.channel,
					evidenceSeq: event.evidenceSeq,
					correlation: event.correlation,
					summary: diagnosticSummary(event),
				};
			})
			.sort((a, b) => a.at - b.at || a.evidenceSeq - b.evidenceSeq);
		writeJson("renderer-evidence-timeline.json", {
			capturedAt: new Date().toISOString(),
			crossRestartPreserved: true,
			phases,
			count: timeline.length,
			events: timeline,
		});

		const networkEvents = events.filter((event) => event.channel === "network");
		const inputEvents = events.filter((event) => event.channel === "input");
		const automationEvents = events.filter((event) => event.channel === "automation");
		const approvalRequests = networkEvents
			.filter((event) => event.kind === "request" && typeof event.url === "string" && event.url.includes("respondToApproval"))
			.map((request) => {
				const at = diagnosticTimeMs(request);
				const response = networkEvents.find((event) => event.kind === "response" && event.requestId === request.requestId);
				const nearbyInput = inputEvents
					.filter((event) => Math.abs(diagnosticTimeMs(event) - at) <= 3000)
					.map((event) => ({
						at: diagnosticTimeMs(event),
						iso: isoAt(diagnosticTimeMs(event)),
						type: event.type,
						key: event.key,
						isTrusted: event.isTrusted,
						inputSourceClassification: event.inputSourceClassification,
						target: event.target,
					}));
				const nearbyAutomation = automationEvents
					.filter((event) => Math.abs(diagnosticTimeMs(event) - at) <= 3000)
					.map((event) => ({
						at: diagnosticTimeMs(event),
						iso: isoAt(diagnosticTimeMs(event)),
						cdpMethod: event.cdpMethod,
						inputType: event.inputType,
						x: event.x,
						y: event.y,
					}));
				return {
					phase: request.connectionLabel,
					requestId: request.requestId,
					requestAt: at,
					requestIso: isoAt(at),
					correlation: extractEventCorrelation(request),
					body: parseApprovalPostData(request.postData),
					initiator: request.initiator,
					responseStatus: response?.status,
					responseAt: diagnosticTimeMs(response),
					responseIso: isoAt(diagnosticTimeMs(response)),
					nearbyInput,
					nearbyAutomation,
				};
			});
		writeJson("renderer-approval-evidence.json", {
			capturedAt: new Date().toISOString(),
			crossRestartPreserved: true,
			approvalRequestCount: approvalRequests.length,
			approvalRequests,
			note: "Zero approvalRequestCount in a Bot-approved run means the renderer did not answer the approval in the preserved capture window; inspect nearbyInput if count is non-zero.",
		});

		const countsByPhase = {};
		for (const event of events) {
			const phase = event.connectionLabel ?? "unassigned";
			countsByPhase[phase] ??= {};
			countsByPhase[phase][event.channel] = (countsByPhase[phase][event.channel] ?? 0) + 1;
		}
		writeJson("renderer-evidence-index.json", {
			capturedAt: new Date().toISOString(),
			crossRestartPreserved: true,
			jsonl: path.basename(RENDERER_DIAGNOSTICS_JSONL),
			phases,
			countsByPhase,
			totalEvents: events.length,
		});
	} catch (error) {
		try {
			fs.writeFileSync(
				path.join(EVIDENCE_DIR, "renderer-diagnostics-error.json"),
				`${JSON.stringify({ error: String(error?.stack || error), at: new Date().toISOString() }, null, 2)}\n`,
			);
		} catch {}
	}
}

function sha256File(filePath) {
	return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function sha256Text(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

function writeHarnessChainOfCustody() {
	fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
	const snapshotDir = path.join(EVIDENCE_DIR, "harness-snapshot");
	fs.mkdirSync(snapshotDir, { recursive: true });
	const harnessFiles = ["rc-packaged-e2e.mjs", "cdp-client.mjs", "mock-model-server.mjs"].map((fileName) => {
		const sourcePath = path.join(__dirname, fileName);
		const snapshotPath = path.join(snapshotDir, fileName);
		fs.copyFileSync(sourcePath, snapshotPath);
		const contents = fs.readFileSync(sourcePath);
		return {
			fileName,
			sourcePath: path.relative(REPO_ROOT, sourcePath).replace(/\\/g, "/"),
			bytes: contents.length,
			sha256: crypto.createHash("sha256").update(contents).digest("hex"),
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
	fs.writeFileSync(
		path.join(EVIDENCE_DIR, "runner-chain-of-custody.json"),
		`${JSON.stringify(
			{
				runId: RUN_ID,
				capturedAt: new Date().toISOString(),
				nodeVersion: process.version,
				rcDir: RC_DIR,
				expectedPtyDaemonVersion: EXPECTED_PTY_DAEMON_VERSION,
				harnessFiles,
				repositories,
			},
			null,
			2,
		)}\n`,
	);
}

function yanhuoSourceFingerprint(root) {
	const hash = crypto.createHash("sha256");
	const files = [];
	const visit = (directory) => {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) visit(file);
			else if (entry.isFile() && file.endsWith(".ts")) files.push(file);
		}
	};
	for (const directory of ["apps", "packages", "scripts"]) visit(path.join(root, directory));
	for (const file of ["package.json", "bun.lock", "tsconfig.json"]) {
		const absolute = path.join(root, file);
		if (fs.existsSync(absolute)) files.push(absolute);
	}
	files.sort((a, b) => a.localeCompare(b));
	for (const file of files) {
		hash.update(path.relative(root, file).replaceAll(path.sep, "/"));
		hash.update("\0");
		hash.update(fs.readFileSync(file));
		hash.update("\0");
	}
	return hash.digest("hex");
}

function readLinuxCliIdentity() {
	const manifest = JSON.parse(fs.readFileSync(LOCAL_LINUX_CLI_MANIFEST, "utf8"));
	const artifactPath = path.join(path.dirname(LOCAL_LINUX_CLI_MANIFEST), "yanhuo");
	const localArtifactSha256 = sha256File(artifactPath);
	const currentSourceHash = yanhuoSourceFingerprint(path.join(REPO_ROOT, "yanhuo-coder"));
	return {
		manifest,
		artifactPath,
		localArtifactSha256,
		currentSourceHash,
		consistent:
			manifest.artifactHash === localArtifactSha256 &&
			manifest.sourceHash === currentSourceHash &&
			manifest.version === "0.2.0" &&
			manifest.target === "linux-x64",
	};
}

function portOpen(port) {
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

async function waitPort(port, label, timeoutMs = 45000, expectOpen = true) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await portOpen(port)) === expectOpen) return;
		await sleep(300);
	}
	throw new Error(`${label} port 127.0.0.1:${port} did not become ${expectOpen ? "open" : "closed"} within ${timeoutMs}ms`);
}

function sshRun(command, timeoutMs = 20000, attempts = 4) {
	let lastError = null;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			return execFileSync(
				SSH_BIN,
				["-4", "-F", SSH_CONFIG, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", SSH_ALIAS, command],
				{ encoding: "utf8", timeout: timeoutMs },
			).trim();
		} catch (error) {
			lastError = error;
			const stderr = String(error?.stderr ?? "");
			const sshTransportFailure =
				error?.status === 255 ||
				error?.code === "ETIMEDOUT" ||
				(error?.signal === "SIGTERM" && !error?.stdout && !stderr) ||
				/connect to host|Connection timed out|Connection reset|Unknown error|Not a socket|Operation timed out/i.test(stderr);
			if (!sshTransportFailure || attempt === attempts) throw error;
			const waitMs = 1000 * attempt;
			console.warn(`[rc-e2e] SSH transport attempt ${attempt}/${attempts} failed; retrying in ${waitMs}ms: ${stderr.trim().slice(0, 160)}`);
			execFileSync("powershell.exe", ["-NoProfile", "-Command", `Start-Sleep -Milliseconds ${waitMs}`], { stdio: "ignore" });
		}
	}
	throw lastError;
}

function killTree(pid) {
	if (!pid) return;
	try {
		execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
	} catch {}
}

function getProcessPathByName(exeName) {
	try {
		const out = execFileSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name='${exeName}'" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`,
			],
			{ encoding: "utf8", timeout: 10000 },
		).trim();
		if (!out) return [];
		const parsed = JSON.parse(out);
		return Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		return [];
	}
}

function cleanupPackagedHelperProcesses() {
	const comparable = (value) => String(value ?? "").replaceAll("/", "\\").toLowerCase();
	const packagedExe = comparable(path.resolve(PACKAGED_EXE));
	const rcRoot = comparable(path.resolve(RC_DIR));
	for (const p of getProcessPathByName("YanhuoRemote.exe")) {
		const executable = comparable(p.ExecutablePath ? path.resolve(p.ExecutablePath) : "");
		const commandLine = comparable(p.CommandLine);
		const belongsToCandidate =
			executable === packagedExe ||
			commandLine.includes(packagedExe) ||
			commandLine.includes(rcRoot);
		const helper = /(?:pty-daemon|host-service)\.js/.test(String(p.CommandLine ?? ""));
		if (belongsToCandidate && helper) killTree(p.ProcessId);
	}
}

async function trpcCall(baseUrl, token, procedure, input, method = "POST") {
	const url = new URL(`${baseUrl}/api/trpc/${procedure}`);
	url.searchParams.set("batch", "1");
	const payload = { "0": { json: input ?? {} } };
	const headers = { Authorization: `Bearer ${token}` };
	let body;
	if (method === "GET") {
		url.searchParams.set("input", JSON.stringify(payload));
	} else {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(payload);
	}
	const resp = await fetch(url, {
		method,
		headers,
		body,
		signal: AbortSignal.timeout(15_000),
	});
	const text = await resp.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`tRPC ${procedure} HTTP ${resp.status}: ${text.slice(0, 300)}`);
	}
	const row = Array.isArray(json) ? json[0] : json;
	if (!resp.ok || row?.error) {
		const err = new Error(`tRPC ${procedure} HTTP ${resp.status}: ${JSON.stringify(row?.error ?? json).slice(0, 400)}`);
		err.status = resp.status;
		err.trpcError = row?.error;
		throw err;
	}
	return row?.result?.data?.json ?? row?.result?.data;
}

async function hostTrpcCall(baseUrl, authHeaders, procedure, input, method = "POST", prefix = "/trpc/") {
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
	const resp = await fetch(url, {
		method,
		headers,
		body,
		signal: AbortSignal.timeout(15_000),
	});
	const text = await resp.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`Host tRPC ${procedure} HTTP ${resp.status}: ${text.slice(0, 300)}`);
	}
	const row = Array.isArray(json) ? json[0] : json;
	if (!resp.ok || row?.error) {
		throw new Error(`Host tRPC ${procedure} HTTP ${resp.status}: ${JSON.stringify(row?.error ?? json).slice(0, 400)}`);
	}
	return row?.result?.data?.json ?? row?.result?.data;
}

function readLocalHostManifest() {
	const hostRoot = path.join(HOME, ".yanhuo-desktop", "host");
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

async function startHop1Tunnel() {
	hop1Proc = spawn(
		SSH_BIN,
		[
			"-4",
			"-F",
			SSH_CONFIG,
			"-N",
			"-o",
			"BatchMode=yes",
			"-o",
			"ExitOnForwardFailure=yes",
			"-o",
			"ServerAliveInterval=5",
			"-o",
			"ServerAliveCountMax=2",
			"-o",
			"TCPKeepAlive=yes",
			"-L",
			`127.0.0.1:${HOP1_PORT}:127.0.0.1:22`,
			SSH_ALIAS,
		],
		{ stdio: "ignore", windowsHide: true },
	);
	await waitPort(HOP1_PORT, "SSH hop-1 tunnel", 20000, true);
	logStep(`SSH hop-1 tunnel listening on 127.0.0.1:${HOP1_PORT}`);
}

async function ensureHop1Tunnel(context) {
	const processAlive = hop1Proc && hop1Proc.exitCode === null && !hop1Proc.killed;
	const listening = await portOpen(HOP1_PORT);
	if (processAlive && listening) return false;
	const event = {
		at: new Date().toISOString(),
		context,
		processAlive: Boolean(processAlive),
		listening,
		action: "restart-hop1-ssh-tunnel",
	};
	report.infrastructureEvents.push(event);
	logStep(`Harness infrastructure: hop-1 SSH tunnel unavailable during ${context} (processAlive=${event.processAlive}, listening=${listening}); restarting it`);
	if (hop1Proc) killTree(hop1Proc.pid);
	hop1Proc = null;
	await startHop1Tunnel();
	return true;
}

function prepareIsolatedProfile() {
	fs.mkdirSync(SHOTS_DIR, { recursive: true });
	writeHarnessChainOfCustody();
	fs.writeFileSync(MOCK_LOG, "");

	// Clean previous Phase 4 renderer/local state cleanly (never touching YanhuoLevel4Test or formal install;
	// keep home/.yanhuo/control once initialized so orgId & remote host.env remain stable across runs)
	for (const sub of ["home/AppData", "home/.paradev", "home/.yanhuo-desktop"]) {
		fs.rmSync(path.join(TEST_ROOT, sub), { recursive: true, force: true });
	}
	if (process.env.RC_RESET_CONTROL === "1") {
		fs.rmSync(path.join(TEST_ROOT, "home", ".yanhuo", "control"), { recursive: true, force: true });
	}
	for (const dir of [
		HOME,
		path.join(HOME, "AppData", "Roaming"),
		path.join(HOME, "AppData", "Local"),
		path.join(HOME, ".yanhuo"),
		LOGS_DIR,
		PROJECT_A_SRC,
	]) {
		fs.mkdirSync(dir, { recursive: true });
	}

	// Copy SSH host & preserved connector credentials (without printing any secrets)
	for (const fname of ["ssh-hosts.json", "remote-ide-connectors.json"]) {
		const src = path.join(SOURCE_L4_YANHUO, fname);
		if (!fs.existsSync(src)) {
			throw new Error(`Missing required connector config: ${src}`);
		}
		fs.copyFileSync(src, path.join(HOME, ".yanhuo", fname));
	}

	// Write isolated loopback mock provider config (zero real paid providers)
	fs.writeFileSync(
		path.join(HOME, ".yanhuo", "providers.json"),
		JSON.stringify(
			{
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
			},
			null,
			2,
		),
	);

	// Use the existing isolated fixture without creating any commits.
	const git = (...args) => execFileSync("git", args, { cwd: PROJECT_A_SRC, encoding: "utf8" }).trim();
	if (path.resolve(git("rev-parse", "--show-toplevel")) !== path.resolve(PROJECT_A_SRC) ||
		git("branch", "--show-current") !== "local-rc-a" || git("status", "--porcelain") ||
		!fs.readFileSync(path.join(PROJECT_A_SRC, "a-only.txt"), "utf8").includes("ONLY_ON_WINDOWS_LOCAL " + LOCAL_MARKER) ||
		!fs.readFileSync(path.join(PROJECT_A_SRC, "shared.txt"), "utf8").includes(LOCAL_MARKER)) {
		throw new Error("Expected a clean isolated local-rc-a fixture for " + RUN_ID);
	}
}

function spawnPackagedElectron(runTag) {
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	Object.assign(env, {
		USERPROFILE: HOME,
		HOME,
		APPDATA: path.join(HOME, "AppData", "Roaming"),
		LOCALAPPDATA: path.join(HOME, "AppData", "Local"),
		YANHUO_DESKTOP_HOME: HOME,
		YANHUO_ISOLATED_TEST_MODE: "1",
		YANHUO_ISOLATED_TEST_CDP_PORT: String(CDP_PORT),
		YH_CONTROLD_ADMIN_PASSWORD: ADMIN_PASSWORD,
	});
	const outFd = fs.openSync(path.join(LOGS_DIR, `electron-${runTag}.out.log`), "a");
	const errFd = fs.openSync(path.join(LOGS_DIR, `electron-${runTag}.err.log`), "a");
	return spawn(PACKAGED_EXE, [], {
		env,
		stdio: ["ignore", outFd, errFd],
		windowsHide: false,
	});
}

async function signInPackagedElectron(cdp) {
	// Real controld password sign-in (normal local mode auth)
	const signInResp = await fetch(`http://127.0.0.1:${CONTROL_PORT}/api/auth/sign-in/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
	});
	const signInData = await signInResp.json();
	if (!signInResp.ok || !signInData.token) {
		throw new Error(`controld sign-in failed: ${signInResp.status} ${JSON.stringify(signInData)}`);
	}
	const token = signInData.token;
	const expiresAt = new Date(Date.now() + 30 * 86400 * 1000).toISOString();

	// Persist through Packaged Electron's own electronTRPC preload bridge (same as signInAsDev)
	const persisted = await cdp.evaluate(`(async () => {
		if (!window.electronTRPC) return { error: 'no electronTRPC' };
		return await new Promise((resolve, reject) => {
			const id = Math.floor(Math.random() * 1e9);
			const timer = setTimeout(() => reject(new Error('persistToken timeout')), 10000);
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
	logStep(`electronTRPC auth.persistToken response ok=${!persisted?.error}`);

	// Trigger reload so useSessionRecovery hydrates token cleanly (normal restart path)
	await cdp.evaluate(`window.location.hash = '#/new-workspace'; window.location.reload();`);
	await sleep(2500);
	await cdp.waitFor(
		`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null`,
		{ timeoutMs: 60000, intervalMs: 400, label: "packaged authenticated shell" },
	);
	return { sessionToken: token, user: signInData.user };
}

async function getControlAuth() {
	const resp = await fetch(`http://127.0.0.1:${CONTROL_PORT}/api/auth/sign-in/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
	});
	const data = await resp.json();
	if (!resp.ok || !data.token) throw new Error(`sign-in failed: ${resp.status}`);
	const jwtResp = await fetch(`http://127.0.0.1:${CONTROL_PORT}/api/auth/token`, {
		headers: { Authorization: `Bearer ${data.token}` },
	});
	const jwtData = await jwtResp.json();
	if (!jwtResp.ok || !jwtData.token) throw new Error(`jwt token failed: ${jwtResp.status}`);
	return { sessionToken: data.token, jwt: jwtData.token, user: data.user };
}

async function sendBotDMAndWaitReply(baseUrl, jwt, channelId, agentId, body, clientId, timeoutMs = 45000) {
	const before = await trpcCall(baseUrl, jwt, "channelMessage.list", { channelId, limit: 100 }, "GET");
	const beforeMsgs = before?.messages ?? before?.items ?? (Array.isArray(before) ? before : []);
	const beforeBotCount = beforeMsgs.filter((m) => m.authorId === agentId).length;
	const sent = await trpcCall(
		baseUrl,
		jwt,
		"channelMessage.send",
		{ channelId, body, clientId, mentionedIds: [] },
		"POST",
	);
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await sleep(400);
		const after = await trpcCall(baseUrl, jwt, "channelMessage.list", { channelId, limit: 100 }, "GET");
		const afterMsgs = after?.messages ?? after?.items ?? (Array.isArray(after) ? after : []);
		const triggerMessageId = sent?.id ?? sent?.message?.id ?? "";
		const expectedReplyClientId = triggerMessageId ? `bot-cmd-msg-${triggerMessageId}` : "";
		if (!expectedReplyClientId) throw new Error(`channelMessage.send did not return a trigger message id: ${JSON.stringify(sent)}`);
		const botMsgs = afterMsgs.filter((m) => m.authorId === agentId && m.clientId === expectedReplyClientId);
		if (botMsgs.length > 0) {
			// Sort newest last by seq or createdAt
			botMsgs.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
			return { sent, reply: botMsgs[botMsgs.length - 1], botCountBefore: beforeBotCount, botCountAfter: botMsgs.length };
		}
	}
	throw new Error(`Bot did not reply to DM "${body}" within ${timeoutMs}ms`);
}

async function sendBotDMInPlacePromptAndWaitFinal(baseUrl, jwt, channelId, agentId, body, clientId, timeoutMs = 45000) {
	const before = await trpcCall(baseUrl, jwt, "channelMessage.list", { channelId, limit: 100 }, "GET");
	const beforeMsgs = before?.messages ?? before?.items ?? (Array.isArray(before) ? before : []);
	const keyOf = (m) => String(m.id ?? m.messageId ?? m.seq ?? "");
	const beforeKeys = new Set(beforeMsgs.map(keyOf).filter(Boolean));
	const beforeBotCount = beforeMsgs.filter((m) => m.authorId === agentId).length;
	const sent = await trpcCall(
		baseUrl,
		jwt,
		"channelMessage.send",
		{ channelId, body, clientId, mentionedIds: [] },
		"POST",
	);
	const triggerMessageId = sent?.id ?? sent?.message?.id ?? "";
	const expectedReplyClientId = triggerMessageId ? `bot-cmd-msg-${triggerMessageId}` : "";
	if (!expectedReplyClientId) throw new Error(`channelMessage.send did not return a trigger message id: ${JSON.stringify(sent)}`);
	const deadline = Date.now() + timeoutMs;
	let inPlaceKey = "";
	while (Date.now() < deadline) {
		await sleep(400);
		const after = await trpcCall(baseUrl, jwt, "channelMessage.list", { channelId, limit: 100 }, "GET");
		const afterMsgs = after?.messages ?? after?.items ?? (Array.isArray(after) ? after : []);
		const directReplies = afterMsgs.filter((m) => m.authorId === agentId && m.clientId === expectedReplyClientId);
		if (directReplies.length > 0) {
			directReplies.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
			return { sent, reply: directReplies[directReplies.length - 1], botCountBefore: beforeBotCount, botCountAfter: directReplies.length };
		}
		const candidates = afterMsgs
			.filter((m) => m.authorId === agentId)
			.filter((m) => {
				const key = keyOf(m);
				return key && !beforeKeys.has(key) && !m.clientId;
			})
			.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		if (!inPlaceKey && candidates.length > 0) inPlaceKey = keyOf(candidates[candidates.length - 1]);
		if (inPlaceKey) {
			const current = afterMsgs.find((m) => keyOf(m) === inPlaceKey);
			const text = String(current?.body ?? "");
			if (current && text && !/^Thinking/i.test(text.replace(/^[_*`\s]+|[_*`\s]+$/g, ""))) {
				return { sent, reply: current, botCountBefore: beforeBotCount, botCountAfter: 1 };
			}
		}
	}
	throw new Error(`Bot did not finish in-place prompt DM "${body}" within ${timeoutMs}ms`);
}

function stats(arr) {
	const s = [...arr].sort((a, b) => a - b);
	const sum = s.reduce((a, b) => a + b, 0);
	const quantileType7 = (p) => {
		const index = (s.length - 1) * p;
		const lower = Math.floor(index);
		const upper = Math.ceil(index);
		return s[lower] + (s[upper] - s[lower]) * (index - lower);
	};
	return {
		count: s.length,
		minMs: Math.round(s[0]),
		meanMs: Math.round(sum / s.length),
		p50Ms: Math.round(quantileType7(0.5)),
		p95Ms: Math.round(quantileType7(0.95)),
		maxMs: Math.round(s[s.length - 1]),
		quantileMethod: "type7-linear-interpolation",
		samplesMs: arr.map((v) => Math.round(v)),
	};
}

const report = {
	schemaVersion: 1,
	runId: RUN_ID,
	startedAt: new Date().toISOString(),
	packagedExe: PACKAGED_EXE,
	expectedControld: EXPECTED_CONTROLD,
	remoteAlias: SSH_ALIAS,
	remoteMachineId: REMOTE_MACHINE_ID,
	histToken: HIST_TOKEN,
	counterFile: COUNTER_FILE,
	paidModelCalls: 0,
	realExternalMessagingPlatform: "NOT TESTED",
	infrastructureEvents: [],
	steps: {},
};

let hop1Proc = null;
let mockProc = null;
let electronProc = null;
let cdp = null;

async function shot(name) {
	const base = name.endsWith(".png") ? name.slice(0, -4) : name;
	await cdp.screenshot(base);
	logStep(`screenshot saved: ${base}.png`);
	return path.relative(REPO_ROOT, path.join(SHOTS_DIR, `${base}.png`)).replace(/\\/g, "/");
}

async function clickAt(x, y) {
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
	await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function getFileTreeText() {
	return await cdp.evaluate(`(() => {
		const parts = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 3) {
				const v = (n.nodeValue || '').trim();
				if (v) parts.push(v);
			} else if (n.nodeType === 1) {
				for (const attr of ['data-item-path', 'data-path', 'aria-label', 'title']) {
					const v = n.getAttribute && n.getAttribute(attr);
					if (v) parts.push(v);
				}
				if (n.shadowRoot) walk(n.shadowRoot);
			}
			for (const c of n.childNodes || []) walk(c);
		};
		for (const el of document.querySelectorAll('file-tree-container')) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
			walk(el);
		}
		return parts.join('\\n');
	})()`);
}

async function getVisibleDiffEvidence(marker, fileName) {
	return await cdp.evaluate(`(() => {
		const marker = ${JSON.stringify(marker)};
		const fileName = ${JSON.stringify(fileName)};
		const result = {
			diffNodeCount: 0,
			sharedFileVisibleInDiff: false,
			markerVisibleInDiff: false,
			markerDomPresentInDiff: false,
			samples: [],
			scrollStates: [],
		};
		const seen = new Set();
		const isVisible = (el) => {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) return false;
			const style = window.getComputedStyle(el);
			return style.display !== 'none' && style.visibility !== 'hidden' && !el.closest('[inert]');
		};
		const hostChain = (el) => {
			const chain = [];
			let node = el;
			while (node) {
				if (node instanceof HTMLElement) chain.push(node);
				const root = node.getRootNode && node.getRootNode();
				if (node.parentElement) node = node.parentElement;
				else if (root instanceof ShadowRoot) node = root.host;
				else node = null;
			}
			return chain;
		};
		const inspect = (root) => {
			for (const el of root.querySelectorAll('[data-diff], [data-file], [data-diffs-header]')) {
				if (seen.has(el)) continue;
				seen.add(el);
				const text = el.textContent || '';
				const visible = isVisible(el);
				if (el.matches('[data-diff]')) {
					result.diffNodeCount += 1;
					if (text.includes(marker)) {
						result.markerDomPresentInDiff = true;
						const markerNodes = [...el.querySelectorAll('[data-line], [data-code], span, div')]
							.filter((node) => (node.textContent || '').includes(marker));
						if (visible && markerNodes.some(isVisible)) result.markerVisibleInDiff = true;
					}
					if (result.scrollStates.length < 4) {
						const scroller = hostChain(el).find((node) => {
							if (!(node instanceof HTMLElement)) return false;
							const style = window.getComputedStyle(node);
							return node.scrollHeight > node.clientHeight + 8 && /(auto|scroll)/.test(style.overflowY);
						});
						if (scroller) {
							const sr = scroller.getBoundingClientRect();
							result.scrollStates.push({
								tag: scroller.tagName,
								className: String(scroller.className || '').slice(0, 120),
								scrollTop: Math.round(scroller.scrollTop),
								clientHeight: Math.round(scroller.clientHeight),
								scrollHeight: Math.round(scroller.scrollHeight),
								rect: [Math.round(sr.x), Math.round(sr.y), Math.round(sr.width), Math.round(sr.height)],
							});
						}
					}
				}
				if (visible && (el.matches('[data-file]') || el.matches('[data-diffs-header]')) && text.includes(fileName)) {
					result.sharedFileVisibleInDiff = true;
				}
				if (result.samples.length < 8 && (el.matches('[data-diff]') || text.includes(fileName) || text.includes(marker))) {
					const r = el.getBoundingClientRect();
					result.samples.push({
						tag: el.tagName,
						diff: el.hasAttribute('data-diff'),
						file: el.hasAttribute('data-file'),
						header: el.hasAttribute('data-diffs-header'),
						visible,
						rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
						containsMarker: text.includes(marker),
						textHead: text.replace(/\\s+/g, ' ').slice(0, 180),
						textTail: text.replace(/\\s+/g, ' ').slice(-180),
					});
				}
			}
			for (const el of root.querySelectorAll('*')) {
				if (el.shadowRoot) inspect(el.shadowRoot);
			}
		};
		inspect(document);
		return result;
	})()`);
}

async function scrollDiffPaneDown(fileName, options = {}) {
	const point = await cdp.evaluate(`(() => {
		const fileName = ${JSON.stringify(fileName)};
		const toBottom = ${options.toBottom === true};
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			const style = window.getComputedStyle(el);
			return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && !el.closest('[inert]');
		};
		const walk = function*(root) {
			for (const el of root.querySelectorAll('*')) {
				yield el;
				if (el.shadowRoot) yield* walk(el.shadowRoot);
			}
		};
		const hostChain = (el) => {
			const chain = [];
			let node = el;
			while (node) {
				if (node instanceof HTMLElement) chain.push(node);
				const root = node.getRootNode && node.getRootNode();
				if (node.parentElement) node = node.parentElement;
				else if (root instanceof ShadowRoot) node = root.host;
				else node = null;
			}
			return chain;
		};
		const header = [...walk(document)]
			.filter((el) => el.matches('[data-diffs-header], [data-file]') && visible(el))
			.find((el) => (el.textContent || '').includes(fileName));
		let diff = null;
		const headerRoot = header && header.getRootNode ? header.getRootNode() : null;
		if (headerRoot && headerRoot.querySelector) diff = headerRoot.querySelector('[data-diff]');
		if (!diff) diff = [...walk(document)].find((el) => el.matches('[data-diff]') && visible(el)) || null;
		if (diff) {
			const scroller = hostChain(diff).find((node) => {
				if (!(node instanceof HTMLElement)) return false;
				const style = window.getComputedStyle(node);
				return node.scrollHeight > node.clientHeight + 8 && /(auto|scroll)/.test(style.overflowY);
			});
			if (scroller) {
				const before = scroller.scrollTop;
				const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
				scroller.scrollTop = toBottom ? max : Math.min(max, before + Math.max(320, scroller.clientHeight * 0.9));
				scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
				const r = scroller.getBoundingClientRect();
				return {
					x: Math.round(r.x + r.width / 2),
					y: Math.round(r.y + r.height / 2),
					source: toBottom ? 'diff-scroller-bottom' : 'diff-scroller',
					programmaticScroll: true,
					scrollBefore: Math.round(before),
					scrollAfter: Math.round(scroller.scrollTop),
					scrollHeight: Math.round(scroller.scrollHeight),
					clientHeight: Math.round(scroller.clientHeight),
				};
			}
		}
		if (header) {
			const r = header.getBoundingClientRect();
			return {
				x: Math.round(Math.min(window.innerWidth - 12, r.right - 24)),
				y: Math.round(Math.min(window.innerHeight - 24, r.bottom + 180)),
				source: 'header-wheel-fallback',
				programmaticScroll: false,
			};
		}
		return { x: Math.round(window.innerWidth - 120), y: Math.round(window.innerHeight / 2), source: 'wheel-fallback', programmaticScroll: false };
	})()`);
	if (!point.programmaticScroll) {
		await cdp.send("Input.dispatchMouseEvent", {
			type: "mouseWheel",
			x: point.x,
			y: point.y,
			deltaX: 0,
			deltaY: 900,
		});
	}
	return point;
}

async function closeChangesFileListIfOpen() {
	const point = await cdp.evaluate(`(() => {
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			const style = window.getComputedStyle(el);
			return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && !el.closest('[inert]');
		};
		const candidates = [...document.querySelectorAll('button')]
			.filter(visible)
			.map((el) => ({ el, text: (el.textContent || '').replace(/\\s+/g, ' ').trim(), rect: el.getBoundingClientRect() }))
			.filter(({ text }) => /^(文件|Files)\\s+[1-9]\\d*$/i.test(text));
		const target = candidates[0];
		if (!target) return null;
		return {
			x: Math.round(target.rect.x + target.rect.width / 2),
			y: Math.round(target.rect.y + target.rect.height / 2),
			text: target.text,
			rect: [Math.round(target.rect.x), Math.round(target.rect.y), Math.round(target.rect.width), Math.round(target.rect.height)],
		};
	})()`);
	if (!point) return { clicked: false, reason: "counted-files-toggle-not-found" };
	await clickAt(point.x, point.y);
	await sleep(600);
	return { clicked: true, ...point };
}

async function getWorkspaceSnapshot() {
	return await cdp.evaluate(`(() => {
		const parts = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 3) {
				const v = (n.nodeValue || '').trim();
				if (v) parts.push(v);
			} else if (n.nodeType === 1) {
				for (const attr of ['data-item-path', 'data-path', 'aria-label', 'title']) {
					const v = n.getAttribute && n.getAttribute(attr);
					if (v) parts.push(v);
				}
				if (n.shadowRoot) walk(n.shadowRoot);
			}
			for (const c of n.childNodes || []) walk(c);
		};
		const containers = [];
		const seenRoots = new Set();
		const findContainers = (root) => {
			if (!root || seenRoots.has(root)) return;
			seenRoots.add(root);
			for (const el of root.querySelectorAll('file-tree-container')) containers.push(el);
			for (const el of root.querySelectorAll('*')) {
				if (el.shadowRoot) findContainers(el.shadowRoot);
			}
		};
		findContainers(document);
		let visibleContainerCount = 0;
		for (const el of containers) {
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0 || el.closest('[inert]')) continue;
			visibleContainerCount += 1;
			walk(el);
		}
		return {
			t: performance.now(),
			hash: location.hash,
			tree: parts.join('\\n'),
			body: (document.body?.innerText || '').slice(0, 5000),
			fileTreeContainerCount: containers.length,
			visibleFileTreeContainerCount: visibleContainerCount,
			surfaceOwners: [...document.querySelectorAll("[data-terminal-workspace],[data-composer-workspace]")]
				.filter(el => !el.closest("#terminal-parking,[inert]") && el.checkVisibility({checkVisibilityCSS:true, checkOpacity:true}) && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
				.map(({dataset: d}) => ({workspaceId: d.terminalWorkspace ?? d.composerWorkspace, hostId: d.terminalHost ?? d.composerHost})),
			visibleXterms: [...document.querySelectorAll('.xterm')].filter((el) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && !el.closest('[inert]');
			}).length,
			visibleEditors: [...document.querySelectorAll('.cm-content')].filter((el) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && !el.closest('[inert]');
			}).length,
		};
	})()`);
}

async function getCodeEditorEvidence(markers = []) {
	return await cdp.evaluate(`(() => {
		const markers = ${JSON.stringify(markers)};
		const isVisible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]');
		};
		const editors = [...document.querySelectorAll('.cm-content')].map((el, index) => {
			const r = el.getBoundingClientRect();
			const text = el.textContent || '';
			const paneText = (el.closest('[data-pane-id], [role="tabpanel"], main')?.textContent || '').replace(/\s+/g, ' ').slice(0, 500);
			return {
				index,
				visible: isVisible(el),
				width: Math.round(r.width),
				height: Math.round(r.height),
				contentEditable: el.getAttribute('contenteditable'),
				ariaLabel: el.getAttribute('aria-label'),
				active: document.activeElement === el || el.contains(document.activeElement),
				textLength: text.length,
				textTail: text.slice(-260),
				markers: Object.fromEntries(markers.map((marker) => [marker, text.includes(marker)])),
				paneText,
			};
		});
		const body = document.body?.innerText || '';
		return {
			hash: location.hash,
			activeElement: document.activeElement ? {
				tag: document.activeElement.tagName,
				className: document.activeElement.className,
				contentEditable: document.activeElement.getAttribute('contenteditable'),
			} : null,
			editors,
			visibleEditorCount: editors.filter((editor) => editor.visible).length,
			bodyHasLoading: /正在加载|Loading/i.test(body),
			bodyHasConflict: /conflict|冲突|overwrite|覆盖|reload|重新加载/i.test(body),
			bodyHasSaveError: /save.*(failed|error)|保存.*(失败|错误)|could not save|无法保存/i.test(body),
			bodyHasOrphaned: /orphan|deleted on disk|磁盘.*删除|文件.*删除/i.test(body),
			bodyTail: body.slice(-1800),
		};
	})()`);
}

function compactSample(snap, correctNeedle, wrongNeedle) {
	return {
		t: Math.round(snap.t * 100) / 100,
		hash: snap.hash,
		correct: snap.tree.includes(correctNeedle),
		wrong: snap.tree.includes(wrongNeedle),
		treeEmpty: snap.tree.length === 0,
		visibleXterms: snap.visibleXterms,
		visibleEditors: snap.visibleEditors,
		fileTreeContainers: snap.fileTreeContainerCount,
		visibleFileTreeContainers: snap.visibleFileTreeContainerCount,
		treeHead: snap.tree.slice(0, 160),
	};
}

// Sampling observer for one environment switch. The loop keeps sampling for
// the full trailing window so a late stale response overwriting correct
// content is always seen — that leak observation is a data-isolation oracle
// and is never removed. What changed in this revision: the observer is a
// foreground promise graph instead of one blocking loop, so the user-latency
// measurement (clicking the file the moment the correct tree is visible) runs
// CONCURRENTLY with the trailing leak-observation window instead of after it.
// The fixed trailingWindowMs therefore no longer inflates actionable timings.
function startEnvironmentSwitchObserver({
	expectedWorkspaceId,
	expectedHostId,
	correctNeedle,
	wrongNeedle,
	clickPageTs,
	timeoutMs = 25000,
	label = "environment switch",
	requireFileTree = true,
	// Keep sampling after the first correct frame: a stale response from the
	// previous workspace can land late and overwrite correct content, which a
	// break-at-first-correct loop can never see.
	trailingWindowMs = 1200,
}) {
	const startedNode = performance.now();
	const samples = [];
	let firstRouteT = null;
	let firstCorrectT = null;
	let postCorrectWrong = 0;
	let postCorrectEmpty = 0;
	let correctFinalStable = false;
	let leakStart = null;
	let leakEnd = null;
	const leakWindows = [];
	let lastSnap = null;
	const closeLeak = (endT) => {
		if (leakStart === null) return;
		leakWindows.push({ startMs: Math.round((leakStart - clickPageTs) * 100) / 100, endMs: Math.round((endT - clickPageTs) * 100) / 100 });
		leakStart = null;
		leakEnd = null;
	};

	let resolveFirstCorrect;
	let rejectFirstCorrect;
	const firstCorrect = new Promise((resolve, reject) => {
		resolveFirstCorrect = resolve;
		rejectFirstCorrect = reject;
	});
	// The caller may only await `done`; never let firstCorrect reject unhandled.
	firstCorrect.catch(() => undefined);

	const done = (async () => {
		let firstCorrectSettled = false;
		while (performance.now() - startedNode < timeoutMs) {
			const snap = await getWorkspaceSnapshot();
			lastSnap = snap;
			const correct = snap.tree.includes(correctNeedle) && !snap.tree.includes(wrongNeedle);
			const onTargetRoute = snap.hash.includes(`/workspace/${expectedWorkspaceId}`);
			const wrongSurface = expectedHostId && snap.surfaceOwners.some(row =>
				row.workspaceId !== expectedWorkspaceId || (row.hostId && row.hostId !== expectedHostId));
			const wrongOnTargetRoute = onTargetRoute && (snap.tree.includes(wrongNeedle) || wrongSurface);
			if (onTargetRoute && firstRouteT === null) firstRouteT = snap.t;
			if (wrongOnTargetRoute) {
				if (leakStart === null) leakStart = snap.t;
				leakEnd = snap.t;
			} else if (leakStart !== null && leakEnd !== null) {
				closeLeak(leakEnd);
			}
			samples.push(compactSample(snap, correctNeedle, wrongNeedle));
			if (onTargetRoute && correct && firstCorrectT === null) {
				firstCorrectT = snap.t;
				firstCorrectSettled = true;
				resolveFirstCorrect({
					routeT: firstRouteT,
					firstCorrectT,
					routeMs: firstRouteT === null ? null : Math.round((firstRouteT - clickPageTs) * 100) / 100,
					fileTreeMs: Math.round((firstCorrectT - clickPageTs) * 100) / 100,
				});
			}
			if (firstCorrectT !== null && snap.t > firstCorrectT) {
				if (wrongOnTargetRoute) postCorrectWrong += 1;
				if (onTargetRoute && snap.tree.length === 0) postCorrectEmpty += 1;
			}
			const settled = firstCorrectT !== null && correct && !wrongOnTargetRoute;
			if (settled) correctFinalStable = true;
			if (!settled && firstCorrectT !== null) correctFinalStable = false;
			const readyToConclude = onTargetRoute && (!requireFileTree || firstCorrectT !== null);
			const trailingDone = firstCorrectT === null || (snap.t - firstCorrectT) >= trailingWindowMs;
			if (readyToConclude && (!requireFileTree || trailingDone)) break;
			await sleep(60);
		}
		if (leakStart !== null && leakEnd !== null) closeLeak(leakEnd);
		if (firstRouteT === null || (requireFileTree && firstCorrectT === null)) {
			const failure = new Error(
				`observeEnvironmentSwitch failed for ${label}: route=${firstRouteT !== null} correctTree=${requireFileTree ? firstCorrectT !== null : "not-required"} ` +
				`expectedWorkspace=${expectedWorkspaceId} last=${JSON.stringify({ hash: lastSnap?.hash, tree: lastSnap?.tree.slice(0, 300), body: lastSnap?.body.slice(0, 500) })} ` +
				`samplesTail=${JSON.stringify(samples.slice(-12))}`,
			);
			if (!firstCorrectSettled) rejectFirstCorrect(failure);
			throw failure;
		}
		if (!firstCorrectSettled) {
			// requireFileTree=false path: nothing correct was awaited, resolve with
			// whatever the route timing was so callers never hang.
			resolveFirstCorrect({
				routeT: firstRouteT,
				firstCorrectT: null,
				routeMs: firstRouteT === null ? null : Math.round((firstRouteT - clickPageTs) * 100) / 100,
				fileTreeMs: null,
			});
		}
		const traces = await cdp.evaluate(`window.__yanhuoWorkspaceSwitchPerf?.getTraces?.() ?? []`).catch(() => []);
		const trace = traces.at(-1) ?? null;
		return {
			clickPageTs,
			routeMs: Math.round((firstRouteT - clickPageTs) * 100) / 100,
			fileTreeMs: firstCorrectT === null ? null : Math.round((firstCorrectT - clickPageTs) * 100) / 100,
			leakWindows,
			transientLeakCount: leakWindows.length,
			postCorrectWrong,
			postCorrectEmpty,
			correctFinalStable,
			samples,
			trace,
			trailingWindowMs,
		};
	})();
	// Callers decide which promise to await; suppress noise on the other one.
	done.catch(() => undefined);
	return { firstCorrect, done, samples };
}

// Serialized form retained for warmup/restore call sites that have no
// interaction to measure: identical detection logic and identical failure
// semantics, still bound to the full trailing leak-observation window.
async function observeEnvironmentSwitch(options) {
	const observer = startEnvironmentSwitchObserver(options);
	return await observer.done;
}

// Independent user-latency milestones for one file-open interaction:
// - contentVisibleT: editor pane visible with the correct file content
// - interactiveT: the same editor additionally reports contenteditable=true
//   and is outside any inert subtree — the first moment a keystroke would land.
// Both are recorded as page-clock timestamps so they can be expressed relative
// to the environment click or to the file click without sharing state.
async function diagnoseFileOpenInteraction(fileName, contentNeedle) {
	return await cdp.evaluate(`(() => {
		const fileName = ${JSON.stringify(fileName)};
		const needle = ${JSON.stringify(contentNeedle)};
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]');
		};
		const editors = [...document.querySelectorAll('.cm-content')].map((el) => {
			const r = el.getBoundingClientRect();
			return {
				rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
				visible: visible(el),
				inert: Boolean(el.closest('[inert]')),
				contenteditable: el.getAttribute('contenteditable'),
				containsNeedle: (el.textContent || '').includes(needle),
				textHead: (el.textContent || '').slice(0, 120),
				textTail: (el.textContent || '').slice(-120),
			};
		});
		const rows = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 1) {
				const p = (n.getAttribute && n.getAttribute('data-item-path')) || '';
				const t = (n.textContent || '').trim();
				if (p.includes(fileName) || t === fileName) {
					const r = n.getBoundingClientRect();
					rows.push({ path: p, text: t.slice(0, 120), rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], visible: r.width > 0 && r.height > 0 });
				}
				if (n.shadowRoot) walk(n.shadowRoot);
			}
			for (const c of n.childNodes || []) walk(c);
		};
		for (const host of document.querySelectorAll('file-tree-container')) walk(host);
		const textSnippets = [];
		for (const el of document.querySelectorAll('div, span, p, button')) {
			if (!visible(el)) continue;
			const text = (el.innerText || '').trim();
			if (!text || text.length > 160) continue;
			if (/loading|加载|error|failed|失败|not found|找不到/i.test(text)) {
				textSnippets.push(text);
				if (textSnippets.length >= 12) break;
			}
		}
		const tabLike = [...document.querySelectorAll('[role="tab"], button, a')]
			.filter(visible)
			.map((el) => ({ text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 100), selected: el.getAttribute('aria-selected'), rect: (() => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; })() }))
			.filter((row) => row.text && (row.text.includes(fileName) || row.text.includes('shared.txt') || row.selected === 'true'))
			.slice(0, 30);
		return {
			hash: location.hash,
			editors,
			rows,
			textSnippets,
			tabLike,
			bodyExcerpt: (document.body?.innerText || '').slice(0, 1200),
		};
	})()`);
}

async function measureFileOpenInteraction(fileName, contentNeedle, clickPageTs) {
	const startT = await cdp.evaluate(`performance.now()`);
	await clickFileTreeItem(fileName);
	const deadline = Date.now() + 15000;
	let contentVisibleT = null;
	let interactiveT = null;
	let lastProbe = null;
	while (Date.now() < deadline) {
		lastProbe = await cdp.evaluate(`(() => {
			const needle = ${JSON.stringify(contentNeedle)};
			const out = { t: performance.now(), contentVisible: false, interactive: false };
			for (const el of document.querySelectorAll('.cm-content')) {
				const r = el.getBoundingClientRect();
				const visible = r.width > 0 && r.height > 0 && !el.closest('[inert]');
				if (!visible || !(el.textContent || '').includes(needle)) continue;
				out.contentVisible = true;
				if (el.getAttribute('contenteditable') === 'true') {
					out.interactive = true;
					break;
				}
			}
			return out;
		})()`);
		if (lastProbe.contentVisible && contentVisibleT === null) contentVisibleT = lastProbe.t;
		if (lastProbe.interactive) {
			interactiveT = lastProbe.t;
			break;
		}
		await sleep(60);
	}
	if (contentVisibleT === null || interactiveT === null) {
		const diagnosis = await diagnoseFileOpenInteraction(fileName, contentNeedle).catch((error) => ({ diagnosisError: String(error?.message ?? error) }));
		throw new Error(
			`${fileName} open and editable after environment switch did not arrive: contentVisible=${contentVisibleT !== null} interactive=${interactiveT !== null} diagnosis=${JSON.stringify(diagnosis).slice(0, 3000)}`,
		);
	}
	const endT = interactiveT;
	return {
		openMs: Math.round((endT - startT) * 100) / 100,
		contentVisibleSinceClickMs: Math.round((contentVisibleT - clickPageTs) * 100) / 100,
		editorInteractiveSinceClickMs: Math.round((interactiveT - clickPageTs) * 100) / 100,
		contentVisibleSinceFileClickMs: Math.round((contentVisibleT - startT) * 100) / 100,
		actionableSinceClickMs: Math.round((interactiveT - clickPageTs) * 100) / 100,
		actionableDefinition:
			"environment click -> correct file content visible in an editor that reports contenteditable=true outside inert subtrees; the leak-observation trailing window runs concurrently and is not included",
	};
}

// Evaluated in the renderer. Never select a parked helper or an unrelated textarea.
function surfaceNodes(owner) {
	const visible = (el) => el && !el.closest("#terminal-parking,[inert],[aria-hidden=true]") &&
		el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
		el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
	const one = (selector) => {
		const matches = [...document.querySelectorAll(selector)].filter(visible);
		return matches.length === 1 ? matches[0] : null;
	};
	const term = one("[data-terminal-workspace] .xterm");
	const chat = one('[data-composer-workspace] :is([contenteditable="true"],textarea):not([disabled],[readonly],[aria-disabled=true])');
	const t = term?.closest("[data-terminal-workspace]")?.dataset;
	const a = chat?.closest("[data-composer-workspace]")?.dataset;
	const route = location.hash.split("?")[0].split("/").includes(owner.workspaceId);
	const terminal = term?.querySelector(".xterm-helper-textarea:not([disabled],[readonly])");
	const hasScreen = [...(term?.querySelectorAll(".xterm-rows > div,canvas") ?? [])].some(visible);
	const rightHost = (id) => id && (owner.hostId ? id === owner.hostId : id !== owner.remoteId);
	const terminalOk = route && t?.terminalWorkspace === owner.workspaceId &&
		rightHost(t.terminalHost) && t.terminalState === "open" && t.terminalId &&
		(!owner.terminalId || t.terminalId === owner.terminalId) && hasScreen && terminal;
	const chatOk = route && a?.composerWorkspace === owner.workspaceId && rightHost(a.composerHost) &&
		(!owner.sessionId || owner.sessionId === a.composerSession) && chat;
	return { terminal: terminalOk || null, chat: chatOk || null, t, a, route, hasScreen,
		editor: one(".cm-content[contenteditable=true]"),
		draft: chat?.value ?? chat?.textContent ?? "" };
}

function surfaceEval(owner, body) {
	const { workspaceId, hostId, terminalId, sessionId } = owner;
	const spec = JSON.stringify({ workspaceId, hostId, terminalId, sessionId, remoteId: REMOTE_MACHINE_ID });
	return `(() => { const s = (${surfaceNodes.toString()})(${spec}); ${body} })()`;
}

async function primeSurfaces(owner, file, needle) {
	for (const [key, modifiers, condition] of [["J", 11, "s.chat"], ["D", 10, "s.chat && s.terminal"]]) {
		for (const type of ["keyDown", "keyUp"]) {
			await cdp.send("Input.dispatchKeyEvent", { type, key, code: "Key" + key, windowsVirtualKeyCode: key.charCodeAt(0), modifiers });
		}
		await cdp.waitFor(surfaceEval(owner, "return Boolean(" + condition + ");"), {
			timeoutMs: 25000, intervalMs: 100, label: "visible workspace split " + key,
		});
	}
	await measureFileOpenInteraction(file, needle, await cdp.evaluate("performance.now()"));
	const identity = await cdp.evaluate(surfaceEval(owner, `
		if (!s.editor || !s.terminal || !s.chat || s.t.terminalHost !== s.a.composerHost || s.draft.trim()) return null;
		return { hostId: s.t.terminalHost, terminalId: s.t.terminalId, sessionId: s.a.composerSession };
	`));
	if (!identity) throw new Error("Expected editor, live terminal and fresh chat in the same workspace");
	Object.assign(owner, identity);
}

async function proveSurfaces(owner, other, cycle, clickPageTs) {
	const marker = "RC" + crypto.randomBytes(6).toString("hex");
	const focus = async (name) => {
		const ok = await cdp.evaluate(surfaceEval(owner, `
			if (!s.editor || !s.terminal || !s.chat) return false;
			const el = s.${name};
			el.focus();
			return document.activeElement === el;
		`));
		if (!ok) throw new Error("Surface missing or focus rejected: " + name);
	};
	if (owner.sessionId) {
		const list = await hostTrpcCall(owner.endpoint, owner.headers, "listSessions",
			{ workspaceId: owner.workspaceId }, "GET", "/chat-v3/trpc/");
		const sessions = Array.isArray(list) ? list : list?.sessions ?? [];
		if (!sessions.some(row => (row.id || row.sessionId) === owner.sessionId)) {
			throw new Error("Composer session not found on the expected host");
		}
	}
	const elapsed = async () => Math.round((await cdp.evaluate("performance.now()")) - clickPageTs);
	await focus("chat");
	const draft = await cdp.evaluate(surfaceEval(owner, "return s.draft.trim();"));
	if (draft !== (owner.draft ?? "") || (other.draft && draft.includes(other.draft))) {
		throw new Error("Chat draft did not restore to its owning workspace");
	}
	// Remounting an editor can leave its caret at the beginning of the draft.
	for (const type of ["rawKeyDown", "keyUp"]) {
		await cdp.send("Input.dispatchKeyEvent", { type, key: "End", code: "End", windowsVirtualKeyCode: 35, modifiers: 2 });
	}
	if (!await cdp.evaluate(surfaceEval(owner, "return s.chat && s.chat.contains(document.activeElement);"))) {
		throw new Error("Composer focus changed before typing");
	}
	await cdp.type(marker);
	owner.draft = draft + marker;
	await cdp.waitFor(surfaceEval(owner, `return s.chat && s.draft.trim() === ${JSON.stringify(owner.draft)};`), {
		timeoutMs: 2500, intervalMs: 50, label: "scoped composer input echo",
	});
	const agentEchoMs = await elapsed();
	await focus("terminal");
	const token = "PTY" + crypto.randomBytes(6).toString("hex");
	await cdp.type("echo " + token);
	if (!await cdp.evaluate(surfaceEval(owner, "return s.terminal && document.activeElement === s.terminal;"))) {
		throw new Error("Terminal focus changed before Enter");
	}
	await cdp.press("Enter");
	const deadline = Date.now() + 12000;
	while (Date.now() < deadline) {
		const snap = await hostTrpcCall(owner.endpoint, owner.headers, "terminal.snapshot",
			{ terminalId: owner.terminalId, workspaceId: owner.workspaceId, maxLines: 50 }, "GET");
		const lines = snap.text.split(/\r?\n/).map(line => line.trim());
		if (other.token && lines.includes(other.token)) throw new Error("Foreign terminal echo");
		if (snap.terminalId === owner.terminalId && lines.includes(token)) {
			owner.token = token;
			return { cycle, hostId: owner.hostId, workspaceId: owner.workspaceId, terminalId: owner.terminalId,
				sessionId: owner.sessionId ?? null, agentEchoMs, terminalEchoMs: await elapsed() };
		}
		await sleep(100);
	}
	throw new Error("No terminal output on the expected host and workspace");
}

// Surface readiness probes that run concurrently with the file-open
// measurement and the leak-observation window. These are observational: a
// surface that the automatic restoration never opens is reported as null with
// a reason, never as zero.
async function measureSurfaceReadiness(clickPageTs, owner, { timeoutMs = 8000, intervalMs = 120 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let terminalUsableT = null;
	let agentUsableT = null;
	let sawTerminal = false;
	let sawAgentInput = false;
	let lastProbeDiag = null;
	while (Date.now() < deadline) {
		const probe = await cdp.evaluate(surfaceEval(owner, `
			return {
				t: performance.now(), terminalUsable: Boolean(s.terminal), agentUsable: Boolean(s.chat),
				sawTerminal: Boolean(s.t), sawAgentInput: Boolean(s.a), hasScreen: s.hasScreen,
				terminalWorkspace: s.t?.terminalWorkspace, terminalHost: s.t?.terminalHost,
				agentWorkspace: s.a?.composerWorkspace, agentHost: s.a?.composerHost,
				sawParkedTerminal: document.querySelectorAll("#terminal-parking .xterm").length,
				sawInertTerminal: document.querySelectorAll("[inert] .xterm").length,
				sawDisabledAgentInput: document.querySelectorAll("[data-composer-workspace] :is(textarea:disabled,[aria-disabled=true])").length,
			};
		`));
		if (probe.terminalUsable && terminalUsableT === null) terminalUsableT = probe.t;
		if (probe.agentUsable && agentUsableT === null) agentUsableT = probe.t;
		if (probe.sawTerminal) sawTerminal = true;
		if (probe.sawAgentInput) sawAgentInput = true;
		lastProbeDiag = probe;
		if (terminalUsableT !== null && agentUsableT !== null) break;
		await sleep(intervalMs);
	}
	const rel = (t) => (t === null ? null : Math.round((t - clickPageTs) * 100) / 100);
	const termReason = terminalUsableT === null
		? (sawTerminal
			? "xterm visible without matching live PTY, workspace, host or rendered screen"
			: lastProbeDiag?.sawParkedTerminal > 0
				? `terminal mounted but parked in inactive tab (#terminal-parking=${lastProbeDiag.sawParkedTerminal})`
				: lastProbeDiag?.sawInertTerminal > 0
					? `terminal mounted inside inert subtree (inert=${lastProbeDiag.sawInertTerminal})`
					: "no terminal surface restored in this workspace within probe window")
		: null;
	const agentReason = agentUsableT === null
		? (lastProbeDiag?.sawDisabledAgentInput > 0
			? `chat input visible but disabled within probe window (disabled=${lastProbeDiag.sawDisabledAgentInput})`
			: sawAgentInput
				? "chat input visible but not enabled within probe window"
				: "no enabled chat input visible within probe window")
		: null;
	return {
		terminalUsableSinceClickMs: rel(terminalUsableT),
		terminalUnavailableReason: termReason,
		agentUsableSinceClickMs: rel(agentUsableT),
		agentUnavailableReason: agentReason,
		surfaceDiagnostics: lastProbeDiag,
	};
}

// Read the production connect-stage waterfalls written by RemoteIdeConnector
// into <userData>/remote-connect-traces/*.jsonl. Pure observation: missing
// files (older builds) yield an explanatory marker instead of a failure.
// Scenario classification mirrors tools/perf-switch/analyze-connect-traces.mjs.
function collectConnectTraces() {
	const classify = (trace, prior) => {
		const s = trace.scenario ?? {};
		const stages = new Set((trace.stages ?? []).map((st) => st.stage));
		const uploaded = stages.has("runtimeUploadScp");
		const hostServiceStarted =
			stages.has("remoteHostServiceStartSsh") ||
			stages.has("remoteHostServiceStageAfterTimeoutSsh");
		if (s.releasePresent === false || uploaded) {
			const isUpgrade = s.hostServicePidAliveAtInspection === true || prior.length > 0;
			return isUpgrade ? "E" : "D";
		}
		const rotation = s.reusedHostEnv === false;
		const familyB = /backoff|host-presence|system-resume/.test(String(s.trigger ?? ""));
		const base = familyB ? "B" : "A";
		if (hostServiceStarted) return `${base}+host-restart`;
		return rotation ? `${base}+rotation` : base;
	};
	try {
		const roamingDir = path.join(HOME, "AppData", "Roaming");
		const jsonlFiles = [];
		for (const appDir of fs.readdirSync(roamingDir, { withFileTypes: true })) {
			if (!appDir.isDirectory()) continue;
			const tracesDir = path.join(roamingDir, appDir.name, "remote-connect-traces");
			if (!fs.existsSync(tracesDir)) continue;
			for (const entry of fs.readdirSync(tracesDir)) {
				if (entry.endsWith(".jsonl")) jsonlFiles.push(path.join(tracesDir, entry));
			}
		}
		const all = [];
		for (const file of jsonlFiles) {
			for (const line of fs.readFileSync(file, "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					all.push({ file, trace: JSON.parse(line) });
				} catch {}
			}
		}
		all.sort((a, b) => (a.trace.startedWallMs ?? 0) - (b.trace.startedWallMs ?? 0));
		const rows = all.map((entry, index) => {
			const prior = all
				.slice(0, index)
				.filter((other) => other.file === entry.file)
				.map((other) => other.trace);
			return {
				machineTraceFile: path.basename(entry.file),
				startedAtIso: entry.trace.startedWallMs ? new Date(entry.trace.startedWallMs).toISOString() : null,
				processUptimeMsAtStart: entry.trace.processUptimeMsAtStart,
				scenario: classify(entry.trace, prior),
				outcome: entry.trace.outcome,
				totalMs: entry.trace.totalMs,
				// Zero-duration entries are tracer marks, not real sessions (e.g.
				// "hostEnvPromotionSsh merged into remoteHostServiceStartSsh").
				sshSessionCount: (entry.trace.stages ?? []).filter(
					(st) => /ssh|scp/i.test(st.stage) && (st.durationMs ?? 0) > 0,
				).length,
				scenarioInputs: entry.trace.scenario ?? {},
				stages: entry.trace.stages ?? [],
			};
		});
		return {
			available: rows.length > 0,
			note: rows.length > 0
				? "production RemoteConnectTracer waterfalls; stage offsets are ms since attempt start on a monotonic main-process clock"
				: "no remote-connect-traces JSONL found (build predates connect instrumentation or no connect happened)",
			attempts: rows,
		};
	} catch (error) {
		return {
			available: false,
			note: `connect trace collection failed: ${error instanceof Error ? error.message : String(error)}`,
			attempts: [],
		};
	}
}

async function latestWorkspaceSwitchTrace(workspaceId) {
	const traces = await cdp
		.evaluate(`window.__yanhuoWorkspaceSwitchPerf?.getTraces?.() ?? []`)
		.catch(() => []);
	const matching = traces.filter((trace) => trace?.toWorkspaceId === workspaceId);
	return matching.at(-1) ?? traces.at(-1) ?? null;
}

function summarizeWorkspaceSwitchTrace(trace) {
	if (!trace) return null;
	const deltas = trace.deltasMs ?? {};
	const diff = (later, earlier) =>
		typeof deltas[later] === "number" && typeof deltas[earlier] === "number"
			? Math.round((deltas[later] - deltas[earlier]) * 100) / 100
			: null;
	return {
		id: trace.id,
		source: trace.source,
		trigger: trace.meta?.trigger ?? null,
		cancelled: trace.cancelled,
		staleCommitsBlocked: trace.staleCommitsBlocked,
		deltasMs: deltas,
		stagesMs: {
			clickToRouteCommit: diff("routeCommit", "click"),
			routeCommitToWorkspaceRow: diff("workspaceRowReady", "routeCommit"),
			workspaceRowToHostTarget: diff("hostTargetReady", "workspaceRowReady"),
			hostTargetToLiveHostConfirmation: diff("liveHostConfirmed", "hostTargetReady"),
			liveHostToHostServiceQuery: diff("hostServiceQueryReady", "liveHostConfirmed"),
			hostServiceQueryToFileTree: diff("fileTreeReady", "hostServiceQueryReady"),
			fileTreeToGitReady: diff("gitReady", "fileTreeReady"),
			gitReadyToFirstActionable: diff("firstActionable", "gitReady"),
		},
		meta: trace.meta ?? {},
	};
}

async function waitForFileTree(predicate, { timeoutMs = 30000, intervalMs = 80, label = "file tree" } = {}) {
	const deadline = Date.now() + timeoutMs;
	let lastText = "";
	while (Date.now() < deadline) {
		lastText = await getFileTreeText();
		if (predicate(lastText)) return { joined: lastText };
		await sleep(intervalMs);
	}
	try {
		await shot("debug-timeout");
	} catch {}
	throw new Error(`waitForFileTree timed out: ${label} (treeText=${JSON.stringify(lastText.slice(0, 300))})`);
}

async function clickFileTreeItem(needle) {
	const pos = await cdp.evaluate(`(() => {
		const target = ${JSON.stringify(needle)};
		const matches = [];
		const walk = (n) => {
			if (!n) return;
			if (n.nodeType === 1) {
				const p = (n.getAttribute && n.getAttribute('data-item-path')) || '';
				const t = (n.textContent || '').trim();
				if (p === target || p.endsWith('/' + target) || t === target) {
					const r = n.getBoundingClientRect();
					if (r.width > 0 && r.height > 0) {
						matches.push({ node: n, area: r.width * r.height, hasPath: Boolean(p) });
					}
				}
				if (n.shadowRoot) walk(n.shadowRoot);
			}
			for (const c of n.childNodes || []) walk(c);
		};
		for (const host of document.querySelectorAll('file-tree-container')) {
			walk(host);
		}
		if (matches.length === 0) return null;
		matches.sort((a, b) => (b.hasPath - a.hasPath) || (a.area - b.area));
		const chosen = matches[0];
		chosen.node.scrollIntoView({ block: 'center', inline: 'center' });
		const r = chosen.node.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return null;
		return {
			x: Math.round(r.x + r.width / 2),
			y: Math.round(r.y + r.height / 2),
			area: chosen.area,
			hasPath: chosen.hasPath,
			viewport: [window.innerWidth, window.innerHeight],
		};
	})()`);
	if (!pos) throw new Error(`clickFileTreeItem: "${needle}" not found inside file-tree-container`);
	await sleep(80);
	const visible =
		pos.x >= 0 && pos.y >= 0 && pos.x < (pos.viewport?.[0] ?? 0) && pos.y < (pos.viewport?.[1] ?? 0);
	if (!visible) {
		throw new Error(`clickFileTreeItem: "${needle}" remains outside the viewport after scrollIntoView: ${JSON.stringify(pos)}`);
	}
	await clickAt(pos.x, pos.y);
	return pos;
}

async function openWorkspaceInUI(wsName, wsId, timeoutMs = 15000) {
	// Wait for the workspace item to appear in the left sidebar, then click it (real TanStack Router navigation)
	const deadline = Date.now() + timeoutMs;
	let clicked = null;
	while (Date.now() < deadline) {
		clicked = await cdp.evaluate(`(() => {
			const target = ${JSON.stringify(wsName)};
			const els = [...document.querySelectorAll('a, button, [role="treeitem"], [role="button"], div, span')];
			for (const el of els) {
				if ((el.textContent || '').trim() === target) {
					const r = el.getBoundingClientRect();
					if (r.width > 0 && r.height > 0 && r.left < 360) {
						return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
					}
				}
			}
			return null;
		})()`);
		if (clicked) break;
		await sleep(300);
	}
	let navigationMethod = "sidebar-click";
	if (clicked) {
		await clickAt(clicked.x, clicked.y);
		logStep(`Clicked sidebar workspace "${wsName}" at (${clicked.x},${clicked.y})`);
	} else {
		navigationMethod = "bootstrap-hash";
		await cdp.evaluate(`window.location.hash = '#/workspace/${wsId}'`);
		logStep(`BOOTSTRAP ONLY: sidebar row absent, navigated once via hash to #/workspace/${wsId} to seed workspace memory`);
	}
	await sleep(1000);
	return { navigationMethod, sidebarClicked: Boolean(clicked) };
}

async function hasVisibleFileTree() {
	return await cdp.evaluate(`(() => [...document.querySelectorAll('file-tree-container')].some((el) => {
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
	}))()`);
}

async function activateTopTabByText(label) {
	const pos = await cdp.evaluate(`(() => {
		const full = ${JSON.stringify(label)};
		const clipped = full.slice(1);
		const visiblePrefix = full.slice(0, Math.min(5, full.length));
		const hits = [...document.querySelectorAll('[data-tab-slot]')]
			.map((el) => {
				const r = el.getBoundingClientRect();
				const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
				return r.width > 0 && r.height > 0 && r.top < 48 && (text.includes(full) || (clipped && text.includes(clipped)) || (visiblePrefix && text.includes(visiblePrefix)))
					? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), right: r.right, text }
					: null;
			})
			.filter(Boolean);
		hits.sort((a, b) => b.right - a.right);
		return hits[0] ?? null;
	})()`);
	if (!pos) return false;
	await clickAt(pos.x, pos.y);
	logStep(`Activated top tab "${pos.text}" at (${pos.x},${pos.y})`);
	return true;
}

async function activateFileViewAndWaitForTree(fileLabel, { correctNeedle, wrongNeedle, timeoutMs = 20000, label = "file view" }) {
	const deadline = Date.now() + timeoutMs;
	let tree = "";
	let triedFilesPane = false;
	while (Date.now() < deadline) {
		const clicked = await activateTopTabByText(fileLabel);
		if (!clicked && !triedFilesPane) {
			triedFilesPane = true;
			await ensureFilesTabOpen();
		}
		tree = await getFileTreeText();
		if (tree.includes(correctNeedle) && !tree.includes(wrongNeedle)) return tree;
		await sleep(300);
	}
	throw new Error(`${label} did not show the expected file tree: ${tree.slice(0, 300)}`);
}

async function ensureFilesTabOpen() {
	const findFilesTarget = async () =>
		await cdp.evaluate(`(() => {
			const hits = [...document.querySelectorAll('button, [role="menuitem"]')]
				.map((el) => {
					const r = el.getBoundingClientRect();
					const text = (el.textContent || el.innerText || '').trim().replace(/\s+/g, ' ');
					return r.width > 0 && r.height > 0 && (text === '文件' || text === 'Files')
						? {
							x: Math.round(r.x + r.width / 2),
							y: Math.round(r.y + r.height / 2),
							area: r.width * r.height,
							right: r.right,
							top: r.top,
							menu: el.getAttribute('role') === 'menuitem' ? 1 : 0,
							text,
						}
						: null;
				})
				.filter(Boolean);
			hits.sort((a, b) => (b.menu - a.menu) || (b.area - a.area) || (b.right - a.right));
			return hits[0] ?? null;
		})()`);
	const findPlusButton = async () =>
		await cdp.evaluate(`(() => {
			const hits = [...document.querySelectorAll('button')]
				.filter((button) => button.querySelector('svg.lucide-plus'))
				.map((button) => {
					const r = button.getBoundingClientRect();
					return r.width > 0 && r.height > 0 && r.top < 48
						? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), right: r.right, hasMenu: button.getAttribute('aria-haspopup') === 'menu' }
						: null;
				})
				.filter(Boolean);
			hits.sort((a, b) => b.right - a.right);
			return hits[0] ?? null;
		})()`);
	const domClickFilesTarget = async () =>
		await cdp.evaluate(`(() => {
			const hits = [...document.querySelectorAll('button, [role="menuitem"]')]
				.map((el) => {
					const r = el.getBoundingClientRect();
					const text = (el.textContent || el.innerText || '').trim().replace(/\s+/g, ' ');
					return r.width > 0 && r.height > 0 && (text === '文件' || text === 'Files')
						? { el, area: r.width * r.height, right: r.right, menu: el.getAttribute('role') === 'menuitem' ? 1 : 0, text }
						: null;
				})
				.filter(Boolean);
			hits.sort((a, b) => (b.menu - a.menu) || (b.area - a.area) || (b.right - a.right));
			const hit = hits[0];
			if (!hit) return null;
			hit.el.click();
			return hit.text;
		})()`);

	for (let attempt = 0; attempt < 5; attempt++) {
		if (await hasVisibleFileTree()) return true;

		let filesTarget = await findFilesTarget();
		if (!filesTarget) {
			const plus = await findPlusButton();
			if (!plus) {
				await sleep(400);
				continue;
			}
			await clickAt(plus.x, plus.y);
			logStep(`Clicked visible plus button at (${plus.x},${plus.y}) to open a Files pane (attempt ${attempt + 1})`);
			await sleep(800);
			filesTarget = await findFilesTarget();
		}
		if (!filesTarget) {
			await sleep(400);
			continue;
		}
		await clickAt(filesTarget.x, filesTarget.y);
		logStep(`Clicked real Files pane target "${filesTarget.text}" at (${filesTarget.x},${filesTarget.y}) (attempt ${attempt + 1})`);
		const deadline = Date.now() + 5000;
		let triedDomClick = false;
		while (Date.now() < deadline) {
			if (await hasVisibleFileTree()) return true;
			if (!triedDomClick && Date.now() + 3800 > deadline) {
				triedDomClick = true;
				const clicked = await domClickFilesTarget();
				if (clicked) logStep(`Retried the same visible Files menu item through its DOM click handler: "${clicked}"`);
			}
			await sleep(200);
		}
	}
	return false;
}

async function switchEnvironment(which, captureMenuShot = null) {
	const envBtn = await cdp.evaluate(`(() => {
		const b = document.querySelector('button[aria-label="执行环境"], button[aria-label="Execution environment"], button[aria-label="Environment"]');
		if (!b) return null;
		const r = b.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`);
	if (!envBtn) throw new Error("Environment switcher button not found");
	await clickAt(envBtn.x, envBtn.y);
	await sleep(350);
	let menuScreenshot = null;
	if (captureMenuShot) {
		menuScreenshot = await shot(captureMenuShot);
	}
	const findMenuItem = `(() => {
		const needles = ${JSON.stringify(which === "local" ? ["本机环境", "本设备", "Local Machine", "Local"] : ["boxd@127.0.0.1", "yanhuo001 (Level4)", "yanhuo001"])};
		const items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [cmdk-item]')];
		const el = items.find((x) => needles.some((n) => (x.innerText || '').includes(n)) && x.getBoundingClientRect().width > 0);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').replace(/\\n/g, ' | ').slice(0, 100) };
	})()`;
	// Rapid-fire cadence can outrun the menu's open/close animation: the click
	// lands while the previous menu is still closing, so the first probe sees
	// no menu at all. Retry briefly, and if the menu never opened (button click
	// swallowed by the transition), re-click the switcher once.
	let item = await cdp.evaluate(findMenuItem);
	const menuDeadline = Date.now() + 2500;
	let reclicked = false;
	while (!item && Date.now() < menuDeadline) {
		await sleep(250);
		item = await cdp.evaluate(findMenuItem);
		if (!item && !reclicked && Date.now() + 1000 > menuDeadline) {
			reclicked = true;
			const anyMenuOpen = await cdp.evaluate(`(() => Boolean(document.querySelector('[role="menuitem"], [role="menuitemradio"], [cmdk-item]')))()`);
			if (!anyMenuOpen) {
				await clickAt(envBtn.x, envBtn.y);
				await sleep(300);
			}
		}
	}
	if (!item) throw new Error(`Environment switcher menu item not found for target=${which}`);
	item.clickPageTs = await cdp.evaluate(`performance.now()`);
	item.clickWallMs = Date.now();
	await clickAt(item.x, item.y);
	item.menuScreenshot = menuScreenshot;
	return item;
}

async function getTerminalDiagnostics() {
	return await cdp.evaluate(`(() => {
		const describeRect = (el) => {
			const r = el.getBoundingClientRect();
			return {
				x: Math.round(r.x),
				y: Math.round(r.y),
				width: Math.round(r.width),
				height: Math.round(r.height),
				visible: r.width > 0 && r.height > 0 && r.bottom >= 0 && r.right >= 0 && r.top < window.innerHeight && r.left < window.innerWidth,
				inParking: Boolean(el.closest('#terminal-parking')),
				inert: Boolean(el.closest('[inert]')),
			};
		};
		const xterms = [...document.querySelectorAll('.xterm')].map((el, index) => ({
			index,
			...describeRect(el),
			textTail: (el.innerText || '').slice(-240),
		}));
		const textareas = [...document.querySelectorAll('.xterm-helper-textarea')].map((el, index) => ({
			index,
			...describeRect(el),
			active: document.activeElement === el,
		}));
		const tabs = [...document.querySelectorAll('[data-tab-slot]')].map((slot, index) => {
			const inner = slot.firstElementChild;
			return {
				index,
				text: (slot.innerText || '').trim().slice(0, 160),
				...describeRect(slot),
				innerClass: inner ? String(inner.className || '') : '',
			};
		});
		const active = document.activeElement;
		return {
			hash: location.hash,
			activeElement: active ? {
				tag: active.tagName,
				className: String(active.className || ''),
				id: active.id || '',
				isXtermTextarea: active.classList ? active.classList.contains('xterm-helper-textarea') : false,
				inParking: Boolean(active.closest && active.closest('#terminal-parking')),
				inert: Boolean(active.closest && active.closest('[inert]')),
			} : null,
			xterms,
			textareas,
			tabs,
			visibleXtermCount: xterms.filter((x) => x.visible && !x.inParking && !x.inert).length,
		};
	})()`);
}

async function clickLastTerminalTab() {
	const pos = await cdp.evaluate(`(() => {
		const slots = [...document.querySelectorAll('[data-tab-slot]')].filter((slot) => {
			const text = (slot.innerText || '').trim();
			const r = slot.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && /^(终端|Terminal)(\\s|$)/i.test(text);
		});
		const slot = slots[slots.length - 1];
		if (!slot) return null;
		const r = slot.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (slot.innerText || '').trim().slice(0, 80) };
	})()`);
	if (!pos) return null;
	await clickAt(pos.x, pos.y);
	return pos;
}

async function clickPagePoint(point, label) {
	if (!point) throw new Error(`Cannot click missing UI element: ${label}`);
	await clickAt(point.x, point.y);
}

async function openChatSessionThroughHistoryUi({ harnessSessionId, visibleNeedles }) {
	const alreadyVisible = await cdp.evaluate(`(() => {
		const body = document.body?.innerText || '';
		return ${JSON.stringify(visibleNeedles)}.some((needle) => body.includes(needle));
	})()`);
	if (alreadyVisible) return { restoredAutomatically: true, usedHistoryPicker: false };

	let chatTrigger = await cdp.evaluate(`(() => {
		const row = [...document.querySelectorAll('button')].map((el) => {
			const r = el.getBoundingClientRect();
			return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').trim(), width: r.width, height: r.height };
		}).filter((b) => b.width > 18 && b.height > 10 && b.y > 20 && b.y < 145 && /^(Chat|聊天)$/.test(b.text));
		return row[0] || null;
	})()`);
	if (!chatTrigger) {
		await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "J", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 11 });
		await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "J", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 11 });
		await sleep(1400);
		chatTrigger = await cdp.evaluate(`(() => {
			const row = [...document.querySelectorAll('button')].map((el) => {
				const r = el.getBoundingClientRect();
				return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: (el.innerText || '').trim(), width: r.width, height: r.height };
			}).filter((b) => b.width > 18 && b.height > 10 && b.y > 20 && b.y < 145 && /^(Chat|聊天)$/.test(b.text));
			return row[0] || null;
		})()`);
	}
	await clickPagePoint(chatTrigger, "chat pane title menu");
	await cdp.waitFor(`[...document.querySelectorAll('[role="menuitem"]')].some((el) => (el.innerText || '').includes('Search all chats') || (el.innerText || '').includes('搜索所有聊天'))`, {
		timeoutMs: 10000,
		intervalMs: 150,
		label: "chat title dropdown menu",
	});
	const searchItem = await cdp.evaluate(`(() => {
		const el = [...document.querySelectorAll('[role="menuitem"]')].find((item) => (item.innerText || '').includes('Search all chats') || (item.innerText || '').includes('搜索所有聊天'));
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
	})()`);
	await clickPagePoint(searchItem, "Search all chats menu item");
	await cdp.waitFor(`[...document.querySelectorAll('input')].some((el) => {
		const label = el.getAttribute('aria-label') || el.placeholder || '';
		const r = el.getBoundingClientRect();
		return r.width > 80 && r.height > 12 && (label.includes('Search chats') || label.includes('搜索聊天'));
	})`, {
		timeoutMs: 10000,
		intervalMs: 150,
		label: "chat history search input",
	});
	const inputPos = await cdp.evaluate(`(() => {
		const el = [...document.querySelectorAll('input')].find((input) => {
			const label = input.getAttribute('aria-label') || input.placeholder || '';
			const r = input.getBoundingClientRect();
			return r.width > 80 && r.height > 12 && (label.includes('Search chats') || label.includes('搜索聊天'));
		});
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), bottom: r.bottom };
	})()`);
	await clickPagePoint(inputPos, "chat history search input");
	await cdp.type(harnessSessionId);
	await sleep(1000);
	const resultPos = await cdp.evaluate(`(() => {
		const input = [...document.querySelectorAll('input')].find((candidate) => {
			const label = candidate.getAttribute('aria-label') || candidate.placeholder || '';
			return label.includes('Search chats') || label.includes('搜索聊天');
		});
		if (!input) return null;
		const inputRect = input.getBoundingClientRect();
		const rows = [...document.querySelectorAll('button')].map((el) => {
			const r = el.getBoundingClientRect();
			return { el, r, text: (el.innerText || '').trim() };
		}).filter(({ r, text }) =>
			r.width > 100 && r.height > 18 && r.top > inputRect.bottom + 2 && r.top < inputRect.bottom + 340 &&
			text && !/Retry|重试/.test(text),
		);
		const row = rows[0];
		if (!row) return null;
		return { x: Math.round(row.r.x + row.r.width / 2), y: Math.round(row.r.y + row.r.height / 2), text: row.text.slice(0, 160) };
	})()`);
	await clickPagePoint(resultPos, `chat history result for ${harnessSessionId}`);
	await sleep(1800);
	const visibleAfter = await cdp.evaluate(`(() => {
		const body = document.body?.innerText || '';
		return ${JSON.stringify(visibleNeedles)}.some((needle) => body.includes(needle));
	})()`);
	return { restoredAutomatically: false, usedHistoryPicker: true, visibleAfter };
}

async function readVisibleRunningClock() {
	return await cdp.evaluate(`(() => {
		const spans = [...document.querySelectorAll('span')]
			.filter((el) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && r.bottom >= 0 && r.right >= 0 && r.top < window.innerHeight && r.left < window.innerWidth && !el.closest('[inert]');
			})
			.map((el) => (el.textContent || '').trim())
			.filter(Boolean);
		const seconds = (minutes, rest) => (Number(minutes || 0) * 60) + Number(rest);
		for (const text of spans) {
			let match = text.match(/(?:Working for|已运行)\\s*(?:(\\d+)\\s*(?:m|分)\\s*)?(\\d+)\\s*(?:s|秒)/);
			if (match) return seconds(match[1], match[2]);
			match = text.match(/^(?:(\\d+)\\s*(?:m|分)\\s*)?(\\d+)\\s*(?:s|秒)$/);
			if (match) return seconds(match[1], match[2]);
		}
		return null;
	})()`);
}

async function sendCtrlShiftT() {
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "T", code: "KeyT", windowsVirtualKeyCode: 84, modifiers: 10 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "T", code: "KeyT", windowsVirtualKeyCode: 84, modifiers: 10 });
}

async function focusVisibleTerminal() {
	const pos = await cdp.evaluate(`(() => {
		const candidates = [...document.querySelectorAll('.xterm')].filter((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 80 && r.height > 40 && r.bottom >= 0 && r.right >= 0 && r.top < window.innerHeight && r.left < window.innerWidth && !el.closest('#terminal-parking') && !el.closest('[inert]');
		});
		const el = candidates[candidates.length - 1];
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return {
			x: Math.round(Math.min(Math.max(r.x + 80, r.x + 8), window.innerWidth - 4)),
			y: Math.round(Math.min(Math.max(r.y + 48, r.y + 8), window.innerHeight - 4)),
			width: Math.round(r.width),
			height: Math.round(r.height),
		};
	})()`);
	if (!pos) return { focused: false, reason: "no-visible-xterm" };
	await clickAt(pos.x, pos.y);
	await sleep(250);
	let state = await cdp.evaluate(`(() => {
		const active = document.activeElement;
		return {
			focused: Boolean(active && active.classList && active.classList.contains('xterm-helper-textarea') && !active.closest('#terminal-parking') && !active.closest('[inert]')),
			activeTag: active ? active.tagName : null,
			activeClass: active ? String(active.className || '') : '',
		};
	})()`);
	if (!state.focused) {
		await cdp.evaluate(`(() => {
			const tas = [...document.querySelectorAll('.xterm-helper-textarea')].filter((el) => !el.closest('#terminal-parking') && !el.closest('[inert]'));
			const ta = tas[tas.length - 1];
			if (ta) ta.focus();
		})()`);
		await sleep(150);
		state = await cdp.evaluate(`(() => {
			const active = document.activeElement;
			return {
				focused: Boolean(active && active.classList && active.classList.contains('xterm-helper-textarea') && !active.closest('#terminal-parking') && !active.closest('[inert]')),
				activeTag: active ? active.tagName : null,
				activeClass: active ? String(active.className || '') : '',
			};
		})()`);
	}
	return { ...state, click: pos };
}

async function selectYanhuoCoderInComposer() {
	const visiblePickerTrigger = async () => await cdp.evaluate(`(() => {
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 3 && r.height > 3 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
		};
		const triggers = [...document.querySelectorAll('button[data-footer-label]')]
			.filter(visible)
			.map((el) => {
				const r = el.getBoundingClientRect();
				return {
					x: r.left + r.width / 2,
					y: r.top + r.height / 2,
					left: Math.round(r.left),
					top: Math.round(r.top),
					width: Math.round(r.width),
					height: Math.round(r.height),
					text: (el.innerText ?? '').trim().slice(0, 100),
					title: el.getAttribute('title') ?? '',
				};
			})
			.sort((a, b) => b.top - a.top || a.left - b.left);
		return triggers[0] ?? null;
	})()`);
	const panelState = async () => await cdp.evaluate(`(() => {
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
		};
		const labelOf = (el) => [
			(el.innerText ?? '').trim(),
			(el.textContent ?? '').trim(),
			el.getAttribute('aria-label') ?? '',
			el.getAttribute('title') ?? '',
		].filter(Boolean).join(' | ');
		const rectOf = (el) => {
			const r = el.getBoundingClientRect();
			return {
				x: r.left + r.width / 2,
				y: r.top + r.height / 2,
				left: Math.round(r.left),
				top: Math.round(r.top),
				width: Math.round(r.width),
				height: Math.round(r.height),
				text: (el.innerText ?? '').trim().slice(0, 100),
				aria: el.getAttribute('aria-label') ?? '',
				title: el.getAttribute('title') ?? '',
			};
		};
		const tablist = [...document.querySelectorAll('[role="tablist"]')].find(visible);
		const tabs = tablist ? [...tablist.querySelectorAll('[role="tab"]')].filter(visible).map((el) => ({ ...rectOf(el), label: labelOf(el).slice(0, 140), selected: el.getAttribute('aria-selected') })) : [];
		const yanhuoTab = tabs.find((tab) => tab.label.toLowerCase().includes("yanhuo coder")) ?? null;
		return {
			hasTablist: Boolean(tablist),
			tabs,
			yanhuoTab,
			menuText: (tablist?.innerText ?? '').slice(0, 200),
		};
	})()`);
	const attempts = [];
	let trigger = null;
	for (let i = 0; i < 40 && !trigger; i += 1) {
		trigger = await visiblePickerTrigger();
		if (!trigger) await sleep(250);
	}
	if (!trigger) {
		return { ok: false, stage: 'footer-picker-not-visible', attempts };
	}
	await clickAt(trigger.x, trigger.y);
	let panel = null;
	for (let i = 0; i < 24; i += 1) {
		panel = await panelState();
		if (panel?.hasTablist) break;
		await sleep(200);
	}
	const attempt = { trigger, panel };
	if (!panel?.hasTablist) {
		attempt.stage = 'model-panel-not-open';
		attempts.push(attempt);
		await cdp.press('Escape').catch(() => {});
		return { ok: false, stage: 'model-panel-not-open', attempts };
	}
	if (!panel.yanhuoTab) {
		attempt.stage = 'yanhuo-tab-missing';
		attempts.push(attempt);
		await cdp.press('Escape').catch(() => {});
		return { ok: false, stage: 'yanhuo-tab-missing', attempts, panel };
	}
	let rowState = null;
	for (let i = 0; i < 60; i += 1) {
		const selectedYanhuo = (rowState?.selectedTab ?? []).some((tab) => tab.label.toLowerCase().includes("yanhuo coder"));
		if (i === 0 || !rowState?.hasPanel || !selectedYanhuo) {
			let currentPanel = await panelState();
			if (!currentPanel?.hasTablist) {
				const freshTrigger = await visiblePickerTrigger();
				if (freshTrigger) await clickAt(freshTrigger.x, freshTrigger.y);
				await sleep(350);
				currentPanel = await panelState();
			}
			if (currentPanel?.yanhuoTab) {
				await clickAt(currentPanel.yanhuoTab.x, currentPanel.yanhuoTab.y);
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
					return {
						x: r.left + r.width / 2,
						y: r.top + r.height / 2,
						left: Math.round(r.left),
						top: Math.round(r.top),
						width: Math.round(r.width),
						height: Math.round(r.height),
						text: (el.innerText ?? el.textContent ?? '').trim().slice(0, 160),
					};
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
		const yanhuoSelected = (rowState?.selectedTab ?? []).some((tab) => tab.label.toLowerCase().includes("yanhuo coder"));
		if (rowState?.rows?.length && yanhuoSelected && !rowState?.loading) break;
		await sleep(250);
	}
	attempt.rowState = rowState;
	const row = rowState?.rows?.find((candidate) => candidate.text.includes("mock-model-v3"))
		?? rowState?.rows?.find((candidate) => !/default|默认/i.test(candidate.text))
		?? rowState?.rows?.[0];
	if (!row) {
		attempt.stage = 'yanhuo-tab-no-model-row';
		attempts.push(attempt);
		await cdp.press('Escape').catch(() => {});
		return { ok: false, stage: 'yanhuo-tab-no-model-row', attempts };
	}
	const selectionDiagnostics = async () => await cdp.evaluate(`(() => {
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0 && !el.closest('[inert]');
		};
		const topText = [...document.querySelectorAll('body *')]
			.filter((el) => {
				if (!visible(el) || el.children.length) return false;
				const r = el.getBoundingClientRect();
				return r.top >= 0 && r.bottom < 72;
			})
			.map((el) => (el.innerText ?? el.textContent ?? '').trim())
			.filter(Boolean)
			.join(' | ');
		const footerButtons = [...document.querySelectorAll('button[data-footer-label]')]
			.filter(visible)
			.map((el) => {
				const r = el.getBoundingClientRect();
				return {
					left: Math.round(r.left),
					top: Math.round(r.top),
					text: (el.innerText ?? '').trim().slice(0, 100),
					title: el.getAttribute('title') ?? '',
				};
			});
		return {
			menuOpen: Boolean([...document.querySelectorAll('[role="tabpanel"]')].find(visible)),
			topText: topText.slice(0, 500),
			topHasYanhuo: /yanhuo/i.test(topText),
			footerButtons,
			activeElement: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className || '').slice(0, 80) : null,
		};
	})()`);
	const pressCtrlDigit = async (digit) => {
		const base = {
			key: String(digit),
			code: `Digit${digit}`,
			windowsVirtualKeyCode: 48 + digit,
			nativeVirtualKeyCode: 48 + digit,
			modifiers: 2,
		};
		await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
	};

	const rowIndex = rowState.rows.indexOf(row);
	if (rowIndex >= 0 && rowIndex < 9) await pressCtrlDigit(rowIndex + 1);
	await sleep(1200);
	let transition = await selectionDiagnostics();
	let selectionInput = rowIndex >= 0 && rowIndex < 9 ? `keyboard-ctrl-${rowIndex + 1}` : 'keyboard-shortcut-unavailable';
	if (!transition.topHasYanhuo && transition.menuOpen) {
		await clickAt(row.x, row.y);
		selectionInput = 'mouse-row-click-after-keyboard-noop';
	}

	let confirmedTransition = transition;
	for (let i = 0; i < 36; i += 1) {
		confirmedTransition = await selectionDiagnostics();
		if (confirmedTransition.topHasYanhuo && !confirmedTransition.menuOpen) break;
		await sleep(350);
	}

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
		await clickAt(confirmation.x, confirmation.y);
		await sleep(1600);
		for (let i = 0; i < 30; i += 1) {
			confirmedTransition = await selectionDiagnostics();
			if (confirmedTransition.topHasYanhuo) break;
			await sleep(350);
		}
	}
	attempt.stage = confirmedTransition.topHasYanhuo ? 'tabbed-panel-selected' : 'agent-switch-not-visible';
	attempt.yanhuoTab = panel.yanhuoTab;
	attempt.modelRow = row;
	attempt.selectionInput = selectionInput;
	attempt.transition = confirmedTransition;
	attempt.confirmation = confirmation;
	attempts.push(attempt);
	if (!confirmedTransition.topHasYanhuo) {
		return { ok: false, stage: 'agent-switch-not-visible', attempts };
	}
	return { ok: true, mode: 'tabbed-panel', attempts };
}

function shq(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sshWaitForFileContent(file, needle, timeoutMs = 20000) {
	const iterations = Math.max(4, Math.ceil(timeoutMs / 250));
	const script = `for i in $(seq 1 ${iterations}); do if [ -f ${shq(file)} ] && grep -q ${shq(needle)} ${shq(file)} 2>/dev/null; then cat ${shq(file)}; exit 0; fi; sleep 0.25; done; exit 42`;
	return sshRun(script, timeoutMs + 15000);
}

function remoteActiveHostScriptPath() {
	return sshRun(
		"PID=$(cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null || echo 0); if [ \"$PID\" -gt 0 ]; then ps -o args= -p $PID | awk '{for (i=1; i<=NF; i++) if ($i ~ /host-service\.js$/) print $i}' | head -1; fi",
	);
}

function remoteSha256(file) {
	if (!file) return "";
	return sshRun(`sha256sum ${file} 2>/dev/null || true`).split(/\s+/)[0] ?? "";
}

function remotePidAlive(pid) {
	if (!pid) return false;
	return sshRun(`kill -0 ${Number(pid)} 2>/dev/null && echo ALIVE || echo DEAD`).trim() === "ALIVE";
}

function remotePtyDaemonProbe(orgId) {
	const script = `python3 - <<'PY'
import socket,struct,json,os,hashlib
org = ${JSON.stringify(orgId)}
manifest_path = f"/home/boxd/.yanhuo-ide/home/.yanhuo-desktop/host/{org}/pty-daemon-manifest.json"
out = {"organizationId": org, "manifestPath": manifest_path, "manifestExists": os.path.exists(manifest_path)}
try:
    meta = json.load(open(manifest_path))
except Exception as e:
    out["error"] = f"manifest unreadable: {type(e).__name__}: {e}"
    print(json.dumps(out, separators=(",", ":")))
    raise SystemExit(0)
pid = meta.get("pid")
socket_path = meta.get("socketPath")
out.update({"manifestPid": pid, "socketPath": socket_path, "socketExists": bool(socket_path and os.path.exists(socket_path))})
try:
    out["processAlive"] = bool(pid and os.path.exists(f"/proc/{pid}"))
    if out["processAlive"]:
        parts = open(f"/proc/{pid}/cmdline", "rb").read().split(b"\\0")
        cmdline = [p.decode("utf-8", "replace") for p in parts if p]
        out["cmdline"] = cmdline
        script = next((p for p in cmdline if p.endswith("pty-daemon.js")), "")
        out["scriptPath"] = script
        if script and os.path.exists(script):
            h = hashlib.sha256()
            with open(script, "rb") as f:
                for chunk in iter(lambda: f.read(1024 * 1024), b""):
                    h.update(chunk)
            out["scriptSha256"] = h.hexdigest()
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(1.5)
    s.connect(socket_path)
    def send(obj):
        body = json.dumps(obj).encode()
        s.sendall(struct.pack("!II", 4 + len(body), len(body)) + body)
    def recv_exact(n):
        data = b""
        while len(data) < n:
            chunk = s.recv(n - len(data))
            if not chunk:
                raise EOFError("socket eof")
            data += chunk
        return data
    def recv():
        head = recv_exact(8)
        total, json_len = struct.unpack("!II", head)
        body = recv_exact(total - 4)
        return json.loads(body[:json_len].decode())
    send({"type":"hello","protocols":[2]})
    hello = recv()
    send({"type":"list"})
    listing = recv()
    sessions = listing.get("sessions", []) if isinstance(listing, dict) else []
    out["hello"] = hello
    out["daemonVersion"] = hello.get("daemonVersion") if isinstance(hello, dict) else None
    out["daemonPid"] = hello.get("daemonPid") if isinstance(hello, dict) else None
    out["trustdHealthy"] = hello.get("trustdHealthy") if isinstance(hello, dict) else None
    out["sessionCount"] = len(sessions)
    out["aliveSessionCount"] = sum(1 for row in sessions if row.get("alive"))
    out["sessionIds"] = [row.get("id") for row in sessions]
    s.close()
except Exception as e:
    out["error"] = f"{type(e).__name__}: {e}"
print(json.dumps(out, separators=(",", ":")))
PY`;
	const raw = sshRun(script, 10000, 1);
	try {
		return JSON.parse(raw);
	} catch (error) {
		return { organizationId: orgId, error: `probe output parse failed: ${error.message}`, raw };
	}
}

function chatSessionRow(result) {
	return result?.session ?? result ?? null;
}

function remoteChildProcesses(parentPid) {
	if (!parentPid) return [];
	return sshRun(`for p in $(pgrep -P ${parentPid} 2>/dev/null || true); do printf '%s|%s\n' "$p" "$(ps -o args= -p $p 2>/dev/null)"; done`)
		.split(/\r?\n/)
		.map((line) => {
			const sep = line.indexOf("|");
			if (sep <= 0) return null;
			return { pid: Number(line.slice(0, sep)), command: line.slice(sep + 1) };
		})
		.filter(Boolean);
}

function isHostInfrastructureProcess(row) {
	return /pty-daemon\.js|host-worker\.js/.test(row.command);
}

function remoteYanhuoCliProcesses(parentPid) {
	if (!parentPid) return [];
	const script = `for p in $(pgrep -P ${parentPid} 2>/dev/null || true); do cmd=$(ps -o args= -p $p 2>/dev/null); case "$cmd" in *"/bin/yanhuo acp"*) cwd=$(readlink /proc/$p/cwd 2>/dev/null); ws=$(tr "\\0" "\\n" </proc/$p/environ 2>/dev/null | sed -n "s/^SUPERSET_WORKSPACE_ID=//p" | head -1); printf '%s|%s|%s|%s\\n' "$p" "$cmd" "$cwd" "$ws";; esac; done`;
	return sshRun(script, 10000, 1)
		.split(/\r?\n/)
		.map((line) => {
			const parts = line.split("|");
			if (parts.length < 4 || !/^\d+$/.test(parts[0])) return null;
			return {
				pid: Number(parts[0]),
				command: parts[1],
				cwd: parts[2],
				workspaceId: parts[3] || null,
			};
		})
		.filter(Boolean);
}

async function waitRemoteRuntimeSettlement({ remotePidBefore, expectedHostServiceSha256, timeoutMs = 120000 }) {
	const deadline = Date.now() + timeoutMs;
	const samples = [];
	let lastKey = "";
	let sameReads = 0;
	while (Date.now() < deadline) {
		const pid = Number(sshRun("cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null || true"));
		const pidAlive = pid > 0 && sshRun(`kill -0 ${pid} 2>/dev/null && echo ALIVE || echo DEAD`).trim() === "ALIVE";
		const script = pidAlive ? remoteActiveHostScriptPath() : "";
		const releaseDir = script ? path.posix.dirname(script) : "";
		const hostServiceSha256 = releaseDir ? remoteSha256(`${releaseDir}/host-service.js`) : "";
		const runtimeMatches = hostServiceSha256 === expectedHostServiceSha256;
		const key = `${pid}|${script}|${hostServiceSha256}`;
		if (pidAlive && runtimeMatches) {
			sameReads = key === lastKey ? sameReads + 1 : 1;
		} else {
			sameReads = 0;
		}
		const sample = {
			at: new Date().toISOString(),
			pid,
			pidAlive,
			script,
			hostServiceSha256,
			runtimeMatches,
		};
		samples.push(sample);
		if (samples.length > 24) samples.shift();
		if (pidAlive && runtimeMatches && sameReads >= 2) {
			const oldHostAlive = remotePidBefore && remotePidBefore !== pid
				? sshRun(`kill -0 ${remotePidBefore} 2>/dev/null && echo ALIVE || echo DEAD`).trim() === "ALIVE"
				: false;
			if (!oldHostAlive) {
				return { pid, script, hostServiceSha256, samples };
			}
			sample.waitingForOldHostExit = remotePidBefore;
		}
		lastKey = key;
		await sleep(1500);
	}
	throw new Error(`Remote Host runtime did not settle on the expected build: ${JSON.stringify(samples)}`);
}

async function main() {
	cleanupPackagedHelperProcesses();
	for (const port of [CONTROL_PORT, CDP_PORT, MOCK_PORT, HOP1_PORT]) {
		if (await portOpen(port)) {
			throw new Error(`Port ${port} already in use; aborting to avoid collision`);
		}
	}
	prepareIsolatedProfile();

	// Record initial remote Host PID & binary hashes via independent SSH
	logStep("Checking remote ~/.yanhuo-ide Host PID and artifact hashes over independent SSH...");
	const remotePidBefore = Number(
		sshRun("cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null || true"),
	);
	const remoteHashesRaw = sshRun(
		"sha256sum /home/boxd/.yanhuo-ide/bin/yanhuo /home/boxd/.yanhuo-ide/releases/*/host-service.js /home/boxd/.yanhuo-ide/releases/*/pty-daemon.js",
	);
	const remoteHostScriptBefore = remoteActiveHostScriptPath();
	const remoteHostShaBefore = remoteSha256(remoteHostScriptBefore);
	const remoteChildProcessesBefore = remoteChildProcesses(remotePidBefore);
	const remoteAgentProcessesBefore = remoteChildProcessesBefore.filter((row) => !isHostInfrastructureProcess(row));
	const remoteInfrastructureProcessesBefore = remoteChildProcessesBefore.filter(isHostInfrastructureProcess);
	report.steps.remoteBaseline = {
		status: "PASS",
		hostPidBefore: remotePidBefore,
		agentPidsBefore: remoteAgentProcessesBefore.map((row) => row.pid),
		agentProcessesBefore: remoteAgentProcessesBefore,
		infrastructureProcessesBefore: remoteInfrastructureProcessesBefore,
		hashes: remoteHashesRaw.split(/\r?\n/),
	};
	logStep(`Remote ~/.yanhuo-ide hostPidBefore=${remotePidBefore}`);

	// Start loopback mock model server
	mockProc = spawn(
		process.execPath,
		[path.join(__dirname, "mock-model-server.mjs"), "--port", String(MOCK_PORT), "--log", MOCK_LOG],
		{ stdio: "ignore", windowsHide: true },
	);
	await waitPort(MOCK_PORT, "loopback mock model", 15000, true);
	logStep(`Loopback mock model listening on 127.0.0.1:${MOCK_PORT}`);

	// Start hop-1 SSH tunnel to yanhuo001.boxd inner sshd:22
	await startHop1Tunnel();

	// =========================================================================
	// LAUNCH #1 OF FINAL PACKAGED ELECTRON IDE
	// =========================================================================
	logStep("Launching FINAL PACKAGED YanhuoRemote.exe (Launch #1)...");
	electronProc = spawnPackagedElectron("launch1");
	await waitPort(CONTROL_PORT, "packaged controld.exe", 45000, true);
	await waitPort(CDP_PORT, "packaged Electron CDP", 45000, true);
	await sleep(3000);

	let targets = null;
	let targetsError = null;
	for (let i = 0; i < 30 && !targets; i += 1) {
		try {
			targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
		} catch (error) {
			targetsError = error;
			await sleep(400);
		}
	}
	if (!targets) throw targetsError ?? new Error("CDP target list unavailable");
	const pageTarget = targets.find((t) => t.type === "page");
	if (!pageTarget || !pageTarget.url.startsWith("file://") || !pageTarget.url.includes("app.asar/dist/renderer/index.html")) {
		throw new Error(`Expected packaged file:// app.asar renderer, got: ${JSON.stringify(pageTarget)}`);
	}
	const controldProcs = getProcessPathByName("controld.exe");
	const matchedControld = controldProcs.find(
		(p) => p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(EXPECTED_CONTROLD).toLowerCase(),
	);
	if (!matchedControld) {
		throw new Error(`Running controld.exe did not match expected RC binary: ${JSON.stringify(controldProcs)}`);
	}
	const rcControldSha = sha256File(EXPECTED_CONTROLD);
	const rcAsarSha = sha256File(path.join(RC_DIR, "release", "win-unpacked", "resources", "app.asar"));
	logStep(`Verified packaged file:// renderer + bundled controld.exe (pid=${matchedControld.ProcessId}, sha=${rcControldSha.slice(0, 12)})`);

	cdp = await connectEvidenceCdp("launch1");
	await cdp.send("Page.bringToFront");
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

	await signInPackagedElectron(cdp);
	const shot01 = await shot("01-packaged-boot-signed-in.png");

	report.steps.packagedAuthenticity = {
		status: "PASS",
		pageUrl: pageTarget.url,
		isFileProtocol: pageTarget.url.startsWith("file://"),
		appAsarSha256: rcAsarSha,
		controldPid: matchedControld.ProcessId,
		controldPath: matchedControld.ExecutablePath,
		controldSha256: rcControldSha,
		screenshot: shot01,
	};

	// Wait for local Host Service manifest + RemoteIdeConnector to bring Linux Host online
	const auth1 = await getControlAuth();
	let localManifest = null;
	const mfDeadline = Date.now() + 45000;
	while (Date.now() < mfDeadline) {
		localManifest = readLocalHostManifest();
		if (localManifest) break;
		await sleep(400);
	}
	if (!localManifest) throw new Error("Local Host manifest did not appear in isolated profile");
	const orgId = localManifest.organizationId;
	const relayHostBase = `http://127.0.0.1:${CONTROL_PORT}/hosts/${orgId}:${REMOTE_MACHINE_ID}`;
	const relayHeaders = { Authorization: `Bearer ${auth1.jwt}` };
	const localHeaders = {
		Authorization: `Bearer ${localManifest.secret}`,
		"x-superset-host-secret": localManifest.secret,
	};

	const expectedResourcesDir = path.join(RC_DIR, "release", "win-unpacked", "resources", "resources");
	const remotePtyDaemonBeforeConnect = remotePtyDaemonProbe(orgId);
	logStep(
		`Remote pty-daemon baseline: version=${remotePtyDaemonBeforeConnect.daemonVersion ?? "unavailable"} pid=${remotePtyDaemonBeforeConnect.manifestPid ?? "-"} sessions=${remotePtyDaemonBeforeConnect.sessionCount ?? "-"}`,
	);
	logStep(`Waiting for RemoteIdeConnector to bring Linux Host ${REMOTE_MACHINE_ID} online via controld relay...`);
	const connDeadline = Date.now() + 120000;
	let remoteWorkspaces = null;
	while (Date.now() < connDeadline) {
		try {
			remoteWorkspaces = await hostTrpcCall(relayHostBase, relayHeaders, "workspace.list", {}, "GET");
			if (Array.isArray(remoteWorkspaces)) break;
		} catch {}
		await sleep(1500);
	}
	if (!Array.isArray(remoteWorkspaces)) {
		throw new Error("Remote Linux Host did not become reachable through RemoteIdeConnector relay within 120s");
	}
	const remoteSettlement = await waitRemoteRuntimeSettlement({
		remotePidBefore,
		expectedHostServiceSha256: sha256File(path.join(expectedResourcesDir, "remote-host", "host-service.js")),
	});
	const remotePidActive = remoteSettlement.pid;
	remoteWorkspaces = null;
	const settledConnDeadline = Date.now() + 45000;
	while (Date.now() < settledConnDeadline) {
		try {
			remoteWorkspaces = await hostTrpcCall(relayHostBase, relayHeaders, "workspace.list", {}, "GET");
			if (Array.isArray(remoteWorkspaces)) break;
		} catch {}
		await sleep(1000);
	}
	if (!Array.isArray(remoteWorkspaces)) {
		throw new Error("Settled remote Linux Host did not become reachable through RemoteIdeConnector relay within 45s");
	}
	const oldHostAliveAfterConnect = remotePidBefore
		? sshRun(`kill -0 ${remotePidBefore} 2>/dev/null && echo ALIVE || echo DEAD`).trim() === "ALIVE"
		: false;
	const legacyAgentPidStates = remoteAgentProcessesBefore.map((row) => ({
		...row,
		aliveAfterConnect: sshRun(`kill -0 ${row.pid} 2>/dev/null && echo ALIVE || echo DEAD`).trim() === "ALIVE",
	}));
	const legacyInfrastructurePidStates = remoteInfrastructureProcessesBefore.map((row) => ({
		...row,
		aliveAfterConnect: sshRun(`kill -0 ${row.pid} 2>/dev/null && echo ALIVE || echo DEAD`).trim() === "ALIVE",
	}));
	const runtimeArtifacts = [
		{ remoteName: "host-service.js", localName: "remote-host/host-service.js" },
		{ remoteName: "host-worker.js", localName: "remote-host/host-worker.js" },
		{ remoteName: "pty-daemon.js", localName: "remote-host/pty-daemon.js" },
		{ remoteName: "yanhuo-coder-acp.mjs", localName: "bin/yanhuo-coder-acp.mjs" },
		{ remoteName: "yanhuo-subagent-mcp.mjs", localName: "bin/yanhuo-subagent-mcp.mjs" },
	];
	const expectedRemoteRuntimeHashes = Object.fromEntries(
		runtimeArtifacts.map(({ remoteName, localName }) => [remoteName, sha256File(path.join(expectedResourcesDir, localName))]),
	);
	const remoteHostScriptActive = remoteSettlement.script;
	const remoteReleaseDirActive = remoteHostScriptActive ? path.posix.dirname(remoteHostScriptActive) : "";
	const actualRemoteRuntimeHashes = Object.fromEntries(
		runtimeArtifacts.map(({ remoteName }) => [
			remoteName,
			remoteSha256(remoteReleaseDirActive ? `${remoteReleaseDirActive}/${remoteName}` : ""),
		]),
	);
	const remoteRuntimeMatchesPackage = runtimeArtifacts.every(
		({ remoteName }) => actualRemoteRuntimeHashes[remoteName] && actualRemoteRuntimeHashes[remoteName] === expectedRemoteRuntimeHashes[remoteName],
	);
	const remoteHostRestarted =
		remotePidActive !== remotePidBefore ||
		(Boolean(remoteHostScriptBefore) && remoteHostScriptActive !== remoteHostScriptBefore);
	const legacyAgentsReaped = legacyAgentPidStates.every((row) => !row.aliveAfterConnect);
	const legacyAgentCleanupConsistent = !remoteHostRestarted || legacyAgentsReaped;
	const oldHostRetiredBeforeBaseline =
		!remotePidBefore || remotePidActive === remotePidBefore || !oldHostAliveAfterConnect;
	const lifecyclePass =
		remoteRuntimeMatchesPackage && legacyAgentCleanupConsistent && oldHostRetiredBeforeBaseline;
	report.steps.remoteLifecycleDeployment = {
		status: lifecyclePass ? "PASS" : "FAIL",
		remoteRuntimeMatchesPackage,
		remoteHostArtifactChanged: remoteHostShaBefore !== expectedRemoteRuntimeHashes["host-service.js"],
		remoteHostRestarted,
		hostPidBefore: remotePidBefore,
		hostPidActive: remotePidActive,
		remoteHostScriptBefore,
		remoteHostScriptActive,
		remoteHostShaBefore,
		expectedRemoteRuntimeHashes,
		actualRemoteRuntimeHashes,
		oldHostAliveAfterConnect,
		oldHostRetiredBeforeBaseline,
		remoteRuntimeSettlement: remoteSettlement.samples,
		legacyAgentPidStates,
		legacyInfrastructurePidStates,
		legacyAgentsReaped,
		legacyAgentCleanupConsistent,
	};
	if (!lifecyclePass) {
		throw new Error(`Remote host runtime/lifecycle mismatch: ${JSON.stringify(report.steps.remoteLifecycleDeployment)}`);
	}

	const expectedPtyDaemonScriptSha256 = expectedRemoteRuntimeHashes["pty-daemon.js"];
	let remotePtyDaemonAfterConnect = null;
	let remotePtyDaemonCurrent = false;
	for (let i = 0; i < 30; i += 1) {
		try {
			remotePtyDaemonAfterConnect = remotePtyDaemonProbe(orgId);
		} catch (error) {
			remotePtyDaemonAfterConnect = { organizationId: orgId, error: String(error?.message ?? error) };
		}
		remotePtyDaemonCurrent =
			remotePtyDaemonAfterConnect.processAlive === true &&
			remotePtyDaemonAfterConnect.daemonVersion === EXPECTED_PTY_DAEMON_VERSION &&
			remotePtyDaemonAfterConnect.daemonPid === remotePtyDaemonAfterConnect.manifestPid &&
			remotePtyDaemonAfterConnect.scriptSha256 === expectedPtyDaemonScriptSha256;
		if (remotePtyDaemonCurrent) break;
		await sleep(1000);
	}
	const beforeDaemonVersion = remotePtyDaemonBeforeConnect.daemonVersion ?? null;
	const beforeDaemonPid = remotePtyDaemonBeforeConnect.manifestPid ?? null;
	const beforeDaemonSessions = Number.isInteger(remotePtyDaemonBeforeConnect.sessionCount)
		? remotePtyDaemonBeforeConnect.sessionCount
		: null;
	const afterDaemonPid = remotePtyDaemonAfterConnect?.manifestPid ?? null;
	let ptyDaemonMigrationMode = "unavailable";
	if (beforeDaemonVersion === EXPECTED_PTY_DAEMON_VERSION) {
		ptyDaemonMigrationMode = "already-current";
	} else if (beforeDaemonVersion && beforeDaemonSessions === 0 && afterDaemonPid !== beforeDaemonPid) {
		ptyDaemonMigrationMode = "replaced-empty-stale";
	} else if (beforeDaemonVersion && beforeDaemonSessions > 0 && afterDaemonPid !== beforeDaemonPid) {
		ptyDaemonMigrationMode = "smooth-handoff-or-replacement-with-live-sessions";
	} else if (!beforeDaemonVersion) {
		ptyDaemonMigrationMode = "fresh-spawn-or-unobserved-baseline";
	} else if (afterDaemonPid === beforeDaemonPid) {
		ptyDaemonMigrationMode = "legacy-preserved";
	}
	const beforeDaemonPidAliveAfter = beforeDaemonPid ? remotePidAlive(beforeDaemonPid) : false;
	const replacementPidRetired =
		ptyDaemonMigrationMode !== "replaced-empty-stale" || !beforeDaemonPidAliveAfter;
	const ptyDaemonLifecyclePass = remotePtyDaemonCurrent && replacementPidRetired;
	report.steps.remotePtyDaemonLifecycle = {
		status: ptyDaemonLifecyclePass ? "PASS" : "FAIL",
		expectedVersion: EXPECTED_PTY_DAEMON_VERSION,
		expectedScriptSha256: expectedPtyDaemonScriptSha256,
		before: remotePtyDaemonBeforeConnect,
		after: remotePtyDaemonAfterConnect,
		migrationMode: ptyDaemonMigrationMode,
		remotePtyDaemonCurrent,
		beforeDaemonPidAliveAfter,
		replacementPidRetired,
		activeReleaseDir: remoteReleaseDirActive,
	};
	if (!ptyDaemonLifecyclePass) {
		throw new Error(`Remote pty-daemon lifecycle mismatch: ${JSON.stringify(report.steps.remotePtyDaemonLifecycle)}`);
	}
	logStep(`Linux Host online! workspaces=${remoteWorkspaces.length} hostPid=${remotePidActive} ptyDaemon=${remotePtyDaemonAfterConnect.daemonVersion}@${remotePtyDaemonAfterConnect.manifestPid} mode=${ptyDaemonMigrationMode} (runtimeMatch=${remoteRuntimeMatchesPackage}, restarted=${remoteHostRestarted}, legacyAgentsReaped=${legacyAgentsReaped})`);

	// Ensure a clean Linux Cloud workspace owned by OUR Phase 4 user (multi-user sidebar isolation!)
	const remoteProjects = await hostTrpcCall(relayHostBase, relayHeaders, "project.list", {}, "GET");
	const projectB = (Array.isArray(remoteProjects) ? remoteProjects : []).find((p) => p.name === "project-b");
	if (!projectB) throw new Error(`Remote project-b not found: ${JSON.stringify(remoteProjects)}`);
	let cloudWs = remoteWorkspaces.find(
		(w) =>
			w.projectId === projectB.id &&
			w.createdByUserId === auth1.user.id &&
			w.worktreeExists &&
			!w.archivedAt,
	);
	if (!cloudWs) {
		const createdCloud = await hostTrpcCall(
			relayHostBase,
			relayHeaders,
			"workspaces.create",
			{
				projectId: projectB.id,
				checkout: "worktree",
				name: "rc-cloud-ws-b",
				createdByUserId: auth1.user.id,
			},
			"POST",
		);
		const refreshed = await hostTrpcCall(relayHostBase, relayHeaders, "workspace.list", {}, "GET");
		cloudWs = refreshed.find((w) => w.id === createdCloud.workspace.id);
	}
	if (!cloudWs) throw new Error("Failed to create/resolve Phase 4 cloud workspace on project-b");
	logStep(`Selected Phase 4 Linux workspace: id=${cloudWs.id} name=${cloudWs.name} path=${cloudWs.worktreePath}`);

	// Create Local Project A & Local Workspace A on Local Windows Host
	const localProj = await hostTrpcCall(
		localManifest.endpoint,
		localHeaders,
		"project.create",
		{ name: "rc-local-project-a", mode: { kind: "importLocal", repoPath: PROJECT_A_SRC, initIfNeeded: false } },
		"POST",
	);
	const localWsCreated = await hostTrpcCall(
		localManifest.endpoint,
		localHeaders,
		"workspaces.create",
		{ projectId: localProj.projectId, checkout: "local", name: "rc-local-ws-a", createdByUserId: auth1.user.id },
		"POST",
	);
	const localWsId = localWsCreated.workspace.id;
	logStep(`Created Local Windows workspace: id=${localWsId}`);

	// Open Local Workspace A in Packaged Electron UI (on Local environment)
	const localWorkspaceBootstrap = await openWorkspaceInUI("rc-local-ws-a", localWsId);
	await sleep(1000);
	await ensureFilesTabOpen();
	await waitForFileTree((txt) => txt.includes("a-only.txt"), {
		timeoutMs: 30000,
		intervalMs: 300,
		label: "Local Workspace A file tree (shadow DOM)",
	});
	const shot02 = await shot("02-local-workspace.png");

	// Open Environment Switcher & switch to Cloud Linux machine via real UI clicks!
	const envSwitchedToCloud = await switchEnvironment("cloud", "03-env-switcher-cloud-online.png");
	const shot03 = envSwitchedToCloud.menuScreenshot;
	logStep(`Switched environment via UI menu: ${envSwitchedToCloud.text}`);
	await sleep(2000);
	const cloudWorkspaceBootstrap = await openWorkspaceInUI(cloudWs.name || "project-b", cloudWs.id);
	await sleep(1200);
	await ensureFilesTabOpen();
	await waitForFileTree((txt) => txt.includes("b-only.txt") && !txt.includes("a-only.txt"), {
		timeoutMs: 30000,
		intervalMs: 300,
		label: "Cloud Workspace B file tree (shadow DOM)",
	});
	const shot04 = await shot("04-cloud-workspace.png");
	report.steps.localAndCloudWorkspaces = {
		status: "PASS",
		localWorkspaceId: localWsId,
		cloudWorkspaceId: cloudWs.id,
		cloudWorktreePath: cloudWs.worktreePath,
		remoteHostPidReusedFromPrior: remotePidActive === remotePidBefore,
		remoteHostPidBefore: remotePidBefore,
		remoteHostPidActive: remotePidActive,
		workspaceBootstrap: { local: localWorkspaceBootstrap, cloud: cloudWorkspaceBootstrap },
		screenshots: [shot02, shot03, shot04],
	};

	// =========================================================================
	// REAL REMOTE FILE EDIT + SAVE + INDEPENDENT SSH READBACK + LOCAL ISOLATION
	// =========================================================================
	logStep("Opening remote shared.txt in Packaged Electron UI (inside shadow DOM file tree) and saving edit...");
	let editorOpened = false;
	for (let attempt = 1; attempt <= 4 && !editorOpened; attempt++) {
		await clickFileTreeItem("shared.txt");
		editorOpened = Boolean(await cdp.waitFor(`document.querySelector('.cm-content') !== null`, {
			timeoutMs: 12000,
			intervalMs: 300,
			label: `CodeMirror editor for shared.txt (attempt ${attempt})`,
		}).catch(() => null));
	}
	if (!editorOpened) throw new Error("CodeMirror editor for shared.txt never opened after 4 real user clicks");
	await sleep(500);
	await cdp.evaluate(`(() => {
		const cm = document.querySelector('.cm-content');
		if (cm) cm.focus();
	})()`);
	// Move to end, insert newline + marker, Ctrl+S
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", modifiers: 2 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", modifiers: 2 });
	await cdp.press("Enter");
	await cdp.type(CLOUD_EDIT_MARKER);
	await sleep(300);
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
	await sleep(1500);
	const shot05 = await shot("05-cloud-file-edit-saved.png");

	const remoteSharedContent = sshRun(`cat ${cloudWs.worktreePath}/shared.txt`);
	const remoteSharedSha = sshRun(`sha256sum ${cloudWs.worktreePath}/shared.txt | awk '{print $1}'`);
	const localSharedContent = fs.readFileSync(path.join(PROJECT_A_SRC, "shared.txt"), "utf8");
	if (!remoteSharedContent.includes(CLOUD_EDIT_MARKER)) {
		throw new Error(`Remote shared.txt missing saved marker ${CLOUD_EDIT_MARKER}`);
	}
	if (localSharedContent.includes(CLOUD_EDIT_MARKER)) {
		throw new Error("CRITICAL ISOLATION FAILURE: cloud edit leaked into local Windows shared.txt!");
	}
	logStep(`Remote file edit verified via independent SSH (sha=${remoteSharedSha.slice(0, 12)}), local shared.txt untouched!`);
	report.steps.remoteFileEditAndIsolation = {
		status: "PASS",
		marker: CLOUD_EDIT_MARKER,
		remoteSha256: remoteSharedSha,
		localUntouched: !localSharedContent.includes(CLOUD_EDIT_MARKER),
		screenshot: shot05,
	};

	// =========================================================================
	// GIT STATUS & DIFF IN PACKAGED ELECTRON UI
	// =========================================================================
	logStep("Checking Git Changes tab on Cloud Workspace B...");
	// Click Changes tab or press Ctrl+Alt+Shift+G
	const clickedChanges = await cdp.evaluate(`(() => {
		const btns = [...document.querySelectorAll('button, [role="tab"]')];
		const target = btns.find((el) => {
			const t = (el.textContent || '').trim();
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && /^(打开更改|更改|Changes|变更)/i.test(t);
		});
		if (target) {
			const r = target.getBoundingClientRect();
			return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
		}
		return null;
	})()`);
	if (clickedChanges) {
		await clickAt(clickedChanges.x, clickedChanges.y);
	} else {
		// Ctrl+Alt+Shift+G (modifiers: Alt=1, Ctrl=2, Shift=8 -> 11)
		await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "G", code: "KeyG", windowsVirtualKeyCode: 71, modifiers: 11 });
		await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "G", code: "KeyG", windowsVirtualKeyCode: 71, modifiers: 11 });
	}
	await sleep(500);
	const changesFileListAction = await closeChangesFileListIfOpen();
	let gitDiffEvidence = await getVisibleDiffEvidence(CLOUD_EDIT_MARKER, "shared.txt");
	const gitDiffScrollActions = [];
	for (let i = 0; i < 36 && !(gitDiffEvidence.markerVisibleInDiff && gitDiffEvidence.sharedFileVisibleInDiff); i += 1) {
		if (gitDiffScrollActions.length < 14) {
			gitDiffScrollActions.push(await scrollDiffPaneDown("shared.txt"));
		} else {
			await scrollDiffPaneDown("shared.txt");
		}
		await sleep(350);
		gitDiffEvidence = await getVisibleDiffEvidence(CLOUD_EDIT_MARKER, "shared.txt");
	}
	const gitUiText = await cdp.evaluate(`(document.body?.innerText || '').slice(0, 6000)`);
	const gitShadowText = await getFileTreeText();
	const remoteGitBranch = sshRun(`git -C ${cloudWs.worktreePath} rev-parse --abbrev-ref HEAD`);
	const remoteGitStatus = sshRun(`git -C ${cloudWs.worktreePath} status --short`);
	const shot06 = await shot("06-cloud-git-diff.png");
	const uiShowsSharedTxt = Boolean(gitDiffEvidence.markerVisibleInDiff && gitDiffEvidence.sharedFileVisibleInDiff);
	report.steps.remoteGitStatus = {
		status: uiShowsSharedTxt && remoteGitStatus.includes("shared.txt") ? "PASS" : "FAIL",
		remoteBranch: remoteGitBranch,
		remoteStatusShort: remoteGitStatus,
		uiShowsSharedTxt,
		uiDiffEvidence: gitDiffEvidence,
		uiDiffScrollActions: gitDiffScrollActions,
		changesFileListAction,
		bodyTextHead: gitUiText.slice(0, 1000),
		fileTreeTextHead: gitShadowText.slice(0, 1000),
		screenshot: shot06,
	};
	if (!uiShowsSharedTxt) {
		throw new Error(`Cloud Changes/diff pane did not render the actual shared.txt diff: ${JSON.stringify(gitDiffEvidence).slice(0, 3000)}`);
	}

	// =========================================================================
	// INDEPENDENT INTERACTIVE TERMINAL PANEL (REMOTE PTY-DAEMON, NOT CLI TOOL)
	// =========================================================================
	logStep("Testing real independent interactive xterm terminal on Linux Cloud Workspace B...");
	const listCloudTerminalSessions = async () => {
		const result = await hostTrpcCall(
			relayHostBase,
			relayHeaders,
			"terminal.list",
			{ workspaceId: cloudWs.id },
			"GET",
		);
		return result?.sessions ?? [];
	};
	await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"terminal.disposeWorkspaceSessions",
		{ workspaceId: cloudWs.id },
		"POST",
	);
	for (let i = 0; i < 40; i += 1) {
		if ((await listCloudTerminalSessions()).length === 0) break;
		await sleep(250);
	}
	const terminalsBefore = await listCloudTerminalSessions();
	const terminalIdsBefore = new Set(terminalsBefore.map((s) => s.terminalId || s.id).filter(Boolean));
	const terminalBeforeDiag = await getTerminalDiagnostics();
	logStep(
		`Terminal before create: visible=${terminalBeforeDiag.visibleXtermCount} total=${terminalBeforeDiag.xterms.length} hostSessions=${terminalsBefore.length}`,
	);
	if (terminalsBefore.length !== 0) {
		throw new Error(`Dedicated cloud test workspace still had live terminal sessions after disposeWorkspaceSessions: ${terminalsBefore.map((s) => s.terminalId || s.id).join(",")}`);
	}

	// Always create a fresh terminal through the real user hotkey. Existing parked
	// xterms belong to hidden tabs or agent panes and must not be reused as proof.
	await sendCtrlShiftT();
	let terminalUiReady = null;
	for (let i = 0; i < 80; i++) {
		const diag = await getTerminalDiagnostics();
		const visible = diag.xterms.find((x) => x.visible && !x.inParking && !x.inert && x.width > 80 && x.height > 40);
		if (visible) {
			terminalUiReady = { diag, visible };
			break;
		}
		if (i === 12 || i === 32) {
			const clicked = await clickLastTerminalTab();
			if (clicked) logStep(`Clicked terminal tab while waiting for xterm: ${clicked.text}`);
		}
		await sleep(250);
	}
	if (!terminalUiReady) {
		const diag = await getTerminalDiagnostics();
		throw new Error(`Fresh terminal tab did not expose a visible active xterm: ${JSON.stringify(diag).slice(0, 4000)}`);
	}

	let terminalSession = null;
	for (let i = 0; i < 80; i++) {
		const sessions = await listCloudTerminalSessions();
		terminalSession = sessions.find((s) => !terminalIdsBefore.has(s.terminalId || s.id));
		if (terminalSession) break;
		await sleep(250);
	}
	if (!terminalSession) {
		throw new Error("Host terminal.list did not show the newly created cloud terminal session");
	}
	const terminalSessionId = terminalSession.terminalId || terminalSession.id;
	let daemonProbeWithTerminal = null;
	for (let i = 0; i < 20; i += 1) {
		daemonProbeWithTerminal = remotePtyDaemonProbe(orgId);
		if ((daemonProbeWithTerminal.sessionIds ?? []).includes(terminalSessionId)) break;
		await sleep(300);
	}
	const daemonOwnsTerminalSession = (daemonProbeWithTerminal.sessionIds ?? []).includes(terminalSessionId);
	if (!daemonOwnsTerminalSession) {
		throw new Error(`pty-daemon did not own the fresh host terminal session: ${JSON.stringify({ terminalSessionId, daemonProbeWithTerminal })}`);
	}
	logStep(`Fresh cloud terminal visible and host-side PTY session ready: terminalId=${terminalSessionId} daemonPid=${daemonProbeWithTerminal.manifestPid}`);

	const terminalFocus = await focusVisibleTerminal();
	if (!terminalFocus.focused) {
		const diag = await getTerminalDiagnostics();
		throw new Error(`Visible xterm did not receive focus: ${JSON.stringify({ terminalFocus, diag }).slice(0, 4000)}`);
	}

	const termSentinel = `RC_PTY_OK_${RUN_ID}`;
	const termProofFile = `/tmp/yanhuo-rc-pty-${RUN_ID}.out`;
	for (const line of [
		"{",
		"pwd",
		"uname -srm",
		"hostname",
		`echo "打包版终端中文_${termSentinel}"`,
		`} | tee ${termProofFile}`,
	]) {
		await cdp.type(line);
		await cdp.press("Enter");
		await sleep(80);
	}
	let ptyProofOut = "";
	let ptyPollError = "";
	try {
		ptyProofOut = sshWaitForFileContent(termProofFile, termSentinel, 20000);
	} catch (error) {
		ptyPollError = String(error?.message || error);
	}
	const shot07 = await shot("07-cloud-independent-terminal.png");
	const terminalAfterDiag = await getTerminalDiagnostics();
	try { sshRun(`rm -f ${termProofFile}`); } catch {}
	const proofLines = ptyProofOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	const terminalAssertions = {
		verifiedUtf8Chinese: ptyProofOut.includes(`打包版终端中文_${termSentinel}`),
		verifiedLinuxKernel: /Linux\s+x86_64\s+x86_64/.test(ptyProofOut) || ptyProofOut.includes("Linux"),
		verifiedHostname: proofLines.includes("yanhuo001"),
		verifiedWorktreeCwd: proofLines.includes(cloudWs.worktreePath),
	};
	if (!Object.values(terminalAssertions).every(Boolean)) {
		throw new Error(
			`Independent xterm terminal did not execute on remote Linux host: ${JSON.stringify({ ptyProofOut, ptyPollError, terminalAssertions, terminalAfterDiag }).slice(0, 5000)}`,
		);
	}
	// Ctrl+C must reach the remote interactive shell, interrupt the foreground
	// process, and leave the same terminal usable.
	const ctrlCFile = `/tmp/yanhuo-rc-ctrlc-${RUN_ID}.out`;
	const ctrlCMarker = `RC_CTRL_C_OK_${RUN_ID}`;
	const sleepSeconds = 23731;
	sshRun(`rm -f ${ctrlCFile}`);
	await cdp.type(`sleep ${sleepSeconds}`);
	await cdp.press("Enter");
	await sleep(800);
	const sleepBeforeInterrupt = sshRun(`pgrep -f '[s]leep ${sleepSeconds}' >/dev/null 2>&1 && echo RUNNING || echo MISSING`).trim();
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 2 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 2 });
	await sleep(700);
	await cdp.type(`echo ${ctrlCMarker} | tee ${ctrlCFile}`);
	await cdp.press("Enter");
	const ctrlCOut = sshWaitForFileContent(ctrlCFile, ctrlCMarker, 10000);
	const sleepAfterInterrupt = sshRun(`pgrep -f '[s]leep ${sleepSeconds}' >/dev/null 2>&1 && echo RUNNING || echo MISSING`).trim();
	const ctrlCVerified = sleepBeforeInterrupt === "RUNNING" && sleepAfterInterrupt === "MISSING" && ctrlCOut.includes(ctrlCMarker);
	if (!ctrlCVerified) {
		throw new Error(`Ctrl+C did not interrupt the remote terminal process: before=${sleepBeforeInterrupt} after=${sleepAfterInterrupt} out=${ctrlCOut}`);
	}

	// Close the terminal through its real hotkey, then reopen a fresh one and
	// prove the new PTY is a different host session in the same cloud worktree.
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "W", code: "KeyW", windowsVirtualKeyCode: 87, modifiers: 10 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "W", code: "KeyW", windowsVirtualKeyCode: 87, modifiers: 10 });
	await sleep(900);
	const closeConfirm = await cdp.evaluate(`(() => {
		const visible = (el) => {
			const r = el.getBoundingClientRect();
			return r.width > 2 && r.height > 2;
		};
		const button = [...document.querySelectorAll('button')].filter(visible).find((el) => /close terminal|关闭终端/i.test((el.innerText ?? '').trim()));
		if (!button) return null;
		const r = button.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	})()`);
	if (closeConfirm) await clickAt(closeConfirm.x, closeConfirm.y);
	let terminalClosed = false;
	for (let i = 0; i < 30; i++) {
		const sessions = await listCloudTerminalSessions();
		const diag = await getTerminalDiagnostics();
		const freshVisible = diag.xterms.some((x) =>
			x.visible && !x.inParking && !x.inert && (x.textTail.includes(termSentinel) || x.textTail.includes(ctrlCMarker)),
		);
		if (!sessions.some((s) => (s.terminalId || s.id) === terminalSessionId) && !freshVisible) {
			terminalClosed = true;
			break;
		}
		await sleep(300);
	}
	if (!terminalClosed) {
		throw new Error(`Cloud terminal did not close through Ctrl+Shift+W: terminalId=${terminalSessionId}`);
	}
	let daemonProbeAfterTerminalClose = null;
	for (let i = 0; i < 20; i += 1) {
		daemonProbeAfterTerminalClose = remotePtyDaemonProbe(orgId);
		if (!(daemonProbeAfterTerminalClose.sessionIds ?? []).includes(terminalSessionId)) break;
		await sleep(300);
	}
	const daemonDroppedClosedTerminal = !(daemonProbeAfterTerminalClose.sessionIds ?? []).includes(terminalSessionId);
	if (!daemonDroppedClosedTerminal) {
		throw new Error(`pty-daemon retained the closed terminal session: ${JSON.stringify({ terminalSessionId, daemonProbeAfterTerminalClose })}`);
	}

	await sendCtrlShiftT();
	let reopenedTerminalSession = null;
	for (let i = 0; i < 60; i++) {
		const sessions = await listCloudTerminalSessions();
		reopenedTerminalSession = sessions.find((s) => ![terminalSessionId, ...terminalIdsBefore].includes(s.terminalId || s.id));
		const diag = await getTerminalDiagnostics();
		if (reopenedTerminalSession && diag.visibleXtermCount > 0) break;
		await sleep(300);
	}
	if (!reopenedTerminalSession) {
		throw new Error("Cloud terminal did not reopen through Ctrl+Shift+T after close");
	}
	const reopenedTerminalId = reopenedTerminalSession.terminalId || reopenedTerminalSession.id;
	let daemonProbeWithReopenedTerminal = null;
	for (let i = 0; i < 20; i += 1) {
		daemonProbeWithReopenedTerminal = remotePtyDaemonProbe(orgId);
		if ((daemonProbeWithReopenedTerminal.sessionIds ?? []).includes(reopenedTerminalId)) break;
		await sleep(300);
	}
	const daemonOwnsReopenedTerminal = (daemonProbeWithReopenedTerminal.sessionIds ?? []).includes(reopenedTerminalId);
	const daemonStableAcrossTerminalChurn =
		daemonProbeWithReopenedTerminal.manifestPid === daemonProbeWithTerminal.manifestPid &&
		daemonProbeWithReopenedTerminal.daemonVersion === EXPECTED_PTY_DAEMON_VERSION;
	if (!daemonOwnsReopenedTerminal || !daemonStableAcrossTerminalChurn) {
		throw new Error(`pty-daemon did not stay stable across terminal close/reopen: ${JSON.stringify({ reopenedTerminalId, daemonProbeWithTerminal, daemonProbeWithReopenedTerminal })}`);
	}
	const reopenProofFile = `/tmp/yanhuo-rc-reopen-${RUN_ID}.out`;
	const reopenMarker = `RC_REOPEN_OK_${RUN_ID}`;
	sshRun(`rm -f ${reopenProofFile}`);
	const reopenedFocus = await focusVisibleTerminal();
	if (!reopenedFocus.focused) throw new Error("Reopened cloud terminal did not receive xterm focus");
	await cdp.type(`printf '%s|%s\\n' "$PWD" ${reopenMarker} | tee ${reopenProofFile}`);
	await cdp.press("Enter");
	const reopenProof = sshWaitForFileContent(reopenProofFile, reopenMarker, 10000);
	const terminalReopenVerified = reopenedTerminalId !== terminalSessionId && reopenProof.includes(cloudWs.worktreePath) && reopenProof.includes(reopenMarker);
	if (!terminalReopenVerified) {
		throw new Error(`Reopened terminal verification failed: id=${reopenedTerminalId} proof=${reopenProof}`);
	}
	const localTerminalRowsAfterCloud = await hostTrpcCall(
		localManifest.endpoint,
		localHeaders,
		"terminal.list",
		{ workspaceId: localWsId },
		"GET",
	);
	const localTerminalLeakCount = (localTerminalRowsAfterCloud?.sessions ?? []).length;
	if (localTerminalLeakCount !== 0) {
		throw new Error(`Cloud terminal hotkeys created or reused ${localTerminalLeakCount} local terminal session(s)`);
	}
	try { sshRun(`rm -f ${ctrlCFile} ${reopenProofFile}`); } catch {}

	const verifiedMultiLineInput =
		proofLines.length >= 4 &&
		terminalAssertions.verifiedWorktreeCwd &&
		terminalAssertions.verifiedUtf8Chinese;
	report.steps.independentTerminal = {
		status: "PASS",
		sentinel: termSentinel,
		terminalSessionId,
		terminalUi: terminalUiReady.visible,
		focusedXterm: terminalFocus.focused,
		...terminalAssertions,
		verifiedMultiLineInput,
		ctrlCVerified,
		terminalClosedAndReopened: terminalReopenVerified,
		reopenedTerminalId,
		daemonProbeWithTerminal,
		daemonProbeAfterTerminalClose,
		daemonProbeWithReopenedTerminal,
		daemonOwnsTerminalSession,
		daemonDroppedClosedTerminal,
		daemonOwnsReopenedTerminal,
		daemonStableAcrossTerminalChurn,
		localTerminalLeakCount,
		hostTerminalSession: terminalSession,
		remoteOutput: ptyProofOut,
		screenshot: shot07,
	};
	logStep(`Independent Linux xterm terminal verified via real pty-daemon! output=${ptyProofOut.replace(/\s+/g, " | ")}`);

	// =========================================================================
	// REAL STANDALONE LINUX CLI + PACKAGED ELECTRON UI + REAL INTEGRATED BOT
	// SAME-SESSION TAKEOVER & BOUNDED COUNTER LIFECYCLE
	// =========================================================================
	logStep("Verifying Linux Host standalone CLI engine config (mode=cli, yanhuo 0.2.0)...");
	const engineInfo = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"agents.yanhuoCoderEngineGet",
		{},
		"GET",
	);
	if (engineInfo.mode !== "cli" || engineInfo.resolvedCliPath !== REMOTE_CLI_PATH) {
		await hostTrpcCall(
			relayHostBase,
			relayHeaders,
			"agents.yanhuoCoderEngineSet",
			{ mode: "cli", customCliPath: REMOTE_CLI_PATH },
			"POST",
		);
	}
	const engineAfter = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"agents.yanhuoCoderEngineGet",
		{},
		"GET",
	);
	const engineProbe = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"agents.yanhuoCoderEngineProbe",
		{ cliPath: REMOTE_CLI_PATH },
		"POST",
	);
	const cliIdentity = readLinuxCliIdentity();
	const remoteCliSha256 = sshRun(`sha256sum ${REMOTE_CLI_PATH}`).split(/\s+/)[0];
	const cliIdentityPass =
		cliIdentity.consistent &&
		remoteCliSha256 === cliIdentity.manifest.artifactHash &&
		engineAfter?.mode === "cli" &&
		engineAfter?.resolvedCliPath === REMOTE_CLI_PATH &&
		engineProbe?.ok === true;
	report.steps.remoteCliIdentity = {
		status: cliIdentityPass ? "PASS" : "FAIL",
		manifestPath: LOCAL_LINUX_CLI_MANIFEST,
		engineBefore: { mode: engineInfo?.mode ?? null, resolvedCliPath: engineInfo?.resolvedCliPath ?? null },
		engineAfter: { mode: engineAfter?.mode ?? null, resolvedCliPath: engineAfter?.resolvedCliPath ?? null },
		sourceHash: cliIdentity.manifest.sourceHash,
		currentSourceHash: cliIdentity.currentSourceHash,
		artifactHash: cliIdentity.manifest.artifactHash,
		localArtifactSha256: cliIdentity.localArtifactSha256,
		remoteCliSha256,
		remoteCliPath: REMOTE_CLI_PATH,
		probeOk: engineProbe?.ok === true,
		probeVersion: engineProbe?.version ?? engineProbe?.cliVersion ?? null,
	};
	if (!cliIdentityPass) {
		throw new Error(`Remote Yanhuo CLI identity mismatch: ${JSON.stringify(report.steps.remoteCliIdentity)}`);
	}
	logStep(`Remote CLI engine probe: ok=${engineProbe?.ok} cliVersion=${engineProbe?.version ?? engineProbe?.cliVersion}`);

	// Open a REAL Chat Tab in Packaged Electron UI (Ctrl+Alt+Shift+J) so Packaged Electron
	// natively creates & renders the session on Linux Host!
	const cliProcessesBeforeSession = remoteYanhuoCliProcesses(remotePidActive);
	const beforeSessions = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"listSessions",
		{ workspaceId: cloudWs.id },
		"GET",
		"/chat-v3/trpc/",
	);
	const beforeSessionIds = new Set((Array.isArray(beforeSessions) ? beforeSessions : beforeSessions?.sessions ?? []).map((s) => s.id || s.sessionId));

	logStep("Opening native Chat tab in Packaged Electron UI (Ctrl+Alt+Shift+J)...");
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "J", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 11 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "J", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 11 });
	await cdp.waitFor(
		`(() => {
			const ed = [...document.querySelectorAll('[contenteditable="true"], textarea')].find((e) => {
				if (e.classList.contains('cm-content') || e.classList.contains('xterm-helper-textarea')) return false;
				const r = e.getBoundingClientRect();
				return r.width > 120 && r.height > 18;
			});
			return Boolean(ed);
		})()`,
		{ timeoutMs: 25000, intervalMs: 300, label: "native Chat composer in Packaged Electron" },
	);
	await sleep(1000);

	// Explicitly choose Yanhuo Coder through the real composer model/agent picker.
	// The picker is a tabbed model panel; there is no standalone button labelled
	// with the current agent, so the previous broad button scan silently did nothing.
	const yanhuoSelection = await selectYanhuoCoderInComposer();
	logStep(`Yanhuo Coder picker selection: ${JSON.stringify(yanhuoSelection)}`);
	if (!yanhuoSelection.ok) {
		const pickerDiagnostics = await cdp.evaluate(`(() => ({
			body: (document.body?.innerText || '').slice(0, 1800),
			buttons: [...document.querySelectorAll('button')].filter((b) => {
				const r = b.getBoundingClientRect();
				return r.width > 20 && r.height > 12;
			}).slice(-80).map((b) => ({ text: (b.innerText || '').trim().slice(0, 100), aria: b.getAttribute('aria-label'), dataFooter: b.hasAttribute('data-footer-label') })),
		}))()`);
		throw new Error(`Could not explicitly select Yanhuo Coder in chat composer: ${JSON.stringify({ yanhuoSelection, pickerDiagnostics }).slice(0, 5000)}`);
	}

	const focusChatComposer = async () => {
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
		if (!pos) throw new Error("Chat composer not found");
		await clickAt(pos.x, pos.y);
		await sleep(250);
	};

	logStep(`Sending REMEMBER ${HIST_TOKEN} directly via Packaged Electron native Chat composer...`);
	await focusChatComposer();
	await cdp.type(`REMEMBER ${HIST_TOKEN}`);
	await sleep(200);
	await cdp.press("Enter");

	// Discover the newly created Linux chatSessionId & wait for REMEMBERED:HIST_... in Packaged Electron UI!
	let desktopChatSessionId = "";
	let harnessSessionId = "";
	let createdSessionRow = null;
	for (let i = 0; i < 80; i++) {
		const sessions = await hostTrpcCall(
			relayHostBase,
			relayHeaders,
			"listSessions",
			{ workspaceId: cloudWs.id },
			"GET",
			"/chat-v3/trpc/",
		);
		const arr = Array.isArray(sessions) ? sessions : sessions?.sessions ?? [];
		const createdCandidates = arr
			.filter((s) => !beforeSessionIds.has(s.id || s.sessionId) && s.harness === "yanhuo-coder-acp")
			.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
		const created = createdCandidates[0];
		if (created) {
			createdSessionRow = created;
			desktopChatSessionId = created.id || created.sessionId;
			if (created.harnessSessionId) harnessSessionId = created.harnessSessionId;
			if (created.status === "idle" && harnessSessionId) break;
		}
		await sleep(500);
	}
	if (!desktopChatSessionId || !harnessSessionId) {
		throw new Error(`Failed to create/complete native Packaged Electron CLI session (chatId=${desktopChatSessionId}, harness=${harnessSessionId})`);
	}
	await cdp.waitFor(`(document.body?.innerText || '').includes(${JSON.stringify(`REMEMBERED:${HIST_TOKEN}`)})`, {
		timeoutMs: 25000,
		intervalMs: 300,
		label: "REMEMBERED reply in Packaged Electron UI",
	});
	const shot08 = await shot("08-electron-cli-session-remember.png");
	const createdSessionState = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"getSession",
		{ sessionId: desktopChatSessionId },
		"GET",
		"/chat-v3/trpc/",
	);
	const identityItems = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"getItems",
		{ sessionId: desktopChatSessionId, limit: 100, nestedSubagents: true },
		"GET",
		"/chat-v3/trpc/",
	);
	const sessionEvents = (identityItems?.envelopes ?? [])
		.filter((env) => env?.event?.type === "session")
		.map((env) => env.event.session);
	const latestSessionEvent = sessionEvents.at(-1);
	const modelConfig = sessionEvents
		.flatMap((session) => session?.configOptions ?? [])
		.filter((option) => option?.category === "model" && option?.currentValue)
		.at(-1);
	const createdModelValue = modelConfig?.currentValue ?? null;
	const createdModelId = createdModelValue?.split("::").at(-1) ?? null;
	const createdAgentVersion = [...sessionEvents].reverse().find((session) => session?.agentVersion)?.agentVersion ?? null;
	const createdAgentConfigId = createdSessionState?.session?.agentConfigId ?? createdSessionRow?.agentConfigId ?? null;
	const createdHarness = createdSessionState?.session?.harness ?? createdSessionRow?.harness ?? null;
	const createdWorkspaceId = createdSessionState?.session?.scopeId ?? createdSessionRow?.scopeId ?? createdSessionRow?.workspaceId ?? null;
	const agentConfigRows = await hostTrpcCall(
		relayHostBase,
		relayHeaders,
		"settings.agentConfigs.list",
		{},
		"GET",
	);
	const createdAgentConfigRow = Array.isArray(agentConfigRows)
		? agentConfigRows.find((row) => row?.id === createdAgentConfigId)
		: null;
	const createdAgentConfigEvidence = createdAgentConfigRow
		? {
				id: createdAgentConfigRow.id,
				presetId: createdAgentConfigRow.presetId,
				label: createdAgentConfigRow.label,
				command: createdAgentConfigRow.command,
				args: createdAgentConfigRow.args,
				promptTransport: createdAgentConfigRow.promptTransport,
				order: createdAgentConfigRow.order,
				env: "<redacted>",
			}
		: null;
	const createdAgentConfigIdentityPass =
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(createdAgentConfigId ?? "") &&
		createdAgentConfigRow?.presetId === "yanhuo-coder" &&
		createdAgentConfigRow?.command === "yanhuo-coder-acp";
	const cliProcessesAfterSession = remoteYanhuoCliProcesses(remotePidActive);
	const cliPidsBeforeSession = new Set(cliProcessesBeforeSession.map((proc) => proc.pid));
	const newCliProcesses = cliProcessesAfterSession.filter(
		(proc) => !cliPidsBeforeSession.has(proc.pid) && proc.workspaceId === createdWorkspaceId,
	);
	const workspaceCliProcesses = cliProcessesAfterSession.filter((proc) => proc.workspaceId === createdWorkspaceId);
	const cliProcess = newCliProcesses.length === 1 ? newCliProcesses[0] : null;
	const sessionCliIdentityPass = cliProcess !== null && cliProcess.pid !== remotePidActive;
	const identityPass =
		createdHarness === "yanhuo-coder-acp" &&
		createdWorkspaceId === cloudWs.id &&
		createdModelValue === "l4-loopback-mock::mock-model-v3" &&
		createdModelId === "mock-model-v3" &&
		createdAgentVersion === "0.2.0" &&
		harnessSessionId.startsWith("yc-") &&
		createdAgentConfigIdentityPass &&
		remotePidActive > 0 &&
		sessionCliIdentityPass;
	report.steps.yanhuoCoderIdentity = {
		status: identityPass ? "PASS" : "FAIL",
		organizationId: orgId,
		machineId: REMOTE_MACHINE_ID,
		projectId: projectB.id,
		workspaceId: createdWorkspaceId,
		chatSessionId: desktopChatSessionId,
		harnessSessionId,
		agentConfigId: createdAgentConfigId,
		agentConfigIdentityPass: createdAgentConfigIdentityPass,
		agentConfig: createdAgentConfigEvidence,
		engine: createdHarness,
		agentVersion: createdAgentVersion,
		modelId: createdModelId,
		modelValue: createdModelValue,
		hostPid: remotePidActive,
		cliPid: cliProcess?.pid ?? null,
		cliProcess,
		sessionCliIdentityPass,
		cliProcessesBeforeSession,
		cliProcessesAfterSession,
		workspaceCliProcesses,
		cliProcessNote: "cliPid is the standalone /home/boxd/.yanhuo-ide/bin/yanhuo acp child process; it is deliberately distinct from both hostPid and the later tool counter pid",
	};
	if (!identityPass) {
		throw new Error(`Yanhuo Coder session identity mismatch: ${JSON.stringify(report.steps.yanhuoCoderIdentity)}`);
	}
	recordHarnessEvidenceEvent("session-created", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: createdWorkspaceId,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		hostPid: remotePidActive,
		cliPid: cliProcess?.pid ?? null,
	});
	logStep(`Packaged Electron natively created & rendered session: chatSessionId=${desktopChatSessionId} harnessSessionId=${harnessSessionId} model=${createdModelId} agentConfig=${createdAgentConfigId}`);

	// Open and pre-bind the real Bot DM before the approval window begins. This
	// keeps the approval exposure window small without substituting API setup
	// for the later running-task attach/approval interactions.
	logStep("Opening Real Bot DM on packaged controld.exe (127.0.0.1:4881) and pre-binding machine/workspace...");
	const baseCtrl = `http://127.0.0.1:${CONTROL_PORT}`;
	const agents = await trpcCall(baseCtrl, auth1.jwt, "agent.list", { organizationId: orgId }, "GET");
	const agentRow = (Array.isArray(agents) ? agents : agents?.agents ?? [])[0];
	if (!agentRow?.id) throw new Error(`No bot agent found in controld: ${JSON.stringify(agents)}`);
	const dm = await trpcCall(baseCtrl, auth1.jwt, "agent.openDirectMessage", { agentId: agentRow.id }, "POST");
	const botChannelId = dm.channelId || dm.channel?.id;
	const botSessionId = dm.sessionId || dm.session?.id;
	logStep(`Bot DM ready: agentId=${agentRow.id} channelId=${botChannelId} botSessionId=${botSessionId}`);

	const botTranscript = [];
	const botCmd = async (tag, text) => {
		const res = await sendBotDMAndWaitReply(
			baseCtrl,
			auth1.jwt,
			botChannelId,
			agentRow.id,
			text,
			`rc-${RUN_ID}-${tag}`,
		);
		botTranscript.push({ tag, command: text, reply: res.reply.body });
		logStep(`Bot [${tag}] "${text}" -> ${String(res.reply.body).replace(/\s+/g, " ").slice(0, 140)}`);
		return res.reply.body;
	};

	const rMachines = await botCmd("machines", "/machines");
	if (!rMachines.includes(REMOTE_MACHINE_ID)) throw new Error(`/machines missing ${REMOTE_MACHINE_ID}: ${rMachines}`);
	await botCmd("bind-machine", `/machine ${REMOTE_MACHINE_ID}`);
	const rWorkspaces = await botCmd("workspaces", "/workspaces");
	if (!rWorkspaces.includes(cloudWs.id)) throw new Error(`/workspaces missing ${cloudWs.id}: ${rWorkspaces}`);
	await botCmd("bind-ws", `/workspace ${cloudWs.id}`);

	// Start bounded long-running counter task (explicit timeout_ms: 300000) via Packaged Electron native Chat composer!
	const counterPrompt = `ACTION_COUNTER_LONG ${COUNTER_FILE} 240`;
	logStep(`Sending "${counterPrompt}" directly via Packaged Electron native Chat composer...`);
	await focusChatComposer();
	await cdp.type(counterPrompt);
	await sleep(200);
	await cdp.press("Enter");

	// Attach while the counter turn is starting, before waiting on its approval.
	const rAttach = await botCmd("attach", `/attach ${desktopChatSessionId}`);
	if (!rAttach.includes(desktopChatSessionId)) throw new Error(`/attach did not bind the desktop chat session: ${rAttach}`);

	// Wait for pending approval on Linux Host & verify Packaged Electron UI renders the approval card!
	let pendingApprovalId = "";
	let runningTurnId = "";
	let earlyAnsweredApproval = null;
	for (let i = 0; i < 60; i++) {
		const page = await hostTrpcCall(
			relayHostBase,
			relayHeaders,
			"getItems",
			{ sessionId: desktopChatSessionId, limit: 200, nestedSubagents: true },
			"GET",
			"/chat-v3/trpc/",
		);
		const latestApprovals = new Map();
		for (const env of page?.envelopes ?? []) {
			if (env?.event?.type !== "item" || env.event.item?.kind !== "approval_request") continue;
			latestApprovals.set(env.event.item.id, { item: env.event.item, turnId: env.event.turnId || "" });
		}
		for (const [approvalId, entry] of latestApprovals) {
			if (entry.item.status === "pending" && !pendingApprovalId) {
				pendingApprovalId = approvalId;
				runningTurnId = entry.turnId;
			}
			if (entry.item.status === "answered" && !pendingApprovalId) {
				earlyAnsweredApproval = { approvalId, ...entry };
			}
		}
		if (pendingApprovalId || earlyAnsweredApproval) break;
		await sleep(500);
	}
	if (earlyAnsweredApproval) {
		throw new Error(`Approval was answered before the Bot could inspect it: ${JSON.stringify({ approvalId: earlyAnsweredApproval.approvalId, decision: earlyAnsweredApproval.item.decision, turnId: earlyAnsweredApproval.turnId })}`);
	}
	if (!pendingApprovalId) throw new Error("Pending approval for ACTION_COUNTER_LONG did not appear");
	recordHarnessEvidenceEvent("approval-pending", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: cloudWs.id,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
		hostPid: remotePidActive,
		cliPid: cliProcess?.pid ?? null,
	});
	await sleep(1000);
	const shot09 = await shot("09-electron-pending-approval-before-bot.png");
	logStep(`Pending approval live: approvalId=${pendingApprovalId} turnId=${runningTurnId}`);

	const rApprovals = await botCmd("approvals", `/approvals`);
	if (!rApprovals.includes(pendingApprovalId)) throw new Error(`/approvals missing ${pendingApprovalId}: ${rApprovals}`);
	const approvalTurnMatch = /\(turn `([^`]+)`\)/.exec(rApprovals);
	const botApprovalTurnId = approvalTurnMatch?.[1] ?? "";
	const botSawSameApprovalTurn = botApprovalTurnId !== "" && botApprovalTurnId === runningTurnId;
	if (!botSawSameApprovalTurn) {
		throw new Error(`Bot saw a different approval turn than the desktop host turn: bot=${botApprovalTurnId} desktop=${runningTurnId}`);
	}

	// Bot approves Desktop's tool call!
	const dumpApprovalForensics = async (label) => {
		try {
			const page = await hostTrpcCall(
				relayHostBase,
				relayHeaders,
				"getItems",
				{ sessionId: desktopChatSessionId, limit: 300, nestedSubagents: true },
				"GET",
				"/chat-v3/trpc/",
			);
			const items = (page?.envelopes ?? [])
				.filter((env) => env?.event?.type === "item" && ["approval_request", "tool_call", "turn", "user_message", "agent_message"].includes(env.event.item?.kind ?? env.event.item?.type ?? ""))
				.map((env) => ({
					turnId: env.event.turnId,
					kind: env.event.item?.kind,
					id: env.event.item?.id,
					status: env.event.item?.status,
					title: env.event.item?.title,
					decision: env.event.item?.decision,
				}));
			fs.writeFileSync(
				path.join(EVIDENCE_DIR, `approval-forensics-${label}.json`),
				JSON.stringify({ label, at: new Date().toISOString(), sessionId: desktopChatSessionId, items }, null, 1),
			);
		} catch (error) {
			fs.writeFileSync(
				path.join(EVIDENCE_DIR, `approval-forensics-${label}.json`),
				JSON.stringify({ label, error: String(error?.message ?? error) }),
			);
		}
	};
	await dumpApprovalForensics("before-approve");
	recordHarnessEvidenceEvent("bot-approve-requested", {
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
	});
	const rApprove = await botCmd("approve", `/approve ${pendingApprovalId}`);
	recordHarnessEvidenceEvent("bot-approve-completed", {
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
	});
	await dumpApprovalForensics("after-approve");
	if (!/accept|允许|approved/i.test(rApprove)) {
		throw new Error(`/approve did not record an accept decision: ${rApprove}`);
	}
	const rCatalog = await botCmd("catalog", "/catalog");
	if (!rCatalog.includes("yanhuo-coder-acp") || !rCatalog.includes("mock-model-v3")) {
		throw new Error(`/catalog did not expose the Yanhuo Coder engine and loopback model: ${rCatalog}`);
	}
	const rSessions = await botCmd("sessions", "/sessions");
	if (!rSessions.includes(desktopChatSessionId)) throw new Error(`/sessions missing ${desktopChatSessionId}: ${rSessions}`);
	const desktopUiSyncedBotApproval = Boolean(await cdp.waitFor(`(() => {
		const body = document.body?.innerText || '';
		return body.includes('已允许') || body.includes('Allowed');
	})()`, {
		timeoutMs: 15000,
		intervalMs: 250,
		label: "desktop UI synchronized Bot approval decision",
	}));
	const countCounterToolCalls = async () => {
		const page = await hostTrpcCall(
			relayHostBase,
			relayHeaders,
			"getItems",
			{ sessionId: desktopChatSessionId, limit: 300, nestedSubagents: true },
			"GET",
			"/chat-v3/trpc/",
		);
		return (page?.envelopes ?? []).filter((env) =>
			env?.event?.type === "item" &&
			env.event.item?.kind === "tool_call" &&
			JSON.stringify(env.event.item).includes(COUNTER_FILE),
		).length;
	};
	await sleep(700);
	const counterToolCallsAfterApprove = await countCounterToolCalls();
	// Duplicate approval idempotency check!
	recordHarnessEvidenceEvent("bot-duplicate-approve-requested", {
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
	});
	const rApproveDup = await botCmd("approve-dup", `/approve ${pendingApprovalId}`);
	if (!/deduplicat|重复|幂等/i.test(rApproveDup)) {
		throw new Error(`Duplicate /approve was not idempotently refused/deduplicated: ${rApproveDup}`);
	}
	await sleep(700);
	const counterToolCallsAfterDuplicate = await countCounterToolCalls();
	if (counterToolCallsAfterApprove !== 1 || counterToolCallsAfterDuplicate !== 1) {
		throw new Error(`Counter tool execution was not exactly once: afterApprove=${counterToolCallsAfterApprove} afterDuplicate=${counterToolCallsAfterDuplicate}`);
	}
	logStep(`Bot approved ${pendingApprovalId}; desktop UI synchronized it and duplicate approval did not execute the tool twice!`);

	const duplicateClientId = `rc-${RUN_ID}-duplicate-inbound`;
	// `/help` is local to controld, unlike `/status` whose remote host round
	// trip can exceed the HTTP timeout on the high-latency boxd gateway. The
	// dedup assertion remains strict: one inbound row and one deduplicated Bot
	// reply for two identical clientId deliveries.
	await trpcCall(baseCtrl, auth1.jwt, "channelMessage.send", { channelId: botChannelId, body: "/help", clientId: duplicateClientId, mentionedIds: [] }, "POST");
	await trpcCall(baseCtrl, auth1.jwt, "channelMessage.send", { channelId: botChannelId, body: "/help", clientId: duplicateClientId, mentionedIds: [] }, "POST");
	await sleep(800);
	const duplicateMessageRows = await trpcCall(baseCtrl, auth1.jwt, "channelMessage.list", { channelId: botChannelId, limit: 100 }, "GET");
	const duplicateMessageList = duplicateMessageRows?.messages ?? duplicateMessageRows?.items ?? (Array.isArray(duplicateMessageRows) ? duplicateMessageRows : []);
	const duplicateClientRows = duplicateMessageList.filter((row) => row.clientId === duplicateClientId);
	const duplicateInboundRow = duplicateClientRows[0];
	const duplicateBotReplyRows = duplicateInboundRow
		? duplicateMessageList.filter((row) => row.clientId === `bot-cmd-msg-${duplicateInboundRow.id}`)
		: [];
	const duplicateInboundDeduplicated = duplicateClientRows.length === 1 && duplicateBotReplyRows.length === 1;
	if (!duplicateInboundDeduplicated) {
		throw new Error(`Duplicate Bot inbound clientId was stored/processed incorrectly: inboundRows=${duplicateClientRows.length} botReplyRows=${duplicateBotReplyRows.length}`);
	}

	// Wait for Linux counter file + PID to appear and tick >= 2
	let counterPid = 0;
	let countBeforeClose = 0;
	for (let i = 0; i < 30; i++) {
		try {
			const pidOut = sshRun(`cat ${COUNTER_FILE}.pid 2>/dev/null || true`);
			const m = /PID=(\d+)/.exec(pidOut);
			if (m) counterPid = Number(m[1]);
			const wc = Number(sshRun(`wc -l < ${COUNTER_FILE} 2>/dev/null || echo 0`));
			if (counterPid > 0 && wc >= 2) {
				countBeforeClose = wc;
				break;
			}
		} catch {}
		await sleep(500);
	}
	if (!counterPid || countBeforeClose < 2) {
		throw new Error(`Counter task did not start ticking on Linux (pid=${counterPid}, count=${countBeforeClose})`);
	}
	await activateFileViewAndWaitForTree("shared.txt", {
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		label: "cloud shared.txt file view before closing Electron",
	});
	const shot10 = await shot("10-electron-sync-bot-approved-running.png");
	recordHarnessEvidenceEvent("counter-running", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: cloudWs.id,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
		hostPid: remotePidActive,
		cliPid: cliProcess?.pid ?? null,
		toolPid: counterPid,
		counterPid,
	});
	logStep(`Counter running on Linux: PID=${counterPid}, countBeforeClose=${countBeforeClose}`);

	// =========================================================================
	// CLOSE PACKAGED ELECTRON COMPLETELY WHILE COUNTER TASK IS RUNNING!
	// =========================================================================
	logStep("CLOSING FINAL PACKAGED YanhuoRemote.exe + controld.exe COMPLETELY while counter is running...");
	recordHarnessEvidenceEvent("desktop-close-requested", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: cloudWs.id,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
		hostPid: remotePidActive,
		toolPid: counterPid,
		counterPid,
	});
	const beforeRestartPanels = (await getWorkspaceSnapshot()).surfaceOwners;
	await writeRendererDiagnostics("launch1");
	try { await cdp.close(); } catch {}
	cdp = null;
	rendererPhase = "desktop-offline";
	killTree(electronProc.pid);
	electronProc = null;
	// Also ensure bundled controld.exe from RC exited
	for (const p of getProcessPathByName("controld.exe")) {
		if (p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(EXPECTED_CONTROLD).toLowerCase()) {
			killTree(p.ProcessId);
		}
	}
	await waitPort(CONTROL_PORT, "controld shutdown", 15000, false);
	await waitPort(CDP_PORT, "Electron CDP shutdown", 15000, false);
	logStep("Confirmed ZERO Packaged Electron / controld processes on Windows (ports 4881 & 19222 CLOSED)!");

	// Independently sample counter 4 times over ~12 seconds while Desktop is completely closed!
	const offlineSamples = [];
	for (let s = 1; s <= 4; s++) {
		await sleep(3000);
		const probe = sshRun(
			`printf '%s|%s|%s' "$(wc -l < ${COUNTER_FILE})" "$(kill -0 ${counterPid} 2>/dev/null && echo ALIVE || echo DEAD)" "$(cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null || true)"`,
		);
		const [cntStr, aliveStr, hPidStr] = probe.split("|");
		const sample = {
			sample: s,
			at: new Date().toISOString(),
			counterLines: Number(cntStr),
			counterPidAlive: aliveStr === "ALIVE",
			remoteHostPid: Number(hPidStr),
		};
		offlineSamples.push(sample);
		logStep(`Offline sample #${s}: count=${sample.counterLines} pid=${counterPid}(${aliveStr}) hostPid=${sample.remoteHostPid}`);
	}
	const strictlyGrowingOffline =
		offlineSamples.every((s) => s.counterPidAlive && s.remoteHostPid === remotePidActive) &&
		offlineSamples.every((s, index) =>
			index === 0
				? s.counterLines > countBeforeClose
				: s.counterLines > offlineSamples[index - 1].counterLines,
		);
	if (!strictlyGrowingOffline) {
		throw new Error(`Counter did not keep growing while Packaged Electron was closed: ${JSON.stringify(offlineSamples)}`);
	}

	// =========================================================================
	// RELAUNCH FINAL PACKAGED ELECTRON WITH PRESERVED CREDENTIALS WHILE STILL RUNNING!
	// =========================================================================
	await ensureHop1Tunnel("before desktop relaunch");
	logStep("RELAUNCHING FINAL PACKAGED YanhuoRemote.exe with preserved profile while counter is STILL RUNNING...");
	electronProc = spawnPackagedElectron("launch2");
	await waitPort(CONTROL_PORT, "relaunched controld.exe", 45000, true);
	await waitPort(CDP_PORT, "relaunched Electron CDP", 45000, true);
	await sleep(3000);

	cdp = await connectEvidenceCdp("launch2");
	await cdp.send("Page.bringToFront");
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

	// Confirm automatic session recovery from auth-token.enc without manual re-login!
	await cdp.waitFor(
		`document.querySelector('button[aria-label="Execution environment"], button[aria-label="执行环境"]') !== null`,
		{ timeoutMs: 45000, intervalMs: 400, label: "auto-recovered packaged shell on relaunch" },
	);
	const auth2 = await getControlAuth();
	const relayHeaders2 = { Authorization: `Bearer ${auth2.jwt}` };

	// Wait for RemoteIdeConnector to reconnect WITHOUT replacing Linux Host!
	const reconnDeadline = Date.now() + 60000;
	let sessionStateAfterRelaunch = null;
	while (Date.now() < reconnDeadline) {
		await ensureHop1Tunnel("waiting for desktop relaunch reconnect");
		try {
			sessionStateAfterRelaunch = await hostTrpcCall(
				relayHostBase,
				relayHeaders2,
				"getSession",
				{ sessionId: desktopChatSessionId },
				"GET",
				"/chat-v3/trpc/",
			);
			if (sessionStateAfterRelaunch) break;
		} catch {}
		await sleep(1000);
	}
	if (!sessionStateAfterRelaunch) throw new Error("Failed to reconnect to Linux Host after Packaged Electron relaunch");
	const remotePidAfterRelaunch = Number(
		sshRun("cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null || true"),
	);
	const countAtRelaunch = Number(sshRun(`wc -l < ${COUNTER_FILE}`));
	const counterAliveAtRelaunch = sshRun(`kill -0 ${counterPid} 2>/dev/null && echo ALIVE || echo DEAD`) === "ALIVE";
	logStep(
		`After relaunch: hostPid=${remotePidAfterRelaunch} (unchanged=${remotePidAfterRelaunch === remotePidActive}) sessionStatus=${chatSessionRow(sessionStateAfterRelaunch)?.status} counterLines=${countAtRelaunch} pidAlive=${counterAliveAtRelaunch}`,
	);
	if (remotePidAfterRelaunch !== remotePidActive) {
		throw new Error(`Remote Host was replaced on relaunch! ${remotePidActive} -> ${remotePidAfterRelaunch}`);
	}
	if (chatSessionRow(sessionStateAfterRelaunch)?.status !== "running" || !counterAliveAtRelaunch) {
		throw new Error(`Expected task STILL RUNNING after relaunch, got status=${chatSessionRow(sessionStateAfterRelaunch)?.status} alive=${counterAliveAtRelaunch}`);
	}
	recordHarnessEvidenceEvent("desktop-relaunched-task-running", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: cloudWs.id,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
		hostPid: remotePidAfterRelaunch,
		toolPid: counterPid,
		counterPid,
	});

	// Reopen the remembered cloud workspace through the real environment switcher.
	// Automatic restoration is an identity/route oracle: pane active-tab selection
	// is intentionally window-local and does not survive process restart. After
	// the workspace route is restored, use the visible shared.txt tab as the real
	// file-access oracle instead of mistaking the Changes pane for the filesystem.
	const relaunchCloudSelection = await switchEnvironment("cloud");
	const relaunchWorkspaceRestore = await observeEnvironmentSwitch({
		expectedWorkspaceId: cloudWs.id,
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		clickPageTs: relaunchCloudSelection.clickPageTs,
		label: "cloud workspace automatic restore after Electron relaunch",
		requireFileTree: false,
	});
	const relaunchFileAccessStart = await cdp.evaluate(`performance.now()`);
	await activateFileViewAndWaitForTree("shared.txt", {
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		label: "cloud shared.txt file view after Electron relaunch",
	});
	const relaunchFileAccessEnd = await cdp.evaluate(`performance.now()`);
	const relaunchRendererHydrationTrace = summarizeWorkspaceSwitchTrace(
		await latestWorkspaceSwitchTrace(cloudWs.id),
	);
	const relaunchCloudFileAccess = {
		fileTreeMs: Math.round((relaunchFileAccessEnd - relaunchFileAccessStart) * 100) / 100,
		correctTree: true,
		rendererHydrationTrace: relaunchRendererHydrationTrace,
	};
	const restoredPanels = await cdp.evaluate(surfaceEval({ workspaceId: cloudWs.id, hostId: REMOTE_MACHINE_ID }, `
		return { terminal: Boolean(s.terminal), chat: Boolean(s.chat), terminalId: s.t?.terminalId,
			sessionId: s.a?.composerSession, parked: document.querySelectorAll("#terminal-parking .xterm").length };
	`));
	const runningChatRecovery = await openChatSessionThroughHistoryUi({
		harnessSessionId: HIST_TOKEN,
		visibleNeedles: [HIST_TOKEN, counterPrompt],
	});
	if (runningChatRecovery.usedHistoryPicker && !runningChatRecovery.visibleAfter) {
		throw new Error(`Chat history UI did not reopen the running session ${harnessSessionId}: ${JSON.stringify(runningChatRecovery)}`);
	}
	await cdp.waitFor(`(() => {
		const body = document.body?.innerText || '';
		return body.includes(${JSON.stringify(HIST_TOKEN)}) || body.includes(${JSON.stringify(counterPrompt)});
	})()`, {
		timeoutMs: 20000,
		intervalMs: 300,
		label: "running session transcript visible after Electron relaunch",
	});
	let runningClockBefore = null;
	const runningClockDeadline = Date.now() + 15000;
	while (Date.now() < runningClockDeadline) {
		runningClockBefore = await readVisibleRunningClock();
		if (runningClockBefore !== null) break;
		await sleep(300);
	}
	await sleep(2200);
	let runningClockAfter = null;
	const runningClockAfterDeadline = Date.now() + 5000;
	while (Date.now() < runningClockAfterDeadline) {
		runningClockAfter = await readVisibleRunningClock();
		if (runningClockAfter !== null) break;
		await sleep(250);
	}
	const runningClockAdvanced = runningClockBefore !== null && runningClockAfter !== null && runningClockAfter > runningClockBefore;
	if (!runningClockAdvanced) {
		throw new Error(`Recovered chat did not show a live advancing running clock: ${runningClockBefore} -> ${runningClockAfter}`);
	}
	const shot11 = await shot("11-electron-relaunch-still-running.png");

	// Query Real Bot /status on relaunched controld.exe (proving durable host_target_binding survived restart!)
	const botCmd2 = async (tag, text) => {
		const res = await sendBotDMAndWaitReply(
			baseCtrl,
			auth2.jwt,
			botChannelId,
			agentRow.id,
			text,
			`rc-${RUN_ID}-${tag}`,
		);
		botTranscript.push({ tag, command: text, reply: res.reply.body });
		logStep(`Bot [${tag}] "${text}" -> ${String(res.reply.body).replace(/\s+/g, " ").slice(0, 140)}`);
		return res.reply.body;
	};
	const rStatusRunning = await botCmd2("status-after-relaunch", "/status");
	if (!/running/i.test(rStatusRunning)) {
		throw new Error(`Bot /status after relaunch did not report running: ${rStatusRunning}`);
	}
	const activeRunningTurnMatch = /Active turn: `([^`]+)` \(running\)/i.exec(rStatusRunning);
	const botRunningTurnId = activeRunningTurnMatch?.[1] ?? "";
	const botSawSameRunningTurn = botRunningTurnId !== "" && botRunningTurnId === runningTurnId;
	if (!botSawSameRunningTurn) {
		throw new Error(`Bot /status saw a different running host turn after relaunch: bot=${botRunningTurnId} desktop=${runningTurnId}`);
	}

	// =========================================================================
	// CANCEL STILL-RUNNING TASK VIA REAL BOT /cancel + VERIFY TREE EXIT + FREEZE
	// =========================================================================
	logStep("Cancelling STILL-RUNNING counter task via real Bot inbound /cancel...");
	recordHarnessEvidenceEvent("bot-cancel-requested", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: cloudWs.id,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
		hostPid: remotePidActive,
		toolPid: counterPid,
		counterPid,
	});
	const rCancel = await botCmd2("cancel", "/cancel");
	if (!/interrupt|cancel|停止/i.test(rCancel)) {
		throw new Error(`/cancel did not report interruption of the running task: ${rCancel}`);
	}
	let aliveAfterCancel = "ALIVE";
	let countFreeze1 = 0;
	const cancelDeadline = Date.now() + 15000;
	while (Date.now() < cancelDeadline) {
		aliveAfterCancel = sshRun(`kill -0 ${counterPid} 2>/dev/null && echo ALIVE || echo DEAD`).trim();
		countFreeze1 = Number(sshRun(`wc -l < ${COUNTER_FILE}`));
		if (aliveAfterCancel === "DEAD") break;
		await sleep(500);
	}
	await sleep(3000);
	const countFreeze2 = Number(sshRun(`wc -l < ${COUNTER_FILE}`));
	recordHarnessEvidenceEvent("bot-cancel-verified", {
		machineId: REMOTE_MACHINE_ID,
		workspaceId: cloudWs.id,
		projectId: projectB.id,
		chatSessionId: desktopChatSessionId,
		sessionId: desktopChatSessionId,
		harnessSessionId,
		approvalId: pendingApprovalId,
		turnId: runningTurnId,
		hostPid: remotePidActive,
		toolPid: counterPid,
		counterPid,
	});
	logStep(`After Bot /cancel: pid=${counterPid}(${aliveAfterCancel}), countFreeze=${countFreeze1} -> ${countFreeze2}`);
	if (aliveAfterCancel !== "DEAD" || countFreeze1 !== countFreeze2) {
		throw new Error(`Counter did not stop cleanly after Bot /cancel: alive=${aliveAfterCancel} count=${countFreeze1}->${countFreeze2}`);
	}
	await cdp.waitFor(`(() => {
		const divider = [...document.querySelectorAll('[data-turn-stopped]')].some((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]');
		});
		if (divider) return true;
		const text = document.body?.innerText || '';
		return /停止了|stopped after/i.test(text);
	})()`, {
		timeoutMs: 15000,
		intervalMs: 300,
		label: "desktop UI synchronized Bot cancellation as a stopped turn",
	});
	const rStatusAfterCancel = await botCmd2("status-after-cancel", "/status");
	if (!/Active turn:\s*none/i.test(rStatusAfterCancel)) {
		throw new Error(`Bot /status after cancel did not report no active turn: ${rStatusAfterCancel}`);
	}
	const rCancelDuplicate = await botCmd2("cancel-duplicate", "/cancel");
	if (!/No active turn to cancel/i.test(rCancelDuplicate)) {
		throw new Error(`Duplicate /cancel was not a harmless idempotent no-op: ${rCancelDuplicate}`);
	}
	const countAfterDuplicateCancel = Number(sshRun(`wc -l < ${COUNTER_FILE}`));
	if (countAfterDuplicateCancel !== countFreeze2) {
		throw new Error(`Duplicate /cancel changed the frozen remote counter: ${countFreeze2} -> ${countAfterDuplicateCancel}`);
	}
	const shot12 = await shot("12-electron-synced-bot-cancel.png");

	// =========================================================================
	// BOT /continue ACTION_VERIFY_HISTORY -> SAME harnessSessionId + VISIBLE IN ELECTRON UI!
	// =========================================================================
	logStep("Continuing SAME session via real Bot inbound /continue ACTION_VERIFY_HISTORY...");
	const continueCommand = "/continue ACTION_VERIFY_HISTORY";
	const continueRes = await sendBotDMInPlacePromptAndWaitFinal(
		baseCtrl,
		auth2.jwt,
		botChannelId,
		agentRow.id,
		continueCommand,
		`rc-${RUN_ID}-continue-history`,
	);
	const rContinue = continueRes.reply.body;
	botTranscript.push({ tag: "continue-history", command: continueCommand, reply: rContinue });
	logStep(`Bot [continue-history] "${continueCommand}" -> ${String(rContinue).replace(/\s+/g, " ").slice(0, 140)}`);
	// Wait for Bot turn completion & check /results + Host session state
	let sessionAfterContinue = null;
	for (let i = 0; i < 40; i++) {
		sessionAfterContinue = await hostTrpcCall(
			relayHostBase,
			relayHeaders2,
			"getSession",
			{ sessionId: desktopChatSessionId },
			"GET",
			"/chat-v3/trpc/",
		);
		if (chatSessionRow(sessionAfterContinue)?.status === "idle") break;
		await sleep(500);
	}
	const continuedItemsPage = await hostTrpcCall(
		relayHostBase,
		relayHeaders2,
		"getItems",
		{ sessionId: desktopChatSessionId, limit: 300, nestedSubagents: true },
		"GET",
		"/chat-v3/trpc/",
	);
	let continueHostTurnId = "";
	for (const env of continuedItemsPage?.envelopes ?? []) {
		if (env?.event?.type !== "item" || env.event.item?.kind !== "user_message") continue;
		const text = (env.event.item.content ?? []).map((part) => part?.text ?? "").join("\n");
		if (text.includes("ACTION_VERIFY_HISTORY")) continueHostTurnId = env.event.turnId || "";
	}
	const continueCreatedNewHostTurn = continueHostTurnId !== "" && continueHostTurnId !== runningTurnId;
	if (!continueCreatedNewHostTurn) {
		throw new Error(`Bot /continue did not create a distinct host turn in the same session: continue=${continueHostTurnId} original=${runningTurnId}`);
	}
	const rResults = await botCmd2("results", "/results");
	await cdp.waitFor(`(document.body?.innerText || '').includes(${JSON.stringify(`HISTORY_VERIFIED:${HIST_TOKEN}`)})`, {
		timeoutMs: 20000,
		intervalMs: 300,
		label: "Bot continuation history result rendered in packaged UI",
	});
	const uiAfterBotContinue = await cdp.evaluate(`document.body?.innerText || ''`);
	const historyVerifiedInBot = rResults.includes(`HISTORY_VERIFIED:${HIST_TOKEN}`) || rContinue.includes(`HISTORY_VERIFIED:${HIST_TOKEN}`);
	const historyVerifiedInUi = uiAfterBotContinue.includes(`HISTORY_VERIFIED:${HIST_TOKEN}`);
	const sameHarnessAfterAll = chatSessionRow(sessionAfterContinue)?.harnessSessionId === harnessSessionId;
	const shot13 = await shot("13-electron-shows-bot-continue-history.png");
	logStep(
		`After Bot /continue: sameHarness=${sameHarnessAfterAll} historyInBot=${historyVerifiedInBot} historyInPackagedUI=${historyVerifiedInUi}`,
	);
	if (!sameHarnessAfterAll || !historyVerifiedInBot) {
		throw new Error(`History/harness continuity failed: sameHarness=${sameHarnessAfterAll} rResults=${rResults}`);
	}
	if (!historyVerifiedInUi) {
		throw new Error(`Packaged Electron UI did not render the Bot continuation/history result for ${HIST_TOKEN}`);
	}

	// Wrong-machine & wrong-workspace refusal via Real Bot Inbound
	const sessionsBeforeWrongTargetRows = await hostTrpcCall(
		relayHostBase,
		relayHeaders2,
		"listSessions",
		{ workspaceId: cloudWs.id },
		"GET",
		"/chat-v3/trpc/",
	);
	const sessionsBeforeWrongTarget = (Array.isArray(sessionsBeforeWrongTargetRows) ? sessionsBeforeWrongTargetRows : sessionsBeforeWrongTargetRows?.sessions ?? []).length;
	const rWrongMachine = await botCmd2("wrong-machine", "/machine unauthorized-machine-999");
	const wrongMachineRefused =
		/refus|拒绝|not found|未知|不可用|invalid|forbidden|unauthorized/i.test(rWrongMachine) &&
		!/Selected machine\s+`[^`]+`\s+\(online\)/i.test(rWrongMachine);
	if (!wrongMachineRefused) {
		throw new Error(`Bot accepted an unauthorized/nonexistent machine instead of refusing it: ${rWrongMachine}`);
	}
	const rWrongWorkspace = await botCmd2("wrong-workspace", "/workspace unauthorized-workspace-999");
	const wrongWorkspaceRefused =
		/refus|拒绝|not found|未知|不可用|invalid|forbidden|unauthorized/i.test(rWrongWorkspace) &&
		!/Selected workspace\s+`[^`]+`/i.test(rWrongWorkspace);
	if (!wrongWorkspaceRefused) {
		throw new Error(`Bot accepted a nonexistent workspace instead of refusing it: ${rWrongWorkspace}`);
	}
	const sessionsAfterWrongTargetRows = await hostTrpcCall(
		relayHostBase,
		relayHeaders2,
		"listSessions",
		{ workspaceId: cloudWs.id },
		"GET",
		"/chat-v3/trpc/",
	);
	const sessionsAfterWrongTarget = (Array.isArray(sessionsAfterWrongTargetRows) ? sessionsAfterWrongTargetRows : sessionsAfterWrongTargetRows?.sessions ?? []).length;
	if (sessionsAfterWrongTarget !== sessionsBeforeWrongTarget) {
		throw new Error(`Wrong-target Bot attempts changed the host session set: ${sessionsBeforeWrongTarget} -> ${sessionsAfterWrongTarget}`);
	}

	report.steps.sameSessionBotAndLongTask = {
		status: "PASS",
		desktopChatSessionId,
		harnessSessionId,
		sameHarnessSessionIdThroughout: sameHarnessAfterAll,
		pendingApprovalId,
		runningTurnId,
		botApprovalTurnId,
		botSawSameApprovalTurn,
		botRunningTurnId,
		botSawSameRunningTurn,
		desktopUiSyncedBotApproval,
		counterToolCallsAfterApprove,
		counterToolCallsAfterDuplicate,
		duplicateInboundDeduplicated,
		counterPid,
		countBeforeClose,
		offlineSamples,
		strictlyGrowingWhileDesktopClosed: strictlyGrowingOffline,
		remoteHostPidUnchangedOnRelaunch: remotePidAfterRelaunch === remotePidActive,
		sessionStatusAtRelaunch: chatSessionRow(sessionStateAfterRelaunch)?.status,
		counterAliveAtRelaunch,
		countAtRelaunch,
		botSawRunningAfterRelaunch: /running/i.test(rStatusRunning),
		botStatusAfterCancel: rStatusAfterCancel,
		desktopUiSyncedBotCancellation: true,
		counterAliveAfterBotCancel: aliveAfterCancel,
		counterFrozenAfterCancel: { t0: countFreeze1, t3s: countFreeze2, frozen: countFreeze1 === countFreeze2 },
		duplicateCancelReply: rCancelDuplicate,
		duplicateCancelKeptCounterFrozen: countAfterDuplicateCancel === countFreeze2,
		relaunchWorkspaceRestore,
		relaunchCloudFileAccess,
		runningChatRecovery,
		runningClock: { beforeSeconds: runningClockBefore, afterSeconds: runningClockAfter, advanced: runningClockAdvanced },
		historyVerifiedInBot,
		historyVerifiedInPackagedUI: historyVerifiedInUi,
		continueHostTurnId,
		continueCreatedNewHostTurn,
		wrongMachineRefused,
		wrongWorkspaceRefused,
		wrongTargetCreatedNoSession: sessionsAfterWrongTarget === sessionsBeforeWrongTarget,
		botTranscript,
		screenshots: [shot08, shot09, shot10, shot11, shot12, shot13],
	};

	// =========================================================================
	// REAL PACKAGED ELECTRON WARM WORKSPACE SWITCHING PERFORMANCE (10x + 10x)
	// =========================================================================
	logStep("Measuring real Packaged Electron automatic workspace restoration + warm switching (10x each direction)...");
	// Active pane selection is window-local by design. Prime it once in each
	// workspace through real UI clicks after the process restart; the measured
	// cycles below then use only the environment menu, with no hash navigation
	// or manual workspace reopening.
	await activateFileViewAndWaitForTree("shared.txt", {
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		label: "cloud file-view warmup before performance measurement",
	});
	const primeLocalSelection = await switchEnvironment("local");
	await observeEnvironmentSwitch({
		expectedWorkspaceId: localWsId,
		correctNeedle: "a-only.txt",
		wrongNeedle: "b-only.txt",
		clickPageTs: primeLocalSelection.clickPageTs,
		label: "unmeasured local workspace warmup route",
		requireFileTree: false,
	});
	await activateFileViewAndWaitForTree("shared.txt", {
		correctNeedle: "a-only.txt",
		wrongNeedle: "b-only.txt",
		label: "local file-view warmup before performance measurement",
	});
	const local = readLocalHostManifest();
	if (!local || local.organizationId !== orgId) throw new Error("Local host changed organization after restart");
	const localOwner = { workspaceId: localWsId, endpoint: local.endpoint,
		headers: { Authorization: "Bearer " + local.secret, "x-superset-host-secret": local.secret } };
	const cloudOwner = { workspaceId: cloudWs.id, hostId: REMOTE_MACHINE_ID, endpoint: relayHostBase, headers: relayHeaders2 };
	await primeSurfaces(localOwner, "shared.txt", LOCAL_MARKER);
	const primeCloudSelection = await switchEnvironment("cloud");
	await observeEnvironmentSwitch({
		expectedWorkspaceId: cloudWs.id,
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		clickPageTs: primeCloudSelection.clickPageTs,
		label: "unmeasured cloud workspace warmup route",
		requireFileTree: false,
	});
	await activateFileViewAndWaitForTree("shared.txt", {
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		label: "cloud file-view warmup before performance measurement",
	});
	await primeSurfaces(cloudOwner, "shared.txt", CLOUD_EDIT_MARKER);
	if (localOwner.hostId === cloudOwner.hostId || localOwner.terminalId === cloudOwner.terminalId) throw new Error("Cross-machine surface collision");
	const perfCycles = [];
	const l2cTree = [];
	const c2lTree = [];
	const l2cRoute = [];
	const c2lRoute = [];
	const l2cActionable = [];
	const c2lActionable = [];
	const l2cContentVisible = [];
	const c2lContentVisible = [];
	const l2cEditorInteractive = [];
	const c2lEditorInteractive = [];
	let perfLeaks = 0;
	for (let cycle = 1; cycle <= 10; cycle++) {
		const selLocal = await switchEnvironment("local");
		// The user-facing latency measurement and the data-isolation leak
		// observation run CONCURRENTLY: the file click happens the moment the
		// correct tree is first visible (what a real user would do), while the
		// observer keeps sampling through the full trailing leak window in the
		// background. The trailing window is therefore not part of any
		// actionable timing, and no leak detection is skipped.
		const observerLocal = startEnvironmentSwitchObserver({
			expectedHostId: localOwner.hostId,
			expectedWorkspaceId: localWsId,
			correctNeedle: "a-only.txt",
			wrongNeedle: "b-only.txt",
			clickPageTs: selLocal.clickPageTs,
			label: `cycle ${cycle} C->L automatic restore`,
		});
		const probeLocal = measureSurfaceReadiness(selLocal.clickPageTs, localOwner);
		void probeLocal.catch(() => {});
		await observerLocal.firstCorrect;
		const [openLocal, readinessLocal, obsLocal] = await Promise.all([
			measureFileOpenInteraction("a-only.txt", "ONLY_ON_WINDOWS_LOCAL", selLocal.clickPageTs),
			probeLocal,
			observerLocal.done,
		]);
		c2lRoute.push(obsLocal.routeMs);
		c2lTree.push(obsLocal.fileTreeMs);
		c2lActionable.push(openLocal.actionableSinceClickMs);
		c2lContentVisible.push(openLocal.contentVisibleSinceClickMs);
		c2lEditorInteractive.push(openLocal.editorInteractiveSinceClickMs);
		perfLeaks += obsLocal.transientLeakCount;
		perfCycles.push({
			cycle,
			direction: "cloud-to-local",
			routeMs: obsLocal.routeMs,
			fileTreeMs: obsLocal.fileTreeMs,
			fileOpenMs: openLocal.openMs,
			contentVisibleSinceClickMs: openLocal.contentVisibleSinceClickMs,
			editorInteractiveSinceClickMs: openLocal.editorInteractiveSinceClickMs,
			actionableSinceClickMs: openLocal.actionableSinceClickMs,
			surfaceDiagnostics: readinessLocal.surfaceDiagnostics,
			interaction: readinessLocal.terminalUsableSinceClickMs === null || readinessLocal.agentUsableSinceClickMs === null
				? null
				: await proveSurfaces(localOwner, cloudOwner, cycle, selLocal.clickPageTs),
			terminalUsableSinceClickMs: readinessLocal.terminalUsableSinceClickMs,
			terminalUnavailableReason: readinessLocal.terminalUnavailableReason,
			agentUsableSinceClickMs: readinessLocal.agentUsableSinceClickMs,
			agentUnavailableReason: readinessLocal.agentUnavailableReason,
			leakWindows: obsLocal.leakWindows,
			postCorrectWrong: obsLocal.postCorrectWrong,
			postCorrectEmpty: obsLocal.postCorrectEmpty,
			correctFinalStable: obsLocal.correctFinalStable,
			traceDeltasMs: obsLocal.trace?.deltasMs ?? null,
			sampleCount: obsLocal.samples.length,
		});

		await sleep(250);

		const selCloud = await switchEnvironment("cloud");
		const observerCloud = startEnvironmentSwitchObserver({
			expectedHostId: cloudOwner.hostId,
			expectedWorkspaceId: cloudWs.id,
			correctNeedle: "b-only.txt",
			wrongNeedle: "a-only.txt",
			clickPageTs: selCloud.clickPageTs,
			label: `cycle ${cycle} L->C automatic restore`,
		});
		const probeCloud = measureSurfaceReadiness(selCloud.clickPageTs, cloudOwner);
		void probeCloud.catch(() => {});
		await observerCloud.firstCorrect;
		const [openCloud, readinessCloud, obsCloud] = await Promise.all([
			measureFileOpenInteraction("b-only.txt", "only in cloud project B", selCloud.clickPageTs),
			probeCloud,
			observerCloud.done,
		]);
		l2cRoute.push(obsCloud.routeMs);
		l2cTree.push(obsCloud.fileTreeMs);
		l2cActionable.push(openCloud.actionableSinceClickMs);
		l2cContentVisible.push(openCloud.contentVisibleSinceClickMs);
		l2cEditorInteractive.push(openCloud.editorInteractiveSinceClickMs);
		perfLeaks += obsCloud.transientLeakCount;
		perfCycles.push({
			cycle,
			direction: "local-to-cloud",
			routeMs: obsCloud.routeMs,
			fileTreeMs: obsCloud.fileTreeMs,
			fileOpenMs: openCloud.openMs,
			contentVisibleSinceClickMs: openCloud.contentVisibleSinceClickMs,
			editorInteractiveSinceClickMs: openCloud.editorInteractiveSinceClickMs,
			actionableSinceClickMs: openCloud.actionableSinceClickMs,
			surfaceDiagnostics: readinessCloud.surfaceDiagnostics,
			interaction: readinessCloud.terminalUsableSinceClickMs === null || readinessCloud.agentUsableSinceClickMs === null
				? null
				: await proveSurfaces(cloudOwner, localOwner, cycle, selCloud.clickPageTs),
			terminalUsableSinceClickMs: readinessCloud.terminalUsableSinceClickMs,
			terminalUnavailableReason: readinessCloud.terminalUnavailableReason,
			agentUsableSinceClickMs: readinessCloud.agentUsableSinceClickMs,
			agentUnavailableReason: readinessCloud.agentUnavailableReason,
			leakWindows: obsCloud.leakWindows,
			postCorrectWrong: obsCloud.postCorrectWrong,
			postCorrectEmpty: obsCloud.postCorrectEmpty,
			correctFinalStable: obsCloud.correctFinalStable,
			traceDeltasMs: obsCloud.trace?.deltasMs ?? null,
			sampleCount: obsCloud.samples.length,
		});

		await sleep(250);
	}
	const anyInstability = perfCycles.some((c) => c.correctFinalStable === false || c.postCorrectWrong > 0);
	const panelStats = (direction, key) => {
		const values = perfCycles.filter(row => row.direction === direction).map(row => row[key]);
		return values.length === 10 && values.every(Number.isFinite) ? stats(values) : null;
	};
	const perfPass =
		perfCycles.length === 20 && perfCycles.every(row => row.interaction !== null) &&
		relaunchWorkspaceRestore.transientLeakCount === 0 &&
		perfLeaks === 0 &&
		!anyInstability &&
		stats(l2cTree).p50Ms <= 1000 &&
		stats(c2lTree).p50Ms <= 1000 &&
		stats(l2cActionable).p50Ms <= 2000 &&
		stats(c2lActionable).p50Ms <= 2000;
	report.steps.packagedRealLinuxPerf = {
		status: perfPass ? "PASS" : "FAIL",
		measurementMethodology: {
			clickT0: "performance.now() captured immediately before the real mouse click on the environment menu item",
			routeMs: "click -> first sample whose location.hash is the target workspace route",
			fileTreeMs: "click -> first sample on the target route whose visible file tree contains the correct needle and not the wrong needle",
			contentVisibleSinceClickMs: "click -> correct file content visible in a .cm-content editor pane",
			editorInteractiveSinceClickMs: "click -> that editor additionally reports contenteditable=true outside inert subtrees (first moment a keystroke would land)",
			actionableSinceClickMs: "identical to editorInteractiveSinceClickMs; measured CONCURRENTLY with the leak-observation trailing window",
			leakObservation: "sampling continues for trailingWindowMs after the first correct frame, in parallel with the interaction measurement; windows with wrong-tree content on the target route are recorded as leaks and never counted in user latency",
			terminalUsableSinceClickMs: "click -> visible .xterm with helper textarea and rows rendered; null when no terminal surface is restored (absence is not zero)",
			agentUsableSinceClickMs: "click -> enabled visible chat input outside editor/xterm; null when absent (absence is not zero)",
			interaction: "After editor and leak observation, verify an unsent draft round-trip and a unique output line on the owning host via terminal.snapshot. Echo times include the observation window.",
			samplingGranularityMs: "60-120ms per DOM sample plus CDP roundtrip; all timestamps are page-clock performance.now() values from the renderer",
			previousMethodologyDefect:
				"before this revision the file-open click started only after the fixed 1200ms leak trailing window ended, so every actionable sample included up to 1200ms of observation overhead that no user ever experiences",
		},
		localToCloud: {
			terminal: panelStats("local-to-cloud", "terminalUsableSinceClickMs"),
			agent: panelStats("local-to-cloud", "agentUsableSinceClickMs"),
			route: stats(l2cRoute),
			fileTree: stats(l2cTree),
			contentVisible: stats(l2cContentVisible),
			editorInteractive: stats(l2cEditorInteractive),
			actionable: stats(l2cActionable),
		},
		cloudToLocal: {
			terminal: panelStats("cloud-to-local", "terminalUsableSinceClickMs"),
			agent: panelStats("cloud-to-local", "agentUsableSinceClickMs"),
			route: stats(c2lRoute),
			fileTree: stats(c2lTree),
			contentVisible: stats(c2lContentVisible),
			editorInteractive: stats(c2lEditorInteractive),
			actionable: stats(c2lActionable),
		},
		coldStartAfterRelaunch: {
			routeMs: relaunchWorkspaceRestore.routeMs,
			fileTreeMs: relaunchWorkspaceRestore.fileTreeMs,
			beforeRestartPanels, restoredPanels,
			explicitFileAccessMs: relaunchCloudFileAccess.fileTreeMs,
			explicitFileAccessCorrectTree: relaunchCloudFileAccess.correctTree,
			traceDeltasMs: relaunchWorkspaceRestore.trace?.deltasMs ?? null,
			rendererHydrationTrace: relaunchCloudFileAccess.rendererHydrationTrace,
			crossMachineLeaks: relaunchWorkspaceRestore.transientLeakCount,
			leakWindows: relaunchWorkspaceRestore.leakWindows,
		},
		targets: {
			hotFileTreeP50Ms: 1000,
			hotActionableP50Ms: 2000,
			crossMachineLeaks: 0,
		},
		crossMachineLeaks: perfLeaks,
		cycles: perfCycles,
		// Production connect-stage waterfalls captured by RemoteIdeConnector
		// instrumentation (additive; absent on builds predating it). Attribute
		// the cold-start reconnect cost per stage instead of guessing from logs.
		connectTraces: collectConnectTraces(),
	};
	logStep(
		`Packaged real-Linux automatic switch perf: L->C tree p50=${report.steps.packagedRealLinuxPerf.localToCloud.fileTree.p50Ms}ms actionable p50=${report.steps.packagedRealLinuxPerf.localToCloud.actionable.p50Ms}ms | C->L tree p50=${report.steps.packagedRealLinuxPerf.cloudToLocal.fileTree.p50Ms}ms actionable p50=${report.steps.packagedRealLinuxPerf.cloudToLocal.actionable.p50Ms}ms | leaks=${perfLeaks}`,
	);

	// =========================================================================
	// RAPID-FIRE SWITCHING: out-of-order responses must never win
	// =========================================================================
	logStep("Rapid-fire environment switching: alternating clicks faster than content settles; every sample checked for cross-workspace leaks...");
	const rapidSequence = ["local", "cloud", "local", "cloud"];
	const rapidClicks = [];
	const rapidSamples = [];
	const sampleRapid = async (phase) => {
		const snap = await getWorkspaceSnapshot();
		const onCloud = snap.hash.includes(`/workspace/${cloudWs.id}`);
		const onLocal = snap.hash.includes(`/workspace/${localWsId}`);
		rapidSamples.push({
			phase,
			t: Math.round(snap.t * 100) / 100,
			onCloud,
			onLocal,
			showsLocalContent: snap.tree.includes("a-only.txt"),
			showsCloudContent: snap.tree.includes("b-only.txt"),
			treeEmpty: snap.tree.length === 0,
		});
	};
	for (const target of rapidSequence) {
		const sel = await switchEnvironment(target);
		rapidClicks.push({ target, clickPageTs: sel.clickPageTs });
		await sampleRapid(`${target}-click`);
		await sleep(120);
		await sampleRapid(`${target}-settle`);
	}
	const rapidFinalClick = rapidClicks.at(-1);
	const rapidObs = await observeEnvironmentSwitch({
		expectedWorkspaceId: cloudWs.id,
		correctNeedle: "b-only.txt",
		wrongNeedle: "a-only.txt",
		clickPageTs: rapidFinalClick.clickPageTs,
		trailingWindowMs: 2000,
		label: "rapid-fire final convergence",
	});
	await sampleRapid("final");
	// A leak is workspace content visible on the OTHER workspace's route,
	// in any sample from the whole sequence or the convergence window.
	const rapidRouteLeaks = rapidSamples.filter((s) =>
		(s.onCloud && s.showsLocalContent && !s.showsCloudContent) ||
		(s.onLocal && s.showsCloudContent && !s.showsLocalContent),
	);
	const rapidPass =
		rapidRouteLeaks.length === 0 &&
		rapidObs.transientLeakCount === 0 &&
		rapidObs.postCorrectWrong === 0 &&
		rapidObs.correctFinalStable !== false;
	report.steps.rapidSwitchIsolation = {
		status: rapidPass ? "PASS" : "FAIL",
		clickCount: rapidClicks.length,
		sequence: rapidSequence,
		routeLeaks: rapidRouteLeaks,
		convergence: {
			fileTreeMs: rapidObs.fileTreeMs,
			transientLeakCount: rapidObs.transientLeakCount,
			postCorrectWrong: rapidObs.postCorrectWrong,
			postCorrectEmpty: rapidObs.postCorrectEmpty,
			correctFinalStable: rapidObs.correctFinalStable,
		},
		samples: rapidSamples,
	};
	logStep(`Rapid-fire switching: ${rapidPass ? "PASS" : "FAIL"} routeLeaks=${rapidRouteLeaks.length} convergenceLeaks=${rapidObs.transientLeakCount} stable=${rapidObs.correctFinalStable}`);

	// =========================================================================
	// CLOUD OFFLINE -> ZERO FALLBACK TO LOCAL MACHINE -> RECOVERY
	// =========================================================================
	logStep("Testing cloud offline behavior while the user is already inside the cloud workspace...");
	const preOfflineSnapshot = await getWorkspaceSnapshot();
	if (!preOfflineSnapshot.hash.includes(`/workspace/${cloudWs.id}`) || !preOfflineSnapshot.tree.includes("b-only.txt")) {
		throw new Error(`Offline test precondition failed: UI is not on the cloud workspace/file tree (${JSON.stringify({ hash: preOfflineSnapshot.hash, tree: preOfflineSnapshot.tree.slice(0, 300) })})`);
	}
	const sessionsBeforeOfflineRows = await hostTrpcCall(
		relayHostBase,
		relayHeaders2,
		"listSessions",
		{ workspaceId: cloudWs.id },
		"GET",
		"/chat-v3/trpc/",
	);
	const sessionsBeforeOffline = new Set((Array.isArray(sessionsBeforeOfflineRows) ? sessionsBeforeOfflineRows : sessionsBeforeOfflineRows?.sessions ?? []).map((row) => row.id || row.sessionId));
	const localTerminalsBeforeOfflineRows = await hostTrpcCall(
		localManifest.endpoint,
		localHeaders,
		"terminal.list",
		{},
		"GET",
	);
	const localTerminalsBeforeOffline = new Set((localTerminalsBeforeOfflineRows?.sessions ?? []).map((row) => row.terminalId || row.id));
	const mockBeforeOffline = await fetch(`http://127.0.0.1:${MOCK_PORT}/__requests`).then((r) => r.json());
	const remoteSharedBeforeOffline = sshRun(`sha256sum ${cloudWs.worktreePath}/shared.txt | cut -d' ' -f1`).trim();
	const offlineWriteMarker = `RC_OFFLINE_WRITE_MUST_NOT_EXIST_${RUN_ID}`;
	const offlineTerminalProof = `/tmp/rc-offline-terminal-${RUN_ID}`;
	sshRun(`rm -f ${offlineTerminalProof}`);

	killTree(hop1Proc.pid);
	hop1Proc = null;
	await waitPort(HOP1_PORT, "hop-1 tunnel close", 10000, false);
	logStep("Cloud hop-1 SSH tunnel is down; waiting for explicit offline UI...");
	const offlineUiShown = Boolean(await cdp.waitFor(`(() => {
		const body = document.body?.innerText || '';
		return (body.includes('暂时无法连接') || body.includes("Can't connect right now")) && body.includes(${JSON.stringify(REMOTE_MACHINE_ID)});
	})()`, {
		timeoutMs: 45000,
		intervalMs: 500,
		label: "explicit cloud offline UI while already in cloud workspace",
	}));
	await sleep(1500);
	const networkOfflineSamples = [];
	for (let i = 0; i < 10; i++) {
		networkOfflineSamples.push(await getWorkspaceSnapshot());
		await sleep(450);
	}
	const finalOffline = networkOfflineSamples.at(-1);
	const shot14 = await shot("14-packaged-cloud-offline-no-fallback.png");
	const offlineLocalLeak = networkOfflineSamples.some((snap) =>
		snap.tree.includes("a-only.txt") || snap.body.includes("a-only.txt") || snap.body.includes(LOCAL_MARKER),
	);
	const offlineTargetLeak = finalOffline.tree.includes("b-only.txt") || finalOffline.visibleEditors > 0;

	// If a stale editor, terminal, or composer appears, actively try it and verify
	// that it cannot mutate either machine. Hidden impossible controls also count
	// as rejection, but the side-effect checks make that rejection observable.
	if (finalOffline.visibleEditors > 0) {
		await cdp.evaluate(`(() => {
			const ed = [...document.querySelectorAll('.cm-content')].find((el) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && !el.closest('[inert]');
			});
			ed?.focus();
			return Boolean(ed);
		})()`);
		await cdp.type(`\n${offlineWriteMarker}\n`);
		await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
		await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
		await sleep(1000);
	}
	const remoteSharedDuringOffline = sshRun(`cat ${cloudWs.worktreePath}/shared.txt`);
	const localSharedDuringOffline = fs.readFileSync(path.join(PROJECT_A_SRC, "shared.txt"), "utf8");
	const offlineWriteRejected = !remoteSharedDuringOffline.includes(offlineWriteMarker) && !localSharedDuringOffline.includes(offlineWriteMarker);

	await sendCtrlShiftT();
	await sleep(1400);
	const offlineAfterTerminalHotkey = await getWorkspaceSnapshot();
	const offlineTerminalProbe = {
		visibleXterms: offlineAfterTerminalHotkey.visibleXterms,
		focused: false,
		inputSent: false,
		focusState: null,
	};
	if (offlineAfterTerminalHotkey.visibleXterms > 0) {
		const focus = await focusVisibleTerminal();
		offlineTerminalProbe.focused = focus.focused;
		offlineTerminalProbe.focusState = focus;
		if (focus.focused) {
			await cdp.type(`echo offline-rejected > ${offlineTerminalProof}`);
			await cdp.press("Enter");
			offlineTerminalProbe.inputSent = true;
			await sleep(1200);
		}
	}
	const remoteTerminalProof = sshRun(`if [ -e ${offlineTerminalProof} ]; then echo exists; else echo absent; fi`).trim();
	const localTerminalsAfterOfflineRows = await hostTrpcCall(
		localManifest.endpoint,
		localHeaders,
		"terminal.list",
		{},
		"GET",
	);
	const localTerminalsAfterOffline = new Set((localTerminalsAfterOfflineRows?.sessions ?? []).map((row) => row.terminalId || row.id));
	const newLocalTerminalIds = [...localTerminalsAfterOffline].filter((id) => !localTerminalsBeforeOffline.has(id));
	const offlineTerminalRejected = remoteTerminalProof === "absent" && newLocalTerminalIds.length === 0;

	const mockBeforeAgentAttempt = await fetch(`http://127.0.0.1:${MOCK_PORT}/__requests`).then((r) => r.json());
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "J", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 11 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "J", code: "KeyJ", windowsVirtualKeyCode: 74, modifiers: 11 });
	await sleep(1200);
	const offlineComposerVisible = await cdp.evaluate(`(() => [...document.querySelectorAll('[contenteditable="true"], textarea')].some((e) => {
		if (e.classList.contains('cm-content') || e.classList.contains('xterm-helper-textarea')) return false;
		const r = e.getBoundingClientRect();
		return r.width > 120 && r.height > 18;
	}))()`);
	if (offlineComposerVisible) {
		try {
			await focusChatComposer();
			await cdp.type(`OFFLINE_AGENT_MUST_NOT_RUN_${RUN_ID}`);
			await cdp.press("Enter");
			await sleep(1800);
		} catch {}
	}
	const mockAfterOffline = await fetch(`http://127.0.0.1:${MOCK_PORT}/__requests`).then((r) => r.json());
	const noNewMockOnOffline = mockAfterOffline.count === mockBeforeOffline.count && mockAfterOffline.count === mockBeforeAgentAttempt.count;

	const offlineBotProbe = await botCmd2("status-while-cloud-offline", "/status").catch((error) => ({ error: String(error?.message || error) }));
	const offlineBotReply = typeof offlineBotProbe === "string" ? offlineBotProbe : offlineBotProbe?.error || "";
	const offlineBotExplicitlyRejected = /offline|unreachable|unavailable|connect|connection|refus|拒绝|timeout|timed out|离线|无法连接|不可达|失败|failed/i.test(offlineBotReply);
	if (!offlineBotExplicitlyRejected) {
		throw new Error(`Bot /status while cloud was offline did not fail explicitly: ${offlineBotReply}`);
	}

	logStep("Restoring cloud hop-1 SSH tunnel and waiting for automatic reconnection...");
	await startHop1Tunnel();
	await waitForFileTree((text) => text.includes("b-only.txt") && !text.includes("a-only.txt"), {
		timeoutMs: 90000,
		intervalMs: 500,
		label: "cloud file tree after network recovery",
	});
	const recoveredSnapshot = await getWorkspaceSnapshot();
	const recoveredOnSameWorkspace = recoveredSnapshot.hash.includes(`/workspace/${cloudWs.id}`);
	const shot15 = await shot("15-packaged-cloud-recovered.png");

	const sessionsAfterRecoveryRows = await hostTrpcCall(
		relayHostBase,
		relayHeaders2,
		"listSessions",
		{ workspaceId: cloudWs.id },
		"GET",
		"/chat-v3/trpc/",
	);
	const sessionsAfterRecovery = new Set((Array.isArray(sessionsAfterRecoveryRows) ? sessionsAfterRecoveryRows : sessionsAfterRecoveryRows?.sessions ?? []).map((row) => row.id || row.sessionId));
	const sessionsCreatedWhileOffline = [...sessionsAfterRecovery].filter((id) => !sessionsBeforeOffline.has(id));
	const recoveredSession = await hostTrpcCall(
		relayHostBase,
		relayHeaders2,
		"getSession",
		{ sessionId: desktopChatSessionId },
		"GET",
		"/chat-v3/trpc/",
	);
	const originalSessionRecovered = chatSessionRow(recoveredSession)?.harnessSessionId === harnessSessionId;
	const remotePidAfterRecovery = Number(
		sshRun("cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null || true"),
	);
	const remoteHostPidUnchangedAfterRecovery = remotePidAfterRecovery === remotePidActive;
	const rStatusAfterRecovery = await botCmd2("status-after-network-recovery", "/status");
	const botBindingRecovered = /Active turn:\s*none/i.test(rStatusAfterRecovery);
	if (!remoteHostPidUnchangedAfterRecovery) {
		throw new Error(`Remote Host was replaced during offline/recovery: ${remotePidActive} -> ${remotePidAfterRecovery}`);
	}
	if (!botBindingRecovered) {
		throw new Error(`Bot host binding did not recover after network restoration: ${rStatusAfterRecovery}`);
	}

	const recoveryMarker = `RC_OFFLINE_RECOVERY_${RUN_ID}`;
	await ensureFilesTabOpen();
	await clickFileTreeItem("shared.txt");
	await cdp.waitFor(`(() => {
		const needle = 'shared file content for Project B';
		return [...document.querySelectorAll('.cm-content')].some((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]') && (el.textContent || '').includes(needle);
		});
	})()`, {
		timeoutMs: 20000,
		intervalMs: 250,
		label: "recovered CodeMirror editor for remote shared.txt",
	});
	await sleep(300);
	const recoveryEditorFocused = Boolean(await cdp.evaluate(`(() => {
		const cm = [...document.querySelectorAll('.cm-content')].find((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && !el.closest('[inert]') && (el.textContent || '').includes('shared file content for Project B');
		});
		if (!cm) return false;
		cm.focus();
		return document.activeElement === cm || cm.contains(document.activeElement);
	})()`));
	if (!recoveryEditorFocused) {
		throw new Error("Recovered remote shared.txt editor did not become focused before recovery write");
	}
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", modifiers: 2 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", modifiers: 2 });
	await cdp.press("Enter");
	await cdp.type(recoveryMarker);
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
	let remoteSharedAfterRecovery = "";
	const recoveryReadbackDeadline = Date.now() + 10000;
	while (Date.now() < recoveryReadbackDeadline) {
		remoteSharedAfterRecovery = sshRun(`cat ${cloudWs.worktreePath}/shared.txt`);
		if (remoteSharedAfterRecovery.includes(recoveryMarker)) break;
		await sleep(500);
	}
	const recoveryEditorEvidence = await getCodeEditorEvidence([
		recoveryMarker,
		"shared file content for Project B",
	]);
	const shot15b = await shot("15b-recovery-write-editor-state.png");
	const localSharedAfterRecovery = fs.readFileSync(path.join(PROJECT_A_SRC, "shared.txt"), "utf8");
	const recoveryWriteVerified = remoteSharedAfterRecovery.includes(recoveryMarker);
	const recoveryWriteStayedRemote = !localSharedAfterRecovery.includes(recoveryMarker);

	report.steps.offlineNoFallback = {
		status:
			offlineUiShown &&
			!offlineLocalLeak &&
			!offlineTargetLeak &&
			offlineWriteRejected &&
			offlineTerminalRejected &&
			noNewMockOnOffline &&
			offlineBotExplicitlyRejected &&
			recoveredOnSameWorkspace &&
			sessionsCreatedWhileOffline.length === 0 &&
			originalSessionRecovered &&
			remoteHostPidUnchangedAfterRecovery &&
			botBindingRecovered &&
			recoveryWriteVerified &&
			recoveryWriteStayedRemote
				? "PASS"
				: "FAIL",
		offlineUiShown,
		hashBeforeOffline: preOfflineSnapshot.hash,
		leakedLocalData: offlineLocalLeak,
		staleTargetDataRemainedVisible: offlineTargetLeak,
		offlineWriteRejected,
		remoteSharedBeforeOffline,
		offlineTerminalRejected,
		offlineTerminalProbe,
		newLocalTerminalIds,
		mockRequestsBefore: mockBeforeOffline.count,
		mockRequestsAfter: mockAfterOffline.count,
		offlineBotExplicitlyRejected,
		offlineBotReply: offlineBotReply.slice(0, 500),
		recoveredOnSameWorkspace,
		sessionsCreatedWhileOffline,
		originalSessionRecovered,
		remotePidAfterRecovery,
		remoteHostPidUnchangedAfterRecovery,
		botBindingRecovered,
		botStatusAfterRecovery: rStatusAfterRecovery,
		recoveryWriteVerified,
		recoveryWriteStayedRemote,
		recoveryEditorEvidence,
		offlineScreenshot: shot14,
		recoveryScreenshot: shot15,
		recoveryWriteEditorScreenshot: shot15b,
		networkOfflineSamples: networkOfflineSamples.map((snap) => ({
			t: Math.round(snap.t * 100) / 100,
			hash: snap.hash,
			treeEmpty: snap.tree.length === 0,
			visibleXterms: snap.visibleXterms,
			visibleEditors: snap.visibleEditors,
			localLeak: snap.tree.includes("a-only.txt") || snap.body.includes("a-only.txt") || snap.body.includes(LOCAL_MARKER),
		})),
	};

	const mockSummary = await fetch(`http://127.0.0.1:${MOCK_PORT}/__requests`).then((r) => r.json());
	report.mockModelRequestsTotal = mockSummary.count;
	report.completedAt = new Date().toISOString();
	report.overallVerdict = Object.values(report.steps).every((s) => s.status === "PASS") ? "PASS" : "PARTIAL";
	if (report.overallVerdict !== "PASS") process.exitCode = 1;

	await writeRendererDiagnostics();
	fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
	logStep(`PHASE 4 PACKAGED E2E COMPLETE: overallVerdict=${report.overallVerdict}, report=${REPORT_PATH}`);
}

try {
	await main();
} catch (error) {
	report.error = String(error?.stack || error);
	report.overallVerdict = "FAIL";
	report.completedAt = new Date().toISOString();
	fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
	if (cdp) {
		try {
			await cdp.screenshot("99-failure");
			report.failureScreenshot = path.relative(REPO_ROOT, path.join(SHOTS_DIR, "99-failure.png")).replace(/\\/g, "/");
		} catch {}
	}
	await writeRendererDiagnostics();
	fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
	console.error("[rc-e2e] FAILED:", error);
	process.exitCode = 1;
} finally {
	try { await cdp?.close(); } catch {}
	killTree(electronProc?.pid);
	cleanupPackagedHelperProcesses();
	for (const p of getProcessPathByName("controld.exe")) {
		if (p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase() === path.resolve(EXPECTED_CONTROLD).toLowerCase()) {
			killTree(p.ProcessId);
		}
	}
	killTree(mockProc?.pid);
	killTree(hop1Proc?.pid);
	try {
		fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
		const counterContent = sshRun(`cat ${COUNTER_FILE} 2>/dev/null || true`, 10000, 1);
		fs.writeFileSync(path.join(EVIDENCE_DIR, "remote-counter-final.log"), counterContent);
		const counterPidContent = sshRun(`cat ${COUNTER_FILE}.pid 2>/dev/null || true`, 10000, 1);
		fs.writeFileSync(path.join(EVIDENCE_DIR, "remote-counter-final.pid"), counterPidContent);
	} catch {}
	try {
		sshRun(`rm -f ${COUNTER_FILE} ${COUNTER_FILE}.pid`);
	} catch {}
}
