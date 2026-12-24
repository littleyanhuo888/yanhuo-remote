// Measure first-deployment and runtime-upgrade costs against an isolated
// user-space sshd/home on yanhuo001. The formal /home/boxd/.yanhuo-ide tree is
// never mutated: every mutating nested-ssh command first verifies the isolated
// HOME injected by the nested sshd authorized_keys environment option.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const SAMPLES_D = Number(argOf("--samples-d", "3"));
const SAMPLES_E = Number(argOf("--samples-e", "3"));
const SKIP_HOST_START = args.includes("--skip-host-start");
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const LOCAL_ROOT = path.resolve(argOf("--root", path.join(LOCALAPPDATA, "YanhuoRcCColdstart")));
const OUT_PATH = path.resolve(
	argOf(
		"--output",
		path.join(REPO_ROOT, "docs", "rc-c-final-evidence", "coldstart-isolated", `coldstart-${Date.now()}.json`),
	),
);
const SSH_BIN = process.env.YH_SSH_BIN || "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
const SCP_BIN = process.env.YH_SCP_BIN || "C:\\Windows\\System32\\OpenSSH\\scp.exe";
const SSH_KEYGEN_BIN = process.env.YH_SSH_KEYGEN_BIN || "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe";
const MAIN_ALIAS = process.env.YH_MAIN_SSH_ALIAS || "yanhuo001.boxd";
const MAIN_CONFIG = process.env.YH_MAIN_SSH_CONFIG || path.join(os.homedir(), ".ssh", "config");
const KEY_PATH = path.join(LOCAL_ROOT, "id_ed25519");
const KNOWN_HOSTS = path.join(LOCAL_ROOT, "known_hosts");
const LOCAL_PORT = Number(argOf("--local-port", "39476"));
const REMOTE_SSHD_PORT = Number(argOf("--remote-sshd-port", "42230"));
const NESTED_BASE = "/home/boxd/.yanhuo-rc-coldstart";
const ISOLATED_HOME = `${NESTED_BASE}/home`;
const FORMAL_BASE = "/home/boxd/.yanhuo-ide";
const RUNTIME_TAR = path.resolve(
	argOf(
		"--runtime-tar",
		path.join(
			LOCALAPPDATA,
			"YanhuoRcPhase4",
			"home",
			"AppData",
			"Roaming",
			"YanhuoRemote",
			"remote-runtime-cache",
			"yanhuo-remote-host-240661d73891e7d5cf8368f981f296d10e605258a44e15fa2fee155374097552.tgz",
		),
	),
);
const RUNTIME_HASH = argOf(
	"--runtime-hash",
	"240661d73891e7d5cf8368f981f296d10e605258a44e15fa2fee155374097552",
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Number(process.hrtime.bigint()) / 1e6;

function runProcess(command, commandArgs, options = {}) {
	const started = now();
	return new Promise((resolve) => {
		const child = spawn(command, commandArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			resolve({
				ok: false,
				exitCode: null,
				stdout,
				stderr: `${stderr}\nprocess timed out after ${options.timeoutMs ?? 30000}ms`.trim(),
				durationMs: now() - started,
			});
		}, options.timeoutMs ?? 30_000);
		child.stdout.on("data", (chunk) => {
			if (stdout.length < 512_000) stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			if (stderr.length < 128_000) stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ok: false, exitCode: null, stdout, stderr: error.message, durationMs: now() - started });
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ok: code === 0, exitCode: code, stdout: stdout.trim(), stderr: stderr.trim(), durationMs: now() - started });
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(options.input ?? "");
	});
}

function portOpen(port) {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
		socket.setTimeout(500, () => {
			socket.destroy();
			resolve(false);
		});
	});
}

async function waitPort(port, wantOpen, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await portOpen(port)) === wantOpen) return;
		await sleep(150);
	}
	throw new Error(`port ${port} did not become ${wantOpen ? "open" : "closed"}`);
}

