// Cold-start scenario analyzer for the production connect traces written by
// RemoteIdeConnector (apps/desktop userData/remote-connect-traces/*.jsonl).
//
// Scenario taxonomy (task Release-C):
//   A  Electron restart, remote host-service already deployed+running
//   B  reconnect after tunnel loss, host already running
//   C  SSH absent before, runtime already deployed (first connect of a host)
//   D  first deploy into a fresh environment (runtime upload happens)
//   E  runtime upgrade (new hash uploaded over an existing install)
//   F  hot workspace switch (renderer-side; NOT covered by connector traces)
//
// Classification is evidence-based, using only fields the tracer recorded:
//   releasePresent=false + runtimeUploadScp  -> D or E
//     (E when an earlier trace for the same machine exists with a different
//      runtimePackageHash, or hostServicePidAliveAtInspection was true;
//      otherwise D)
//   releasePresent=true + reusedHostEnv=true + no host-service start  -> A/B
//     (trigger start/manual-restart/environment-switch => A-family,
//      backoff/host-presence/system-resume => B-family)
//   releasePresent=true + reusedHostEnv=false -> config rotation (A/B family
//     with rotation cost; reported separately)
//
// Usage:
//   node tools/perf-switch/analyze-connect-traces.mjs <trace.jsonl> [--json]
//   node tools/perf-switch/analyze-connect-traces.mjs --dir <userData>/remote-connect-traces

import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const asJson = args.includes("--json");

function readTraces(file) {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			try {
				return JSON.parse(line);
			} catch {
				return null;
			}
		})
		.filter(Boolean);
}

function classify(trace, prior) {
	const s = trace.scenario ?? {};
	const stages = new Set((trace.stages ?? []).map((st) => st.stage));
	const uploaded = stages.has("runtimeUploadScp");
	const hostServiceStarted =
		stages.has("remoteHostServiceStartSsh") ||
		stages.has("remoteHostServiceStageAfterTimeoutSsh");
	if (s.releasePresent === false || uploaded) {
		const priorHashes = new Set(
			prior.map((t) => t.scenario?.runtimePackageHash).filter(Boolean),
		);
		const isUpgrade =
			s.hostServicePidAliveAtInspection === true ||
			(priorHashes.size > 0 && !priorHashes.has(s.runtimePackageHash)) ||
			prior.length > 0;
		return isUpgrade ? "E" : "D";
	}
	const rotation = s.reusedHostEnv === false;
	const trigger = String(s.trigger ?? trace.trigger ?? "");
	const familyB = /backoff|host-presence|system-resume/.test(trigger);
	const base = familyB ? "B" : "A";
	if (hostServiceStarted) return `${base}+host-restart`;
	return rotation ? `${base}+rotation` : base;
}

function stageEnd(stage) {
	return stage.startedAtMs + stage.durationMs;
}

function analyzeWaterfall(trace) {
	const stages = [...(trace.stages ?? [])].sort(
		(a, b) => a.startedAtMs - b.startedAtMs,
	);
	const total = trace.totalMs ?? 0;
	// The blocking chain approximation: walk backwards from the last finishing
	// stage; a stage is on the chain when no other stage that ends after its
	// own end started before it. Simpler robust proxy: report stages sorted by
	// end time with duration and overlap gap. Also count SSH sessions.
	// Zero-duration entries are tracer marks, not real sessions (e.g. the
	// "merged into remoteHostServiceStartSsh" promotion marker) — counting
	// them would overstate the handshake cost of an attempt.
	const sshStages = stages.filter(
		(s) => /ssh|scp/i.test(s.stage) && (s.durationMs ?? 0) > 0,
	);
	const byEnd = [...stages].sort((a, b) => stageEnd(a) - stageEnd(b));
	let coveredUntil = 0;
	let idleMs = 0;
	for (const stage of byEnd) {
		if (stage.startedAtMs > coveredUntil) {
			idleMs += stage.startedAtMs - coveredUntil;
		}
		coveredUntil = Math.max(coveredUntil, stageEnd(stage));
	}
	const tailIdle = Math.max(0, total - coveredUntil);
	return {
		totalMs: total,
		sshSessionCount: sshStages.length,
		sshStages: sshStages.map((s) => `${s.stage}:${Math.round(s.durationMs)}ms`),
		instrumentedIdleMs: Math.round(idleMs + tailIdle),
		stages,
	};
}

