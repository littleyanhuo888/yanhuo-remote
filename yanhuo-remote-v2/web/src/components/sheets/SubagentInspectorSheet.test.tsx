import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SubagentInspectorSheet } from './SubagentInspectorSheet';
import type {
  SubagentInspectorOperations,
  SubagentItem,
  SubagentStoredItem,
} from './SubagentInspectorSheet';

function toolItem(id: string, overrides: Partial<SubagentItem> = {}): SubagentItem {
  return {
    id,
    kind: 'tool_call',
    title: id,
    toolKind: 'execute',
    toolName: 'bash',
    status: 'running',
    startedAtMs: 1,
    content: [],
    bodyOmitted: true,
    ...overrides,
  };
}

function stored(item: SubagentItem): SubagentStoredItem {
  return { item, turnId: 'turn-1' };
}

function subagentItem(overrides: Partial<SubagentItem> = {}): SubagentItem {
  return toolItem('subagent:child-1', {
    title: '调查失败原因',
    subagent: true,
    subagentStatus: 'running',
    canSteer: true,
    canStop: true,
    canBackground: true,
    ...overrides,
  });
}

function fixtureItems(): SubagentStoredItem[] {
  return [
    stored(subagentItem()),
    stored({
      id: 'sub:child-1:agent_message:a1',
      kind: 'agent_message',
      parentItemId: 'subagent:child-1',
      startedAtMs: 2,
      text: '我先检查测试输出',
    }),
    stored(toolItem('sub:child-1:tool:t1', {
      parentItemId: 'subagent:child-1',
      title: 'pnpm test',
      startedAtMs: 3,
    })),
    stored(toolItem('subagent:child-2', {
      parentItemId: 'subagent:child-1',
      title: '嵌套复查',
      subagent: true,
      subagentStatus: 'idle',
      canSteer: true,
      canBackground: false,
      startedAtMs: 4,
    })),
  ];
}

function makeOperations(overrides: Partial<SubagentInspectorOperations> = {}): SubagentInspectorOperations {
  return {
    getOutline: vi.fn(async () => ({ ok: true, outline: { items: fixtureItems() } })),
    getItemBodies: vi.fn(async (input: { itemIds: string[] }) => ({
      ok: true,
      items: input.itemIds.map((itemId) => {
        const original = fixtureItems().find((each) => each.item.id === itemId);
        if (!original || original.item.kind !== 'tool_call') {
          return original ?? stored(toolItem(itemId));
        }
        return stored({
          ...original.item,
          content: [{ type: 'terminal', command: 'pnpm test', output: `full output for ${itemId}` }],
          rawInput: { command: 'pnpm test' },
          bodyOmitted: false,
        });
      }),
    })),
    steerSubagent: vi.fn(async () => ({ result: 'steered' as const })),
    backgroundSubagent: vi.fn(async () => ({ result: 'moved' as const })),
    stopSubagent: vi.fn(async () => ({ result: 'stopped' as const })),
    ...overrides,
  };
}

function renderInspector(operations: SubagentInspectorOperations, props: Partial<Parameters<typeof SubagentInspectorSheet>[0]> = {}) {
  return render(
    <SubagentInspectorSheet
      open={true}
      onClose={() => {}}
      hostId="org:machine"
      sessionId="session-1"
      operations={operations}
      refreshIntervalMs={0}
      {...props}
    />,
  );
}