function mainSsh(command, timeoutMs = 20_000, input) {
	return runProcess(
		SSH_BIN,
		["-4", "-F", MAIN_CONFIG, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", MAIN_ALIAS, command],
		{ timeoutMs, input },
	);
}

function nestedSsh(command, timeoutMs = 30_000, input) {
	return runProcess(
		SSH_BIN,
		[
			"-p",
			String(LOCAL_PORT),
			"-i",
			KEY_PATH,
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"BatchMode=yes",
			"-o",
			"StrictHostKeyChecking=no",
			"-o",
			`UserKnownHostsFile=${KNOWN_HOSTS}`,
			"boxd@127.0.0.1",
			command,
		],
		{ timeoutMs, input },
	);
}

function nestedScp(localFile, remoteFile, timeoutMs = 120_000) {
	return runProcess(
		SCP_BIN,
		[
			"-P",
			String(LOCAL_PORT),
			"-i",
			KEY_PATH,
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"BatchMode=yes",
			"-o",
			"StrictHostKeyChecking=no",
			"-o",
			`UserKnownHostsFile=${KNOWN_HOSTS}`,
			localFile,
			`boxd@127.0.0.1:${remoteFile}`,
		],
		{ timeoutMs },
	);
}

function isolatedGuard() {
	return `if [ "$HOME" != '${ISOLATED_HOME}' ]; then echo 'refusing mutation outside isolated coldstart home: '"$HOME" >&2; exit 90; fi`;
}

function remoteRuntimeInspectionCommand(runtimeHash, runtimeAlreadyVerified = false) {
	const releaseMarker = `$HOME/.yanhuo-ide/releases/${runtimeHash}/.complete`;
	const runtimeModulesReadyMarker = `$HOME/.yanhuo-ide/node_modules/.modules-ready-${runtimeHash}`;
	const verifyInstalledRuntime = runtimeAlreadyVerified
		? "true"
		: `if [ -f "${runtimeModulesReadyMarker}" ]; then true; else sh "$HOME/.yanhuo-ide/releases/${runtimeHash}/install-host.sh" "${runtimeHash}" && touch "${runtimeModulesReadyMarker}"; fi`;
	return [
		`mkdir -p "$HOME/.yanhuo-ide/incoming"`,
		`if [ -f "${releaseMarker}" ]; then echo present; ${verifyInstalledRuntime}; else echo missing; fi`,
		`printf 'REMOTE_HOST_ENV_SHA256=%s\\n' "$(sha256sum "$HOME/.yanhuo-ide/host.env" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_MODEL_CATALOG_SHA256=%s\\n' "$(sha256sum "$HOME/.yanhuo-ide/model-proxy-providers.json" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_ISLO_CONFIG_SHA256=%s\\n' "$(sha256sum "$HOME/.yanhuo-ide/state/islo/config.json" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_ACTIVE_RUNTIME_HASH=%s\\n' "$(cat "$HOME/.yanhuo-ide/runtime-hash" 2>/dev/null)"`,
		`printf 'REMOTE_HOST_SERVICE_CONFIG_SHA256=%s\\n' "$(cat "$HOME/.yanhuo-ide/config-hash" 2>/dev/null)"`,
		`printf 'REMOTE_HOST_SERVICE_PID_ALIVE=%s\\n' "$(PID="$(cat "$HOME/.yanhuo-ide/host-service.pid" 2>/dev/null)"; if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ps -p "$PID" -o args= 2>/dev/null | grep -F "$HOME/.yanhuo-ide" | grep -F "host-service.js" >/dev/null 2>&1; then echo 1; else echo 0; fi)"`,
	].join("; ");
}

function remoteBootstrapProbeCommand() {
	const discoveryPrefix = 'if [ "$ISLO_CONFIG_FRESH" != 1 ]; then ';
	const isloConfigFreshnessProbe = [
		'ISLO_CONFIG_FILE="$HOME/.yanhuo-ide/state/islo/config.json"',
		'ISLO_DISCOVERY_STAMP="$HOME/.yanhuo-ide/state/islo/.discovery-at"',
		"ISLO_CONFIG_FRESH=0",
		'if [ -s "$ISLO_CONFIG_FILE" ] && grep -q \'"factory"\' "$ISLO_CONFIG_FILE" && grep -q \'"model"\' "$ISLO_CONFIG_FILE" && [ -f "$ISLO_DISCOVERY_STAMP" ]; then CONFIG_MTIME=$(stat -c %Y "$ISLO_DISCOVERY_STAMP" 2>/dev/null || echo 0); CONFIG_NOW=$(date +%s 2>/dev/null || echo 0); CONFIG_AGE=$((CONFIG_NOW - CONFIG_MTIME)); if [ "$CONFIG_AGE" -ge 0 ] && [ "$CONFIG_AGE" -lt 3600 ]; then ISLO_CONFIG_FRESH=1; fi; fi',
	].join("; ");
	const section = (name, command) => [
		`printf '%s\\n' '__YANHUO_${name}_BEGIN__'`,
		command,
		`printf '\\n%s\\n' '__YANHUO_${name}_END__'`,
	].join("; ");
	return [
		isloConfigFreshnessProbe,
		'printf "OS=%s\\n" "$(uname -s 2>/dev/null)"',
		'printf "ARCH=%s\\n" "$(uname -m 2>/dev/null)"',
		'printf "NODE=%s\\n" "$(node --version 2>/dev/null)"',
		'printf "NPM=%s\\n" "$(npm --version 2>/dev/null)"',
		'printf "REAL_HOME=%s\\n" "$HOME"',
		'printf "ISLO_SANDBOX=%s\\n" "$(printenv ISLO_SANDBOX_NAME 2>/dev/null)"',
		'printf "ISLO_REGION=%s\\n" "$(printenv ISLO_REGION 2>/dev/null)"',
		section("ISLO_CONFIG", 'cat "$HOME/.yanhuo-ide/state/islo/config.json" 2>/dev/null || true'),
		section("ISLO_FACTORIES", `${discoveryPrefix}ISLO_FACTORIES_OUT=$(timeout 8s islo factory list -o json 2>/dev/null || true); printf '%s' "$ISLO_FACTORIES_OUT"; fi`),
		section("ISLO_MODELS", `${discoveryPrefix}timeout 12s islo api "/inference/models?" -X GET -o json -i 2>/dev/null || true; if [ -n "$ISLO_FACTORIES_OUT" ]; then touch "$ISLO_DISCOVERY_STAMP" 2>/dev/null || true; fi; fi`),
	].join("; ");
}

async function ensureLocalKey() {
	fs.mkdirSync(LOCAL_ROOT, { recursive: true });
	if (!fs.existsSync(KEY_PATH)) {
		const result = await runProcess(SSH_KEYGEN_BIN, ["-q", "-t", "ed25519", "-N", "", "-f", KEY_PATH], { timeoutMs: 10_000 });
		if (!result.ok) throw new Error(`ssh-keygen failed: ${result.stderr}`);
	}
	if (process.platform === "win32") {
		const removeInherited = await runProcess("icacls", [KEY_PATH, "/inheritance:r"], { timeoutMs: 10_000 });
		if (!removeInherited.ok) throw new Error(`icacls inheritance cleanup failed: ${removeInherited.stderr || removeInherited.stdout}`);
		const grant = await runProcess(
			"icacls",
			[
				KEY_PATH,
				"/grant:r",
				"NT AUTHORITY\\SYSTEM:F",
				"BUILTIN\\Administrators:F",
				`${os.userInfo().username}:F`,
			],
			{ timeoutMs: 10_000 },
		);
		if (!grant.ok) throw new Error(`icacls private-key ACL failed: ${grant.stderr || grant.stdout}`);
	}
}

async function ensureNestedSshd() {
	const pub = fs.readFileSync(`${KEY_PATH}.pub`, "utf8").trim();
	const keyLine = `environment="HOME=${ISOLATED_HOME}",no-agent-forwarding,no-X11-forwarding ${pub}\n`;
	const keyLineB64 = Buffer.from(keyLine, "utf8").toString("base64");
	const config = `Port ${REMOTE_SSHD_PORT}
ListenAddress 127.0.0.1
HostKey ${NESTED_BASE}/hostkey
PidFile ${NESTED_BASE}/run/sshd.pid
UsePAM no
PermitUserEnvironment yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthorizedKeysFile ${NESTED_BASE}/authorized_keys
AllowTcpForwarding yes
X11Forwarding no
AllowAgentForwarding no
PermitTunnel no
Subsystem sftp internal-sftp -d ${ISOLATED_HOME}
LogLevel VERBOSE
`;
	const configB64 = Buffer.from(config, "utf8").toString("base64");
	const setup = `set -eu
T='${NESTED_BASE}'
mkdir -p "$T/home" "$T/run"
printf '%s' '${keyLineB64}' | base64 -d > "$T/authorized_keys"
printf '%s' '${configB64}' | base64 -d > "$T/sshd_config"
if [ ! -f "$T/hostkey" ]; then ssh-keygen -q -t ed25519 -N '' -f "$T/hostkey"; fi
chmod 700 "$T" "$T/home" "$T/run"
chmod 600 "$T/authorized_keys" "$T/hostkey" "$T/sshd_config"
/usr/sbin/sshd -t -f "$T/sshd_config"
OLD_PID=$(cat "$T/run/sshd.pid" 2>/dev/null || true)
if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then kill "$OLD_PID" 2>/dev/null || true; sleep 1; fi
/usr/sbin/sshd -f "$T/sshd_config" -E "$T/run/sshd.log"
sleep 1
cat "$T/run/sshd.pid"
`;
	const result = await mainSsh(setup, 25_000);
	if (!result.ok) throw new Error(`nested sshd setup failed: ${result.stderr || result.stdout}`);
	return result.stdout.trim();
}

let forwardChild = null;
async function ensureForward() {
	if (await portOpen(LOCAL_PORT)) {
		const probe = await nestedSsh('echo NESTED_FORWARD_OK', 8_000);
		if (probe.ok && probe.stdout.includes("NESTED_FORWARD_OK")) return { reused: true };
		throw new Error(`local port ${LOCAL_PORT} is open but is not the nested coldstart sshd`);
	}
	forwardChild = spawn(
		SSH_BIN,
		[
			"-4",
			"-F",
			MAIN_CONFIG,
			"-N",
			"-o",
			"BatchMode=yes",
			"-o",
			"ExitOnForwardFailure=yes",
			"-L",
			`127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_SSHD_PORT}`,
			MAIN_ALIAS,
		],
		{ stdio: "ignore", windowsHide: true },
	);
	await waitPort(LOCAL_PORT, true, 15_000);
	const probe = await nestedSsh('echo NESTED_FORWARD_OK', 8_000);
	if (!probe.ok) throw new Error(`nested forward probe failed: ${probe.stderr}`);
	return { reused: false, pid: forwardChild.pid };
}

async function formalSnapshot() {
	const result = await mainSsh(
		`printf 'pid=%s runtime=%s\\n' "$(cat ${FORMAL_BASE}/host-service.pid 2>/dev/null)" "$(cat ${FORMAL_BASE}/runtime-hash 2>/dev/null)"`,
		15_000,
	);
	return { ok: result.ok, output: result.stdout, durationMs: result.durationMs };
}

async function resetIsolatedRuntime() {
	const command = `${isolatedGuard()}; if [ -f "$HOME/.yanhuo-ide/host-service.pid" ]; then OLD_PID=$(cat "$HOME/.yanhuo-ide/host-service.pid" 2>/dev/null || true); if [ -n "$OLD_PID" ]; then kill "$OLD_PID" 2>/dev/null || true; fi; fi; sleep 1; rm -rf "$HOME/.yanhuo-ide"; mkdir -p "$HOME/.yanhuo-ide/incoming"`;
	const result = await nestedSsh(command, 20_000);
	if (!result.ok) throw new Error(`isolated runtime reset failed: ${result.stderr || result.stdout}`);
}

function percentile(values, p) {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
	return sorted[index];
}

function summarizeSamples(samples) {
	const fields = [
		"totalMs",
		"parallelProbeInspectionMs",
		"bootstrapProbeMs",
		"runtimeInspectionMs",
		"runtimeUploadMs",
		"runtimeInstallMs",
		"hostEnvWriteMs",
		"hostStartMs",
	];
	const out = { n: samples.length };
	for (const field of fields) {
		const values = samples.map((sample) => sample[field]).filter((value) => Number.isFinite(value));
		out[field] = {
			n: values.length,
			p50: percentile(values, 50),
			p95: percentile(values, 95),
			max: values.length ? Math.max(...values) : null,
		};
	}
	return out;
}

async function deployRuntime({ tarPath, runtimeHash, scenario, includeHostStart }) {
	const sample = {
		scenario,
		runtimeHash,
		startedAt: new Date().toISOString(),
	};
	const totalStarted = now();
	const parallelStarted = now();
	const probePromise = nestedSsh(`${isolatedGuard()}; ${remoteBootstrapProbeCommand()}`, 45_000);
	const inspectionPromise = nestedSsh(`${isolatedGuard()}; ${remoteRuntimeInspectionCommand(runtimeHash, false)}`, 240_000);
	const [probe, inspection] = await Promise.all([probePromise, inspectionPromise]);
	sample.parallelProbeInspectionMs = now() - parallelStarted;
	sample.bootstrapProbeMs = probe.durationMs;
	sample.runtimeInspectionMs = inspection.durationMs;
	sample.probeHome = /^REAL_HOME=(.*)$/m.exec(probe.stdout)?.[1] ?? null;
	sample.inspectionReleaseState = /(?:^|\n)present(?:\r?\n|$)/.test(inspection.stdout) ? "present" : "missing";
	if (!probe.ok) throw new Error(`bootstrap probe failed: ${probe.stderr || probe.stdout}`);
	if (!inspection.ok) throw new Error(`runtime inspection failed: ${inspection.stderr || inspection.stdout}`);
	if (sample.probeHome !== ISOLATED_HOME) {
		throw new Error(`isolated probe returned unexpected HOME: ${sample.probeHome}`);
	}

	const uploadStarted = now();
	const upload = await nestedScp(tarPath, `.yanhuo-ide/incoming/runtime-${runtimeHash}.tgz`);
	sample.runtimeUploadMs = now() - uploadStarted;
	sample.scpDurationMs = upload.durationMs;
	if (!upload.ok) throw new Error(`runtime upload failed: ${upload.stderr}`);

	const installCommand = [
		`mkdir -p "$HOME/.yanhuo-ide/incoming/installer-${runtimeHash}"`,
		`tar -xzf "$HOME/.yanhuo-ide/incoming/runtime-${runtimeHash}.tgz" -C "$HOME/.yanhuo-ide/incoming/installer-${runtimeHash}" ./install-host.sh`,
		`sh "$HOME/.yanhuo-ide/incoming/installer-${runtimeHash}/install-host.sh" "${runtimeHash}"`,
	].join(" && ");
	const installStarted = now();
	const install = await nestedSsh(`${isolatedGuard()}; ${installCommand}`, 240_000);
	sample.runtimeInstallMs = now() - installStarted;
	sample.installOutputTail = (install.stdout || install.stderr).slice(-500);
	if (!install.ok || !install.stdout.includes(`REMOTE_RUNTIME_READY ${runtimeHash}`)) {
		throw new Error(`runtime install failed: ${install.stderr || install.stdout}`);
	}

	if (includeHostStart) {
		const secret = crypto.randomBytes(24).toString("hex");
		const machineId = crypto.randomBytes(16).toString("hex");
		const hostEnv = `NODE_ENV=production
ORGANIZATION_ID='00000000-0000-4000-8000-000000000000'
HOST_CLIENT_ID='${machineId}'
HOST_NAME='rc-coldstart-isolated'
HOST_SERVICE_SECRET='${secret}'
AUTH_TOKEN='${crypto.randomBytes(24).toString("hex")}'
SUPERSET_API_URL='http://127.0.0.1:52999'
RELAY_URL='http://127.0.0.1:52999'
SUPERSET_SSH_BRIDGE='true'
SUPERSET_HOST_AUTO_UPDATE='false'
SUPERSET_HOST_INSTALL_SOURCE='desktop'
YANHUO_REMOTE_USER_HOME="$HOME"
HOME="$BASE/home"
SUPERSET_HOME_DIR="$BASE/home/.paradev"
PARADEV_HOME_DIR="$BASE/home/.paradev"
HOST_MANIFEST_DIR="$BASE/state/manifest"
HOST_DB_PATH="$BASE/host.db"
HOST_MIGRATIONS_FOLDER="$RUNTIME/drizzle"
SUPERSET_CHAT_V3_MIGRATIONS="$RUNTIME/chat-migrations"
SUPERSET_AGENT_TEMPLATES_DIR="$RUNTIME/agent-templates"
YANHUO_CODER_ACP_SCRIPT="$RUNTIME/yanhuo-coder-acp.mjs"
YANHUO_SUBAGENT_MCP_SCRIPT="$RUNTIME/yanhuo-subagent-mcp.mjs"
YANHUO_ISLO_ACP_BIN="$RUNTIME/islo-acp"
YANHUO_ISLO_STATE_DIR="$BASE/state/islo"
YANHUO_MODEL_PROXY_PROVIDERS_PATH="$BASE/model-proxy-providers.json"
`;
		const writeStarted = now();
		const write = await nestedSsh(
			`${isolatedGuard()}; cat > "$HOME/.yanhuo-ide/host.env" && chmod 600 "$HOME/.yanhuo-ide/host.env" && printf '%s' '{"providers":[],"activeProviderId":null}' > "$HOME/.yanhuo-ide/model-proxy-providers.json" && chmod 600 "$HOME/.yanhuo-ide/model-proxy-providers.json"`,
			20_000,
			hostEnv,
		);
		sample.hostEnvWriteMs = now() - writeStarted;
		if (!write.ok) throw new Error(`host.env write failed: ${write.stderr || write.stdout}`);
		const startStarted = now();
		const start = await nestedSsh(
			`${isolatedGuard()}; sh "$HOME/.yanhuo-ide/releases/${runtimeHash}/run-host.sh"`,
			90_000,
		);
		sample.hostStartMs = now() - startStarted;
		sample.hostStartOutputTail = (start.stdout || start.stderr).slice(-1000);
		sample.hostStarted = start.ok && start.stdout.includes(`REMOTE_HOST_STARTED ${runtimeHash}`);
		if (!sample.hostStarted) {
			sample.hostStartFailed = true;
		}
	}
	sample.totalMs = now() - totalStarted;
	sample.finishedAt = new Date().toISOString();
	return sample;
}

function digestDirectory(root) {
	const hash = crypto.createHash("sha256");
	const walk = (dir, prefix = "") => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = path.join(dir, entry.name);
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			hash.update(rel);
			if (entry.isDirectory()) walk(full, rel);
			else if (entry.isFile()) {
				hash.update(String(fs.statSync(full).size));
				hash.update(fs.readFileSync(full));
			}
		}
	};
	walk(root);
	return hash.digest("hex");
}

