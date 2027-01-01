# Yanhuo Coder (v0.3.0)

Yanhuo Coder is an independent coding-agent CLI with a shared Agent Core, native ACP v1/v2 stdio server, interactive TUI, local session persistence, workspace tools, permissions, context compaction, subagents, stdio & Streamable HTTP MCP, Skills, Hooks, Memory, and an embeddable SDK/runtime. v0.3.0 adds the session daemon (multi-client attach, approval fanout, idempotent prompts), mid-turn steering, turn workspace checkpoints/rewind, incremental ACP v2 resume, MCP SSE/circuit-breaker hardening, layered token estimation with budget-aligned output folding, and Windows process-tree hardening.

## Quick start

```sh
bun install
bun run typecheck
bun run test
bun run build
```

Full v0.3.0 verification commands:

```sh
bun run test:unit
bun run test:integration
bun run test:acp
bun run test:binary
bun run test:context
bun run test:recovery
bun run test:permissions
bun run test:subagents
bun run benchmark
bun run benchmark:performance
bun run acceptance
```

`bun run acceptance` typechecks, rebuilds the host platform binary, runs the full test suite (`TERM=xterm-256color` + `TERM=dumb` render check + 100-round context stress + mock coding benchmark A–G), copies the binary & JS bundle to an isolated directory for smoke tests, verifies zero source drift, and writes `dist/acceptance-report.json`.

## Run from source or compiled binary

```sh
bun apps/cli/src/main.ts --version
bun apps/cli/src/main.ts run "inspect this project" --cwd .
bun apps/cli/src/main.ts acp
```

Windows standalone binary:

```powershell
dist\windows-x64\yanhuo.exe --version
dist\windows-x64\yanhuo.exe run "inspect this project" --cwd .
dist\windows-x64\yanhuo.exe acp
```

## Install, PATH registration, and uninstall

Default install location matches desktop IDE auto-discovery:
- Windows: `%USERPROFILE%\.yanhuo-coder\bin\yanhuo.exe`
- Linux / macOS: `~/.yanhuo-coder/bin/yanhuo`

Built-in CLI commands (supports `--bin-dir <dir>`, `--no-path`, `--dry-run`, `--json`):

```sh
# Install compiled binary and register PATH
yanhuo install
yanhuo install --dry-run
yanhuo install --bin-dir /custom/bin --no-path

# Remove installed binary and clean PATH registration
yanhuo uninstall
```

Standalone installer scripts:

```powershell
# Windows (idempotently updates User PATH and broadcasts WM_SETTINGCHANGE)
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall
```

```sh
# Linux / macOS (idempotently updates ~/.zshrc, ~/.bashrc, or ~/.profile)
sh scripts/install.sh
sh scripts/install.sh --uninstall
```

## Configuration directory (`YANHUO_CODER_HOME` / `--home`)

Precedence:
1. `--home <dir>` CLI flag
2. `YANHUO_CODER_HOME` environment variable
3. `~/.yanhuo-coder` (resolved via `USERPROFILE` / `HOME` / `os.homedir()`)

Run `yanhuo doctor` to inspect config directory state (existing vs first-run initialized), PATH registration, providers, and session store health.

## Build artifacts (v0.3.0)

Each build target writes its own per-target manifest (`dist/<target>/build-manifest.json`) and updates the aggregated `dist/build-manifest.json`:

| Command | Artifact | Current validation |
|---|---|---|
| `bun run build:windows` | `dist/windows-x64/yanhuo.exe` | `PASS` — PE32+ x64 verified; isolated smoke, ACP binary, real `paradev-build` `AcpAdapter`, `probeYanhuoCoderCli`, and 6-scenario ConPTY verified |
| `bun run build:linux` | `dist/linux-x64/yanhuo` | `PASS` — ELF64 x86-64 / SHA-256 verified; real Ubuntu 22.04.5 LTS x86_64 7/7 `linux-acceptance.sh` verified |
| `bun run build:linux-arm64` | `dist/linux-arm64/yanhuo` | Cross-compile & ELF64 aarch64 / SHA-256 `PASS`; real arm64 Linux kernel run `NOT TESTED` |
| `bun run build:macos-arm64` | `dist/darwin-arm64/yanhuo` | Target configured; macOS runtime verification `NOT TESTED` |
| `bun run build:macos-x64` | `dist/darwin-x64/yanhuo` | Target configured; macOS runtime verification `NOT TESTED` |
| any build target | `dist/bundle/yanhuo.mjs` | Node.js & Bun ESM bundle (`#!/usr/bin/env node`), smoke-tested with `node` during build and acceptance |

## Real-model validation (locked by default)

Real provider calls require explicit opt-in because they can consume paid quota:

```sh
bun run acceptance:real-model -- --yes --model "<providerId>::<modelId>" --max-steps 8 --max-total-tokens 40000
bun run benchmark -- --mode real --yes --model "<providerId>::<modelId>" --report dist/coding-benchmark-real-report.json
```

Do not describe mock-model acceptance as real-model acceptance.

## Documentation

- `docs/v0.2.0-changelog.md`
- `docs/v0.2.0-acceptance.md`
- `docs/real-model-compatibility.md`
- `docs/coding-benchmark.md`
- `docs/performance-benchmark.md`
- `docs/context-stress-test.md`
- `docs/terminal-acceptance.md`
- `docs/binary-acp-compatibility.md`
- `docs/linux-acceptance.md`
- `docs/desktop-integration-readiness.md`
- `docs/remaining-issues.md`
- `docs/architecture.md` / `docs/acp-compatibility.md`
