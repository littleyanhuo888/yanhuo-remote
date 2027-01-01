import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ApprovalBroker,
  constantTimeTokenEqual,
  daemonEndpointForHome,
  daemonTokenFile,
  encodeDaemonFrame,
  ensureDaemonToken,
  NdjsonFrameDecoder,
  parseDaemonFrame,
  InputBroker,
} from "../../packages/daemon/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

describe("daemon endpoint and token primitives", () => {
  test("uses the contracted Windows named-pipe shape with a 16 hex home hash", () => {
    const home = makeTempDir("yc-daemon-endpoint-");
    const endpoint = daemonEndpointForHome(home, "win32");
    expect(endpoint).toMatch(/^\\\\\.\\pipe\\yanhuo-coder-daemon-[a-f0-9]{16}$/);
  });

  test("creates a nonempty token once, with private POSIX permissions", () => {
    const home = makeTempDir("yc-daemon-token-");
    const first = ensureDaemonToken(home);
    const second = ensureDaemonToken(home);
    expect(first).toBe(second);
    expect(first.length).toBe(64);
    expect(first).toMatch(/^[a-f0-9]+$/);
    if (process.platform !== "win32") {
      expect(fs.statSync(daemonTokenFile(home)).mode & 0o777).toBe(0o600);
    }
    expect(constantTimeTokenEqual(first, first)).toBe(true);
    const wrong = `${first[0] === "0" ? "1" : "0"}${first.slice(1)}`;
    expect(constantTimeTokenEqual(wrong, first)).toBe(false);
    expect(constantTimeTokenEqual("", first)).toBe(false);
    expect(constantTimeTokenEqual(null, first)).toBe(false);
  });

  test("constantTimeTokenEqual accepts only the exact token independent of length", () => {
    const token = "a".repeat(64);
    expect(constantTimeTokenEqual(token, token)).toBe(true);
    expect(constantTimeTokenEqual(` ${token}`, token)).toBe(false);
    expect(constantTimeTokenEqual(token.slice(1), token)).toBe(false);
    expect(constantTimeTokenEqual("b".repeat(64), token)).toBe(false);
    expect(constantTimeTokenEqual(undefined, token)).toBe(false);
  });

  test("crash-truncated token files are quarantined and regenerated", () => {
    const home = makeTempDir("yc-daemon-token-corrupt-");
    const file = daemonTokenFile(home);
    fs.writeFileSync(file, "");
    const token = ensureDaemonToken(home);
    expect(token.length).toBe(64);
    expect(fs.readdirSync(home).some((name) => name.startsWith("daemon.token.corrupt-"))).toBe(true);
  });
});

describe("daemon NDJSON frame codec", () => {
  test("round-trips request, response, and event frames", () => {
    const request = { type: "request" as const, id: "req-1", method: "daemon/ping", params: {} };
    const response = { type: "response" as const, id: "req-1", result: { ok: true } };
    const event = { type: "event" as const, subscriptionId: "sub-1", event: { kind: "x" } };
    const decoder = new NdjsonFrameDecoder();
    const bytes = Buffer.concat([encodeDaemonFrame(request), encodeDaemonFrame(response), encodeDaemonFrame(event)]);
    const decoded = decoder.push(bytes);
    expect(decoded.oversized).toBe(false);
    expect(decoded.frames.length).toBe(3);
    expect(parseDaemonFrame(decoded.frames[0]!)).toMatchObject({ ok: true, frame: request });
    expect(parseDaemonFrame(decoded.frames[1]!)).toMatchObject({ ok: true, frame: response });
    expect(parseDaemonFrame(decoded.frames[2]!)).toMatchObject({ ok: true, frame: event });
  });

  test("handles fragmented frames and rejects malformed JSON", () => {
    const decoder = new NdjsonFrameDecoder();
    const encoded = encodeDaemonFrame({ type: "request", id: "r", method: "daemon/ping" });
    const first = decoder.push(encoded.subarray(0, 5));
    expect(first.frames).toEqual([]);
    const second = decoder.push(encoded.subarray(5));
    expect(second.frames.length).toBe(1);
    expect(parseDaemonFrame(second.frames[0]!)).toMatchObject({ ok: true });
    expect(parseDaemonFrame("not json").ok).toBe(false);
    const emptyLine = new NdjsonFrameDecoder().push(Buffer.from("\n"));
    expect(emptyLine.frames.length).toBe(1);
    expect(parseDaemonFrame(emptyLine.frames[0]!).ok).toBe(false);
    expect(parseDaemonFrame(JSON.stringify({ type: "request", id: "r" })).ok).toBe(false);
    expect(parseDaemonFrame(JSON.stringify({ type: "response", id: "r" })).ok).toBe(false);
    expect(parseDaemonFrame(JSON.stringify({ type: "response", id: "r", result: {}, error: { code: "X", message: "x" } })).ok).toBe(false);
    const invalidUtf8 = Buffer.concat([
      Buffer.from('{"type":"request","id":"bad","method":"daemon/ping","params":{"text":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}}', "utf8"),
    ]);
    expect(parseDaemonFrame(invalidUtf8)).toMatchObject({ ok: false, reason: expect.stringContaining("UTF-8") });
  });

  test("enforces the one MiB frame byte limit before JSON parsing", () => {
    const decoder = new NdjsonFrameDecoder(1024);
    const oversized = decoder.push(Buffer.alloc(1025, 0x61));
    expect(oversized.oversized).toBe(true);
    expect(() => encodeDaemonFrame({
      type: "request",
      id: "r",
      method: "x",
      params: { payload: "x".repeat(2048) },
    }, 1024)).toThrow(/frame exceeds/);

    const emptyPayloadFrame = { type: "request" as const, id: "r", method: "x", params: { payload: "" } };
    const exactPayloadLength = 1024 - Buffer.byteLength(JSON.stringify(emptyPayloadFrame), "utf8");
    const exactFrame = {
      ...emptyPayloadFrame,
      params: { payload: "x".repeat(exactPayloadLength) },
    };
    const exactBytes = encodeDaemonFrame(exactFrame, 1024);
    expect(exactBytes.length - 1).toBe(1024);
    const exactDecoder = new NdjsonFrameDecoder(1024);
    const exact = exactDecoder.push(exactBytes);
    expect(exact.oversized).toBe(false);
    expect(parseDaemonFrame(exact.frames[0]!)).toMatchObject({ ok: true });
  });
});