async function createUpgradeRuntimeTar() {
	const work = path.join(LOCAL_ROOT, `upgrade-runtime-${process.pid}`);
	fs.rmSync(work, { recursive: true, force: true });
	fs.mkdirSync(work, { recursive: true });
	const extract = await runProcess("tar", ["--force-local", "-xzf", RUNTIME_TAR, "-C", work], { timeoutMs: 30_000 });
	if (!extract.ok) throw new Error(`runtime tar extract failed: ${extract.stderr}`);
	fs.appendFileSync(path.join(work, "host-service.js"), "\n// Release-C isolated upgrade measurement payload; whitespace-only semantic change.\n", "utf8");
	const hash = digestDirectory(work);
	const tarPath = path.join(LOCAL_ROOT, `yanhuo-remote-host-${hash}.tgz`);
	const pack = await runProcess("tar", ["--force-local", "-czf", tarPath, "-C", work, "."], { timeoutMs: 30_000 });
	if (!pack.ok) throw new Error(`runtime tar rebuild failed: ${pack.stderr}`);
	return { hash, tarPath, bytes: fs.statSync(tarPath).size, note: "selected runtime plus whitespace-only host-service.js sentinel to force a new content hash" };
}

async function main() {
	fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
	fs.mkdirSync(LOCAL_ROOT, { recursive: true });
	if (!fs.existsSync(RUNTIME_TAR)) throw new Error(`runtime tar not found: ${RUNTIME_TAR}`);
	const report = {
		schemaVersion: 1,
		startedAt: new Date().toISOString(),
		limits: {
			whatThisMeasures: "production-shaped SSH probe/inspection, SCP runtime upload, remote install-host.sh execution, and optional host-service start against an isolated nested HOME",
			whatThisDoesNotMeasure: "full Electron renderer, controld relay registration, reverse SSH tunnel establishment, project/workspace creation, or first file open",
			syntheticUpgradePayload: true,
		},
		endpoint: {
			mainAlias: MAIN_ALIAS,
			nestedLocalPort: LOCAL_PORT,
			nestedRemotePort: REMOTE_SSHD_PORT,
			isolatedHome: ISOLATED_HOME,
			formalBaseReadOnly: FORMAL_BASE,
		},
		runtime: {
			path: RUNTIME_TAR,
			hash: RUNTIME_HASH,
			bytes: fs.statSync(RUNTIME_TAR).size,
		},
		scenarios: {},
		settings: {
			samplesD: SAMPLES_D,
			samplesE: SAMPLES_E,
			includeHostStart: !SKIP_HOST_START,
			upgradeIncludesHostStart: !SKIP_HOST_START,
		},
		errors: [],
	};
	const writeReport = (phase) => {
		report.partialPhase = phase;
		report.partialWrittenAt = new Date().toISOString();
		fs.writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
	};
	report.infrastructureEvents = [];
	const reconnectNestedIfNeeded = async (phase) => {
		const probe = await nestedSsh('echo NESTED_FORWARD_OK', 8_000);
		if (probe.ok && probe.stdout.includes("NESTED_FORWARD_OK")) return false;
		if (forwardChild?.pid) {
			try {
				forwardChild.kill();
			} catch {}
			forwardChild = null;
		}
		report.infrastructureEvents.push({
			at: new Date().toISOString(),
			phase,
			event: "nested-ssh-forward-reconnect",
			probeStderr: probe.stderr.slice(-300),
		});
		report.nestedSshdPid = await ensureNestedSshd();
		report.forward = await ensureForward();
		writeReport(phase);
		return true;
	};
	report.formalBefore = await formalSnapshot();
	await ensureLocalKey();
	report.nestedSshdPid = await ensureNestedSshd();
	report.forward = await ensureForward();
	const selfTest = await nestedSsh('printf "HOME=%s PWD=%s\\n" "$HOME" "$PWD"', 10_000);
	report.selfTest = { ok: selfTest.ok, stdout: selfTest.stdout, durationMs: selfTest.durationMs };
	if (!selfTest.ok || !selfTest.stdout.includes(`HOME=${ISOLATED_HOME}`)) {
		throw new Error(`nested isolated HOME self-test failed: ${selfTest.stdout} ${selfTest.stderr}`);
	}

	if (args.includes("--setup-only")) {
		report.formalAfter = await formalSnapshot();
		report.formalUnchanged = report.formalBefore.output === report.formalAfter.output;
		report.completedAt = new Date().toISOString();
		fs.writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
		console.log(`[coldstart] setup-only report=${OUT_PATH}`);
		return;
	}

	const dSamples = [];
	for (let i = 0; i < SAMPLES_D; i += 1) {
		const phase = `D${i + 1}`;
		try {
			await reconnectNestedIfNeeded(`${phase}-prelude`);
			await resetIsolatedRuntime();
			const sample = await deployRuntime({
				tarPath: RUNTIME_TAR,
				runtimeHash: RUNTIME_HASH,
				scenario: "D-isolated-first-runtime-deployment",
				includeHostStart: !SKIP_HOST_START,
			});
			dSamples.push(sample);
			writeReport(phase);
			console.log(`[coldstart] D${i + 1}/${SAMPLES_D} total=${Math.round(sample.totalMs)}ms upload=${Math.round(sample.runtimeUploadMs)}ms install=${Math.round(sample.runtimeInstallMs)}ms`);
		} catch (error) {
			report.errors.push({ phase, message: error instanceof Error ? error.message : String(error) });
			writeReport(`${phase}-error`);
			throw error;
		}
	}
	report.scenarios.D_firstRuntimeDeployment = {
		samples: dSamples,
		summary: summarizeSamples(dSamples),
	};
	writeReport("D-complete");

	const upgradeRuntime = await createUpgradeRuntimeTar();
	report.upgradeRuntime = upgradeRuntime;
	const eSamples = [];
	for (let i = 0; i < SAMPLES_E; i += 1) {
		const phase = `E${i + 1}`;
		try {
			await reconnectNestedIfNeeded(`${phase}-prelude`);
			const cleanup = await nestedSsh(
				`${isolatedGuard()}; if [ -f "$HOME/.yanhuo-ide/host-service.pid" ]; then kill $(cat "$HOME/.yanhuo-ide/host-service.pid") 2>/dev/null || true; fi; rm -rf "$HOME/.yanhuo-ide/releases/${upgradeRuntime.hash}" "$HOME/.yanhuo-ide/incoming/runtime-${upgradeRuntime.hash}.tgz"`,
				20_000,
			);
			if (!cleanup.ok) throw new Error(`upgrade cleanup failed: ${cleanup.stderr || cleanup.stdout}`);
			const sample = await deployRuntime({
				tarPath: upgradeRuntime.tarPath,
				runtimeHash: upgradeRuntime.hash,
				scenario: "E-isolated-runtime-upgrade-deployment",
				includeHostStart: !SKIP_HOST_START,
			});
			eSamples.push(sample);
			writeReport(phase);
			console.log(`[coldstart] E${i + 1}/${SAMPLES_E} total=${Math.round(sample.totalMs)}ms upload=${Math.round(sample.runtimeUploadMs)}ms install=${Math.round(sample.runtimeInstallMs)}ms`);
		} catch (error) {
			report.errors.push({ phase, message: error instanceof Error ? error.message : String(error) });
			writeReport(`${phase}-error`);
			throw error;
		}
	}
	report.scenarios.E_runtimeUpgradeDeployment = {
		samples: eSamples,
		summary: summarizeSamples(eSamples),
	};
	report.formalAfter = await formalSnapshot();
	report.formalUnchanged = report.formalBefore.output === report.formalAfter.output;
	report.completedAt = new Date().toISOString();
	writeReport("complete");
	console.log(`[coldstart] report=${OUT_PATH}`);
}

try {
	await main();
} finally {
	if (forwardChild?.pid) {
		try {
			forwardChild.kill();
		} catch {}
	}
}
