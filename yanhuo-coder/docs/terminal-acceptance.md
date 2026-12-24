# Terminal & TUI Acceptance Report (v0.2.0)

Overall Status: `PASS`

## 1. `TERM=dumb` vs `TERM=xterm-256color` Automated Matrix

The 3 `TERM=dumb` rendering failures reported in the 2026-12-19 independent check were diagnosed as test environment coupling (rich-mode tests implicitly inherited `process.env.TERM` instead of declaring rich terminal capabilities, while real `TERM=dumb` correctly fell back to ASCII). Fixed in `apps/cli/src/render/terminal.ts`, `apps/cli/src/render.ts`, and `tests/unit/render.test.ts` without forcing Unicode on low-capability terminals.

| Environment | Command | Result | Details |
|---|---|---|---|
| `TERM=xterm-256color` | `TERM=xterm-256color YANHUO_REQUIRE_REAL_ACP_CLIENT=1 bun run test` | `PASS` | 405 pass, 0 fail, 3,700 assertions (28 files) |
| `TERM=dumb` | `TERM=dumb YANHUO_REQUIRE_REAL_ACP_CLIENT=1 bun run test` | `PASS` | 405 pass, 0 fail, 3,700 assertions (28 files) |
| `TERM=dumb NO_COLOR=1` | `TERM=dumb NO_COLOR=1 bun test tests/unit/render.test.ts` | `PASS` | 77 pass, 0 fail, 1,354 assertions |
| `TERM=xterm-256color NO_COLOR=1` | `TERM=xterm-256color NO_COLOR=1 bun test tests/unit/render.test.ts` | `PASS` | 77 pass, 0 fail, 1,354 assertions |
| TUI unit suite | `bun test tests/unit/cli-tui.test.ts` | `PASS` | 16 pass, 0 fail (picker, `/model`, 23 slash commands, `/diff`, `@`, status bar) |

## 2. TUI Improvements Delivered in v0.2.0

1. **Interactive `/model` Selector (`apps/cli/src/picker.ts`)**:
   - Up/Down/PageUp/PageDown/Home/End navigation, live English & Chinese fuzzy search, Enter confirm, Esc cancel, provider grouping, recent-models group persisted to `ui.recentModels`, context window / tool support / reasoning effort badges, viewport scrolling, no alternate screen buffer (preserves native terminal scrollback), and clean numeric/search fallback for non-TTY / piped / `TERM=dumb`.
2. **Slash Command Menu & `/diff` (`apps/cli/src/picker.ts`, `apps/cli/src/interactive.ts`)**:
   - Single-source registry of all 23 commands (`/help`, `/model`, `/models`, `/provider`, `/effort`, `/permissions`, `/status`, `/context`, `/compact`, `/usage`, `/clear`, `/sessions`, `/resume`, `/fork`, `/memory`, `/skills`, `/mcp`, `/agents`, `/tasks`, `/diff`, `/init`, `/doctor`, `/exit`) with concise Chinese descriptions and interactive `/` menu in TTY.
   - Implemented `/diff` supporting tracked `git diff`, staged diff, untracked Chinese filenames, non-git workspaces, and bounded truncation.
3. **`@` File Completion & Safe Expansion (`apps/cli/src/picker.ts`)**:
   - Supports Chinese filenames, quoted/escaped space paths, subdirectories, fuzzy matching, `.gitignore` rules (including `!` negation), and large-repo capping.
   - Strictly blocks sensitive files (`.env*`, `*.pem`, `*.key`, credentials, `.ssh/*`), symlinks escaping workspace, binary files, and oversized files.
4. **Tool Execution Display & Adaptive Status Bar (`apps/cli/src/render.ts`, `apps/cli/src/render/diff.ts`)**:
   - Workspace-relative paths, tool status, duration, `+added/-deleted` diff stats, unified diff preview with truncation summary, and collapsed long tool output.
   - Single-line adaptive status bar showing model, reasoning effort, permission mode, context %, workspace, 5s-cached Git branch, active subagents/tasks, and current-turn token usage, dropping low-priority segments gracefully on narrow terminals.
5. **Windows ConPTY Readline Raw-Mode Bug Fix (`apps/cli/src/io.ts`)**:
   - Fixed `ConsolePrompter.detachInterface()` removing only our own `SIGINT`/`close` listeners instead of `rl.removeAllListeners("close")`, preventing duplicate `keypress` listeners and double-echo after exiting raw-mode pickers.

## 3. Real Windows ConPTY 6-Scenario Acceptance (`scripts/windows-pty-acceptance.py`)

Executed inside an isolated project venv (`.venv-pty` with `pywinpty==3.1.2`, zero global Python pollution) against **both** the TypeScript dev entry and the final compiled `0.2.0` Windows EXE (`dist/windows-x64/yanhuo.exe`):

| Scenario | Description | Source Mode | Compiled `yanhuo.exe` v0.2.0 | Key Post-Exit Assertions |
|---|---|---|---|---|
| 1. `input` | Chinese half-line Ctrl+C cancel + `/model` arrow/Esc raw-mode restore + clean exit | `PASS` (1.15s) | `PASS` (1.51s) | `model_requests=0`, cursor restored, no alternate screen leak, exit 0 |
| 2. `eof` | Ctrl+D EOF exits cleanly without extra Enter | `PASS` (0.65s) | `PASS` (0.57s) | `model_requests=0`, exit 0 |
| 3. `multiline` | Multi-line partial input Ctrl+C cancel without submission | `PASS` (1.06s) | `PASS` (0.80s) | `model_requests=0`, exit 0 |
| 4. `permission` | Ctrl+C during permission prompt cancels without approval | `PASS` (0.87s) | `PASS` (0.69s) | `accidental_write=false`, exit 0 |
| 5. `stream` | Ctrl+C during streaming model output cancels and returns to prompt | `PASS` (1.31s) | `PASS` (1.20s) | Clean cancellation, prompt recovers, exit 0 |
| 6. `tool` | Ctrl+C during long child command kills process tree cleanly | `PASS` (2.23s) | `PASS` (2.96s) | `child_pid=22480`, `orphan_alive=false` (Win32 `OpenProcess`/`GetExitCodeProcess`), exit 0 |
| **Total** | **6/6 Windows ConPTY scenarios** | **`PASS` (7.28s)** | **`PASS` (7.74s)** | **0 failures, 0 leaked raw mode, 0 orphans** |

Note: Interactive manual inspection in PowerShell / Windows Terminal GUI beyond automated ConPTY PTY harness was not separately recorded (`PARTIAL` only if counting manual visual sign-off; automated ConPTY PTY execution is `PASS` 6/6 on compiled `yanhuo.exe`).
