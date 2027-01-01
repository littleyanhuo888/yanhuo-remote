import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  DaemonAlreadyRunningError,
  DaemonClient,
  daemonEndpointForHome,
  daemonLockFile,
  startYanhuoDaemon,
  type DaemonLockMetadata,
  type YanhuoDaemon,
} from "../../packages/daemon/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { RawDaemonConnection, startDaemonForTest, waitForCondition, writeDaemonTestConfig } from "../helpers/daemon";

registerTempDirCleanup();

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

async function stopDaemon(daemon: YanhuoDaemon): Promise<void> {
  await daemon.stop({ mode: "now" });
}

async function expectSocketCloses(raw: RawDaemonConnection, timeoutMs = 1500): Promise<void> {
  const result = await Promise.race([
    raw.closed.then(() => "closed" as const),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs)),
  ]);
  expect(result).toBe("closed");
}

describe("daemon real IPC authentication and frame hardening", () => {
  test("rejects non-hello first frames, wrong tokens, malformed bytes, and oversized frames on the real endpoint", async () => {
    const home = tempDir("yc-daemon-auth-home-");
    const cwd = tempDir("yc-daemon-auth-work-");
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: "http://127.0.0.1:9/v1" });
    cleanup.push(() => stopDaemon(daemon));

    // A valid method before authentication is still a protocol violation.
    const first = await RawDaemonConnection.connect(daemon.endpoint);
    first.sendFrame({ type: "request", id: "pre-1", method: "daemon/ping", params: {} });
    const firstReply = await first.nextFrame();
    expect(firstReply).toMatchObject({ type: "response", id: "pre-1", error: { code: "UNAUTHENTICATED" } });
    await expectSocketCloses(first);

    // Wrong tokens are rejected and disconnected rather than merely being given
    // an authenticated-session error.
    const wrong = await RawDaemonConnection.connect(daemon.endpoint);
    wrong.sendFrame({
      type: "request",
      id: "hello-bad",
      method: "daemon/hello",
      params: { token: "wrong-token", protocolVersion: 1 },
    });
    const wrongReply = await wrong.nextFrame();
    expect(wrongReply).toMatchObject({ type: "response", id: "hello-bad", error: { code: "UNAUTHENTICATED" } });
    await expectSocketCloses(wrong);

    // Unsupported protocol versions are rejected before authentication state is established.
    const wrongVersion = await RawDaemonConnection.connect(daemon.endpoint);
    wrongVersion.sendFrame({
      type: "request",
      id: "hello-version",
      method: "daemon/hello",
      params: { token: daemon.token, protocolVersion: 999 },
    });
    const versionReply = await wrongVersion.nextFrame();
    expect(versionReply).toMatchObject({ type: "response", id: "hello-version", error: { code: "PROTOCOL_VERSION_MISMATCH" } });
    await expectSocketCloses(wrongVersion);

    // Malformed bytes cannot be interpreted as a request; the connection is dropped.
    const malformed = await RawDaemonConnection.connect(daemon.endpoint);
    malformed.sendText("this is not json\n");
    await expectSocketCloses(malformed);

    // Invalid UTF-8 inside an otherwise JSON-shaped frame is also malformed wire
    // input, not a lossy U+FFFD string.
    const badUtf8 = await RawDaemonConnection.connect(daemon.endpoint);
    badUtf8.sendBytes(Buffer.concat([
      Buffer.from('{"type":"request","id":"bad-utf8","method":"daemon/hello","params":{"token":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}}\n', "utf8"),
    ]));
    await expectSocketCloses(badUtf8);

    // Oversize is enforced in bytes before a newline or JSON parse.
    const oversized = await RawDaemonConnection.connect(daemon.endpoint);
    oversized.sendBytes(Buffer.alloc(1024 * 1024 + 1, 0x61));
    await expectSocketCloses(oversized);

    // A correct hello authenticates and receives protocol/capability metadata.
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "transport-test" });
    expect(client.hello.version).toBe("0.3.0");
    expect(client.hello.protocolVersion).toBe(1);
    expect(client.hello.capabilities.approvals).toBe(true);
    expect(client.hello.capabilities.input).toBe(true);
    expect(await client.request("daemon/ping")).toMatchObject({ ok: true, version: "0.3.0" });
    client.close();
  }, 15000);

  test("unauthenticated idle connections are disconnected by the handshake timeout", async () => {
    const home = tempDir("yc-daemon-ht-home-");
    const cwd = tempDir("yc-daemon-ht-work-");
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: "http://127.0.0.1:9/v1",
      daemonOptions: { handshakeTimeoutMs: 100 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const raw = await RawDaemonConnection.connect(daemon.endpoint);
    await expectSocketCloses(raw, 1500);
  });
});