describe('SubagentInspectorSheet', () => {
  it('loads nestedSubagents outline, renders root subagent and nested timeline', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    expect(await screen.findByRole('option', { name: /调查失败原因/ })).toBeInTheDocument();
    expect(operations.getOutline).toHaveBeenCalledWith({ sessionId: 'session-1', nestedSubagents: true });
    expect(await screen.findByText('我先检查测试输出')).toBeInTheDocument();
    expect(screen.getByText('pnpm test')).toBeInTheDocument();
    expect(screen.getByText('嵌套复查')).toBeInTheDocument();
    expect(screen.getAllByText('是').length).toBeGreaterThan(0);
  });

  it('requests full bodies as StoredItem wrappers with nestedSubagents:true', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    await waitFor(() => expect(operations.getItemBodies).toHaveBeenCalled());
    expect(operations.getItemBodies).toHaveBeenCalledWith({
      sessionId: 'session-1',
      itemIds: expect.arrayContaining(['subagent:child-1', 'sub:child-1:tool:t1', 'subagent:child-2']),
      nestedSubagents: true,
    });
    const input = vi.mocked(operations.getItemBodies).mock.calls[0][0];
    expect(input.itemIds.length).toBeLessThanOrEqual(100);
    expect(await screen.findByText(/full output for subagent:child-1/)).toBeInTheDocument();
  });

  it('expands a nested tool row to inspect its fetched body', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    const row = await screen.findByRole('button', { name: /展开嵌套条目 pnpm test/ });
    fireEvent.click(row);

    expect(await screen.findByText(/full output for sub:child-1:tool:t1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /收起嵌套条目 pnpm test/ })).toBeInTheDocument();
  });

  it('steers using the exact subagent task/item id and reports success honestly', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    expect(await screen.findByLabelText('发送给这个子代理的指令')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('发送给这个子代理的指令'), { target: { value: '也检查类型错误' } });
    fireEvent.click(screen.getByRole('button', { name: '发送介入指令' }));

    await waitFor(() => expect(operations.steerSubagent).toHaveBeenCalledWith({
      sessionId: 'session-1',
      taskId: 'subagent:child-1',
      content: [{ type: 'text', text: '也检查类型错误' }],
    }));
    expect(await screen.findByText('介入指令已发送给子代理。')).toBeInTheDocument();
  });

  it('uses backgroundSubagent only when canBackground is declared', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    const button = await screen.findByRole('button', { name: '转为后台运行' });
    fireEvent.click(button);

    await waitFor(() => expect(operations.backgroundSubagent).toHaveBeenCalledWith({
      sessionId: 'session-1',
      taskId: 'subagent:child-1',
    }));
    expect(await screen.findByText('子代理已转为后台运行。')).toBeInTheDocument();
  });

  it('stops a subagent via stopBackgroundTask semantics when canStop is declared', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    const button = await screen.findByRole('button', { name: '停止子代理' });
    fireEvent.click(button);

    await waitFor(() => expect(operations.stopSubagent).toHaveBeenCalledWith({
      sessionId: 'session-1',
      taskId: 'subagent:child-1',
    }));
    expect(await screen.findByText('已请求停止该子代理。')).toBeInTheDocument();
  });

  it('reports refused stop honestly', async () => {
    const operations = makeOperations({
      stopSubagent: vi.fn(async () => ({ result: 'refused' as const })),
    });
    renderInspector(operations);

    fireEvent.click(await screen.findByRole('button', { name: '停止子代理' }));
    expect(await screen.findByText(/停止被拒绝/)).toBeInTheDocument();
  });

  it('does not offer steer or background controls when capability flags are absent', async () => {
    const items = fixtureItems().map((entry) => entry.item.id === 'subagent:child-1'
      ? stored({ ...entry.item, canSteer: false, canBackground: false, canStop: false })
      : entry);
    const operations = makeOperations({
      getOutline: vi.fn(async () => ({ ok: true, outline: { items } })),
      getItemBodies: vi.fn(async (input: { itemIds: string[] }) => ({
        ok: true,
        items: items.filter((entry) => input.itemIds.includes(entry.item.id)),
      })),
    });
    renderInspector(operations);

    expect(await screen.findByRole('option', { name: /调查失败原因/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('发送给这个子代理的指令')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '转为后台运行' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止子代理' })).not.toBeInTheDocument();
    expect(screen.getByText(/未声明 canSteer/)).toBeInTheDocument();
  });

  it('degrades steerSubagent unsupported without crashing', async () => {
    const operations = makeOperations({
      steerSubagent: vi.fn(async () => ({ result: 'unsupported' as const })),
    });
    renderInspector(operations);

    fireEvent.change(await screen.findByLabelText('发送给这个子代理的指令'), { target: { value: '继续' } });
    fireEvent.click(screen.getByRole('button', { name: '发送介入指令' }));

    expect(await screen.findByText(/不支持 steerSubagent/)).toBeInTheDocument();
  });

  it('degrades a missing getOutline procedure as unsupported rather than throwing', async () => {
    const operations = makeOperations({
      getOutline: vi.fn(async () => {
        throw new Error('No procedure found on path "chat-v3.getOutline"');
      }),
    });
    renderInspector(operations);

    expect(await screen.findByText(/缺少 chat-v3 getOutline 支持/)).toBeInTheDocument();
  });

  it('stops automatic outline polling after unsupported, while manual refresh remains possible', async () => {
    vi.useFakeTimers();
    try {
      const operations = makeOperations({
        getOutline: vi.fn(async () => {
          throw new Error('No procedure found on path "chat-v3.getOutline"');
        }),
      });
      renderInspector(operations, { refreshIntervalMs: 100 });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByText(/缺少 chat-v3 getOutline 支持/)).toBeInTheDocument();
      expect(operations.getOutline).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(operations.getOutline).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '刷新子代理' }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(operations.getOutline).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops automatic body backfill after missing getItemBodies but manual refresh re-probes', async () => {
    vi.useFakeTimers();
    try {
      const operations = makeOperations({
        getItemBodies: vi.fn(async () => {
          throw new Error('No "query"-procedure found on path "chat-v3.getItemBodies"');
        }),
      });
      renderInspector(operations, { refreshIntervalMs: 1000 });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(operations.getItemBodies).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/已停止自动补齐/)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(operations.getOutline).toHaveBeenCalledTimes(4);
      expect(operations.getItemBodies).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '刷新子代理' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(operations.getItemBodies).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows drilling into a nested subagent from the timeline', async () => {
    const operations = makeOperations();
    renderInspector(operations);

    const nested = await screen.findByRole('button', { name: /检查嵌套子代理 嵌套复查/ });
    fireEvent.click(nested);

    expect(await screen.findByText('嵌套复查')).toBeInTheDocument();
    expect(screen.getAllByText('subagent:child-2').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('发送给这个子代理的指令'), { target: { value: '请收尾' } });
    fireEvent.click(screen.getByRole('button', { name: '发送介入指令' }));
    await waitFor(() => expect(operations.steerSubagent).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'subagent:child-2',
    })));
  });
});
