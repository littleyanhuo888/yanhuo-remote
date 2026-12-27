import { describe, expect, it } from 'vitest';
import type { JournalEvent } from '../types';
import type { AgentMessageItem, ApprovalItem, ChatViewModel, StreamItem, ThoughtItem, ToolGroupItem, ToolItem, UserMessageItem } from '../viewModels';
import { ChatAggregator, buildChatViewModel } from '../viewModels';

const SESSION_ID = 'sess-core';
const BASE_TS = 1_700_000_000_000;

function entry(seq: number, eventType: string, payload: unknown, overrides: Partial<JournalEvent> = {}): JournalEvent {
  return {
    sessionId: SESSION_ID,
    seq,
    eventType,
    payloadJson: typeof payload === 'string' ? payload : JSON.stringify(payload),
    createdAt: BASE_TS + seq,
    ...overrides,
  };
}

function build(entries: JournalEvent[]): ChatViewModel {
  return buildChatViewModel(entries);
}

function itemsOfType<T extends StreamItem['type']>(vm: ChatViewModel, type: T): Array<Extract<StreamItem, { type: T }>> {
  return vm.items.filter((item): item is Extract<StreamItem, { type: T }> => item.type === type);
}

function firstOfType<T extends StreamItem['type']>(vm: ChatViewModel, type: T): Extract<StreamItem, { type: T }> {
  const item = itemsOfType(vm, type)[0];
  if (!item) {
    throw new Error(`expected item type ${type}`);
  }
  return item;
}

function userMessage(seq: number, messageId: string, text: string, whole = true): JournalEvent {
  return entry(seq, whole ? 'user_message' : 'user_message_chunk', { kind: whole ? 'user_message' : 'user_message_chunk', messageId, text });
}

function agentMessage(seq: number, messageId: string, text: string, whole = true): JournalEvent {
  return entry(seq, whole ? 'agent_message' : 'agent_message_chunk', { kind: whole ? 'agent_message' : 'agent_message_chunk', messageId, text });
}

function thoughtMessage(seq: number, messageId: string, text: string, whole = true): JournalEvent {
  return entry(seq, whole ? 'agent_thought' : 'agent_thought_chunk', { kind: whole ? 'agent_thought' : 'agent_thought_chunk', messageId, text });
}

function toolEntry(seq: number, toolCallId: string, turnId = 'turn-tool', status = 'in_progress'): JournalEvent {
  return entry(
    seq,
    'tool_call',
    {
      kind: 'tool_call',
      toolCall: {
        toolCallId,
        title: `工具 ${toolCallId}`,
        name: 'Read',
        kind: 'read',
        status,
        rawInput: { path: `src/${toolCallId}.ts` },
      },
    },
    { turnId },
  );
}

