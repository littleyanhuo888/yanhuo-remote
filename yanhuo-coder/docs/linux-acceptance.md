# Linux Cross-Compilation & Real-Machine Acceptance (v0.2.0)

Status Summary (2026-12-19, Reliability Hardening Round):
- **Linux x64 Candidate Cross-Compilation + ELF / SHA-256 / Manifest Verification**: `PASS`
- **Linux x64 Candidate Real Runtime Acceptance (`Level 1` CLI + `Level 2` ACP v2 on Ubuntu 24.04.5 LTS, Kernel `Linux 6.18.0+`, x86_64, glibc 2.39)**: `PASS` (**`41/41 PASS`**, `0 FAIL`, `0 SKIPPED`, `0 BLOCKED`, `0 NOT TESTED`)
- **Linux x64 Negative & Environment-Pollution Guard Verification (`PYTHONOPTIMIZE=1/2`, `-O` wrapper, missing Python, missing manifest, bad SHA-256, wrong arch `arm64`-on-`x64`, polluted parent env with live decoy server, pre-inference mismatch gate, mock bind failure, mid-run crash, omitted mandatory case)**: **`12/12 PASS`**
- **Linux arm64 Candidate Cross-Compilation + ELF / SHA-256 / Manifest Verification**: `PASS`
- **Linux arm64 Real Runtime Execution**: **`NOT TESTED`** (no `aarch64` Linux host available)
- **Remote Takeover (`Level 3` Host Service / `Level 4` Windows Desktop IDE / `Level 5` Bot)**: **`BLOCKED` / `NOT TESTED`** (see Section 5 and `docs/yanhuo-coder-linux-reliability-20261219.md`)

> **Scope Boundary**: Cross-compilation, single-host Linux native CLI (`Level 1`), single-host Linux ACP v2 (`Level 2`), and end-to-end cloud remote takeover (`Level 3–5`) are reported strictly separately. Passing `Level 1` and `Level 2` does **not** prove desktop or Bot cloud takeover is complete.

---

## 1. Verified Build Artifacts (Original v0.2.0 vs Reliability Candidate)

Candidate builds were generated into an isolated output directory via `bun scripts/build.ts <target> --out-dir dist-candidate-20261219` (`version: 0.2.0`, `bunVersion: 1.4.3`, `gitRevision: 8ddb28491bfa`, `gitDirty: true`):

| Target | Original v0.2.0 (`dist/`) SHA-256 | Candidate (`dist-candidate-20261219/`) SHA-256 | Candidate Size | ELF / Format | Cross-Compile | Real Kernel Runtime |
| --- | --- | --- | --- | --- | --- | --- |
| `sourceHash` | `358012f1a5e4f359916937ee2dac46a565ff1967a88607c03c577fb1651f516a` | `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` | — | TypeScript source fingerprint | — | — |
| `bundle/yanhuo.mjs` | `72b75682049d081aaf782893acdd9dbbb36ac2e116298fe2528a21305ed13fba` | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` | `0.79 MB` | Shared ESM bundle | `PASS` | — |
| `linux-x64` | `36a232a6ca1b78bd6c1837c79c9dc91a25391d49bff7a60cff1cec2f7a900788` (preserved untouched) | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` | `91,236,320 B` | `ELF 64-bit LSB executable, x86-64` | `PASS` | **`PASS`** (`Level 1` + `Level 2`, 41/41 + 12/12 negatives) |
| `linux-arm64` | `f2b9466c33cf23247b07505004fbdd40f4e3c48102b744a6e687c6413dd55fc1` (preserved untouched) | `8912c80f37fb5e916ba44a77e99b26106adb869ec65e95e001d4cd1fc3b099d3` | `90,753,832 B` | `ELF 64-bit LSB executable, ARM aarch64` | `PASS` | **`NOT TESTED`** (no `aarch64` host) |
| `windows-x64` | `fd75feaaa487417ea1b3e65802cd69ab6a1e07989462761b8d11d51976f660b9` | `26e1c83aaf788232aa34c82daaea68568ad710abbae4666f0496ad1e636040e6` | `96,820,224 B` | PE32+ x86-64 EXE | `PASS` | **`PASS`** (`406/406 bun test` + `6/6 ConPTY`) |

---

## 2. Hardening Implemented in `scripts/linux-acceptance.sh` & Runtime

1. **Strict Model-Source Environment Isolation (P0-1)**:
   - `base_env()` constructs a minimal whitelist environment (does **not** inherit `os.environ`), strips all 4 `YANHUO_*` provider override variables, third-party API keys, proxy variables, and `PYTHONOPTIMIZE`, redirects `HOME`/`XDG_*`/`YANHUO_CODER_HOME` to per-case temporary directories, and injects only the test-generated loopback `YANHUO_CODER_PROVIDERS_PATH`.
   - `ISO-01` validates `models --json` before any inference runs; if effective provider/baseUrl/source does not strictly match the active loopback mock, all inference cases are immediately `BLOCKED`.
   - `ISO-02` runs two concurrent loopback mock servers (target vs decoy) under conflicting overrides and asserts **0 requests** reach the decoy server.
