import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PromptQueueBar } from './PromptQueueBar';
import type { QueuedPromptView } from '../../lib/viewModels';

function queued(itemId: string, text: string, queuedAtMs = 1_700_000_000_000): QueuedPromptView {
  return { itemId, clientId: `client-${itemId}`, text, content: [{ type: 'text', text }], queuedAtMs };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PromptQueueBar', () => {
  it('renders nothing when the queue is empty and not paused', () => {
    const { container } = render(<PromptQueueBar prompts={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('collapses multiple prompts by default and expands to the ordered queue list', () => {
    render(
      <PromptQueueBar
        prompts={[queued('q1', '第一条'), queued('q2', '第二条')]}
        onSteer={() => {}}
      />,
    );

    const head = screen.getByRole('button', { name: /排队消息 2 条/ });
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.getByText('第一条')).toBeInTheDocument(); // 折叠摘要显示下一条,而不是队尾

    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'true');
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('第一条');
    expect(rows[1]).toHaveTextContent('第二条');

    fireEvent.click(head);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('keeps a single prompt expanded by default', () => {
    render(<PromptQueueBar prompts={[queued('q1', '唯一排队内容')]} />);

    expect(screen.getByRole('button', { name: /排队消息 1 条/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('唯一排队内容')).toBeInTheDocument();
  });

  it('shows pause reason and forwards resume even when collapsed', async () => {
    const onResume = vi.fn();
    render(
      <PromptQueueBar
        prompts={[queued('q1', '等额度恢复')]}
        paused={true}
        pausedByLimit={true}
        onResume={onResume}
      />,
    );

    expect(screen.getByText('队列因额度限制暂停')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续队列' }));
    expect(onResume).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
  });

  it('distinguishes shutdown pause from interruption pause', () => {
    const { rerender } = render(
      <PromptQueueBar prompts={[queued('q1', 'x')]} paused={true} pausedByShutdown={true} />,
    );
    expect(screen.getByText('主机恢复后队列保持暂停')).toBeInTheDocument();

    rerender(<PromptQueueBar prompts={[queued('q1', 'x')]} paused={true} />);
    expect(screen.getByText('队列因中断而暂停')).toBeInTheDocument();
  });

  it('forwards steer and remove operations with itemId', async () => {
    const onSteer = vi.fn();
    const onRemove = vi.fn();
    render(
      <PromptQueueBar
        prompts={[queued('q1', '处理这个')]}
        onSteer={onSteer}
        onRemove={onRemove}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '插队' }));
    expect(onSteer).toHaveBeenCalledWith('q1');
    await flushMicrotasks();

    fireEvent.click(screen.getByRole('button', { name: '删除排队消息' }));
    expect(onRemove).toHaveBeenCalledWith('q1');
    await flushMicrotasks();
  });

  it('edits a prompt, trims surrounding whitespace and closes after successful update', async () => {
    const onUpdate = vi.fn(() => Promise.resolve());
    render(<PromptQueueBar prompts={[queued('q1', '原始内容')]} onUpdate={onUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    const editor = screen.getByLabelText('编辑排队消息');
    expect(editor).toHaveValue('原始内容');

    fireEvent.change(editor, { target: { value: '  改成新内容  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(onUpdate).toHaveBeenCalledWith('q1', '改成新内容');
    await flushMicrotasks();
    expect(screen.queryByRole('textbox', { name: '编辑排队消息' })).not.toBeInTheDocument();
  });

  it('does not call update when the edited text is unchanged', () => {
    const onUpdate = vi.fn();
    render(<PromptQueueBar prompts={[queued('q1', '原始内容')]} onUpdate={onUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: '编辑排队消息' })).not.toBeInTheDocument();
  });

  it('validates empty edits locally because host requires nonempty UserContent', () => {
    const onUpdate = vi.fn();
    render(<PromptQueueBar prompts={[queued('q1', '原始内容')]} onUpdate={onUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    fireEvent.change(screen.getByLabelText('编辑排队消息'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.getByText('内容不能为空;若要丢弃请使用删除。')).toBeInTheDocument();
    expect(screen.getByLabelText('编辑排队消息')).toBeInTheDocument();
  });

  it('keeps the editor open and reports rejection honestly when update fails', async () => {
    const onError = vi.fn();
    const onUpdate = vi.fn(() => Promise.reject(new Error('host offline')));
    render(
      <PromptQueueBar prompts={[queued('q1', '原始内容')]} onUpdate={onUpdate} onError={onError} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    fireEvent.change(screen.getByLabelText('编辑排队消息'), { target: { value: '新内容' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await flushMicrotasks();

    expect(screen.getByRole('alert')).toHaveTextContent('队列操作失败:host offline');
    expect(onError).toHaveBeenCalledWith('队列操作失败:host offline');
    expect(screen.getByLabelText('编辑排队消息')).toBeInTheDocument();
  });

  it('prevents duplicate overlapping mutations while one operation is pending', async () => {
    let resolveSteer: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      resolveSteer = resolve;
    });
    const onSteer = vi.fn(() => pending);
    render(<PromptQueueBar prompts={[queued('q1', '处理这个')]} onSteer={onSteer} />);

    fireEvent.click(screen.getByRole('button', { name: '插队' }));
    expect(onSteer).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '插队' })).toBeDisabled();
    expect(screen.getByText('处理中…')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '插队' }));
    expect(onSteer).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSteer();
      await pending;
    });
    await flushMicrotasks();
    expect(screen.getByRole('button', { name: '插队' })).not.toBeDisabled();
  });

  it('disables controls when the parent marks transport unavailable', () => {
    render(
      <PromptQueueBar
        prompts={[queued('q1', '处理这个')]}
        disabled={true}
        onSteer={() => {}}
        onUpdate={() => {}}
        onRemove={() => {}}
      />,
    );

    expect(screen.getByRole('button', { name: '插队' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '编辑排队消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除排队消息' })).toBeDisabled();
  });

  it('shows an honest unsupported note and disables mutations when queueControls is false', () => {
    render(
      <PromptQueueBar
        prompts={[queued('q1', '处理这个')]}
        paused={true}
        actionable={false}
        onSteer={() => {}}
        onUpdate={() => {}}
        onRemove={() => {}}
        onResume={() => {}}
      />,
    );

    expect(screen.getByText('当前主机不支持修改消息队列,仅可查看排队内容。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '继续队列' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '插队' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '编辑排队消息' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除排队消息' })).toBeDisabled();
  });

  it('hides operations whose callbacks were not provided', () => {
    render(<PromptQueueBar prompts={[queued('q1', '处理这个')]} />);

    expect(screen.queryByRole('button', { name: '插队' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑排队消息' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '删除排队消息' })).not.toBeInTheDocument();
  });

  it('drops editing state if the edited prompt races away and another prompt remains', () => {
    const first = [queued('q1', '第一条')];
    const second = [queued('q2', '第二条')];
    const { rerender } = render(<PromptQueueBar prompts={first} onUpdate={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    expect(screen.getByLabelText('编辑排队消息')).toBeInTheDocument();

    rerender(<PromptQueueBar prompts={second} onUpdate={() => {}} />);
    expect(screen.queryByRole('textbox', { name: '编辑排队消息' })).not.toBeInTheDocument();
    expect(screen.getByText('第二条')).toBeInTheDocument();
  });

  it('treats host is-not-queued remove failures as a benign race rather than a red error', async () => {
    const onError = vi.fn();
    const onRemove = vi.fn(() => Promise.reject(new Error('prompt q1 is not queued')));
    render(<PromptQueueBar prompts={[queued('q1', '处理这个')]} onRemove={onRemove} onError={onError} />);

    fireEvent.click(screen.getByRole('button', { name: '删除排队消息' }));
    await flushMicrotasks();

    expect(screen.getByText(/这条消息已离开队列/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  });

  it('says an update did not land when the prompt left the queue before saving', async () => {
    const onUpdate = vi.fn(() => Promise.reject(new Error('prompt q1 is not queued')));
    render(<PromptQueueBar prompts={[queued('q1', '原始内容')]} onUpdate={onUpdate} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑排队消息' }));
    fireEvent.change(screen.getByLabelText('编辑排队消息'), { target: { value: '新内容' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await flushMicrotasks();

    expect(screen.getByText('这条消息在保存前已离开队列,修改未生效。')).toBeInTheDocument();
    expect(screen.getByLabelText('编辑排队消息')).toBeInTheDocument();
  });

  it('can render an empty paused queue without pretending prompts exist', () => {
    render(<PromptQueueBar prompts={[]} paused={true} onResume={() => {}} />);

    expect(screen.getByRole('button', { name: /消息队列/ })).toBeInTheDocument();
    expect(screen.getByText('当前没有排队消息。')).toBeInTheDocument();
  });
});
