// Live validation of the merged host.env-promotion + host-service-start command
// shape on the real remote shell — inside a THROWAWAY temp directory that is
// fully cleaned up afterwards. Nothing under ~/.yanhuo-ide is touched; the
// production host.env is never read or written. Validates:
//   1. promotion chain runs before the marker and run-host.sh (ordering)
//   2. run-host.sh sees the PROMOTED host.env content (the correctness
//      invariant the merge must preserve)
//   3. backup copy is created with the old content
//   4. a failing promotion step suppresses the marker AND the start (the
//      attribution contract establish() relies on)
//   5. chmod 600 applied to the promoted file
import { spawn } from "node:child_process";

const HOST = "yanhuo001.boxd";
const MARKER = "__YANHUO_HOSTENV_PROMOTED__";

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
		child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
		child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
		child.on("close", (code) =>
			resolve({
				durationMs: Date.now() - startedAt,
				exitCode: code,
				stdout,
				stderr,
			}),
		);
		child.on("error", (err) =>
			resolve({
				durationMs: Date.now() - startedAt,
				exitCode: null,
				stdout,
				stderr: String(err),
			}),
		);
	});
}

const next = "host.env.next-a1b2c3d4";
const backup = "host.env.backup-a1b2c3d4";
const DIR = "$HOME/.tmp-merge-verify";

async function main() {
	console.log("step 1: setup throwaway sandbox...");
	const setupFixed = [
		`rm -rf ${DIR} 2>/dev/null; mkdir -p ${DIR}`,
		`printf 'OLD_SECRET=aaa\\n' > ${DIR}/host.env`,
		`chmod 600 ${DIR}/host.env`,
		`printf 'NEW_SECRET=bbb\\n' > ${DIR}/${next}`,
		`printf '%s\\n' 'set -a' '. "$HOME/.tmp-merge-verify/host.env"' 'set +a' 'echo "RUNHOST_SAW_NEW=$NEW_SECRET"' 'echo "RUNHOST_SAW_OLD=$OLD_SECRET"' 'echo "RUNHOST_RAN"' > ${DIR}/run-host.sh`,
		`echo SETUP_DONE`,
	].join("; ");
	const s = await runSsh(setupFixed);
	if (!s.stdout.includes("SETUP_DONE")) {
		console.error("setup failed", s.stderr.slice(0, 300));
		process.exit(1);
	}
	console.log(`setup ok (${s.durationMs}ms)`);

	// Fixed-dir variant of the production chain
	const promotionFixed = [
		`if [ -f "${DIR}/host.env" ]; then cp -f "${DIR}/host.env" "${DIR}/${backup}" && chmod 600 "${DIR}/${backup}"; else rm -f "${DIR}/${backup}"; fi`,
		`mv -f "${DIR}/${next}" "${DIR}/host.env"`,
		`chmod 600 "${DIR}/host.env"`,
	].join(" && ");
	const runHost = `sh "${DIR}/run-host.sh"`;

	console.log("step 2: merged promotion+start, success path...");
	const merged = `${promotionFixed} && echo '${MARKER}' && ${runHost}`;
	const r1 = await runSsh(
		`${merged}; echo "EXIT=$?"; echo "CONTENT=$(cat ${DIR}/host.env 2>/dev/null | head -1)"; echo "BACKUP=$(cat ${DIR}/${backup} 2>/dev/null | head -1)"; echo "MODE=$(stat -c %a ${DIR}/host.env 2>/dev/null)"`,
	);
	console.log(`merged output (${r1.durationMs}ms):\n${r1.stdout}`);
	const checks = [];
	const check = (name, ok) => {
		checks.push({ name, ok });
		console.log(`  ${ok ? "PASS" : "FAIL"}: ${name}`);
	};
	check("marker present in stdout", r1.stdout.includes(MARKER));
	check(
		"marker precedes run-host output (ordering)",
		r1.stdout.indexOf(MARKER) < r1.stdout.indexOf("RUNHOST_RAN") &&
			r1.stdout.includes("RUNHOST_RAN"),
	);
	check(
		"run-host saw promoted NEW content",
		r1.stdout.includes("RUNHOST_SAW_NEW=bbb"),
	);
	check(
		"run-host no longer sees OLD secret",
		!r1.stdout.includes("RUNHOST_SAW_OLD=aaa"),
	);
	check(
		"promoted host.env has new content",
		r1.stdout.includes("CONTENT=NEW_SECRET=bbb"),
	);
	check(
			"backup preserved old content",
		r1.stdout.includes("BACKUP=OLD_SECRET=aaa"),
	);
	check("chmod 600 applied", r1.stdout.includes("MODE=600"));

	console.log("step 3: failing promotion suppresses marker AND start...");
	// Re-setup a fresh next file since step 2 consumed it; make mv fail by
	// removing the next file entirely.
	const failSetup = `rm -f ${DIR}/${next}; echo RESET_DONE`;
	const rs = await runSsh(failSetup);
	void rs;
	// mv of a missing file fails -> chain stops -> no marker, no run-host
	const r2 = await runSsh(
		`${merged}; echo "EXIT=$?"`,
	);
	console.log(`failure-path output (${r2.durationMs}ms):\n${r2.stdout}${r2.stderr.slice(0, 200)}`);
	check(
		"failing promotion: no marker in stdout",
		!r2.stdout.includes(MARKER),
	);
	check(
		"failing promotion: run-host never executes",
		!r2.stdout.includes("RUNHOST_RAN"),
	);
	check(
		"failing promotion: non-zero chain exit surfaced",
		!r2.stdout.includes("EXIT=0"),
	);

	console.log("step 4: cleanup...");
	const c = await runSsh(`rm -rf ${DIR} && echo CLEANED`);
	check("throwaway dir removed", c.stdout.includes("CLEANED"));

	const failed = checks.filter((x) => !x.ok);
	console.log(
		`\n${checks.length - failed.length}/${checks.length} checks passed${failed.length ? ` — FAILED: ${failed.map((x) => x.name).join("; ")}` : ""}`,
	);
	process.exit(failed.length ? 1 : 0);
}

await main();
