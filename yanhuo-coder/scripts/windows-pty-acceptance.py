#!/usr/bin/env python3
"""Real Windows ConPTY acceptance for the Yanhuo Coder interactive CLI.

This script is intentionally outside the bun unit suite because pywinpty is an
optional local acceptance dependency. It drives the real interactive process
through a Windows pseudo-terminal and sends real Ctrl+C, Ctrl+D, arrow-key,
and Esc key bytes.

Usage:
  .venv-pty/Scripts/python.exe scripts/windows-pty-acceptance.py
  .venv-pty/Scripts/python.exe scripts/windows-pty-acceptance.py --source
  .venv-pty/Scripts/python.exe scripts/windows-pty-acceptance.py --binary dist/windows-x64/yanhuo.exe

Requires: ./.venv-pty/Scripts/pip.exe install pywinpty
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

try:
    from winpty import PtyProcess
except ImportError:  # pragma: no cover - depends on local acceptance machine
    print("pywinpty is required. Install it in .venv-pty: ./.venv-pty/Scripts/pip.exe install pywinpty", file=sys.stderr)
    raise SystemExit(2)

ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[()#][0-2]|[=><])")


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text).replace("\r\n", "\n").replace("\r", "\n")


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        process_query_limited = 0x1000
        still_active = 259
        handle = ctypes.windll.kernel32.OpenProcess(process_query_limited, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == still_active
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def wait_pid_dead(pid: int, timeout: float = 3.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not is_pid_alive(pid):
            return True
        time.sleep(0.05)
    return not is_pid_alive(pid)


def sse_frame(payload: Any) -> str:
    return "data: " + json.dumps(payload, separators=(",", ":")) + "\n\n"


def text_sse(text: str, chunks: int = 4) -> list[str]:
    size = max(1, (len(text) + chunks - 1) // chunks)
    frames = [sse_frame({"choices": [{"delta": {"content": text[i * size:(i + 1) * size]}}]}) for i in range(chunks)]
    frames.append(sse_frame({"choices": [{"delta": {}}], "usage": {"prompt_tokens": 24, "completion_tokens": 8}}))
    frames.append("data: [DONE]\n\n")
    return frames


def tool_call_sse(name: str, arguments: dict[str, Any]) -> list[str]:
    encoded = json.dumps(arguments, separators=(",", ":"))
    frames = [sse_frame({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call-1", "function": {"name": name}}]}}]})]
    step = max(1, len(encoded) // 3)
    for index in range(0, len(encoded), step):
        frames.append(sse_frame({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": encoded[index:index + step]}}]}}]}))
    frames.append(sse_frame({"choices": [{"delta": {}}], "usage": {"prompt_tokens": 18, "completion_tokens": 6}}))
    frames.append("data: [DONE]\n\n")
    return frames


class MockModelServer:
    def __init__(self) -> None:
        outer = self
        self.requests: list[dict[str, Any]] = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:  # noqa: N802 - stdlib naming
                length = int(self.headers.get("content-length", "0"))
                raw = self.rfile.read(length).decode("utf-8", "replace")
                try:
                    body = json.loads(raw)
                except json.JSONDecodeError:
                    body = {}
                outer.requests.append({"path": self.path, "body": body})
                messages = body.get("messages") if isinstance(body, dict) else []
                text_blob = json.dumps(messages, ensure_ascii=False)
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("cache-control", "no-cache")
                self.end_headers()
                try:
                    if any(isinstance(message, dict) and message.get("role") == "tool" for message in messages or []):
                        self._write_frames(text_sse("tool result received"))
                    elif "slow stream" in text_blob:
                        for frame in text_sse("streaming partial answer that should be cancelled before tail marker", chunks=16):
                            self.wfile.write(frame.encode("utf-8"))
                            self.wfile.flush()
                            time.sleep(0.18)
                    elif "long command" in text_blob:
                        if os.name == "nt":
                            command = "powershell -NoProfile -Command \"$PID | Set-Content -Path 'child.pid' -NoNewline; Start-Sleep -Seconds 30\""
                        else:
                            command = "sh -c 'echo $$ > child.pid; sleep 30'"
                        self._write_frames(tool_call_sse("run_command", {"command": command, "timeout_ms": 30000}))
                    else:
                        self._write_frames(tool_call_sse("write_file", {"path": "permission-test.txt", "content": "must not exist\n"}))
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return

            def _write_frames(self, frames: list[str]) -> None:
                for frame in frames:
                    self.wfile.write(frame.encode("utf-8"))
                self.wfile.flush()

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self.server.server_address[1])
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class PtyHarness:
    def __init__(self, command: list[str], cwd: Path, env: dict[str, str]) -> None:
        self.process = PtyProcess.spawn(command, cwd=str(cwd), env=env)
        self.process.fileobj.settimeout(0.06)
        self.transcript = ""
        self.full_raw = ""

    def read_some(self) -> str:
        try:
            chunk = self.process.read(4096)
            if chunk:
                self.full_raw += chunk
            return chunk
        except socket.timeout:
            return ""
        except EOFError:
            return ""

    def wait_for(self, needle: str, timeout: float = 15.0) -> str:
        deadline = time.time() + timeout
        while time.time() < deadline:
            self.transcript += self.read_some()
            if needle in strip_ansi(self.transcript):
                matched = self.transcript
                self.transcript = ""
                return matched
            if not self.process.isalive():
                self.transcript += self.read_some()
                raise AssertionError(
                    f"process exited while waiting for {needle!r}; transcript tail:\n{strip_ansi(self.transcript)[-2500:]}"
                )
        raise AssertionError(f"timed out waiting for {needle!r}; transcript tail:\n{strip_ansi(self.transcript)[-2500:]}")

    def write(self, text: str) -> None:
        self.process.write(text)

    def wait_exit(self, timeout: float = 15.0) -> int | None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            self.transcript += self.read_some()
            if not self.process.isalive():
                # Drain any final buffered bytes.
                for _ in range(3):
                    tail = self.read_some()
                    if not tail:
                        break
                    self.transcript += tail
                return self.process.exitstatus
            time.sleep(0.03)
        raise AssertionError(f"process did not exit within {timeout}s; transcript tail:\n{strip_ansi(self.transcript)[-2500:]}")

    def assert_terminal_restored(self) -> None:
        # Must never enter alternate screen buffer and must restore cursor if hidden.
        if "\x1b[?1049h" in self.full_raw:
            raise AssertionError("CLI unexpectedly entered alternate screen buffer")
        hides = self.full_raw.count("\x1b[?25l")
        shows = self.full_raw.count("\x1b[?25h")
        if hides > 0 and shows < hides:
            raise AssertionError(f"cursor hide/show imbalance (hides={hides}, shows={shows})")

    def terminate(self) -> None:
        if self.process.isalive():
            self.process.terminate()
            deadline = time.time() + 5.0
            while time.time() < deadline and self.process.isalive():
                time.sleep(0.05)
        if self.process.isalive():
            pid = getattr(self.process, "pid", None)
            if pid:
                if os.name == "nt":
                    subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(int(pid))],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        check=False,
                    )
                else:
                    try:
                        os.kill(int(pid), 9)
                    except OSError:
                        pass
                deadline = time.time() + 3.0
                while time.time() < deadline and self.process.isalive():
                    time.sleep(0.05)
        try:
            self.process.close(force=True)
        except Exception:
            pass


def write_config(home: Path, base_url: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    config = {
        "version": 3,
        "active": {"providerId": "mock", "model": "m", "reasoningEffort": "medium"},
        "providers": [{
            "id": "mock",
            "name": "Mock Provider",
            "protocol": "openai-chat",
            "baseUrl": base_url,
            "apiKey": "test-key",
            "maxRetries": 0,
            "models": [
                {"id": "m", "contextWindow": 128000, "maxOutputTokens": 4096, "supportsReasoning": True, "supportsTools": True},
                {"id": "m-alt", "contextWindow": 64000, "maxOutputTokens": 4096, "supportsReasoning": True, "supportsTools": True},
            ],
        }],
        "mcpServers": {},
        "permissionDefaults": {"mode": "default", "allow": [], "deny": [], "ask": []},
        "hooks": [],
        "memory": {"enabled": False, "projectFiles": False},
        "trustedProjects": [],
        "ui": {"theme": "system", "showReasoning": False},
    }
    (home / "config.json").write_text(json.dumps(config), encoding="utf-8")


def latest_source_mtime(root: Path) -> float:
    cli_src = root / "apps" / "cli" / "src"
    newest = 0.0
    if cli_src.exists():
        for file in cli_src.rglob("*.ts"):
            try:
                newest = max(newest, file.stat().st_mtime)
            except OSError:
                continue
    return newest


def target_command(args: argparse.Namespace, root: Path) -> tuple[list[str], str]:
    if args.source:
        bun = args.bun or os.environ.get("BUN_EXECUTABLE") or "bun"
        return [bun, str(root / "apps" / "cli" / "src" / "main.ts")], "source"
    if args.binary:
        binary = Path(args.binary)
        if not binary.exists():
            raise SystemExit(f"binary does not exist: {binary}; run bun run build:windows first or pass --source")
        return [str(binary.resolve())], "binary"
    default_binary = root / "dist" / "windows-x64" / "yanhuo.exe"
    if default_binary.exists() and default_binary.stat().st_mtime >= latest_source_mtime(root):
        return [str(default_binary.resolve())], "binary"
    bun = args.bun or os.environ.get("BUN_EXECUTABLE") or "bun"
    return [bun, str(root / "apps" / "cli" / "src" / "main.ts")], "source"


STRIPPED_PROVIDER_ENV_KEYS = (
    "YANHUO_CODER_PROVIDERS",
    "YANHUO_CODER_PROVIDERS_PATH",
    "YANHUO_MODEL_PROXY_PROVIDERS",
    "YANHUO_MODEL_PROXY_PROVIDERS_PATH",
    "YANHUO_PROVIDERS_REVISION",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "DASHSCOPE_API_KEY",
    "MOONSHOT_API_KEY",
    "ZHIPU_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
)


def build_isolated_env(home: Path, user_home: Path) -> dict[str, str]:
    env = dict(os.environ)
    for key in STRIPPED_PROVIDER_ENV_KEYS:
        env.pop(key, None)
    env["NO_COLOR"] = "1"
    env["TERM"] = "xterm-256color"
    env["YANHUO_CODER_HOME"] = str(home)
    env["HOME"] = str(user_home)
    env["USERPROFILE"] = str(user_home)
    return env


def verify_isolated_mock_provider(args: argparse.Namespace, root: Path, model: MockModelServer) -> None:
    scratch = Path(tempfile.mkdtemp(prefix="yc-pty-isolation-"))
    try:
        home = scratch / "home"
        user_home = scratch / "user-home"
        workspace = scratch / "workspace"
        user_home.mkdir(parents=True, exist_ok=True)
        workspace.mkdir(parents=True, exist_ok=True)
        write_config(home, model.base_url)
        env = build_isolated_env(home, user_home)
        cmd, _mode = target_command(args, root)
        proc = subprocess.run(
            cmd + ["providers", "--json", "--home", str(home), "--cwd", str(workspace)],
            cwd=str(workspace),
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"pre-inference provider check failed (rc={proc.returncode}): {proc.stderr.strip()}")
        parsed = json.loads(proc.stdout)
        providers = parsed.get("providers") if isinstance(parsed, dict) else None
        if not isinstance(providers, list) or len(providers) != 1:
            raise RuntimeError(f"expected exactly 1 isolated mock provider, got: {providers!r}")
        first = providers[0]
        if first.get("id") != "mock" or first.get("baseUrl") != model.base_url:
            raise RuntimeError(f"provider isolation mismatch: got id={first.get('id')!r}, baseUrl={first.get('baseUrl')!r}, expected {model.base_url!r}")
    finally:
        cleanup_scratch(scratch)


def spawn_cli(args: argparse.Namespace, root: Path, model: MockModelServer) -> tuple[PtyHarness, Path, Path]:
    scratch = Path(tempfile.mkdtemp(prefix="yc-pty-acceptance-"))
    try:
        home = scratch / "home"
        user_home = scratch / "user-home"
        workspace = scratch / "workspace"
        user_home.mkdir(parents=True, exist_ok=True)
        workspace.mkdir(parents=True, exist_ok=True)
        write_config(home, model.base_url)
        env = build_isolated_env(home, user_home)
        cmd, _mode = target_command(args, root)
        command = cmd + ["--home", str(home), "--cwd", str(workspace)]
        return PtyHarness(command, root, env), scratch, workspace
    except BaseException:
        cleanup_scratch(scratch)
        raise


def cleanup_scratch(scratch: Path) -> None:
    """Remove a scratch dir this run created, retrying while Windows handles close."""
    for attempt in range(30):
        if not scratch.exists():
            return
        try:
            shutil.rmtree(scratch)
            return
        except FileNotFoundError:
            return
        except OSError:
            if attempt == 29:
                shutil.rmtree(scratch, ignore_errors=True)
                if scratch.exists():
                    print(f"WARNING: failed to remove scratch dir {scratch}", file=sys.stderr)
                return
            time.sleep(0.2)


def scenario_halfline_and_exit(args: argparse.Namespace, root: Path, model: MockModelServer) -> dict[str, Any]:
    started = time.time()
    requests_before = len(model.requests)
    pty, scratch, _workspace = spawn_cli(args, root, model)
    try:
        pty.wait_for("yanhuo:")
        pty.write("/status\r")
        pty.wait_for("state: idle")
        pty.write("中文未提交")
        time.sleep(0.2)
        pty.write("\x03")
        pty.wait_for("[input cancelled]")
        if not pty.process.isalive():
            raise AssertionError("Ctrl+C with a partial line terminated the process")
        pty.wait_for("yanhuo:")
        # Verify interactive /model picker arrow-down + Esc inside ConPTY restores raw mode cleanly.
        pty.write("/model\r")
        pty.wait_for("选择模型", timeout=15)
        pty.write("\x1b[B")
        time.sleep(0.08)
        pty.write("\x1b")
        pty.wait_for("Kept current model: mock::m", timeout=15)
        pty.wait_for("yanhuo:")
        # Verify cooked/readline prompt still functions cleanly after picker + half-line cancel.
        pty.write("/status\r")
        pty.wait_for("model: mock::m", timeout=15)
        pty.wait_for("yanhuo:")
        # Empty-prompt Ctrl+C must exit immediately with status 0 and no extra Enter.
        pty.write("\x03")
        status = pty.wait_exit()
        if status != 0:
            raise AssertionError(f"expected clean exit 0 after empty-prompt Ctrl+C, got {status}")
        if len(model.requests) != requests_before:
            raise AssertionError(f"half-line Chinese input was unexpectedly submitted ({len(model.requests) - requests_before} request(s))")
        pty.assert_terminal_restored()
    finally:
        pty.terminate()
        cleanup_scratch(scratch)
    elapsed = round(time.time() - started, 2)
    print(f"PASS [1/6] Chinese half-line Ctrl+C cancel + /model arrow/Esc + clean exit ({elapsed}s)")
    return {"scenario": "input", "status": "pass", "duration_s": elapsed, "model_requests": 0, "exit_code": 0}


def scenario_ctrl_d_eof(args: argparse.Namespace, root: Path, model: MockModelServer) -> dict[str, Any]:
    started = time.time()
    requests_before = len(model.requests)
    pty, scratch, _workspace = spawn_cli(args, root, model)
    try:
        pty.wait_for("yanhuo:")
        pty.write("\x04")
        status = pty.wait_exit()
        if status != 0:
            raise AssertionError(f"expected clean exit 0 after Ctrl+D, got {status}")
        if len(model.requests) != requests_before:
            raise AssertionError("Ctrl+D unexpectedly submitted a model request")
        pty.assert_terminal_restored()
    finally:
        pty.terminate()
        cleanup_scratch(scratch)
    elapsed = round(time.time() - started, 2)
    print(f"PASS [2/6] Ctrl+D EOF exits cleanly without extra Enter ({elapsed}s)")
    return {"scenario": "eof", "status": "pass", "duration_s": elapsed, "model_requests": 0, "exit_code": 0}


def scenario_multiline_cancel(args: argparse.Namespace, root: Path, model: MockModelServer) -> dict[str, Any]:
    started = time.time()
    requests_before = len(model.requests)
    pty, scratch, _workspace = spawn_cli(args, root, model)
    try:
        pty.wait_for("yanhuo:")
        pty.write("first line\\\r")
        pty.wait_for("...")
        pty.write("second line not submitted")
        time.sleep(0.2)
        pty.write("\x03")
        pty.wait_for("[input cancelled]")
        if not pty.process.isalive():
            raise AssertionError("multiline Ctrl+C terminated the process")
        pty.wait_for("yanhuo:")
        pty.write("/status\r")
        pty.wait_for("state: idle", timeout=15)
        pty.wait_for("yanhuo:")
        pty.write("\x03")
        status = pty.wait_exit()
        if status != 0:
            raise AssertionError(f"process did not exit cleanly after multiline cancellation (got {status})")
        if len(model.requests) != requests_before:
            raise AssertionError(f"multiline partial input was unexpectedly submitted ({len(model.requests) - requests_before} request(s))")
        pty.assert_terminal_restored()
    finally:
        pty.terminate()
        cleanup_scratch(scratch)
    elapsed = round(time.time() - started, 2)
    print(f"PASS [3/6] Multi-line partial input Ctrl+C cancel without submission ({elapsed}s)")
    return {"scenario": "multiline", "status": "pass", "duration_s": elapsed, "model_requests": 0, "exit_code": 0}


def scenario_permission_cancel(args: argparse.Namespace, root: Path, model: MockModelServer) -> dict[str, Any]:
    started = time.time()
    pty, scratch, workspace = spawn_cli(args, root, model)
    try:
        pty.wait_for("yanhuo:")
        pty.write("create permission-test.txt\r")
        pty.wait_for("permission choice", timeout=15)
        pty.write("\x03")
        pty.wait_for("cancelling current turn", timeout=15)
        pty.wait_for("yanhuo:", timeout=15)
        if (workspace / "permission-test.txt").exists():
            raise AssertionError("permission cancellation unexpectedly approved and wrote permission-test.txt")
        pty.write("/status\r")
        pty.wait_for("state: cancelled", timeout=15)
        pty.wait_for("yanhuo:")
        if not pty.process.isalive():
            raise AssertionError("process exited instead of returning to interactive state after permission cancellation")
        pty.write("\x03")
        status = pty.wait_exit()
        if status != 0:
            raise AssertionError(f"process did not exit cleanly after permission cancellation scenario (got {status})")
        pty.assert_terminal_restored()
    finally:
        pty.terminate()
        cleanup_scratch(scratch)
    elapsed = round(time.time() - started, 2)
    print(f"PASS [4/6] Ctrl+C during permission prompt cancels without accidental approval ({elapsed}s)")
    return {"scenario": "permission", "status": "pass", "duration_s": elapsed, "accidental_write": False, "exit_code": 0}


def scenario_stream_cancel(args: argparse.Namespace, root: Path, model: MockModelServer) -> dict[str, Any]:
    started = time.time()
    pty, scratch, _workspace = spawn_cli(args, root, model)
    try:
        pty.wait_for("yanhuo:")
        pty.write("slow stream\r")
        pty.wait_for("streaming partial", timeout=15)
        pty.write("\x03")
        pty.wait_for("cancelling current turn", timeout=15)
        post_cancel = pty.wait_for("yanhuo:", timeout=15)
        if "before tail marker" in strip_ansi(post_cancel):
            raise AssertionError("stream ran to tail marker instead of cancelling early")
        if not pty.process.isalive():
            raise AssertionError("process exited during streaming cancellation")
        pty.write("/status\r")
        pty.wait_for("state: cancelled", timeout=15)
        pty.wait_for("yanhuo:")
        pty.write("\x03")
        status = pty.wait_exit()
        if status != 0:
            raise AssertionError(f"process did not exit cleanly after stream cancellation (got {status})")
        pty.assert_terminal_restored()
    finally:
        pty.terminate()
        cleanup_scratch(scratch)
    elapsed = round(time.time() - started, 2)
    print(f"PASS [5/6] Ctrl+C during streaming model output cancels and returns to prompt ({elapsed}s)")
    return {"scenario": "stream", "status": "pass", "duration_s": elapsed, "exit_code": 0}


def scenario_tool_cancel(args: argparse.Namespace, root: Path, model: MockModelServer) -> dict[str, Any]:
    started = time.time()
    pty, scratch, workspace = spawn_cli(args, root, model)
    child_pid: int | None = None
    try:
        pty.wait_for("yanhuo:")
        pty.write("long command\r")
        pty.wait_for("permission choice", timeout=15)
        pty.write("allow once\r")

        # Wait deterministically for the child command to start and write its PID file.
        pid_file = workspace / "child.pid"
        pid_deadline = time.time() + 10.0
        while time.time() < pid_deadline:
            if pid_file.exists():
                raw_pid = pid_file.read_text(encoding="utf-8").strip()
                if raw_pid.isdigit():
                    child_pid = int(raw_pid)
                    break
            pty.transcript += pty.read_some()
            time.sleep(0.05)
        if child_pid is None:
            raise AssertionError(
                f"long-running child command never wrote child.pid; transcript tail:\n{strip_ansi(pty.transcript)[-2000:]}"
            )

        pty.write("\x03")
        pty.wait_for("cancelling current turn", timeout=15)
        pty.wait_for("yanhuo:", timeout=15)
        if not pty.process.isalive():
            raise AssertionError("process exited during tool cancellation")
        if not wait_pid_dead(child_pid, timeout=4.0):
            raise AssertionError(f"orphan child process still alive after tool cancellation (pid={child_pid})")
        pty.write("/status\r")
        pty.wait_for("state: cancelled", timeout=15)
        pty.wait_for("yanhuo:")
        pty.write("\x03")
        status = pty.wait_exit()
        if status != 0:
            raise AssertionError(f"process did not exit cleanly after tool cancellation (got {status})")
        if is_pid_alive(child_pid):
            raise AssertionError(f"orphan child process still alive after CLI exit (pid={child_pid})")
        pty.assert_terminal_restored()
    finally:
        pty.terminate()
        if child_pid and is_pid_alive(child_pid) and os.name == "nt":
            os.system(f"taskkill /F /T /PID {child_pid} >NUL 2>&1")
        cleanup_scratch(scratch)
    elapsed = round(time.time() - started, 2)
    print(f"PASS [6/6] Ctrl+C during long command kills child pid={child_pid} with zero orphans ({elapsed}s)")
    return {"scenario": "tool", "status": "pass", "duration_s": elapsed, "child_pid": child_pid, "orphan_alive": False, "exit_code": 0}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", default=None, help="explicit path to compiled CLI binary")
    parser.add_argument("--source", action="store_true", help="run the bun TypeScript entry instead of a compiled binary")
    parser.add_argument("--bun", default=None, help="path to bun when --source is used")
    parser.add_argument("--scenario", choices=["all", "input", "eof", "multiline", "permission", "stream", "tool"], default="all")
    parser.add_argument("--json-out", default=None, help="optional path to save concise JSON summary")
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[1]
    _cmd, target_mode = target_command(args, root)
    model = MockModelServer()
    started = time.time()
    results: list[dict[str, Any]] = []
    try:
        verify_isolated_mock_provider(args, root, model)
        scenarios = {
            "input": scenario_halfline_and_exit,
            "eof": scenario_ctrl_d_eof,
            "multiline": scenario_multiline_cancel,
            "permission": scenario_permission_cancel,
            "stream": scenario_stream_cancel,
            "tool": scenario_tool_cancel,
        }
        selected = list(scenarios) if args.scenario == "all" else [args.scenario]
        for name in selected:
            results.append(scenarios[name](args, root, model))
        total_s = round(time.time() - started, 2)
        summary = {
            "ok": True,
            "target": target_mode,
            "passed": len(results),
            "failed": 0,
            "duration_s": total_s,
            "scenarios": results,
        }
        if args.json_out:
            Path(args.json_out).write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"PTY ACCEPTANCE PASS ({len(selected)}/6 scenarios, mode={target_mode}, {total_s}s)")
        print(json.dumps(summary, ensure_ascii=False))
        return 0
    finally:
        model.close()


if __name__ == "__main__":
    raise SystemExit(main())
