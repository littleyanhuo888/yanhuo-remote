// Deterministic Fake third-party ACP CLI for S13/S14.
// Speaks ACP v1/v2 initialize, session/new, session/prompt, tool call,
// session/request_permission, model catalog, session/set_config_option,
// and session/load + session/resume. Spawns a child so cleanup can be asserted.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FAKE_ACP_MODELS = [
  { value: 'fake-model', name: 'Fake Model' },
  { value: 'fake-model-2', name: 'Fake Model 2' },
];
export const FAKE_ACP_MODES = [
  { id: 'ask', name: 'Ask' },
  { id: 'auto', name: 'Auto' },
];
export const FAKE_ACP_REPLY = 'hello-from-fake-acp';
export const FAKE_ACP_APPROVED_REPLY = 'approved-from-fake-acp';
export const FAKE_ACP_RESUME_REPLY = 'resumed-from-fake-acp';

export function fakeAcpRecordPath(dir) {
  return join(dir, 'fake-acp-record.json');
}

export function fakeAcpSpawnsPath(dir) {
  return join(dir, 'fake-acp-spawns.jsonl');
}

/**
 * Write a deterministic Fake ACP CLI into dir.
 * Returns the launch path host-service should store as acpCommand
 * (.cmd on Windows, executable shell wrapper elsewhere).
 */
export function writeFakeThirdPartyAcpCli(dir, options = {}) {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, 'fake-third-party-acp.mjs');
  const recordPath = options.recordPath ?? fakeAcpRecordPath(dir);
  const spawnsPath = options.spawnsPath ?? fakeAcpSpawnsPath(dir);
  const requireApproval = options.requireApproval !== false;
  const spawnChild = options.spawnChild !== false;

  writeFileSync(scriptPath, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const requireApproval = ${requireApproval ? 'true' : 'false'};
const spawnChild = ${spawnChild ? 'true' : 'false'};
const recordPath = ${JSON.stringify(recordPath)};
const spawnsPath = ${JSON.stringify(spawnsPath)};

if (process.argv.includes("--version")) {
  console.log("fake-third-party-acp 9.9.9");
  process.exit(0);
}

let childPid = null;
if (spawnChild) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  childPid = child.pid ?? null;
}

const previous = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null;
const record = {
  pid: process.pid,
  childPid,
  env: process.env.CUSTOM_ACP_MARKER ?? previous?.env ?? null,
  args: process.argv.slice(2),
  protocolVersion: previous?.protocolVersion ?? null,
  mcpServers: [],
  sessionId: previous?.sessionId ?? "fake-sess-1",
  currentModel: previous?.currentModel ?? "fake-model",
  currentMode: previous?.currentMode ?? "ask",
  prompts: previous?.prompts ?? [],
  permissions: previous?.permissions ?? [],
  resumeCount: previous?.resumeCount ?? 0,
  methods: previous?.methods ?? [],
};
const save = () => writeFileSync(recordPath, JSON.stringify(record, null, 2));
appendFileSync(spawnsPath, JSON.stringify({
  pid: process.pid,
  childPid,
  at: Date.now(),
  args: process.argv.slice(2),
}) + "\\n");
save();

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

function sessionPayload() {
  return {
    sessionId: record.sessionId,
    modes: {
      currentModeId: record.currentMode,
      availableModes: [
        { id: "ask", name: "Ask" },
        { id: "auto", name: "Auto" },
      ],
    },
    models: {
      currentModelId: record.currentModel,
      availableModels: [
        { modelId: "fake-model", name: "Fake Model" },
        { modelId: "fake-model-2", name: "Fake Model 2" },
      ],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        name: "Model",
        type: "select",
        currentValue: record.currentModel,
        options: [
          { value: "fake-model", name: "Fake Model" },
          { value: "fake-model-2", name: "Fake Model 2" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        name: "Mode",
        type: "select",
        currentValue: record.currentMode,
        options: [
          { value: "ask", name: "Ask" },
          { value: "auto", name: "Auto" },
        ],
      },
    ],
  };
}

function emitText(sessionId, text) {
  notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    },
  });
}

