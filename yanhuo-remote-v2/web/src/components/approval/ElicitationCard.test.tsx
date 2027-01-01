import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ElicitationCard } from './ElicitationCard';
import type { ElicitationApprovalItem } from './ElicitationCard';

function formFields() {
  return [
    { id: 'purpose', title: '用途', input: 'text' as const, required: true, description: '说明这次配置的用途' },
    { id: 'count', title: '数量', input: 'integer' as const, required: true },
    { id: 'ratio', title: '比例', input: 'number' as const },
    { id: 'confirm', title: '确认启用', input: 'boolean' as const, required: true },
    {
      id: 'size',
      title: '规格',
      input: 'single' as const,
      required: true,
      options: [
        { value: 's', label: 'Small', description: '小规格' },
        { value: 'l', label: 'Large' },
      ],
    },
    {
      id: 'tags',
      title: '标签',
      input: 'multi' as const,
      required: true,
      options: [
        { value: 'alpha', label: 'Alpha' },
        { value: 'beta', label: 'Beta' },
      ],
    },
  ];
}

function approvalItem(overrides: Partial<ElicitationApprovalItem> = {}): ElicitationApprovalItem {
  return {
    type: 'approval',
    key: 'approval:elicitation-1',
    approvalId: 'elicitation-1',
    hasExplicitApprovalId: true,
    title: '配置任务',
    description: '',
    options: [],
    state: 'pending',
    ts: 1,
    form: {
      message: '请填写任务配置',
      fields: formFields(),
    },
    ...overrides,
  };
}

function fillValidForm() {
  fireEvent.change(screen.getByLabelText(/用途/), { target: { value: '升级依赖' } });
  fireEvent.change(screen.getByLabelText(/数量/), { target: { value: '3' } });
  fireEvent.change(screen.getByLabelText(/比例/), { target: { value: '2.5' } });
  fireEvent.click(screen.getByRole('button', { name: '否' }));
  fireEvent.click(screen.getByLabelText('Large'));
  fireEvent.click(screen.getByLabelText('Alpha'));
  fireEvent.click(screen.getByLabelText('Beta'));
}

