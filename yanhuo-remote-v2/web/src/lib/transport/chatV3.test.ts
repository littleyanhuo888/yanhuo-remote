import { beforeEach, describe, expect, it } from 'vitest';
import { ChatV3Projection } from './chatV3';
import type { CloudEnvelope } from './types';

function envelope(event: CloudEnvelope['event']): CloudEnvelope {
  return { v: 1, sessionId: 'session-1', ts: 1, event };
}

describe('ChatV3Projection', () => {
  let projection: ChatV3Projection;

  beforeEach(() => {
    projection = new ChatV3Projection();
  });

  it('prepends history without replacing a newer live item or duplicating it',()=>{
    const message=(id:string, text:string,startedAtMs:number)=>envelope({type:'item',turnId:'t',item:{id,kind:'agent_message',text,startedAtMs}});
    projection.apply(message('a','live',2));
    projection.prepend([message('b','earlier',1),message('a','old',2)]);
    expect(projection.viewModel().items).toMatchObject([{text:'earlier'},{text:'live'}]);
  });

  it('folds user/agent messages, tools, plans and approvals into the shared view model', () => {
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'user-1',
          kind: 'user_message',
          startedAtMs: 10,
          content: [{ type: 'text', text: 'hello desktop' }],
        },
      }),
    );
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'agent-1',
          kind: 'agent_message',
          startedAtMs: 20,
          completedAtMs: 30,
          text: 'working on it',
        },
      }),
    );
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'tool-1',
          kind: 'tool_call',
          startedAtMs: 25,
          title: 'Run tests',
          toolKind: 'execute',
          toolName: 'shell',
          status: 'running',
          content: [{ type: 'terminal', command: 'npm test', output: 'ok' }],
        },
      }),
    );
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'approval-1',
          kind: 'approval_request',
          startedAtMs: 40,
          title: 'Run command',
          reason: 'npm test',
          status: 'pending',
          options: [
            { optionId: 'allow', label: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', label: 'Decline', kind: 'reject_once' },
          ],
        },
      }),
    );

    const vm = projection.viewModel();
    expect(vm.items.map((item) => item.type)).toEqual(['user_message', 'agent_message', 'tool', 'approval']);
    expect(vm.pendingApprovals).toHaveLength(1);
    expect(vm.pendingApproval?.title).toBe('Run command');
    expect(vm.pendingApproval?.options).toHaveLength(2);
    const userMessage = vm.items[0];
    expect(userMessage.type === 'user_message' ? userMessage.text : '').toBe('hello desktop');
    const tool = vm.items[2];
    expect(tool.type === 'tool' ? tool.status : '').toBe('in_progress');
    expect(tool.type === 'tool' ? tool.contentLines.join('\n') : '').toContain('npm test');
  });

  it('appends streaming text deltas onto agent messages', () => {
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: { id: 'agent-1', kind: 'agent_message', startedAtMs: 10, text: 'hel' },
      }),
    );
    projection.apply({ v: 1, sessionId: 'session-1', ts: 2, delta: { type: 'text', itemId: 'agent-1', append: 'lo' } });
    const vm = projection.viewModel();
    const message = vm.items[0];
    expect(message.type === 'agent_message' ? message.text : '').toBe('hello');
    expect(message.type === 'agent_message' ? message.streaming : false).toBe(true);
  });

  it('tracks session mode/config/usage and clears on reset', () => {
    projection.apply(
      envelope({
        type: 'session',
        session: {
          status: 'running',
          harness: 'claude-code',
          title: 'desktop chat',
          modeId: 'default',
          configOptions: [
            {
              id: 'model',
              label: 'Model',
              currentValue: 'sonnet',
              options: [{ id: 'sonnet', label: 'Sonnet' }],
            },
          ],
        },
      }),
    );
    projection.apply(
      envelope({
        type: 'turn',
        turn: {
          id: 'turn-1',
          status: 'running',
          startedAtMs: 1,
          sessionUsage: { contextUsed: 1000, contextSize: 20000, costUsd: 0.01 },
        },
      }),
    );
    const vm = projection.viewModel();
    expect(vm.sessionTitle).toBe('desktop chat');
    expect(vm.modeId).toBe('default');
    expect(vm.configOptions).toHaveLength(1);
    expect(vm.usage).toEqual({ used: 1000, size: 20000, cost: 0.01 });
    expect(vm.turnActive).toBe(true);

    projection.apply({ v: 1, sessionId: 'session-1', ts: 3, reset: { reason: 'invalid_cursor' } });
    expect(projection.viewModel().items).toHaveLength(0);
    expect(projection.viewModel().sessionTitle).toBeNull();
  });
});

