import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLOUD_SESSION_BYTES_SOFT_CAP,
  CLOUD_SESSION_CACHE_LIMIT,
  createCloudCache,
} from './cloudCache';
import type { CloudEnvelope } from './types';

function makeEnvelope(seq: number, text = `msg-${seq}`): CloudEnvelope {
  return {
    v: 1,
    sessionId: 's-1',
    ts: seq,
    cursor: { epoch: 'e1', seq },
    event: {
      type: 'item',
      turnId: 't-1',
      item: {
        id: `item-${seq}`,
        kind: 'agent_message',
        startedAtMs: seq,
        text,
      },
    },
  };
}

describe('cloudCache', () => {
  const caches: ReturnType<typeof createCloudCache>[] = [];

  beforeEach(() => {
    caches.length = 0;
  });

  afterEach(async () => {
    for (const cache of caches) {
      await cache.clearAll();
      cache.close();
    }
  });

  it('stores, reads, scopes by userId, and clears snapshots (memory fallback)', async () => {
    const cache = createCloudCache({ disableIndexedDB: true });
    caches.push(cache);

    await cache.write('h1', 's1', 'user-a', [makeEnvelope(1, 'hello')], { epoch: 'e1', seq: 1 });
    const hit = await cache.read('h1', 's1', 'user-a');
    expect(hit).not.toBeNull();
    expect(hit?.envelopes).toHaveLength(1);
    expect(hit?.nextBefore).toEqual({ epoch: 'e1', seq: 1 });

    // Different user must not see another account's cached conversation.
    expect(await cache.read('h1', 's1', 'user-b')).toBeNull();

    await cache.clearAll();
    expect(await cache.read('h1', 's1', 'user-a')).toBeNull();
  });

  it('evicts oldest sessions beyond the 50-session cap', async () => {
    const cache = createCloudCache({ disableIndexedDB: true });
    caches.push(cache);

    for (let i = 0; i < CLOUD_SESSION_CACHE_LIMIT + 5; i += 1) {
      await cache.write('h1', `s-${i}`, 'user-a', [makeEnvelope(i + 1)], null, 1_000 + i);
    }

    expect(await cache.read('h1', 's-0', 'user-a')).toBeNull();
    expect(await cache.read('h1', 's-4', 'user-a')).toBeNull();
    expect(await cache.read('h1', 's-5', 'user-a')).not.toBeNull();
    expect(await cache.read('h1', `s-${CLOUD_SESSION_CACHE_LIMIT + 4}`, 'user-a')).not.toBeNull();
  });

  it('trims oldest envelopes when a single session exceeds 3 MB', async () => {
    const cache = createCloudCache({ disableIndexedDB: true });
    caches.push(cache);

    const chunk = 'x'.repeat(512 * 1024);
    const envelopes: CloudEnvelope[] = [];
    for (let i = 1; i <= 8; i += 1) {
      envelopes.push(makeEnvelope(i, chunk));
    }

    await cache.write('h1', 'big', 'user-a', envelopes, null);
    const hit = await cache.read('h1', 'big', 'user-a');
    expect(hit).not.toBeNull();
    const bytes = new TextEncoder().encode(JSON.stringify(hit!.envelopes)).length;
    expect(bytes).toBeLessThanOrEqual(CLOUD_SESSION_BYTES_SOFT_CAP);
    // Tail (newest) envelopes are retained.
    const last = hit!.envelopes[hit!.envelopes.length - 1];
    expect(last.cursor?.seq).toBe(8);
    expect(hit!.envelopes.length).toBeLessThan(8);
  });

  it('prunes cached sessions belonging to other users', async () => {
    const cache = createCloudCache({ disableIndexedDB: true });
    caches.push(cache);

    await cache.write('h1', 's-old', 'user-a', [makeEnvelope(1, 'secret-a')], null);
    await cache.write('h1', 's-new', 'user-b', [makeEnvelope(2, 'data-b')], null);

    await cache.pruneOtherUsers('user-b');
    expect(await cache.read('h1', 's-old', 'user-a')).toBeNull();
    expect(await cache.read('h1', 's-new', 'user-b')).not.toBeNull();
  });
});