2. **Linux Parent-Death Process-Group Supervision & SIGTERM Handling (P1-2)**:
   - `packages/tools/src/command.ts` wraps ordinary POSIX/Linux commands in a zero-dependency `/bin/sh` pipe-EOF supervisor inside the detached command process group (`detached: true`, handshake `"go\n"` before exec, watcher executes `kill -KILL -"$pgid"` upon parent EOF).
   - Real-machine `SIGKILL` tests (`REC-D2`, `PROC-SIGKILL-ACP`, `PROC-SIGKILL-CLI`) assert **before harness cleanup** that `SHELL`, `CHILD`, and `GRANDCHILD` all self-terminate (`3ms`, `0` survivors) and continuous disk writes freeze immediately.
   - `apps/cli/src/run.ts` and `interactive.ts` abort active turns cleanly on `SIGTERM` (`PROC-SIGTERM`, exit code `143`).
   - `PROC-ISOLATION` verifies terminating or cancelling one session never impacts another concurrent session; `PROC-BG-DISTINCTION` verifies explicit `background: true` tasks remain distinct from ordinary turn commands and stop via `background_tasks(stop)`.
3. **Python Optimization & Completeness Protection (P1-3)**:
   - Explicitly rejects caller `PYTHONOPTIMIZE` at the Bash boundary and verifies `__debug__ == True` and `sys.flags.optimize == 0` at Python startup (`DEP-02`).
   - Replaces all 203 removable `assert` statements with explicit `check()` runtime checks (`0` remaining `assert` statements, `266` explicit `check()` calls).
   - Enforces static registration of all 41 mandatory cases (`MANDATORY_CASES`); missing results are marked `NOT TESTED` and block overall `PASS`.
   - Preserves `PASS` / `FAIL` / `SKIPPED` / `BLOCKED` / `NOT TESTED` status vocabulary and redacted JSON reporting (`--report-json`, `--redact`).

---

## 3. Real Cloud Linux x64 Execution Evidence (2026-12-19)

- **Environment (redacted)**: `<redacted-host>`, `Ubuntu 24.04.5 LTS`, `Linux 6.18.0+ x86_64`, `glibc 2.39`, `uid=1000`, `python3 3.12.3`, `ldd` standard glibc only (`0` missing libraries).
- **Positive Suite (`--manifest --redact --report-json`)**: `PASS=41, FAIL=0, SKIPPED=0, BLOCKED=0, NOT TESTED=0` (`exit=0`), `84/84` tracked PIDs exited cleanly, zero lingering processes after `/tmp` cleanup.
- **Negative Suite (`NEG-01` ~ `NEG-11`, 12 runs)**: `12/12 PASS`, including external polluted-env decoy server receiving **`0`** requests (`NEG-08a`).
- **Preserved Redacted Machine-Readable Evidence**:
  - `../docs/yanhuo-coder-linux-reliability-report-20261219.json`
  - `../docs/yanhuo-coder-linux-reliability-negatives-20261219.json`
  - Full reliability report: `../docs/yanhuo-coder-linux-reliability-20261219.md`

---

## 4. Reproducible Commands

Build isolated candidate artifacts without touching `dist/`:

```sh
bun scripts/build.ts windows-x64 --out-dir dist-candidate-20261219
bun scripts/build.ts linux-x64 --out-dir dist-candidate-20261219
bun scripts/build.ts linux-arm64 --out-dir dist-candidate-20261219
```

Run full Windows test suite (including real Paradev `AcpAdapter`) against candidate EXE:

```sh
TERM=xterm-256color \
YANHUO_REQUIRE_REAL_ACP_CLIENT=1 \
YANHUO_BINARY_DIST_DIR=dist-candidate-20261219 \
YANHUO_ACP_BINARY=dist-candidate-20261219/windows-x64/yanhuo.exe \
bun test
```

Run full real-machine Linux acceptance on a Linux x64 or arm64 host:

```sh
bash scripts/linux-acceptance.sh \
  --manifest /path/to/build-manifest.json \
  --report-json /tmp/yanhuo-linux-report.json \
  --redact \
  /path/to/yanhuo
```

Verify fail-closed behavior under optimized Python or missing dependencies:

```sh
PYTHONOPTIMIZE=1 bash scripts/linux-acceptance.sh --manifest /path/to/build-manifest.json /path/to/yanhuo
# Expected: exit code 3, OVERALL VERDICT: BLOCKED

bash scripts/linux-acceptance.sh --python /nonexistent/python3 --manifest /path/to/build-manifest.json /path/to/yanhuo
# Expected: exit code 3, OVERALL VERDICT: BLOCKED
```

---

## 5. Remote Takeover Readiness Boundaries (Levels 1–5)

| Level | Definition | Current Status |
| --- | --- | --- |
| Level 1 | Linux native CLI executes natively | **`PASS`** (`linux-x64` real machine; `linux-arm64` `NOT TESTED`) |
| Level 2 | Linux native CLI ACP v2 service communicates & handles cancel/recovery/permissions/process supervision | **`PASS`** (`linux-x64` real machine, 41/41 + 12/12 negatives) |
| Level 3 | Remote Host Service launches Linux CLI and completes ACP (plus cgroup/scope hard containment & UI-disconnect decoupling) | **`BLOCKED` / `NOT TESTED`** (Host Service under active work by desktop/Host Agent; not deployed on test VM) |
| Level 4 | Windows Desktop IDE controls Linux CLI over real remote connection | **`BLOCKED` / `NOT TESTED`** (depends on Level 3 + desktop remote Host routing) |
| Level 5 | Bot controls the same Linux host over existing remote channel | **`BLOCKED` / `NOT TESTED`** (no `hostd`/`relayd`/Bot runtime connected to this cloud Linux host) |