const APPROVAL_OPTIONS = [
  { optionId: 'allow', name: '允许', kind: 'allow_once' },
  { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
];

function permissionRequest(seq: number, requestId: string | number, approvalId?: string): JournalEvent {
  const payload: Record<string, unknown> = {
    kind: 'permission_request',
    permission: {
      requestId,
      sessionId: SESSION_ID,
      title: `审批 ${String(requestId)}`,
      description: '需要用户确认',
      options: APPROVAL_OPTIONS,
    },
  };
  if (approvalId !== undefined) {
    payload.approvalId = approvalId;
    (payload.permission as Record<string, unknown>).approvalId = approvalId;
  }
  return entry(seq, 'permission_request', payload);
}

describe('buildChatViewModel · ACP/NormalizedEvent 形态覆盖', () => {
  const cases: Array<{ name: string; entries: JournalEvent[]; assert: (vm: ChatViewModel) => void }> = [
    {
      name: '01 user_message_chunk 顶层 text',
      entries: [userMessage(1, 'u1', '你好', false)],
      assert(vm) {
        const item = firstOfType(vm, 'user_message') as UserMessageItem;
        expect(item.text).toBe('你好');
      },
    },
    {
      name: '02 user_message_chunk raw.content.text',
      entries: [entry(1, 'user_message_chunk', { kind: 'user_message_chunk', messageId: 'u1', raw: { content: { type: 'text', text: 'raw 用户' } } })],
      assert(vm) {
        expect(firstOfType(vm, 'user_message').text).toBe('raw 用户');
      },
    },
    {
      name: '03 user_message 整条 content blocks 提取文本与图片',
      entries: [
        entry(1, 'user_message', {
          kind: 'user_message',
          messageId: 'u-img',
          raw: {
            content: [
              { type: 'text', text: '看图' },
              { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=', name: 'x.png', width: 10, height: 20 },
            ],
          },
        }),
      ],
      assert(vm) {
        const item = firstOfType(vm, 'user_message') as UserMessageItem;
        expect(item.text).toBe('看图');
        expect(item.images).toHaveLength(1);
        expect(item.images?.[0]).toMatchObject({ name: 'x.png', width: 10, height: 20, size: 5, mimeType: 'image/png', base64: 'aGVsbG8=' });
      },
    },
    {
      name: '04 user_prompt 文本开启 turn',
      entries: [entry(1, 'user_prompt', { kind: 'user_prompt', text: '请修复测试' })],
      assert(vm) {
        expect(vm.turnActive).toBe(true);
        expect(firstOfType(vm, 'user_message').text).toBe('请修复测试');
      },
    },
    {
      name: '05 user_prompt content blocks 图片附件',
      entries: [
        entry(1, 'user_prompt', {
          kind: 'user_prompt',
          raw: {
            content: [
              { type: 'text', text: '分析截图' },
              { type: 'image', mimeType: 'image/jpeg', data: 'AAEC', name: 'shot.jpg' },
            ],
          },
        }),
      ],
      assert(vm) {
        const item = firstOfType(vm, 'user_message') as UserMessageItem;
        expect(item.text).toBe('分析截图');
        expect(item.images?.[0]).toMatchObject({ name: 'shot.jpg', mimeType: 'image/jpeg' });
      },
    },
    {
      name: '06 user_prompt blob placeholder 从 preview 恢复文本',
      entries: [entry(1, 'user_prompt', { kind: 'user_prompt', blobPlaceholder: true, preview: '{"kind":"user_prompt","text":"很长 prompt 前缀"' }, { hasBlob: true })],
      assert(vm) {
        expect(firstOfType(vm, 'user_message').text).toBe('很长 prompt 前缀');
      },
    },
    {
      name: '07 agent_message_chunk 同 messageId 合并并保持 streaming',
      entries: [agentMessage(1, 'a1', '第一', false), agentMessage(2, 'a1', '第二', false)],
      assert(vm) {
        const item = firstOfType(vm, 'agent_message') as AgentMessageItem;
        expect(item.text).toBe('第一第二');
        expect(item.streaming).toBe(true);
      },
    },
    {
      name: '08 agent_message 整条覆盖 chunk 且关闭 streaming',
      entries: [agentMessage(1, 'a1', '片段', false), agentMessage(2, 'a1', '最终回答')],
      assert(vm) {
        const item = firstOfType(vm, 'agent_message') as AgentMessageItem;
        expect(item.text).toBe('最终回答');
        expect(item.streaming).toBe(false);
      },
    },
    {
      name: '09 agent_message_chunk raw.content.text 兼容形态',
      entries: [entry(1, 'agent_message_chunk', { kind: 'agent_message_chunk', messageId: 'a-raw', raw: { content: { type: 'text', text: 'raw agent' } } })],
      assert(vm) {
        expect(firstOfType(vm, 'agent_message').text).toBe('raw agent');
      },
    },
    {
      name: '10 agent_thought_chunk 折叠为 thought streaming',
      entries: [thoughtMessage(1, 't1', '先分析', false), thoughtMessage(2, 't1', '再实施', false)],
      assert(vm) {
        const item = firstOfType(vm, 'thought') as ThoughtItem;
        expect(item.text).toBe('先分析再实施');
        expect(item.streaming).toBe(true);
      },
    },
    {
      name: '11 agent_thought 整条收口',
      entries: [thoughtMessage(1, 't1', '思考片段', false), thoughtMessage(2, 't1', '完整思考')],
      assert(vm) {
        const item = firstOfType(vm, 'thought') as ThoughtItem;
        expect(item.text).toBe('完整思考');
        expect(item.streaming).toBe(false);
      },
    },
    {
      name: '12 正文开始后既有 streaming thought 自动收口',
      entries: [thoughtMessage(1, 't1', '思考中', false), agentMessage(2, 'a1', '正文', false)],
      assert(vm) {
        expect((firstOfType(vm, 'thought') as ThoughtItem).streaming).toBe(false);
        expect((firstOfType(vm, 'agent_message') as AgentMessageItem).streaming).toBe(true);
      },
    },
    {
      name: '13 tool_call 完整字段进入工具卡',
      entries: [toolEntry(1, 'tc-full')],
      assert(vm) {
        const item = firstOfType(vm, 'tool') as ToolItem;
        expect(item).toMatchObject({ toolCallId: 'tc-full', name: 'Read', title: '工具 tc-full', toolKind: 'read', status: 'in_progress' });
        expect(item.rawInput).toContain('src/tc-full.ts');
      },
    },
    {
      name: '14 tool_call_update 合并状态并解包 rawOutput.output',
      entries: [
        toolEntry(1, 'tc-update'),
        entry(2, 'tool_call_update', { kind: 'tool_call_update', toolCall: { toolCallId: 'tc-update', status: 'completed', rawOutput: { output: 'done', error: '' } } }, { turnId: 'turn-tool' }),
      ],
      assert(vm) {
        const item = firstOfType(vm, 'tool') as ToolItem;
        expect(item.status).toBe('completed');
        expect(item.rawOutput).toBe('done');
      },
    },
    {
      name: '15 tool_call_content_chunk 按到达顺序追加 contentLines',
      entries: [
        toolEntry(1, 'tc-lines'),
        entry(2, 'tool_call_content_chunk', { kind: 'tool_call_content_chunk', toolCall: { toolCallId: 'tc-lines' }, raw: { content: { type: 'text', text: 'line1\n' } } }, { turnId: 'turn-tool' }),
        entry(3, 'tool_call_content_chunk', { kind: 'tool_call_content_chunk', toolCall: { toolCallId: 'tc-lines' }, raw: { content: { type: 'text', text: 'line2\n' } } }, { turnId: 'turn-tool' }),
      ],
      assert(vm) {
        expect((firstOfType(vm, 'tool') as ToolItem).contentLines).toEqual(['line1\n', 'line2\n']);
      },
    },
    {
      name: '16 空 payload 的 blob-backed tool_call_update 元数据补丁同 turn 最近工具',
      entries: [toolEntry(1, 'tc-blob', 'turn-blob'), entry(2, 'tool_call_update', '', { turnId: 'turn-blob', hasBlob: true })],
      assert(vm) {
        const tools = itemsOfType(vm, 'tool') as ToolItem[];
        expect(tools).toHaveLength(1);
        expect(tools[0]).toMatchObject({ toolCallId: 'tc-blob', hasBlob: true, blobSeq: 2, status: 'in_progress' });
      },
    },
    {
      name: '17 blob placeholder preview 可恢复工具 id/title',
      entries: [
        entry(1, 'tool_call', {
          kind: 'tool_call',
          blobPlaceholder: true,
          preview: '{"kind":"tool_call","toolCall":{"toolCallId":"tc-preview","title":"大型输出","status":"in_progress"',
        }),
      ],
      assert(vm) {
        const item = firstOfType(vm, 'tool') as ToolItem;
        expect(item.toolCallId).toBe('tc-preview');
        expect(item.title).toBe('大型输出');
        expect(item.hasBlob).toBe(true);
      },
    },
    {
      name: '18 plan entries 初始渲染',
      entries: [
        entry(1, 'plan', {
          kind: 'plan',
          raw: { plan: { id: 'p1', entries: [{ id: 's1', content: '定位', status: 'completed' }, { id: 's2', content: '修复', status: 'in_progress' }] } },
        }),
      ],
      assert(vm) {
        const plan = firstOfType(vm, 'plan');
        expect(plan.steps).toEqual([
          { id: 's1', text: '定位', status: 'completed' },
          { id: 's2', text: '修复', status: 'in_progress' },
        ]);
      },
    },
    {
      name: '19 plan_update 按步骤 id 合并且保留未提及步骤',
      entries: [
        entry(1, 'plan', { kind: 'plan', raw: { plan: { id: 'p1', entries: [{ id: 's1', content: '定位', status: 'completed' }, { id: 's2', content: '修复', status: 'in_progress' }] } } }),
        entry(2, 'plan_update', { kind: 'plan_update', raw: { plan: { id: 'p1', entries: [{ id: 's2', content: '修复', status: 'completed' }, { id: 's3', content: '验证', status: 'pending' }] } } }),
      ],
      assert(vm) {
        expect(firstOfType(vm, 'plan').steps).toEqual([
          { id: 's1', text: '定位', status: 'completed' },
          { id: 's2', text: '修复', status: 'completed' },
          { id: 's3', text: '验证', status: 'pending' },
        ]);
      },
    },
    {
      name: '20 notice level/text/subagentSessionId',
      entries: [entry(1, 'notice', { kind: 'notice', raw: { level: 'warning', message: '注意磁盘空间', subagentSessionId: 'sub-1' } })],
      assert(vm) {
        expect(firstOfType(vm, 'notice')).toMatchObject({ level: 'warning', text: '注意磁盘空间', subagentSessionId: 'sub-1' });
      },
    },
    {
      name: '21 畸形 payloadJson 降级 unknown_update 且保留原文',
      entries: [entry(1, 'future_update', '{not-json')],
      assert(vm) {
        const item = firstOfType(vm, 'unknown');
        expect(item.variant).toBe('future_update');
        expect(item.rawText).toBe('{not-json');
      },
    },
    {
      name: '22 usage_update/mode/session title 会话态',
      entries: [
        entry(1, 'usage_update', { kind: 'usage_update', usage: { used: 123, size: 1000, cost: 0.2 } }),
        entry(2, 'current_mode_update', { kind: 'current_mode_update', modeId: 'code' }),
        entry(3, 'session_info_update', { kind: 'session_info_update', title: '调试会话' }),
      ],
      assert(vm) {
        expect(vm.usage).toEqual({ used: 123, size: 1000, cost: 0.2 });
        expect(vm.modeId).toBe('code');
        expect(vm.sessionTitle).toBe('调试会话');
      },
    },
    {
      name: '23 config_option_update 全量与补丁合并',
      entries: [
        entry(1, 'config_option_update', { kind: 'config_option_update', raw: { optionId: 'model', label: '模型', values: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], current: 'a' } }),
        entry(2, 'config_option_update', { kind: 'config_option_update', raw: { optionId: 'model', current: 'b' } }),
      ],
      assert(vm) {
        expect(vm.configOptions).toEqual([{ id: 'model', label: '模型', values: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], currentId: 'b' }]);
      },
    },
    {
      name: '24 available_commands_update ACP 对象数组补前导斜杠',
      entries: [entry(1, 'available_commands_update', { kind: 'available_commands_update', raw: { availableCommands: [{ name: 'compact' }, { name: '/review' }, { description: '缺 name' }] } })],
      assert(vm) {
        expect(vm.availableCommands).toEqual(['/compact', '/review']);
      },
    },
    {
      name: '25 turn_completed 关闭所有 streaming 并结束 turn',
      entries: [entry(1, 'user_prompt', { kind: 'user_prompt', text: 'go' }), agentMessage(2, 'a1', '回答中', false), entry(3, 'turn_completed', { kind: 'turn_completed' })],
      assert(vm) {
        expect(vm.turnActive).toBe(false);
        expect((firstOfType(vm, 'agent_message') as AgentMessageItem).streaming).toBe(false);
      },
    },
    {
      name: '26 turn_failed 标记未终态工具 interrupted 并产生 error notice',
      entries: [toolEntry(1, 'tc-fail', 'turn-fail'), entry(2, 'turn_failed', { kind: 'turn_failed', raw: { stopReason: 'error' } }, { turnId: 'turn-fail' })],
      assert(vm) {
        expect((firstOfType(vm, 'tool') as ToolItem).interrupted).toBe(true);
        expect(firstOfType(vm, 'notice')).toMatchObject({ level: 'error', text: '本轮已中断:error' });
      },
    },
    {
      name: '27 turn_cancelled 标记中断但不制造 failed 文案',
      entries: [toolEntry(1, 'tc-cancel', 'turn-cancel'), entry(2, 'turn_cancelled', { kind: 'turn_cancelled' }, { turnId: 'turn-cancel' })],
      assert(vm) {
        expect((firstOfType(vm, 'tool') as ToolItem).interrupted).toBe(true);
        expect(itemsOfType(vm, 'notice')).toHaveLength(0);
      },
    },
    {
      name: '28 process_exit 兜底中断所有未终态工具',
      entries: [toolEntry(1, 'tc-exit', 'turn-a'), entry(2, 'process_exit', { kind: 'process_exit' })],
      assert(vm) {
        expect((firstOfType(vm, 'tool') as ToolItem).interrupted).toBe(true);
        expect(vm.turnActive).toBe(false);
      },
    },
    {
      name: '29 spawn_failed 渲染错误通知',
      entries: [entry(1, 'spawn_failed', { kind: 'spawn_failed', raw: { message: 'agent 不存在' } })],
      assert(vm) {
        expect(firstOfType(vm, 'notice')).toMatchObject({ level: 'error', text: 'agent 不存在' });
      },
    },
    {
      name: '30 session_resumed/session_started 不产生伪消息且安全收口',
      entries: [entry(1, 'session_resumed', { kind: 'session_resumed' }), entry(2, 'session_started', { kind: 'session_started' })],
      assert(vm) {
        expect(vm.items).toEqual([]);
        expect(vm.turnActive).toBe(false);
      },
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      testCase.assert(build(testCase.entries));
    });
  }
});