describe("ApprovalBroker CAS and fail-closed timeout", () => {
  test("first response wins atomically and losers receive the same resolution", async () => {
    const emitted: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const broker = new ApprovalBroker({ timeoutMs: 1000, emit: (_sessionId, kind, data) => emitted.push({ kind, data }) });
    const session = { id: "session-1", activeTurnId: "turn-1" } as never;
    const request = {
      kind: "write",
      action: "write",
      title: "Allow write?",
      description: "write",
      toolName: "write_file",
      input: {},
      timeoutMs: 1000,
    } as never;
    const promise = broker.request(session, request);
    const requested = emitted.find((event) => event.kind === "approval.requested");
    expect(requested).toBeTruthy();
    const requestId = String((requested!.data as { requestId: unknown }).requestId);
    const first = broker.respond(requestId, { allowed: true, scope: "once" }, "client-a");
    const second = broker.respond(requestId, { allowed: false, scope: "rejected" }, "client-b");
    expect(first.status).toBe("resolved");
    expect(second.status).toBe("already_resolved");
    expect(second.resolution).toEqual(first.resolution!);
    await expect(promise).resolves.toEqual({ allowed: true, scope: "once" });
    expect(emitted.filter((event) => event.kind === "approval.resolved").length).toBe(1);
  });

  test("unanswered approval expires to a fail-closed deny", async () => {
    const emitted: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const broker = new ApprovalBroker({ timeoutMs: 20, emit: (_sessionId, kind, data) => emitted.push({ kind, data }) });
    const promise = broker.request({ id: "session-1" } as never, {
      kind: "command",
      action: "command",
      title: "Allow command?",
      description: "command",
      toolName: "run_command",
      input: {},
      timeoutMs: 1000,
    } as never);
    await expect(promise).resolves.toEqual({ allowed: false, scope: "rejected" });
    const resolved = emitted.find((event) => event.kind === "approval.resolved");
    expect(JSON.stringify(resolved?.data)).toContain("fail-closed deny");
  });
});

describe("InputBroker CAS and fail-closed timeout", () => {
  test("first answer wins atomically and losers receive the same resolution", async () => {
    const emitted: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const broker = new InputBroker({ timeoutMs: 1000, emit: (_sessionId, kind, data) => emitted.push({ kind, data }) });
    const controller = new AbortController();
    const promise = broker.request({
      session: { id: "session-1", activeTurnId: "turn-1" } as never,
      question: "Pick a path",
      schema: { type: "object" },
      signal: controller.signal,
    });
    const requested = emitted.find((event) => event.kind === "input.requested");
    expect(requested?.data).toMatchObject({
      sessionId: "session-1",
      turnId: "turn-1",
      question: "Pick a path",
      schema: { type: "object" },
    });
    const requestId = String((requested!.data as { requestId: unknown }).requestId);
    const first = broker.respond(requestId, "safe path", "client-a");
    const second = broker.respond(requestId, "fast path", "client-b");
    expect(first.status).toBe("resolved");
    expect(second.status).toBe("already_resolved");
    expect(second.resolution).toEqual(first.resolution!);
    await expect(promise).resolves.toBe("safe path");
    expect(emitted.filter((event) => event.kind === "input.resolved")).toHaveLength(1);
  });

  test("unanswered input rejects its tool promise at the fail-closed timeout", async () => {
    const emitted: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const broker = new InputBroker({ timeoutMs: 20, emit: (_sessionId, kind, data) => emitted.push({ kind, data }) });
    const promise = broker.request({
      session: { id: "session-1" } as never,
      question: "No answer",
      signal: new AbortController().signal,
    });
    await expect(promise).rejects.toThrow(/timed out/);
    const resolved = emitted.find((event) => event.kind === "input.resolved");
    expect((resolved?.data.resolution as { status?: unknown } | undefined)?.status).toBe("expired");
  });
});
