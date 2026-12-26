// Live warm-path (scenario A) control-plane measurement against a generic Linux
// SSH host. Replicates the EXACT command shape RemoteIdeConnector.establish()
// runs on a warm connect, fully read-only:
//   - bootstrap probe (OS/ARCH/NODE/NPM/REAL_HOME)
//   - runtime inspection with the REAL active runtime hash and
//     runtimeAlreadyVerified=true (so verifyInstalledRuntime is `true`, a
//     shell no-op — all remaining operations are stat/sha256sum/cat reads;
//     mkdir -p targets a directory that already exists, a no-op)
// Measures: parallel pair wall time vs serialized sum, n iterations each, and
// writes warm-path-live.json. This quantifies the SSH control-plane floor of
// scenario A on the target network path.
//
// Usage: node tools/perf-switch/warm-path-live.mjs --alias <ssh-alias> [--runtime-hash <sha256>] [--parallel 8] [--serial 4] [--output file]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
	const index = args.indexOf(flag);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const HOST = (argOf("--alias", process.env.YH_SSH_ALIAS ?? "")).trim();
const CONFIGURED_RUNTIME_HASH = (
	argOf("--runtime-hash", process.env.YANHUO_RUNTIME_HASH ?? "")
).trim();
const BASE = "$HOME/.yanhuo-ide";
const ITERATIONS_PARALLEL = Number(argOf("--parallel", "8"));
const ITERATIONS_SERIAL = Number(argOf("--serial", "4"));
const OUTPUT = argOf(
	"--output",
	path.join(path.dirname(fileURLToPath(import.meta.url)), "warm-path-live.json"),
);

const probeCommand = [
	'printf "OS=%s\\n" "$(uname -s 2>/dev/null)"',
	'printf "ARCH=%s\\n" "$(uname -m 2>/dev/null)"',
	'printf "NODE=%s\\n" "$(node --version 2>/dev/null)"',
	'printf "NPM=%s\\n" "$(npm --version 2>/dev/null)"',
	'printf "REAL_HOME=%s\\n" "$HOME"',
].join("; ");

const inspectionCommand = (runtimeHash) =>
	[
		`mkdir -p "${BASE}/incoming"`,
		`if [ -f "${BASE}/releases/${runtimeHash}/.complete" ]; then echo present; true; else echo missing; fi`,
		`printf 'REMOTE_HOST_ENV_SHA256=%s\\n' "$(sha256sum "${BASE}/host.env" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_MODEL_CATALOG_SHA256=%s\\n' "$(sha256sum "${BASE}/model-proxy-providers.json" 2>/dev/null | awk '{print $1}')"`,
		`printf 'REMOTE_ACTIVE_RUNTIME_HASH=%s\\n' "$(cat "${BASE}/runtime-hash" 2>/dev/null)"`,
		`printf 'REMOTE_HOST_SERVICE_CONFIG_SHA256=%s\\n' "$(cat "${BASE}/config-hash" 2>/dev/null)"`,
		`printf 'REMOTE_HOST_SERVICE_PID_ALIVE=%s\\n' "$(PID="$(cat "${BASE}/host-service.pid" 2>/dev/null)"; if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ps -p "$PID" -o args= 2>/dev/null | grep -F "${BASE}" | grep -F "host-service.js" >/dev/null 2>&1; then echo 1; else echo 0; fi)"`,
	].join("; ");

function runSsh(remoteCommand) {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const child = spawn(
			"ssh",
			["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", HOST, remoteCommand],
			{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => {
			if (stdout.length < 100_000) stdout += c.toString("utf8");
		});
		child.stderr.on("data", (c) => {
			if (stderr.length < 8_000) stderr += c.toString("utf8");
		});
		child.on("close", (code) => {
			resolve({
				durationMs: Date.now() - startedAt,
				exitCode: code,
				stdout,
				stderr: stderr.slice(0, 400),
			});
		});
		child.on("error", (err) => {
			resolve({
				durationMs: Date.now() - startedAt,
				exitCode: null,
				stdout,
				stderr: String(err),
			});
		});
	});
}

async function resolveRuntimeHash() {
	if (CONFIGURED_RUNTIME_HASH) {
		if (!/^[a-f0-9]{64}$/i.test(CONFIGURED_RUNTIME_HASH)) {
			throw new Error("YANHUO_RUNTIME_HASH must be a 64-character hex sha256");
		}
		return CONFIGURED_RUNTIME_HASH.toLowerCase();
	}
	const result = await runSsh(`cat "${BASE}/runtime-hash" 2>/dev/null`);
	const runtimeHash = result.stdout.trim().toLowerCase();
	if (result.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(runtimeHash)) {
		throw new Error(
			`could not read the active remote runtime hash (exit=${result.exitCode}, stdout=${result.stdout.slice(0, 120)}, stderr=${result.stderr.slice(0, 120)})`,
		);
	}
	return runtimeHash;
}

const quantile = (sorted, q) => {
	if (sorted.length === 0) return null;
	const pos = (sorted.length - 1) * q;
	const base = Math.floor(pos);
	const rest = pos - base;
	const next = sorted[base + 1];
	return next === undefined
		? sorted[base]
		: Math.round((sorted[base] + rest * (next - sorted[base])) * 100) / 100;
};

function stats(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return {
		n: values.length,
		p50: quantile(sorted, 0.5),
		p95: quantile(sorted, 0.95),
		max: sorted.at(-1) ?? null,
		samples: values,
	};
}

