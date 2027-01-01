// Shared chat-v3 wait helpers for Wave 2 S13-S15. Does not change S01-S12.
import { readFileSync, existsSync } from 'node:fs';
import { sleep } from './env.mjs';

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitUntilDead(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(50);
  }
  return !pidAlive(pid);
}

export function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readSpawnRecords(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export async function waitForCompletedTurn(client, hostId, sessionId, {
  timeoutMs = 45000,
  promptItemId,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let seen = [];
  while (Date.now() < deadline) {
    const page = await client.chatV3(hostId, 'getItems', { sessionId, limit: 500 }, { query: true });
    if (page?.ok !== true) {
      throw new Error(`getItems while waiting for turn failed: ${JSON.stringify(page)}`);
    }
    const turns = page.envelopes
      .map((envelope) => envelope.event?.turn)
      .filter(Boolean);
    seen = turns.map((turn) => `${turn.id}:${turn.status}${turn.error ? `:${turn.error.message}` : ''}`);

    let promptTurnId = null;
    if (promptItemId) {
      const promptEvents = page.envelopes.filter(
        (envelope) => envelope.event?.type === 'item'
          && envelope.event.item.kind === 'user_message'
          && envelope.event.item.id === promptItemId,
      );
      promptTurnId = [...promptEvents].reverse().find((envelope) => envelope.event?.turnId)?.event?.turnId ?? null;
      if (!promptTurnId) {
        await sleep(160);
        continue;
      }
    }

    const targetTurns = promptTurnId ? turns.filter((turn) => turn.id === promptTurnId) : turns;
    const failed = targetTurns.find((turn) => turn.status === 'failed' || turn.status === 'interrupted');
    if (failed) {
      throw new Error(`chat turn did not complete: ${failed.status} ${failed.error?.message ?? ''}\nseen=${seen.join(',')}`);
    }
    const completed = [...targetTurns].reverse().find((turn) => turn.status === 'completed');
    if (completed) return { turn: completed, envelopes: page.envelopes, page };
    await sleep(160);
  }
  throw new Error(`timeout waiting for completed turn; seen=${seen.join(',')}`);
}

export function itemsOfKind(envelopes, kind) {
  return (envelopes ?? [])
    .map((envelope) => envelope.event?.item)
    .filter((item) => item?.kind === kind);
}

export function agentText(envelopes) {
  return itemsOfKind(envelopes, 'agent_message')
    .map((item) => item.text ?? '')
    .join('\n');
}