function emitToolCall(sessionId) {
  notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "Allow Write hello.txt?",
      kind: "edit",
      status: "pending",
    },
  });
}

let pendingPrompt = null;
let nextServerId = 9001;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }

  if (req.method === undefined && pendingPrompt && req.id === pendingPrompt.permissionId) {
    const sid = pendingPrompt.params.sessionId;
    const outcome = req.result?.outcome ?? {};
    record.permissions.push({
      id: req.id,
      outcome,
    });
    save();
    const allowed = outcome.outcome === "selected";
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: allowed ? "completed" : "failed",
      },
    });
    emitText(sid, allowed ? ${JSON.stringify(FAKE_ACP_APPROVED_REPLY)} : "denied-from-fake-acp");
    reply(pendingPrompt.id, { stopReason: "end_turn" });
    pendingPrompt = null;
    return;
  }

  if (typeof req.method === "string") record.methods.push(req.method);

  if (req.method === "initialize") {
    const requested = Number(req.params?.protocolVersion ?? 1);
    const negotiated = requested >= 2 ? 2 : 1;
    record.protocolVersion = negotiated;
    save();
    const capabilities = {
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
      sessionCapabilities: { list: {}, resume: {}, fork: {} },
    };
    reply(req.id, {
      protocolVersion: negotiated,
      agentInfo: { name: "fake-third-party-acp", version: "9.9.9" },
      info: { name: "fake-third-party-acp", version: "9.9.9" },
      agentCapabilities: capabilities,
      capabilities,
    });
    return;
  }

  if (req.method === "session/new") {
    record.mcpServers = req.params?.mcpServers ?? [];
    save();
    reply(req.id, sessionPayload());
    return;
  }

  if (req.method === "session/load" || req.method === "session/resume") {
    record.resumeCount += 1;
    save();
    const sid = req.params?.sessionId ?? record.sessionId;
    record.sessionId = sid;
    emitText(sid, "replayed-history-from-fake-acp");
    reply(req.id, sessionPayload());
    return;
  }

  if (req.method === "session/set_config_option") {
    const configId = req.params?.configId;
    const value = req.params?.value;
    if (configId === "model" && typeof value === "string") record.currentModel = value;
    if (configId === "mode" && typeof value === "string") record.currentMode = value;
    save();
    reply(req.id, { configOptions: sessionPayload().configOptions });
    return;
  }

  if (req.method === "session/set_mode") {
    if (typeof req.params?.modeId === "string") record.currentMode = req.params.modeId;
    save();
    reply(req.id, {});
    return;
  }

  if (req.method === "session/prompt") {
    record.prompts.push(req.params?.prompt ?? null);
    save();
    const sid = req.params.sessionId;
    const promptText = JSON.stringify(req.params?.prompt ?? []);
    const resumed = promptText.includes("RESUME_MARKER") || record.resumeCount > 0 && record.prompts.length > 1;
    if (requireApproval && record.prompts.length === 1 && record.resumeCount === 0) {
      emitToolCall(sid);
      const permissionId = nextServerId++;
      pendingPrompt = { id: req.id, params: req.params, permissionId };
      send({
        jsonrpc: "2.0",
        id: permissionId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tool-1", title: "Allow Write hello.txt?" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    emitText(sid, resumed ? ${JSON.stringify(FAKE_ACP_RESUME_REPLY)} : ${JSON.stringify(FAKE_ACP_REPLY)});
    reply(req.id, { stopReason: "end_turn" });
    return;
  }

  if (req.method === "session/cancel") {
    if (req.id !== undefined) reply(req.id, {});
    return;
  }

  if (req.id !== undefined) reply(req.id, {});
});

rl.on("close", () => process.exit(0));
`, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'fake-third-party-acp.cmd');
    writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0fake-third-party-acp.mjs" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = join(dir, 'fake-third-party-acp');
  writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    'utf8',
  );
  chmodSync(shPath, 0o755);
  return shPath;
}
