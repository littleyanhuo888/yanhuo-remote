import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostTrpc } from '../transport/cloud';
import { buildRewindHandoffPrompt, fetchSessionTurns, TURN_DISCOVERY_PAGE_LIMIT } from './turns';

vi.mock('../transport/cloud', () => ({
  hostTrpc: vi.fn(),
}));

const rpc = vi.mocked(hostTrpc);

describe('fetchSessionTurns', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it('derives newest-first turn checkpoints, anchors, rewind cut points and transcript context', async () => {
    rpc.mockResolvedValue({
      ok: true,
      nextBefore: null,
      envelopes: [
        { v: 1, sessionId: 's', ts: 1, event: { type: 'turn', turn: { id: 't1', status: 'running', startedAtMs: 10 } } },
        {
          v: 1,
          sessionId: 's',
          ts: 2,
          turnId: 't1',
          event: { type: 'item', turnId: 't1', item: { id: 'u1', kind: 'user_message', startedAtMs: 11, content: [{ type: 'text', text: '第一问' }] } },
        },
        {
          v: 1,
          sessionId: 's',
          ts: 3,
          turnId: 't1',
          event: { type: 'item', turnId: 't1', item: { id: 'a1', kind: 'agent_message', startedAtMs: 12, text: '第一答' } },
        },
        {
          v: 1,
          sessionId: 's',
          ts: 4,
          turnId: 't1',
          event: { type: 'item', turnId: 't1', item: { id: 'tool-1', kind: 'tool_call', startedAtMs: 13, title: '编辑', toolKind: 'edit', toolName: 'edit', status: 'completed', content: [] } },
        },
        { v: 1, sessionId: 's', ts: 5, event: { type: 'turn', turn: { id: 't1', status: 'completed', startedAtMs: 10, completedAtMs: 20 } } },
        { v: 1, sessionId: 's', ts: 6, event: { type: 'turn', turn: { id: 't2', status: 'running', startedAtMs: 30 } } },
        {
          v: 1,
          sessionId: 's',
          ts: 7,
          turnId: 't2',
          event: { type: 'item', turnId: 't2', item: { id: 'u2', kind: 'user_message', startedAtMs: 31, content: [{ type: 'text', text: '第二问' }] } },
        },
      ],
    } as never);

    const result = await fetchSessionTurns('h', 's');
    expect(result.complete).toBe(true);
    expect(result.turns.map((turn) => turn.turnId)).toEqual(['t2', 't1']);
    const first = result.turns.find((turn) => turn.turnId === 't1');
    expect(first).toMatchObject({
      status: 'completed',
      startedAtMs: 10,
      completedAtMs: 20,
      anchorItemIds: ['tool-1'],
      userItemId: 'u1',
      userText: '第一问',
    });
    const second = result.turns.find((turn) => turn.turnId === 't2');
    expect(second?.transcriptBefore).toContain('用户:\n第一问');
    expect(second?.transcriptBefore).toContain('助手:\n第一答');
    expect(second?.transcriptBefore).not.toContain('第二问');

    expect(rpc).toHaveBeenCalledWith(
      'h',
      '/chat-v3',
      'getItems',
      { sessionId: 's', limit: 500, nestedSubagents: false },
      { query: true },
    );
  });

  it('pages backwards and reports incomplete history honestly at the cap boundary shape', async () => {
    rpc
      .mockResolvedValueOnce({
        ok: true,
        nextBefore: { epoch: 'e', seq: 100 },
        envelopes: [
          { v: 1, sessionId: 's', ts: 10, event: { type: 'turn', turn: { id: 'new', status: 'completed', startedAtMs: 90 } } },
        ],
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        nextBefore: null,
        envelopes: [
          { v: 1, sessionId: 's', ts: 1, event: { type: 'turn', turn: { id: 'old', status: 'completed', startedAtMs: 10 } } },
        ],
      } as never);

    const result = await fetchSessionTurns('h', 's');
    expect(result.complete).toBe(true);
    expect(result.turns.map((turn) => turn.turnId)).toEqual(['new', 'old']);
    expect(rpc).toHaveBeenNthCalledWith(
      2,
      'h',
      '/chat-v3',
      'getItems',
      { sessionId: 's', limit: 500, before: { epoch: 'e', seq: 100 }, nestedSubagents: false },
      { query: true },
    );
  });

  it('stops at the hard page cap and marks very long history incomplete', async () => {
    rpc.mockResolvedValue({
      ok: true,
      nextBefore: { epoch: 'e', seq: 1 },
      envelopes: [],
    } as never);
    const result = await fetchSessionTurns('h', 's');
    expect(result.complete).toBe(false);
    expect(rpc).toHaveBeenCalledTimes(TURN_DISCOVERY_PAGE_LIMIT);
  });

  it('throws an honest error when the journal page is reset', async () => {
    rpc.mockResolvedValue({ ok: false, reset: 'session_not_found' } as never);
    await expect(fetchSessionTurns('h', 'missing')).rejects.toThrow('session_not_found');
  });
});

describe('buildRewindHandoffPrompt', () => {
  it('builds bounded untrusted-context prompt text', () => {
    const prompt = buildRewindHandoffPrompt('用户:\nhello');
    expect(prompt).toContain('read-only historical context');
    expect(prompt).toContain('用户:\nhello');
    expect(buildRewindHandoffPrompt('   ')).toBeUndefined();
  });
});