async function main() {
	if (!HOST) {
		console.error(
			"Usage: node tools/perf-switch/warm-path-live.mjs --alias <ssh-alias> [--runtime-hash <sha256>] [--parallel 8] [--serial 4] [--output file] (or set YH_SSH_ALIAS)",
		);
		process.exit(2);
	}
	const runtimeHash = await resolveRuntimeHash();
	const inspection = inspectionCommand(runtimeHash);
	console.log(`preflight: active remote runtime hash ${runtimeHash.slice(0, 12)}…`);
	console.log("preflight: single inspection to verify shape (read-only)...");
	const pre = await runSsh(inspection);
	const preflightOk =
		pre.exitCode === 0 &&
		pre.stdout.includes("present") &&
		pre.stdout.includes("REMOTE_HOST_SERVICE_PID_ALIVE=1") &&
		pre.stdout.includes(`REMOTE_ACTIVE_RUNTIME_HASH=${runtimeHash}`);
	console.log(
		`preflight: exit=${pre.exitCode} releasePresent=${pre.stdout.includes("present")} pidAlive=${pre.stdout.includes("REMOTE_HOST_SERVICE_PID_ALIVE=1")} hashMatch=${pre.stdout.includes(`REMOTE_ACTIVE_RUNTIME_HASH=${runtimeHash}`)} duration=${pre.durationMs}ms`,
	);
	if (!preflightOk) {
		console.error(
			"preflight FAILED — inspection shape does not match production state; aborting without measurements",
		);
		console.error("stdout head:", pre.stdout.slice(0, 500));
		console.error("stderr head:", pre.stderr.slice(0, 300));
		process.exit(1);
	}
	const probePre = await runSsh(probeCommand);
	const probeOk =
		probePre.exitCode === 0 &&
		probePre.stdout.includes("OS=Linux") &&
		probePre.stdout.includes("REAL_HOME=");
	console.log(
		`probe preflight: exit=${probePre.exitCode} osLinux=${probePre.stdout.includes("OS=Linux")} hasRealHome=${probePre.stdout.includes("REAL_HOME=")} duration=${probePre.durationMs}ms`,
	);
	if (!probeOk) {
		console.error("probe preflight FAILED, aborting");
		process.exit(1);
	}

	const parallel = { probe: [], inspection: [], wall: [] };
	for (let i = 0; i < ITERATIONS_PARALLEL; i++) {
		const wallStart = Date.now();
		const [probeResult, inspectionResult] = await Promise.all([
			runSsh(probeCommand),
			runSsh(inspection),
		]);
		const wall = Date.now() - wallStart;
		parallel.probe.push(probeResult.durationMs);
		parallel.inspection.push(inspectionResult.durationMs);
		parallel.wall.push(wall);
		console.log(
			`parallel iter ${i + 1}: probe=${probeResult.durationMs}ms inspection=${inspectionResult.durationMs}ms wall=${wall}ms`,
		);
	}

	const serial = { probe: [], inspection: [], total: [] };
	for (let i = 0; i < ITERATIONS_SERIAL; i++) {
		const totalStart = Date.now();
		const probeResult = await runSsh(probeCommand);
		const inspectionResult = await runSsh(inspection);
		const total = Date.now() - totalStart;
		serial.probe.push(probeResult.durationMs);
		serial.inspection.push(inspectionResult.durationMs);
		serial.total.push(total);
		console.log(
			`serial iter ${i + 1}: probe=${probeResult.durationMs}ms inspection=${inspectionResult.durationMs}ms total=${total}ms`,
		);
	}

	const report = {
		measuredAt: new Date().toISOString(),
		host: HOST,
		runtimeHash,
		methodology: {
			runtimeHashSource: CONFIGURED_RUNTIME_HASH ? "YANHUO_RUNTIME_HASH" : "remote-read-before-measurement",
			probeShape: "exact copy of remoteBootstrapProbeCommand() — read-only OS/ARCH/NODE/NPM/REAL_HOME probe",
			inspectionShape: `exact copy of remoteRuntimeInspectionCommand({runtimeHash:'${runtimeHash.slice(0, 12)}…', runtimeAlreadyVerified:true}) — verify step is the shell builtin 'true', all other ops are read-only stat/sha256sum/cat`,
			note: "parallel pair replicates establish()'s concurrent probe+inspection; each iteration is 2 fresh SSH connections. Serial baseline shows what the same work would cost if serialized. Does NOT include tunnel handshake (runs concurrently in production) or relay/presence wait (control-plane independent).",
		},
		parallel: {
			probeMs: stats(parallel.probe),
			inspectionMs: stats(parallel.inspection),
			wallMs: stats(parallel.wall),
		},
		serial: {
			probeMs: stats(serial.probe),
			inspectionMs: stats(serial.inspection),
			totalMs: stats(serial.total),
		},
		derivedAnalysis: {
			parallelismSavingMs:
				(serial.total.length
					? quantile([...serial.total].sort((a, b) => a - b), 0.5)
					: 0) -
				(parallel.wall.length
					? quantile([...parallel.wall].sort((a, b) => a - b), 0.5)
					: 0),
			wallDominatedBy:
				quantile([...parallel.probe].sort((a, b) => a - b), 0.5) >=
				quantile([...parallel.inspection].sort((a, b) => a - b), 0.5)
					? "probe"
					: "inspection",
		},
	};
	fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
	fs.writeFileSync(OUTPUT, JSON.stringify(report, null, 2));
	console.log(`\nwrote ${OUTPUT}`);
	console.log(
		`parallel wall p50=${report.parallel.wallMs.p50}ms p95=${report.parallel.wallMs.p95}ms | serial total p50=${report.serial.totalMs.p50}ms | parallelism saving ≈${report.derivedAnalysis.parallelismSavingMs}ms`,
	);
}

await main();
