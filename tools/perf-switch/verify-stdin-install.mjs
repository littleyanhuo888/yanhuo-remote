// End-to-end verification of the single-SSH-session stdin install mechanism
// against the real Linux test machine. Uses only a self-owned temp file in
// /tmp, removed immediately after verification. Nothing in ~/.yanhuo-ide is
// touched.
import { spawn, spawnSync } from "node:child_process";

const ALIAS = process.argv[2] ?? "yanhuo001.boxd";
const content =
	"TEST_LINE_A=alpha\nTEST_LINE_B=multibyte-中文-✓\nTEST_LINE_C=end\n";
const id = `yanhuo-stdin-test-${process.pid}`;
const tmp = `/tmp/${id}.upload-x1`;
const final = `/tmp/${id}`;
const expected = Buffer.byteLength(content, "utf8");

function shellQuote(value) {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// Same shape as buildStdinRemoteInstallCommand in remote-ide-connector.ts.
const command = [
	"umask 077",
	`cat > ${shellQuote(tmp)}`,
	[
		`test "$(wc -c < ${shellQuote(tmp)} | tr -d '[:space:]')" = "${expected}"`,
		`chmod 600 ${shellQuote(tmp)}`,
		`mv -f ${shellQuote(tmp)} ${shellQuote(final)}`,
	].join(" && "),
].join(" && ");

const t0 = performance.now();
const child = spawn("ssh", ["-o", "BatchMode=yes", ALIAS, command], {
	stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (c) => (stderr += c));
child.stdin.on("error", () => {});
child.stdin.end(content, "utf8");
child.on("close", (code) => {
	const writeMs = Math.round(performance.now() - t0);
	console.log(`write rc=${code} ms=${writeMs} stderr=${stderr.trim().slice(0, 200)}`);
	if (code !== 0) {
		process.exit(1);
	}
	const verify = spawnSync(
		"ssh",
		[
			"-o",
			"BatchMode=yes",
			ALIAS,
			`cat ${shellQuote(final)}; ls -la ${shellQuote(final)}; rm -f ${shellQuote(final)}; echo CLEANED`,
		],
		{ encoding: "utf8" },
	);
	const intact =
		verify.stdout.includes("TEST_LINE_B=multibyte-中文-✓") &&
		verify.stdout.includes("TEST_LINE_C=end");
	const permsOk = /-rw-------/.test(verify.stdout);
	const cleaned = verify.stdout.includes("CLEANED");
	console.log(
		`content roundtrip intact: ${intact} | mode 600: ${permsOk} | cleaned: ${cleaned}`,
	);
	console.log(
		`single-session write total: ${writeMs}ms (two sequential handshakes would cost ~2x a full ssh connect on this path)`,
	);
	process.exit(intact && permsOk && cleaned ? 0 : 1);
});
