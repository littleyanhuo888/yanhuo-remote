import { describe, expect, it } from 'vitest';
import {
  adaptChatV3DurableEnvelope,
  adaptChatV3Envelopes,
  adaptChatV3Session,
  parseChatV3Cursor,
  serializeChatV3Cursor,
  type ChatV3DurableEnvelope,
} from './chatV3Adapter';
import { ChatAggregator } from './viewModels';

function envelope(seq: number, event: ChatV3DurableEnvelope['event'], turnId = 'turn-1'): ChatV3DurableEnvelope {
  return {
    v: 1,
    sessionId: 'session-1',
    ts: 1_700_000_000_000 + seq,
    cursor: { epoch: 'epoch-a', seq },
    event: event.type === 'item' ? { ...event, turnId } : event,
  } as ChatV3DurableEnvelope;
}

describe('chatV3Adapter cursor', () => {
  it('epoch:seq 序列化/解析回环', () => {
    const cursor = { epoch: '2026-01-01T00:00:00Z:abc', seq: 42 };
    expect(parseChatV3Cursor(serializeChatV3Cursor(cursor))).toEqual(cursor);
  });

  it('拒绝旧版纯数字 seq 游标,防止跨协议混用', () => {
    expect(parseChatV3Cursor('42')).toBeNull();
    expect(parseChatV3Cursor('epoch:-1')).toBeNull();
    expect(parseChatV3Cursor(':2')).toBeNull();
  });
});

describe('chatV3Adapter durable item 映射', () => {
  it('user_message 过滤 hidden/superset-context,保留可见文本与图片元数据', () => {
    const event = adaptChatV3DurableEnvelope(envelope(1, {
      type: 'item',
      turnId: 'turn-1',
      item: {
        id: 'user-1',
        kind: 'user_message',
        content: [
          { type: 'text', text: '<superset-context>secret workspace</superset-context>', hidden: true },
          { type: 'text', text: '你好' },
          { type: 'attachment', attachmentId: 'att-1', name: 'a.png', mimeType: 'image/png', sizeBytes: 123, width: 10, height: 20 },
        ],
      },
    }));
    expect(event).not.toBeNull();
    expect(event?.eventType).toBe('user_message');
    expect(event?.seq).toBe(1);
    const payload = JSON.parse(event?.payloadJson ?? '{}') as { text?: string; content?: Array<Record<string, unknown>> };
    expect(payload.text).toBe('你好');
    expect(payload.text).not.toContain('superset-context');
    expect(payload.content?.some((part) => part.type === 'image' && part.attachmentId === 'att-1')).toBe(true);
    expect(event?.payloadJson).not.toContain('secret workspace');
  });

  it('agent_message/reasoning/tool_call 映射为现有 journal 事件类型', () => {
    const events = adaptChatV3Envelopes([
      envelope(1, { type: 'item', turnId: 'turn-1', item: { id: 'msg-1', kind: 'agent_message', text: '回答' } }),
      envelope(2, { type: 'item', turnId: 'turn-1', item: { id: 'think-1', kind: 'reasoning', text: '思考' } }),
      envelope(3, {
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'tool-1', kind: 'tool_call', title: '读取文件', toolName: 'read', toolKind: 'read', status: 'running',
          rawInput: { path: 'a.ts' }, content: [{ type: 'text', text: '文件内容' }],
        },
      }),
    ]);
    expect(events.map((event) => event.eventType)).toEqual(['agent_message', 'agent_thought', 'tool_call']);
    const toolPayload = JSON.parse(events[2].payloadJson) as { toolCall: { status: string; rawOutput: unknown } };
    expect(toolPayload.toolCall.status).toBe('in_progress');
    expect(toolPayload.toolCall.rawOutput).toBe('文件内容');
  });

  it('approval_request pending/answered 分别映射审批请求与解析事件', () => {
    const pending = adaptChatV3DurableEnvelope(envelope(4, {
      type: 'item', turnId: 'turn-1',
      item: {
        id: 'approval-1', kind: 'approval_request', status: 'pending', title: '允许写入?', reason: '需要修改文件',
        options: [{ optionId: 'accept', label: '允许', kind: 'allow_once' }],
      },
    }));
    const answered = adaptChatV3DurableEnvelope(envelope(5, {
      type: 'item', turnId: 'turn-1',
      item: { id: 'approval-1', kind: 'approval_request', status: 'answered', decision: { type: 'option', optionId: 'accept' } },
    }));
    expect(pending?.eventType).toBe('permission_request');
    expect(answered?.eventType).toBe('permission_resolved');
    expect(JSON.parse(answered?.payloadJson ?? '{}')).toMatchObject({ approvalId: 'approval-1', optionId: 'accept' });
  });

  it('running turn 生成 sync_marker 以保持 seq 连续,completed turn 携带 usage', () => {
    const running = adaptChatV3DurableEnvelope(envelope(1, { type: 'turn', turn: { id: 'turn-1', status: 'running' } }));
    const completed = adaptChatV3DurableEnvelope(envelope(2, {
      type: 'turn',
      turn: { id: 'turn-1', status: 'completed', sessionUsage: { contextUsed: 100, contextSize: 200, costUsd: 0.01 } },
    }));
    expect(running?.eventType).toBe('sync_marker');
    expect(completed?.eventType).toBe('turn_completed');
    expect(JSON.parse(completed?.payloadJson ?? '{}')).toMatchObject({ usage: { used: 100, size: 200, cost: 0.01 } });
  });
});