describe('连续工具调用自动分组', () => {
  it('连续 2 个工具不分组', () => {
    const vm = build([toolEntry(1, 't1'), toolEntry(2, 't2')]);
    expect(itemsOfType(vm, 'tool')).toHaveLength(2);
    expect(itemsOfType(vm, 'tool_group')).toHaveLength(0);
  });

  it('连续 3 个同 turn 工具分组成 1 个 tool_group,保留顺序与状态计数', () => {
    const vm = build([
      toolEntry(1, 't1', 'turn-g', 'completed'),
      toolEntry(2, 't2', 'turn-g', 'completed'),
      toolEntry(3, 't3', 'turn-g', 'in_progress'),
    ]);
    const groups = itemsOfType(vm, 'tool_group') as ToolGroupItem[];
    expect(groups).toHaveLength(1);
    expect(groups[0].tools.map((tool) => tool.toolCallId)).toEqual(['t1', 't2', 't3']);
    expect(groups[0].toolCount).toBe(3);
    expect(groups[0].statusCounts).toEqual({ completed: 2, in_progress: 1 });
    expect(groups[0].turnId).toBe('turn-g');
    expect(itemsOfType(vm, 'tool')).toHaveLength(0);
  });

  it('被用户消息打断时不跨消息分组', () => {
    const vm = build([
      toolEntry(1, 't1'),
      toolEntry(2, 't2'),
      entry(3, 'user_prompt', { kind: 'user_prompt', text: '插入用户消息' }),
      toolEntry(4, 't3'),
    ]);
    expect(itemsOfType(vm, 'tool')).toHaveLength(3);
    expect(itemsOfType(vm, 'tool_group')).toHaveLength(0);
  });

  it('显式 turnId 不同即拆段,2+1 不成分组', () => {
    const vm = build([toolEntry(1, 't1', 'turn-a'), toolEntry(2, 't2', 'turn-a'), toolEntry(3, 't3', 'turn-b')]);
    expect(itemsOfType(vm, 'tool')).toHaveLength(3);
    expect(itemsOfType(vm, 'tool_group')).toHaveLength(0);
  });

  it('无 turnId 的 legacy 事件也按 user_prompt/turn_completed 边界拆段', () => {
    const withoutTurn = (seq: number, id: string): JournalEvent =>
      entry(seq, 'tool_call', { kind: 'tool_call', toolCall: { toolCallId: id, title: id, status: 'in_progress' } });
    const vm = build([
      entry(1, 'user_prompt', { kind: 'user_prompt', text: '第一轮' }),
      withoutTurn(2, 'a1'),
      withoutTurn(3, 'a2'),
      entry(4, 'turn_completed', { kind: 'turn_completed' }),
      entry(5, 'user_prompt', { kind: 'user_prompt', text: '第二轮' }),
      withoutTurn(6, 'b1'),
    ]);
    expect(itemsOfType(vm, 'tool')).toHaveLength(3);
    expect(itemsOfType(vm, 'tool_group')).toHaveLength(0);
  });
});

