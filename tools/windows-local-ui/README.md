# windows-local-ui (WLU) harness

End-to-end acceptance harness for the **packaged** YanhuoRemote Windows desktop
build. It drives the real Electron UI over CDP — mouse clicks, keyboard input,
native file-dialog automation — and uses host-service APIs and the filesystem
only for **independent verification**, never as a substitute for UI interaction.

## What it proves

| phase | what is exercised through the real UI | independent verification |
| --- | --- | --- |
| setup | — | no foreign owner of control port 4881; isolated HOME |
| launch / authenticity | packaged `YanhuoRemote.exe` boots from `release/win-unpacked` | renderer is `file://` inside `app.asar`; controld binary sha256 matches the RC build artifact |
| signin | the packaged production sign-in UI only offers external browser OAuth, which cannot run offline — the harness signs in through the controld password API and persists the token through the app's **own** `electronTRPC` `auth.persistToken` bridge (the same mechanism the app's dev sign-in uses); session recovery, navigation and shell rendering then happen in the real UI | authenticated shell (env switcher) reached; host token exists in the isolated profile |
| importProjects | `打开项目` clicked; **native common-item-dialog** folder picker automated for: plain repo, `中文路径项目`, `spaced path project`, empty repo (git-init confirm dialog accepted), duplicate-name dirs `dupname-a`/`dupname-b`, re-import of an already-imported repo | `project.list` rows on the host; worktree creation for each project through the new-workspace composer surface |
| fileOps | file tree click-open, in-editor type + Ctrl+S save, Chinese file (`文档/设计.md`), leading-space filename, multi-tab, workspace switch/restore, context-menu `新建文件` / `重命名` | bytes on disk in the **worktree**; original repo untouched; out-of-band file appears in tree |
| gitOps | Changes pane row click | `git status`/`branch`/`worktree list` ground truth in the worktree; branch matches; worktree registered in the main repo |
| terminal | xterm typing incl. CJK, multi-line `&` chains, Ctrl+C interrupt of `ping -t`, close/reopen, second terminal | probe files written by the shell land in the worktree with byte-exact (GBK) content; host terminal session lifecycle matches UI |
| coder | agent picker → Yanhuo Coder, model picker → loopback `mock-model-v3`, chat send, streaming reply, second turn memory | host `chat-v3` session row exists; mock server saw the request; agent process identified in the host-service process tree |
| coderToolTests | permission mode switched to `请求批准` through the composer mode picker; `write_file` **Allow once** / **Deny** / `run_command` approval clicked in the transcript; streaming cancelled with the real stop button | allowed file exists with exact content; denied file absent; sysinfo probe files (cwd + CJK) byte-exact after GBK decode; tick stream frozen after cancel |
| relaunch | app process killed and relaunched | authenticated shell without sign-in; projects/workspaces/chat sessions persisted; pre-kill transcript visible again in the UI |

## Loopback model provider

`wlu-mock-model-server.mjs` is an OpenAI-compatible SSE server on 127.0.0.1. The
harness writes a `providers.json` into the isolated profile so the builtin
Yanhuo Coder engine talks only to it. The mock keys behaviour off the first user
message: `REMEMBER <token>` memory probes, `ACTION_WRITE_ALLOW/DENY` (write_file
tool calls), `ACTION_SYSINFO <stem>` (run_command printing sysinfo and writing
cwd/CJK probe files), `ACTION_SLOW_STREAM` (cancellable tick stream). Every
request is logged to `mock-model-requests.jsonl` in the evidence dir.

## Requirements

- Windows 10/11 with PowerShell (the native folder picker is driven through a
  UIAutomation script — `wlu-folder-dialog.ps1`).
- The packaged desktop build tree (default: RC-B3 cache under
  `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222` in the final run, override
  with `WLU_RC_DIR` or `WLU_PACKAGED_EXE`).
- Node 22+ (uses the built-in WebSocket client).

## Running

```bash
node wlu-harness.mjs                 # full suite (~4 minutes)
node wlu-harness.mjs --phases terminal,coder   # subset
```

Environment knobs (see `wlu-util.mjs`):

- `WLU_RC_DIR` / `WLU_PACKED_EXE` / `WLU_CONTROLD_EXE` — build under test
- `WLU_TEST_ROOT` — isolated HOME root (default `%LOCALAPPDATA%\YanhuoRcCWindowsUI`)
- `WLU_EVIDENCE_DIR` / `WLU_EVIDENCE_RUN_DIR` — evidence output location
- `WLU_CDP_PORT` / `WLU_MOCK_PORT` — port bases (auto-incremented when busy)
- `WLU_RUN_ID` — fixed run id (random otherwise)

Evidence lands in `docs/rc-c-final-evidence/windows-local-ui-dev/run-<id>/`:
`wlu-report.json` (structured per-step evidence), `harness-log.jsonl`,
`mock-model-requests.jsonl`, `screenshots/*.jpg`.

## Product facts the harness relies on (verified during development)

- The control-plane port is hardcoded to **4881** inside the packaged build.
- The builtin engine is `resources/bin/yanhuo-coder-acp.mjs`, launched with the
  Electron binary as Node — no external `yanhuo.exe` is expected.
- Since RC-C3 that engine runs `run_command` through **powershell.exe**
  (`-NoProfile -ExecutionPolicy Bypass -Command`) with an explicit UTF-8
  output-encoding prefix, matching the standalone Yanhuo CLI. CJK console output
  must therefore remain readable in the transcript; the harness still verifies
  cwd/CJK byte-exactly through independent probe files.
- PowerShell redirection targets in mock-generated commands use bare relative
  filenames so the probe stays inside the worktree and remains shell-simple.
- `Page.captureScreenshot` can stall for minutes once several canvas-heavy
  editors/terminals are open — all captures are time-boxed and retried.
- Chats start in the agent's full-access mode (`bypassPermissions`); the
  approval tests first switch the composer to `请求批准` through the real mode
  picker.
- The mode picker (and other dropdowns) are **Radix `DropdownMenu`s whose
  triggers open on `pointerdown`, not `click`** — a bare in-page
  `element.click()` never opens them, while coordinate clicks race layout
  shifts. The harness dispatches a full in-page pointer sequence
  (pointerdown/mousedown/pointerup/mouseup/click — Radix does not check
  `isTrusted`) and verifies every step, with fresh-coordinate CDP input as
  fallback.
- The Changes pane renders inline diff previews inside **`<diffs-container>`
  shadow roots** — `document.body.innerText` never contains diff content, so
  diff verification must query `container.shadowRoot.textContent` directly.
- The terminal uses xterm.js with the **WebGL addon**: glyphs are
  GPU-rasterized and no text exists in the DOM (`rowsTextLen: 0` with a canvas
  present). Machine verification goes through the host PTY transcript; visual
  verification is the screenshot.
- Chat session tabs restore after relaunch titled by their first message — the
  transcript-restoration check activates the `REMEMBER…` tab rather than
  assuming the active tab is the right one.