describe('ChatV3Projection Wave 3 surfaces', () => {
  let projection: ChatV3Projection;

  beforeEach(() => {
    projection = new ChatV3Projection();
  });

  function userMessage(id: string, startedAtMs: number, extra: Record<string, unknown> = {}): CloudEnvelope {
    return envelope({
      type: 'item',
      turnId: 'turn-1',
      item: {
        id,
        kind: 'user_message',
        startedAtMs,
        content: [{ type: 'text', text: `text-of-${id}` }],
        ...extra,
      },
    });
  }

  it('projects queued prompts both inline (marked) and into queuedPrompts, and unmarks on consume', () => {
    projection.apply(userMessage('q1', 10, { queued: true, clientId: 'client-q1' }));
    let vm = projection.viewModel();
    const inline = vm.items[0];
    expect(inline.type).toBe('user_message');
    expect(inline.type === 'user_message' ? inline.queued : undefined).toBe(true);
    expect(vm.queuedPrompts).toHaveLength(1);
    expect(vm.queuedPrompts?.[0]).toMatchObject({ itemId: 'q1', clientId: 'client-q1', text: 'text-of-q1' });

    // 队列消费:host 重发同一 item 去掉 queued 标记(upsert 全量替换)。
    projection.apply(userMessage('q1', 10));
    vm = projection.viewModel();
    expect(vm.items[0]?.type === 'user_message' ? (vm.items[0] as { queued?: boolean }).queued : undefined).toBeUndefined();
    expect(vm.queuedPrompts ?? []).toHaveLength(0);
  });

  it('queued prompt text contract: pure text parts only, never 📎 pseudo-lines (R3 root-cause regression)', () => {
    projection.apply(
      userMessage('qa1', 10, {
        queued: true,
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'attachment', name: 'foo.png', mimeType: 'image/png', attachmentId: 'att-1' },
        ],
      }),
    );
    const vm = projection.viewModel();
    const queued = vm.queuedPrompts?.[0];
    // 契约:queuedPrompts[].text 仅 text parts 拼接,附件伪行绝不出现在其中——
    // 编辑草稿以它为源,含伪行会被当成用户输入写回 host(R3 P1 根因)。
    expect(queued?.text).toBe('look at this');
    expect(queued?.text).not.toContain('📎');
    // 结构化 content 完整保留附件(update 重组依赖)。
    expect(queued?.content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'attachment', name: 'foo.png', mimeType: 'image/png', attachmentId: 'att-1' },
    ]);
    // 时间线展示仍含 📎 伪行(纯展示语义不变)。
    const inline = vm.items[0];
    expect(inline.type === 'user_message' ? inline.text : '').toContain('📎 foo.png');
  });

  it('never renders discarded prompts (they never reached the agent)', () => {
    projection.apply(userMessage('d1', 10, { queued: true }));
    projection.apply(userMessage('d1', 10, { discarded: true }));
    const vm = projection.viewModel();
    expect(vm.items).toHaveLength(0);
    expect(vm.queuedPrompts ?? []).toHaveLength(0);
  });

  it('attaches elicitation forms onto the approval item they arrive as', () => {
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'elicitation:mint-1',
          kind: 'approval_request',
          startedAtMs: 5,
          title: 'agent 提问',
          status: 'pending',
          form: {
            message: '选哪个方向?',
            fields: [
              { id: 'direction', title: '方向', input: 'single', required: true, options: [{ value: 'a', label: '方案 A' }] },
              { id: 'notes', input: 'text' },
            ],
          },
        },
      }),
    );
    const vm = projection.viewModel();
    expect(vm.pendingApprovals).toHaveLength(1);
    const approval = vm.pendingApprovals[0];
    expect(approval?.form?.message).toBe('选哪个方向?');
    expect(approval?.form?.fields).toHaveLength(2);
    expect(approval?.form?.fields[0]?.options?.[0]?.value).toBe('a');
    expect(approval?.options).toHaveLength(0);
  });

  it('projects subagent flags and nested parentItemId linkage without fabrication', () => {
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'tool-parent',
          kind: 'tool_call',
          startedAtMs: 5,
          title: '探索代码库',
          toolKind: 'think',
          toolName: 'task',
          status: 'running',
          content: [],
          subagent: true,
          subagentStatus: 'running',
          canSteer: true,
          canStop: true,
          canBackground: true,
        },
      }),
    );
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: {
          id: 'tool-child',
          kind: 'tool_call',
          startedAtMs: 6,
          parentItemId: 'tool-parent',
          title: 'Read file',
          toolKind: 'read',
          toolName: 'read',
          status: 'completed',
          content: [],
        },
      }),
    );
    const vm = projection.viewModel();
    const parent = vm.items[0];
    expect(parent.type === 'tool' ? parent.subagent : undefined).toBe(true);
    expect(parent.type === 'tool' ? parent.subagentStatus : undefined).toBe('running');
    expect(parent.type === 'tool' ? parent.canSteer : undefined).toBe(true);
    expect(parent.type === 'tool' ? parent.canStop : undefined).toBe(true);
    expect(parent.type === 'tool' ? parent.canBackground : undefined).toBe(true);
    // 非子代理工具不得伪造这些标记。
    const child = vm.items[1];
    expect(child.type === 'tool' ? child.subagent : undefined).toBeUndefined();
    expect(child.type === 'tool' ? child.parentItemId : undefined).toBe('tool-parent');
  });

  it('projects nested agent messages and reasoning with parentItemId', () => {
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: { id: 'a1', kind: 'agent_message', startedAtMs: 1, completedAtMs: 2, text: 'nested reply', parentItemId: 'tool-parent' },
      }),
    );
    projection.apply(
      envelope({
        type: 'item',
        turnId: 'turn-1',
        item: { id: 'r1', kind: 'reasoning', startedAtMs: 3, text: 'nested thought', parentItemId: 'tool-parent' },
      }),
    );
    const vm = projection.viewModel();
    expect(vm.items[0]?.type === 'agent_message' ? (vm.items[0] as { parentItemId?: string }).parentItemId : undefined).toBe('tool-parent');
    expect(vm.items[1]?.type === 'thought' ? (vm.items[1] as { parentItemId?: string }).parentItemId : undefined).toBe('tool-parent');
  });

  it('projects usage-limit, queue state, background tasks and session status verbatim', () => {
    projection.apply(
      envelope({
        type: 'session',
        session: {
          status: 'awaiting_input',
          harness: 'claude-code',
          queuePaused: true,
          queueControls: true,
          queuePausedByLimit: true,
          usageLimit: { hitAtMs: 100, resetsAtMs: 200, resumeAtReset: true, resumesAtMs: 210, window: 'five_hour', model: 'claude' },
          backgroundTasks: [
            { id: 'task-1', kind: 'subagent', name: '探索', canStop: true, canSteer: true, subagentStatus: 'running', startedAtMs: 50 },
          ],
          awaitingBackground: false,
        },
      }),
    );
    const vm = projection.viewModel();
    expect(vm.sessionStatus).toBe('awaiting_input');
    expect(vm.queuePaused).toBe(true);
    expect(vm.queueControls).toBe(true);
    expect(vm.queuePausedByLimit).toBe(true);
    expect(vm.usageLimit).toMatchObject({ hitAtMs: 100, resetsAtMs: 200, resumeAtReset: true, window: 'five_hour' });
    expect(vm.backgroundTasks).toHaveLength(1);
    expect(vm.backgroundTasks?.[0]).toMatchObject({ id: 'task-1', kind: 'subagent', canStop: true });
    expect(vm.awaitingBackground).toBe(false);
  });

  it('projects turn status and failure details without inventing kinds', () => {
    projection.apply(
      envelope({
        type: 'turn',
        turn: {
          id: 'turn-1',
          status: 'failed',
          startedAtMs: 1,
          completedAtMs: 2,
          error: { message: 'hit your usage limit', kind: 'usage_limit', detail: 'stderr noise', loginCommand: 'claude login' },
        },
      }),
    );
    const vm = projection.viewModel();
    expect(vm.turnStatus).toBe('failed');
    expect(vm.turnError).toMatchObject({ message: 'hit your usage limit', kind: 'usage_limit', loginCommand: 'claude login' });
  });

  it('omits additive keys entirely when the host never reported them', () => {
    projection.apply(envelope({ type: 'session', session: { status: 'idle', harness: 'claude-code' } }));
    const vm = projection.viewModel();
    expect('usageLimit' in vm).toBe(false);
    expect('queuePaused' in vm).toBe(false);
    expect('backgroundTasks' in vm).toBe(false);
    expect(vm.sessionStatus).toBe('idle');
  });
});
