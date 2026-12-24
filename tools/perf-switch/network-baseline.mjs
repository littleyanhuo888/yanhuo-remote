// Read-only network baseline for the real Linux test machine (SSH alias yanhuo001.boxd).
// Measures: TCP connect RTT to the SSH port, full SSH handshake+auth cost of one
// runSshCommand-equivalent connection, trivial command roundtrip, the verbatim
// production bootstrap probe timing, and on-box localhost response of the running
// host-service. Writes nothing on the remote host beyond what the production probe
// itself writes (the islo discovery stamp is a no-op on non-islo hosts).
//
// Usage: node tools/perf-switch/network-baseline.mjs [--samples 8] [--output file]

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const SAMPLES = Number(argOf("--samples", "8"));
const SSH_ALIAS = argOf("--alias", "yanhuo001.boxd");
const OUTPUT = argOf(
	"--output",
	path.join(import.meta.dirname, `network-baseline-${Date.now()}.json`),
);

function percentile(sorted, p) {
	if (sorted.length === 0) return null;
	const rank = (p / 100) * (sorted.length - 1);
	const low = Math.floor(rank);
	const high = Math.ceil(rank);
	if (low === high) return sorted[low];
	return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

function stats(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	return {
		n: samples.length,
		minMs: sorted[0] ?? null,
		p50Ms: percentile(sorted, 50),
		p95Ms: percentile(sorted, 95),
		maxMs: sorted[sorted.length - 1] ?? null,
		method:
			"linear interpolation between closest ranks on the sorted sample array; times are wall-clock milliseconds of the full child process or operation",
	};
}

function sshTargetConfig() {
	// Resolve the effective hostname/port for the alias without printing secrets.
	const out = spawnSync("ssh", ["-G", SSH_ALIAS], {
		encoding: "utf8",
		timeout: 10000,
	});
	if (out.status !== 0) throw new Error(`ssh -G failed: ${out.stderr}`);
	const lines = out.stdout.split("\n");
	const pick = (key) =>
		lines.find((l) => l.toLowerCase().startsWith(`${key} `))?.split(/\s+/)[1];
	return {
		hostname: pick("hostname"),
		port: Number(pick("port") ?? 22),
		user: pick("user"),
	};
}

function tcpConnectMs(hostname, port) {
	return new Promise((resolve, reject) => {
		const startedAt = performance.now();
		const socket = net.connect(port, hostname);
		socket.once("connect", () => {
			const ms = performance.now() - startedAt;
			socket.destroy();
			resolve(ms);
		});
		socket.once("error", reject);
		socket.setTimeout(10000, () => {
			socket.destroy();
			reject(new Error("tcp connect timeout"));
		});
	});
}

// Measure how much of one ssh invocation is pure handshake+auth+teardown by
// running `true` (no remote command output) versus a trivial roundtrip echo.
function sshRunMs(remoteCommand, extraArgs = []) {
	const startedAt = performance.now();
	const out = spawnSync(
		"ssh",
		["-o", "BatchMode=yes", ...extraArgs, SSH_ALIAS, remoteCommand],
		{ encoding: "utf8", timeout: 30000 },
	);
	const ms = performance.now() - startedAt;
	return {
		ms,
		ok: out.status === 0,
		stdout: (out.stdout ?? "").trim(),
		stderr: (out.stderr ?? "").trim().slice(-300),
	};
}

// Verbatim copy of remoteBootstrapProbeCommand() with islo discovery included,
// kept in sync manually for the baseline. It is read-only on a non-islo host.
function productionBootstrapProbeCommand() {
	const section = (name, command) =>
		[
			`printf '%s\\n' '__YANHUO_${name}_BEGIN__'`,
			command,
			`printf '\\n%s\\n' '__YANHUO_${name}_END__'`,
		].join("; ");
	const freshness = [
		'ISLO_CONFIG_FILE="$HOME/.yanhuo-ide/state/islo/config.json"',
		'ISLO_DISCOVERY_STAMP="$HOME/.yanhuo-ide/state/islo/.discovery-at"',
		"ISLO_CONFIG_FRESH=0",
		'if [ -s "$ISLO_CONFIG_FILE" ] && grep -q \'"factory"\' "$ISLO_CONFIG_FILE" && grep -q \'"model"\' "$ISLO_CONFIG_FILE" && [ -f "$ISLO_DISCOVERY_STAMP" ]; then CONFIG_MTIME=$(stat -c %Y "$ISLO_DISCOVERY_STAMP" 2>/dev/null || echo 0); CONFIG_NOW=$(date +%s 2>/dev/null || echo 0); CONFIG_AGE=$((CONFIG_NOW - CONFIG_MTIME)); if [ "$CONFIG_AGE" -ge 0 ] && [ "$CONFIG_AGE" -lt 3600 ]; then ISLO_CONFIG_FRESH=1; fi; fi',
	].join("; ");
	const discoveryPrefix = 'if [ "$ISLO_CONFIG_FRESH" != 1 ]; then ';
	return [
		freshness,
		'printf "OS=%s\\n" "$(uname -s 2>/dev/null)"',
		'printf "ARCH=%s\\n" "$(uname -m 2>/dev/null)"',
		'printf "NODE=%s\\n" "$(node --version 2>/dev/null)"',
		'printf "NPM=%s\\n" "$(npm --version 2>/dev/null)"',
		'printf "REAL_HOME=%s\\n" "$HOME"',
		'printf "ISLO_SANDBOX=%s\\n" "$(printenv ISLO_SANDBOX_NAME 2>/dev/null)"',
		'printf "ISLO_REGION=%s\\n" "$(printenv ISLO_REGION 2>/dev/null)"',
		section(
			"ISLO_CONFIG",
			'cat "$HOME/.yanhuo-ide/state/islo/config.json" 2>/dev/null || true',
		),
		section(
			"ISLO_FACTORIES",
			`${discoveryPrefix}ISLO_FACTORIES_OUT=$(timeout 8s islo factory list -o json 2>/dev/null || true); printf '%s' "$ISLO_FACTORIES_OUT"; fi`,
		),
		section(
			"ISLO_MODELS",
			`${discoveryPrefix}timeout 12s islo api "/inference/models?" -X GET -o json -i 2>/dev/null || true; if [ -n "$ISLO_FACTORIES_OUT" ]; then touch "$ISLO_DISCOVERY_STAMP" 2>/dev/null || true; fi; fi`,
		),
	].join("; ");
}

// Verbatim copy of remoteRuntimeInspectionCommand() for a deliberately
// nonexistent runtime hash — the "missing" branch is read-only and the
// roundtrip cost is identical to the production "present" branch.
function productionRuntimeInspectionCommand() {
	const fakeHash = "baseline-nonexistent-hash";
	return [
		`mkdir -p "$HOME/.yanhuo-ide/incoming"`,
		`if [ -f "$HOME/.yanhuo-ide/releases/${fakeHash}/.complete" ]; then echo present; true; else echo missing; fi`,
		`printf 'REMOTE_HOST_ENV_SHA256=%s\\n' "$(sha256sum "$HOME/.yanhuo-ide/host.env" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_MODEL_CATALOG_SHA256=%s\\n' "$(sha256sum "$HOME/.yanhuo-ide/model-proxy-providers.json" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_ISLO_CONFIG_SHA256=%s\\n' "$(sha256sum "$HOME/.yanhuo-ide/state/islo/config.json" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_ACTIVE_RUNTIME_HASH=%s\\n' "$(cat "$HOME/.yanhuo-ide/runtime-hash" 2>/dev/null)"`,
		`printf 'REMOTE_HOST_SERVICE_CONFIG_SHA256=%s\\n' "$(cat "$HOME/.yanhuo-ide/config-hash" 2>/dev/null)"`,
		`printf 'REMOTE_HOST_SERVICE_PID_ALIVE=%s\\n' "$(PID="$(cat "$HOME/.yanhuo-ide/host-service.pid" 2>/dev/null)"; if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ps -p "$PID" -o args= 2>/dev/null | grep -F "$HOME/.yanhuo-ide" | grep -F "host-service.js" >/dev/null 2>&1; then echo 1; else echo 0; fi)"`,
	].join("; ");
}

async function main() {
	const target = sshTargetConfig();
	console.log(
		`target: ${SSH_ALIAS} -> ${target.hostname}:${target.port} user=${target.user}`,
	);
	const report = {
		capturedAt: new Date().toISOString(),
		alias: SSH_ALIAS,
		resolved: target,
		samples: SAMPLES,
		note: "read-only baseline; no remote state modified",
		sections: {},
	};

	const tcp = [];
	for (let i = 0; i < SAMPLES; i += 1) {
		tcp.push(Math.round((await tcpConnectMs(target.hostname, target.port)) * 100) / 100);
	}
	report.sections.tcpConnectToSshPort = {
		description:
			"TCP connect() completion time to the SSH port; lower bound of one roundtrip through the boxd TCP proxy path",
		samplesMs: tcp,
		...stats(tcp),
	};
	console.log(`tcp connect: p50=${report.sections.tcpConnectToSshPort.p50Ms}ms`);

	const handshake = [];
	for (let i = 0; i < SAMPLES; i += 1) {
		const r = sshRunMs("true");
		if (r.ok) handshake.push(Math.round(r.ms * 100) / 100);
	}
	report.sections.sshTrueTotal = {
		description:
			"wall-clock of `ssh alias true`: TCP connect + SSH handshake + auth + session open/close with no remote command output. This is the fixed cost of every runSshCommand on Windows (no ControlMaster)",
		samplesMs: handshake,
		...stats(handshake),
	};
	console.log(`ssh true: p50=${report.sections.sshTrueTotal.p50Ms}ms`);

	const echo = [];
	for (let i = 0; i < SAMPLES; i += 1) {
		const r = sshRunMs("echo hello");
		if (r.ok) echo.push(Math.round(r.ms * 100) / 100);
	}
	report.sections.sshEchoRoundtrip = {
		description:
			"wall-clock of `ssh alias echo hello`: handshake plus one trivial remote command roundtrip",
		samplesMs: echo,
		...stats(echo),
	};
	console.log(`ssh echo: p50=${report.sections.sshEchoRoundtrip.p50Ms}ms`);

	const probe = [];
	for (let i = 0; i < Math.min(SAMPLES, 5); i += 1) {
		const r = sshRunMs(productionBootstrapProbeCommand());
		if (r.ok) probe.push(Math.round(r.ms * 100) / 100);
	}
	report.sections.productionBootstrapProbe = {
		description:
			"verbatim production bootstrap probe (read-only on non-islo host): handshake + probe execution",
		samplesMs: probe,
		...stats(probe),
	};
	console.log(`probe: p50=${report.sections.productionBootstrapProbe.p50Ms}ms`);

	const inspection = [];
	for (let i = 0; i < Math.min(SAMPLES, 5); i += 1) {
		const r = sshRunMs(productionRuntimeInspectionCommand());
		if (r.ok) inspection.push(Math.round(r.ms * 100) / 100);
	}
	report.sections.productionRuntimeInspection = {
		description:
			"verbatim production runtime inspection command with a nonexistent hash (missing branch; same roundtrip cost as present branch)",
		samplesMs: inspection,
		...stats(inspection),
	};
	console.log(`inspection: p50=${report.sections.productionRuntimeInspection.p50Ms}ms`);

	// On-box localhost baseline: what the host-service file system costs without
	// any network in the path. Read-only process listing plus a localhost TCP
	// connect to the host-service control port when discoverable.
	const onBox = sshRunMs(
		"cat /home/boxd/.yanhuo-ide/host-service.pid 2>/dev/null; echo ---; ss -ltn 2>/dev/null | head -30",
	);
	report.sections.onBoxEvidence = {
		description:
			"host-service pid and listening TCP sockets as seen on the box (single read-only ssh)",
		raw: onBox.stdout.slice(0, 2000),
	};
	// measure in-box execution cost: shell loop of 200 iterations of cat of a small file
	const inBoxExec = sshRunMs(
		"T0=$(date +%s%N); for i in $(seq 1 200); do cat /home/boxd/.yanhuo-ide/host-service.pid >/dev/null 2>&1; done; T1=$(date +%s%N); echo $(( (T1-T0)/1000000 ))",
	);
	report.sections.inBoxFileReadLoop = {
		description:
			"milliseconds for 200 sequential reads of the pid file inside the box: disk+shell baseline without network",
		loopMs: Number(inBoxExec.stdout) || null,
	};

	writeFileSync(OUTPUT, `${JSON.stringify(report, null, 2)}\n`);
	console.log(`written: ${OUTPUT}`);
	const h = report.sections.sshTrueTotal;
	const t = report.sections.tcpConnectToSshPort;
	if (h.p50Ms && t.p50Ms) {
		console.log(
			`derived: ssh handshake+auth overhead beyond one tcp roundtrip ~= ${Math.round(h.p50Ms - t.p50Ms)}ms (multi-RTT SSH key exchange + auth + channel open/close)`,
		);
	}
}

await main();
