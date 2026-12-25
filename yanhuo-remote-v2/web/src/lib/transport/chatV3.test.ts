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