describe('chatV3Adapter 与 ChatAggregator 集成', () => {
  it('同一 user_message item 的 queued→delivered 更新覆盖而非复制气泡,running turn 置忙', () => {
    const events = adaptChatV3Envelopes([
      envelope(1, { type: 'item', turnId: 'turn-2', item: { id: 'user-1', kind: 'user_message', clientId: 'client-1', queued: true, content: [{ type: 'text', text: '排队问题' }] } }, 'turn-2'),
      envelope(2, { type: 'item', turnId: 'turn-2', item: { id: 'user-1', kind: 'user_message', clientId: 'client-1', content: [{ type: 'text', text: '排队问题' }] } }, 'turn-2'),
      envelope(3, { type: 'turn', turn: { id: 'turn-2', status: 'running' } }),
    ]);
    const aggregator = new ChatAggregator();
    const vm = aggregator.append(events);
    const users = vm.items.filter((item) => item.type === 'user_message');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ messageId: 'user-1', clientId: 'client-1', text: '排队问题' });
    expect(vm.turnActive).toBe(true);
  });

  it('session_snapshot 注入 mode/config/commands/title,sync_marker 不产生 UI 卡片', () => {
    const events = adaptChatV3Envelopes([
      envelope(1, { type: 'turn', turn: { id: 'turn-1', status: 'running' } }),
      envelope(2, {
        type: 'session',
        session: {
          status: 'idle', harness: 'claude-acp', title: '云端会话', modeId: 'bypassPermissions',
          availableCommands: [{ name: 'review', description: '审查' }],
          configOptions: [{ id: 'model', label: '模型', currentValue: 'sonnet', options: [{ id: 'sonnet', label: 'Sonnet' }] }],
        },
      }),
      envelope(3, { type: 'item', turnId: 'turn-1', item: { id: 'msg-1', kind: 'agent_message', text: '你好' } }),
    ]);
    const aggregator = new ChatAggregator();
    const vm = aggregator.append(events);
    expect(vm.sessionTitle).toBe('云端会话');
    expect(vm.modeId).toBe('bypassPermissions');
    expect(vm.availableCommands).toEqual(['/review']);
    expect(vm.configOptions.find((option) => option.id === 'model')?.currentId).toBe('sonnet');
    expect(vm.items.map((item) => item.type)).toEqual(['agent_message']);
    expect(vm.items.some((item) => item.key.includes('sync_marker'))).toBe(false);
  });
});

describe('adaptChatV3Session', () => {
  it('会话列表行映射为手机端 SessionRecord', () => {
    expect(adaptChatV3Session({
      sessionId: 's-1', scopeId: 'w-1', harness: 'claude-acp', harnessSessionId: 'native-1', status: 'idle', title: '标题', updatedAt: 123,
    })).toMatchObject({
      id: 's-1', workspaceId: 'w-1', profileId: 'claude-acp', nativeSessionId: 'native-1', status: 'active', title: '标题', updatedAt: 123,
    });
  });
});