function deferred<T = void>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('ElicitationCard', () => {
  it('renders every elicitation input type with mobile-friendly controls', () => {
    render(<ElicitationCard item={approvalItem()} onRespond={() => {}} />);

    expect(screen.getByText('配置任务')).toBeInTheDocument();
    expect(screen.getByText('请填写任务配置')).toBeInTheDocument();
    expect(screen.getByLabelText(/用途/)).toBeInTheDocument();
    expect(screen.getByLabelText(/数量/)).toHaveAttribute('inputmode', 'numeric');
    expect(screen.getByLabelText(/比例/)).toHaveAttribute('inputmode', 'decimal');
    expect(screen.getByRole('button', { name: '是' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Small/)).toHaveAttribute('type', 'radio');
    expect(screen.getByLabelText('Alpha')).toHaveAttribute('type', 'checkbox');
  });

  it('validates required fields locally before calling onRespond', () => {
    const onRespond = vi.fn();
    render(<ElicitationCard item={approvalItem()} onRespond={onRespond} />);

    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));

    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getAllByText('此项必填').length).toBeGreaterThan(0);
    expect(screen.getByText('请先修正标红的表单字段。')).toBeInTheDocument();
  });

  it('rejects non-integer input locally because host would keep the form pending', () => {
    const onRespond = vi.fn();
    render(<ElicitationCard item={approvalItem()} onRespond={onRespond} />);

    fireEvent.change(screen.getByLabelText(/用途/), { target: { value: '升级依赖' } });
    fireEvent.change(screen.getByLabelText(/数量/), { target: { value: '3.9' } });
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));

    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByText('请输入整数')).toBeInTheDocument();
  });

  it('submits exact form decision values: strings, arrays and boolean string encoding', () => {
    const onRespond = vi.fn();
    const item = approvalItem();
    render(<ElicitationCard item={item} onRespond={onRespond} />);

    fillValidForm();
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));

    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(item, {
      type: 'form',
      values: {
        purpose: '升级依赖',
        count: '3',
        ratio: '2.5',
        confirm: 'false',
        size: 'l',
        tags: ['alpha', 'beta'],
      },
    });
  });

  it('locks every control while an async form response is pending', async () => {
    const pending = deferred();
    const onRespond = vi.fn(() => pending.promise);
    render(<ElicitationCard item={approvalItem()} onRespond={onRespond} />);

    fillValidForm();
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '正在提交…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝提供' })).toBeDisabled();
    expect(screen.getByLabelText(/用途/)).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '拒绝提供' }));
    expect(onRespond).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(screen.getByRole('button', { name: '提交回答' })).not.toBeDisabled();
  });

  it('shows promise rejection inline and unlocks the form for retry', async () => {
    const onRespond = vi.fn(() => Promise.reject(new Error('network down')));
    render(<ElicitationCard item={approvalItem()} onRespond={onRespond} />);

    fireEvent.click(screen.getByRole('button', { name: '拒绝提供' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole('alert')).toHaveTextContent('network down');
    expect(screen.getByRole('button', { name: '拒绝提供' })).not.toBeDisabled();
  });

  it('omits blank optional fields rather than sending empty strings', () => {
    const onRespond = vi.fn();
    const optionalOnly = approvalItem({
      form: {
        message: '可选补充',
        fields: [
          { id: 'note', title: '备注', input: 'text' },
          { id: 'count', title: '数量', input: 'integer' },
        ],
      },
    });
    render(<ElicitationCard item={optionalOnly} onRespond={onRespond} />);

    fireEvent.click(screen.getByRole('button', { name: '提交回答' }));

    expect(onRespond).toHaveBeenCalledWith(optionalOnly, { type: 'form', values: {} });
  });

  it('sends decline and cancel decisions through the same callback without transport imports', async () => {
    const onRespond = vi.fn(() => Promise.resolve());
    const item = approvalItem();
    render(<ElicitationCard item={item} onRespond={onRespond} />);

    fireEvent.click(screen.getByRole('button', { name: '拒绝提供' }));
    expect(onRespond).toHaveBeenLastCalledWith(item, { type: 'decline' });
    await act(async () => {});
    await waitFor(() => expect(screen.getByRole('button', { name: '取消' })).not.toBeDisabled());

    vi.mocked(onRespond).mockClear();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onRespond).toHaveBeenLastCalledWith(item, { type: 'cancel' });
    await act(async () => {});
  });

  it('disables all controls when the parent marks transport busy', () => {
    render(<ElicitationCard item={approvalItem()} onRespond={() => {}} disabled={true} />);

    expect(screen.getByLabelText(/用途/)).toBeDisabled();
    expect(screen.getByRole('button', { name: '提交回答' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝提供' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
    expect(screen.getByLabelText(/Small/)).toBeDisabled();
  });

  it('renders answered form decision values when the view model carries them', () => {
    const item = approvalItem({
      state: 'answered',
      decision: {
        type: 'form',
        values: { purpose: '升级依赖', confirm: 'true', tags: ['alpha', 'beta'] },
      },
    });
    render(<ElicitationCard item={item} onRespond={() => {}} />);

    expect(screen.getByText('已提交')).toBeInTheDocument();
    expect(screen.getByText(/用途: 升级依赖/)).toBeInTheDocument();
    expect(screen.getByText(/标签: alpha、beta/)).toBeInTheDocument();
  });

  it('renders stale state as a withdrawn request line', () => {
    render(<ElicitationCard item={approvalItem({ state: 'stale' })} onRespond={() => {}} />);

    expect(screen.getByText('代理已撤回该请求')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交回答' })).not.toBeInTheDocument();
  });

  it('degrades single/multi fields with missing options to text input honestly', () => {
    const item = approvalItem({
      form: {
        message: '异常选项',
        fields: [{ id: 'choice', title: '选择', input: 'single' }],
      },
    });
    render(<ElicitationCard item={item} onRespond={() => {}} />);

    expect(screen.getByLabelText(/选择/)).toHaveAttribute('type', 'text');
    expect(screen.getByText(/未携带选项,已降级为文本输入/)).toBeInTheDocument();
  });

  it('accepts approval queue count and deep-link highlight passthrough metadata', () => {
    const { container } = render(
      <ElicitationCard item={approvalItem()} onRespond={() => {}} queueCount={3} highlighted={true} />,
    );

    expect(screen.getByText('还有 2 个待决')).toBeInTheDocument();
    expect(container.querySelector('.ap-card')).toHaveClass('ap-flash');
  });
});