describe('ChatAggregator append/prepend', () => {
  it('空批与重复 seq 幂等返回同一快照引用', () => {
    const aggregator = new ChatAggregator();
    const initial = aggregator.append([agentMessage(1, 'a1', '一')]);
    expect(aggregator.append([])).toBe(initial);
    expect(aggregator.append([agentMessage(1, 'a1', '重复不应生效')])).toBe(initial);
    expect(firstOfType(aggregator.snapshot(), 'agent_message').text).toBe('一');
  });

  it('prepend olderEvents 后顺序正确、无重复,既有 item 引用稳定', () => {
    const aggregator = new ChatAggregator();
    const currentEvents = [agentMessage(8, 'm-current', '当前回答'), toolEntry(9, 'tc-current', 'turn-current', 'completed')];
    const initial = aggregator.append(currentEvents);
    const currentMessage = firstOfType(initial, 'agent_message');
    const currentTool = firstOfType(initial, 'tool');

    const olderEvents = [
      entry(1, 'user_prompt', { kind: 'user_prompt', text: '最早问题' }),
      agentMessage(2, 'm-old', '最早回答'),
      agentMessage(8, 'm-current', '当前回答'),
    ];
    const prepended = aggregator.prepend(olderEvents);

    expect(prepended).not.toBe(initial);
    expect(prepended.items.map((item) => item.key)).toEqual(['prompt:1', 'agent:m-old', 'agent:m-current', 'tool:tc-current']);
    expect(firstOfType(prepended, 'agent_message') === currentMessage).toBe(false);
    const currentAfter = prepended.items.find((item) => item.key === currentMessage.key);
    expect(currentAfter).toBe(currentMessage);
    const toolAfter = prepended.items.find((item) => item.key === currentTool.key);
    expect(toolAfter).toBe(currentTool);
    expect(prepended.lastSeq).toBe(9);
  });

  it('prepend 时既有 3+ 工具组引用在语义未变时复用', () => {
    const aggregator = new ChatAggregator();
    const initial = aggregator.append([
      toolEntry(5, 'g1', 'turn-g', 'completed'),
      toolEntry(6, 'g2', 'turn-g', 'completed'),
      toolEntry(7, 'g3', 'turn-g', 'completed'),
    ]);
    const initialGroup = firstOfType(initial, 'tool_group');
    const prepended = aggregator.prepend([entry(1, 'user_prompt', { kind: 'user_prompt', text: 'older' })]);
    const nextGroup = firstOfType(prepended, 'tool_group');
    expect(nextGroup).toBe(initialGroup);
  });

  it('prepend 同 seq 保真替换:blob 占位可被水化 payload 更正', () => {
    const aggregator = new ChatAggregator();
    const placeholder = entry(4, 'user_prompt', { kind: 'user_prompt', blobPlaceholder: true, preview: '{"kind":"user_prompt","text":"前缀"' }, { hasBlob: true });
    const initial = aggregator.append([placeholder]);
    expect(firstOfType(initial, 'user_message').text).toBe('前缀');

    const hydrated = entry(4, 'user_prompt', { kind: 'user_prompt', text: '完整 prompt', raw: { content: [{ type: 'text', text: '完整 prompt' }] } });
    const next = aggregator.prepend([hydrated]);
    expect(firstOfType(next, 'user_message').text).toBe('完整 prompt');
    expect(next.items.filter((item) => item.key === 'prompt:4')).toHaveLength(1);
  });

  it('prepend 空页/完全重复页返回同一快照引用', () => {
    const aggregator = new ChatAggregator();
    const initial = aggregator.append([agentMessage(2, 'a2', 'x')]);
    expect(aggregator.prepend([])).toBe(initial);
    expect(aggregator.prepend([agentMessage(2, 'a2', 'x')])).toBe(initial);
  });
});