describe("daemon singleton lifecycle", () => {
  test("concurrent starts over the real endpoint have exactly one winner", async () => {
    const home = tempDir("yc-daemon-single-home-");
    const cwd = tempDir("yc-daemon-single-work-");
    writeDaemonTestConfig(home, "http://127.0.0.1:9/v1");
    const options = {
      homeDir: home,
      cwd,
      handshakeTimeoutMs: 250,
      startupGraceMs: 2500,
    };
    const [first, second] = await Promise.allSettled([
      startYanhuoDaemon(options),
      startYanhuoDaemon(options),
    ]);
    const fulfilled = [first, second].filter((result) => result.status === "fulfilled");
    const rejected = [first, second].filter((result) => result.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason;
    expect(reason).toBeInstanceOf(DaemonAlreadyRunningError);
    expect((reason as DaemonAlreadyRunningError).exitCode).toBe(2);
    const winner = (fulfilled[0] as PromiseFulfilledResult<YanhuoDaemon>).value;
    cleanup.push(() => stopDaemon(winner));

    const client = await DaemonClient.connect({ endpoint: winner.endpoint, token: winner.token });
    expect(await client.request("daemon/ping")).toMatchObject({ ok: true });
    client.close();
  }, 15000);

  test("a cleanly stopped daemon releases its lock and endpoint so the same home can restart", async () => {
    const home = tempDir("yc-daemon-restart-home-");
    const cwd = tempDir("yc-daemon-restart-work-");
    writeDaemonTestConfig(home, "http://127.0.0.1:9/v1");
    const first = await startYanhuoDaemon({ homeDir: home, cwd, startupGraceMs: 1200 });
    const endpoint = first.endpoint;
    await first.stop({ mode: "now" });
    expect(fs.existsSync(path.join(home, "daemon.lock"))).toBe(false);
    if (process.platform !== "win32") expect(fs.existsSync(endpoint)).toBe(false);

    const second = await startYanhuoDaemon({ homeDir: home, cwd, startupGraceMs: 1200 });
    cleanup.push(() => stopDaemon(second));
    expect(second.endpoint).toBe(endpoint);
    const client = await DaemonClient.connect({ endpoint: second.endpoint, token: second.token });
    expect(await client.request("daemon/ping")).toMatchObject({ ok: true });
    client.close();
  }, 15000);

  test("daemon.lock carries identity metadata and its heartbeat advances while running", async () => {
    const home = tempDir("yc-daemon-lockhb-home-");
    const cwd = tempDir("yc-daemon-lockhb-work-");
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: "http://127.0.0.1:9/v1",
      daemonOptions: { daemonLockHeartbeatIntervalMs: 40 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const file = daemonLockFile(home);
    const first = JSON.parse(fs.readFileSync(file, "utf8")) as DaemonLockMetadata;
    expect(first.token).toBeTruthy();
    expect(first.pid).toBe(process.pid);
    expect(first.createdAt).toBeTruthy();
    expect(first.heartbeatAt).toBeTruthy();
    expect(first.instanceId).toBeTruthy();
    expect(first.protocolVersion).toBe(1);
    expect(first.endpoint).toBe(daemon.endpoint);
    await waitForCondition(() => {
      const current = JSON.parse(fs.readFileSync(file, "utf8")) as DaemonLockMetadata;
      return current.token === first.token && current.instanceId === first.instanceId && current.heartbeatAt !== first.heartbeatAt;
    }, 2000);
  }, 10000);

  test("a dead-pid stale daemon.lock is reclaimed without adopting its identity", async () => {
    const home = tempDir("yc-daemon-stalelock-home-");
    const cwd = tempDir("yc-daemon-stalelock-work-");
    writeDaemonTestConfig(home, "http://127.0.0.1:9/v1");
    const endpoint = daemonEndpointForHome(home);
    const old = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(daemonLockFile(home), JSON.stringify({
      token: "stale-lock-token",
      pid: 4194303,
      createdAt: old,
      heartbeatAt: old,
      instanceId: "stale-instance",
      protocolVersion: 1,
      endpoint,
    } satisfies DaemonLockMetadata));

    const daemon = await startYanhuoDaemon({ homeDir: home, cwd, startupGraceMs: 400 });
    cleanup.push(() => stopDaemon(daemon));
    const current = JSON.parse(fs.readFileSync(daemonLockFile(home), "utf8")) as DaemonLockMetadata;
    expect(current.token).not.toBe("stale-lock-token");
    expect(current.instanceId).not.toBe("stale-instance");
    expect(current.pid).toBe(process.pid);
    expect(current.endpoint).toBe(endpoint);
  }, 10000);

  test("a fresh live-pid daemon.lock is respected even when no endpoint answers", async () => {
    const home = tempDir("yc-daemon-livelock-home-");
    const cwd = tempDir("yc-daemon-livelock-work-");
    writeDaemonTestConfig(home, "http://127.0.0.1:9/v1");
    const endpoint = daemonEndpointForHome(home);
    const now = new Date().toISOString();
    fs.writeFileSync(daemonLockFile(home), JSON.stringify({
      token: "live-lock-token",
      pid: process.pid,
      createdAt: now,
      heartbeatAt: now,
      instanceId: "live-instance",
      protocolVersion: 1,
      endpoint,
    } satisfies DaemonLockMetadata));

    const rejection = await startYanhuoDaemon({ homeDir: home, cwd, startupGraceMs: 400 }).then(
      () => null,
      (error) => error,
    );
    expect(rejection).toBeInstanceOf(DaemonAlreadyRunningError);
    const current = JSON.parse(fs.readFileSync(daemonLockFile(home), "utf8")) as DaemonLockMetadata;
    expect(current.token).toBe("live-lock-token");
    expect(current.instanceId).toBe("live-instance");
  }, 10000);

  test("an endpoint already owned by a foreign live process produces already-running without harming it", async () => {
    const home = tempDir("yc-daemon-foreign-home-");
    const cwd = tempDir("yc-daemon-foreign-work-");
    writeDaemonTestConfig(home, "http://127.0.0.1:9/v1");
    const endpoint = daemonEndpointForHome(home);
    const foreign = net.createServer(() => {});
    await new Promise<void>((resolve, reject) => {
      foreign.once("error", reject);
      foreign.listen(endpoint, () => resolve());
    });
    try {
      const rejection = await startYanhuoDaemon({ homeDir: home, cwd, startupGraceMs: 400 }).then(
        () => null,
        (error) => error,
      );
      expect(rejection).toBeInstanceOf(DaemonAlreadyRunningError);
      expect(foreign.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  }, 10000);
});