function renderWaterfall(trace) {
	const lines = [];
	const total = Math.max(1, trace.totalMs ?? 1);
	const width = 72;
	for (const stage of analyzeWaterfall(trace).stages) {
		const startCol = Math.min(width - 1, Math.floor((stage.startedAtMs / total) * width));
		const span = Math.max(1, Math.round((stage.durationMs / total) * width));
		const bar = `${" ".repeat(Math.max(0, Math.min(startCol, width)))}${"#".repeat(Math.max(1, Math.min(span, width - startCol)))}`;
		const status = stage.status === "ok" ? "" : ` [${stage.status}]`;
		const detail = stage.detail ? ` — ${stage.detail}` : "";
		lines.push(
			`${String(Math.round(stage.startedAtMs)).padStart(7)}ms ${bar} ${stage.stage} ${Math.round(stage.durationMs)}ms${status}${detail}`,
		);
	}
	return lines.join("\n");
}

function percentile(sorted, p) {
	if (!sorted.length) return null;
	const index = (sorted.length - 1) * p;
	const lower = Math.floor(index);
	const upper = Math.ceil(index);
	return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function summarize(label, traces) {
	const totals = traces.map((t) => t.totalMs).sort((a, b) => a - b);
	return {
		scenario: label,
		n: traces.length,
		p50Ms: percentile(totals, 0.5),
		p95Ms: percentile(totals, 0.95),
		maxMs: totals[totals.length - 1] ?? null,
		outcomes: traces.reduce((acc, t) => {
			acc[t.outcome] = (acc[t.outcome] ?? 0) + 1;
			return acc;
		}, {}),
	};
}

function main() {
	const files = [];
	const dirIndex = args.indexOf("--dir");
	if (dirIndex >= 0) {
		const dir = args[dirIndex + 1];
		for (const entry of readdirSync(dir)) {
			if (entry.endsWith(".jsonl")) files.push(path.join(dir, entry));
		}
	} else {
		const target = args.find((a) => !a.startsWith("--"));
		if (!target || !existsSync(target)) {
			console.error("usage: analyze-connect-traces.mjs <trace.jsonl|--dir dir>");
			process.exit(2);
		}
		files.push(target);
	}
	const all = [];
	for (const file of files) {
		for (const trace of readTraces(file)) {
			all.push({ file, trace });
		}
	}
	all.sort((a, b) => (a.trace.startedWallMs ?? 0) - (b.trace.startedWallMs ?? 0));
	const byScenario = new Map();
	const rows = [];
	for (let i = 0; i < all.length; i += 1) {
		const { file, trace } = all[i];
		const prior = all
			.slice(0, i)
			.filter((entry) => entry.file === file)
			.map((entry) => entry.trace);
		const scenario = classify(trace, prior);
		const analysis = analyzeWaterfall(trace);
		rows.push({
			file: path.basename(file),
			startedWallMs: trace.startedWallMs,
			startedAtIso: trace.startedWallMs
				? new Date(trace.startedWallMs).toISOString()
				: null,
			processUptimeMsAtStart: trace.processUptimeMsAtStart,
			scenario,
			outcome: trace.outcome,
			totalMs: trace.totalMs,
			sshSessionCount: analysis.sshSessionCount,
			instrumentedIdleMs: analysis.instrumentedIdleMs,
			trigger: trace.scenario?.trigger,
		});
		if (!byScenario.has(scenario)) byScenario.set(scenario, []);
		byScenario.get(scenario).push(trace);
	}
	const summary = [...byScenario.entries()].map(([label, traces]) =>
		summarize(label, traces),
	);
	if (asJson) {
		console.log(JSON.stringify({ rows, summary }, null, 2));
		return;
	}
	console.log("=== connect trace scenarios ===");
	for (const row of rows) {
		console.log(
			`${row.startedAtIso} scenario=${row.scenario} outcome=${row.outcome} total=${Math.round(row.totalMs ?? 0)}ms sshSessions=${row.sshSessionCount} idle=${row.instrumentedIdleMs}ms uptimeAtStart=${row.processUptimeMsAtStart}ms trigger=${row.trigger}`,
		);
	}
	console.log("\n=== per-scenario aggregates (ms) ===");
	for (const entry of summary) {
		console.log(JSON.stringify(entry));
	}
	const latest = all.at(-1);
	if (latest) {
		console.log(
			`\n=== waterfall of latest attempt (${latest.file}, total ${Math.round(latest.trace.totalMs ?? 0)}ms) ===`,
		);
		console.log(renderWaterfall(latest.trace));
	}
}

main();