describe('审批队列与标识语义', () => {
  it('多个 pending 审批按 seq/时间稳定排队,pendingApproval 是最早一个', () => {
    const vm = build([permissionRequest(1, 'req-a'), permissionRequest(2, 'req-b'), permissionRequest(3, 'req-c')]);
    expect(vm.pendingApprovals.map((item) => item.requestId)).toEqual(['req-a', 'req-b', 'req-c']);
    expect(vm.pendingApproval?.requestId).toBe('req-a');
  });

  it('显式 approvalId 优先关联 resolution,legacy requestId 不参与伪造', () => {
    const vm = build([
      permissionRequest(1, 'legacy-req', 'ap-explicit'),
      entry(2, 'permission_resolved', { kind: 'permission_resolved', approvalId: 'ap-explicit', raw: { optionId: 'allow' } }),
    ]);
    const approval = firstOfType(vm, 'approval') as ApprovalItem;
    expect(approval.hasExplicitApprovalId).toBe(true);
    expect(approval.state).toBe('answered');
    expect(approval.chosen).toEqual({ optionId: 'allow', name: '允许' });
    expect(vm.pendingApproval).toBeNull();
  });

  it('legacy requestId 无显式 approvalId 时保持 typed id,并可用同类型 resolution 关联', () => {
    const vm = build([
      permissionRequest(1, 'req-legacy'),
      entry(2, 'permission_resolved', { kind: 'permission_resolved', raw: { requestId: 'req-legacy', optionId: 'deny' } }),
    ]);
    const approval = firstOfType(vm, 'approval') as ApprovalItem;
    expect(approval.hasExplicitApprovalId).toBe(false);
    expect(approval.approvalId).toBe('');
    expect(approval.requestId).toBe('req-legacy');
    expect(approval.state).toBe('answered');
    expect(approval.chosen?.optionId).toBe('deny');
  });

  it('server_request_cancelled 仅撤回目标审批,其他 pending 审批保留', () => {
    const vm = build([
      permissionRequest(1, 'req-a'),
      permissionRequest(2, 'req-b'),
      entry(3, 'server_request_cancelled', { kind: 'server_request_cancelled', cancelledRequestId: 'req-b' }),
    ]);
    const approvals = itemsOfType(vm, 'approval') as ApprovalItem[];
    expect(approvals.find((item) => item.requestId === 'req-a')?.state).toBe('pending');
    expect(approvals.find((item) => item.requestId === 'req-b')?.state).toBe('stale');
    expect(vm.pendingApprovals.map((item) => item.requestId)).toEqual(['req-a']);
  });

  it('数字形字符串 requestId、数字 requestId 与同形 opaque approvalId 是三个不同命名空间', () => {
    const vm = build([
      permissionRequest(1, 'req-alpha', '42'),
      permissionRequest(2, '42'),
      permissionRequest(3, 42),
    ]);

    expect(vm.pendingApprovals).toHaveLength(3);
    expect(new Set(vm.pendingApprovals.map((item) => item.key)).size).toBe(3);
    expect(vm.pendingApprovals.map((item) => item.hasExplicitApprovalId === true)).toEqual([true, false, false]);
  });

  it('resolution 严格按 legacy JSON 类型匹配:number 42 不命中 string "42" 或 opaque "42"', () => {
    const vm = build([
      permissionRequest(1, 'req-alpha', '42'),
      permissionRequest(2, '42'),
      permissionRequest(3, 42),
      entry(4, 'permission_resolved', { kind: 'permission_resolved', raw: { requestId: 42, optionId: 'allow' } }),
    ]);
    const approvals = itemsOfType(vm, 'approval') as ApprovalItem[];
    const opaque = approvals.find((item) => item.hasExplicitApprovalId === true);
    const legacyString = approvals.find((item) => item.requestId === '42');
    const legacyNumber = approvals.find((item) => item.requestId === 42);
    expect(opaque?.state).toBe('pending');
    expect(legacyString?.state).toBe('pending');
    expect(legacyNumber?.state).toBe('answered');
    expect(vm.pendingApprovals).toHaveLength(2);
  });

  it('已终态 legacy id 被新世代复用时生成 generation key,后续 resolution 不改写旧审批', () => {
    const vm = build([
      permissionRequest(1, 'reuse'),
      entry(2, 'permission_resolved', { kind: 'permission_resolved', raw: { requestId: 'reuse', optionId: 'allow' } }),
      permissionRequest(3, 'reuse'),
      entry(4, 'permission_resolved', { kind: 'permission_resolved', raw: { requestId: 'reuse', optionId: 'deny' } }),
    ]);
    const approvals = itemsOfType(vm, 'approval') as ApprovalItem[];
    expect(approvals).toHaveLength(2);
    expect(approvals[0].state).toBe('answered');
    expect(approvals[0].chosen?.optionId).toBe('allow');
    expect(approvals[1].state).toBe('answered');
    expect(approvals[1].chosen?.optionId).toBe('deny');
    expect(approvals[1].key).toContain(':generation:3');
    expect(vm.pendingApprovals).toHaveLength(0);
  });
});

it('isolates reused ids by journal turn while appending chunks', () => {
  const vm = build(['a', 'b', 'b'].map((turnId, i) => ({ ...thoughtMessage(i + 1, 'same', String(i), false), turnId })));
  expect(itemsOfType(vm, 'thought').map(t => t.text)).toEqual(['0', '12']);
});

it.each([toolEntry(2, 'a'), permissionRequest(2, 'ask')])('closes thoughts on $eventType', event => {
  expect(firstOfType(build([thoughtMessage(1, 'r', 'thinking', false), event]), 'thought').streaming).toBe(false);
});

it('preserves interleaved thoughts inside a tool group', () => {
  const vm = build([toolEntry(1, 'a'), thoughtMessage(2, 'r', 'why'), toolEntry(3, 'b'), toolEntry(4, 'c')]);
  expect(vm.items).toMatchObject([{ type: 'tool_group', steps: [{type:'tool'}, {text:'why'}, {type:'tool'}, {type:'tool'}] }]);
});

it('keeps legacy turns and trailing thoughts separate', () => {
  const vm = build([
    entry(1, 'user_prompt', {kind:'user_prompt', text:'one'}), agentMessage(2, 'same', 'first'),
    entry(3, 'user_prompt', {kind:'user_prompt', text:'two'}), agentMessage(4, 'same', 'next'),
    toolEntry(5, 'a'), thoughtMessage(6, 'r', 'why'), toolEntry(7, 'b'), thoughtMessage(8, 'end', 'last'),
  ]);
  expect(itemsOfType(vm, 'agent_message').map(m => m.text)).toEqual(['first', 'next']);
  expect(vm.items.slice(-4).map(i => i.type)).toEqual(['tool', 'thought', 'tool', 'thought']);
});

it('keeps the group key and leaves the last thought outside', () => {
  const agg = new ChatAggregator();
  const initial = agg.append([toolEntry(1, 'a'), toolEntry(2, 'b'), toolEntry(3, 'c')]);
  const updated = agg.append([thoughtMessage(4, 'r', 'why'), toolEntry(5, 'd'), thoughtMessage(6, 'end', 'last')]);
  expect(updated.items).toMatchObject([{ key: initial.items[0].key, toolCount: 4 }, { type: 'thought', text: 'last' }]);
});
