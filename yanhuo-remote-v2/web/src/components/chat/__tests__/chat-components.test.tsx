import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessageItem, ToolGroupItem, ToolItem, UserMessageImage, UserMessageItem } from '../../../lib/viewModels';
import { MessageBubble } from '../MessageBubble';
import { ToolGroupCard } from '../ToolGroupCard';

const ownClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function mockClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

afterEach(() => {
  vi.useRealTimers();
  if (ownClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', ownClipboardDescriptor);
  } else {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  }
});

function makeUserItem(overrides?: Partial<UserMessageItem>): UserMessageItem {
  return {
    type: 'user_message',
    key: 'user-1',
    messageId: 'user-message-1',
    text: '请看图',
    ts: 1_700_000_000_000,
    ...overrides,
  };
}

function makeAgentItem(overrides?: Partial<AgentMessageItem>): AgentMessageItem {
  return {
    type: 'agent_message',
    key: 'agent-1',
    messageId: 'agent-message-1',
    text: '**结果** 已生成',
    streaming: false,
    ts: 1_700_000_000_000,
    ...overrides,
  };
}

function makeImage(id: string, overrides?: Partial<UserMessageImage>): UserMessageImage {
  return {
    id,
    name: `${id}.png`,
    width: 100,
    height: 80,
    size: 5,
    mimeType: 'image/png',
    ...overrides,
  };
}

function makeTool(index: number, status: string, overrides?: Partial<ToolItem>): ToolItem {
  return {
    type: 'tool',
    key: `tool-${index}`,
    toolCallId: `call-${index}`,
    name: 'Bash',
    title: `run-${index}`,
    toolKind: 'execute',
    status,
    rawInput: '',
    rawOutput: '',
    contentLines: [],
    ts: 1_700_000_000_000 + index,
    ...overrides,
  };
}

describe('MessageBubble · 用户图片预览与灯箱', () => {
  it('图片附件条使用 previewUrl/base64 预览,点击缩略图打开可关闭的 dialog 灯箱', () => {
    const previewImage = makeImage('photo', { previewUrl: 'blob:preview-photo' });
    const base64Image = makeImage('embedded', { base64: 'aGVsbG8=' });
    render(<MessageBubble item={makeUserItem({ images: [previewImage, base64Image] })} />);

    expect(screen.getByRole('group', { name: '图片附件' })).toBeInTheDocument();
    const thumb = screen.getByRole('button', { name: '查看photo.png' });
    expect(thumb.querySelector('img')).toHaveAttribute('src', 'blob:preview-photo');
    expect(screen.getByRole('button', { name: '查看embedded.png' }).querySelector('img')).toHaveAttribute(
      'src',
      'data:image/png;base64,aGVsbG8=',
    );

    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog', { name: '查看图片:photo.png' });
    expect(within(dialog).getByAltText('photo.png')).toHaveAttribute('src', 'blob:preview-photo');

    vi.useFakeTimers();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭图片预览' }));
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(screen.queryByRole('dialog', { name: '查看图片:photo.png' })).toBeNull();
  });

  it('无有效预览数据时渲染占位符,点击不会打开空灯箱', () => {
    const image = makeImage('empty', { mimeType: 'image/*' });
    render(<MessageBubble item={makeUserItem({ images: [image] })} />);
    const thumb = screen.getByRole('button', { name: '查看empty.png' });
    expect(thumb.querySelector('img')).toBeNull();
    expect(within(thumb).getByText('图片')).toBeInTheDocument();
    fireEvent.click(thumb);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('失败图片点击优先触发 onRetryImage;消息级重试胶囊选择第一张失败图', () => {
    const failedImage = makeImage('broken', { status: 'failed', previewUrl: 'blob:broken' });
    const item = makeUserItem({ images: [failedImage], sendState: 'failed', error: '网络错误' });
    const onRetryImage = vi.fn();
    render(<MessageBubble item={item} onRetryImage={onRetryImage} />);

    fireEvent.click(screen.getByRole('button', { name: '点按重试发送broken.png' }));
    expect(onRetryImage).toHaveBeenCalledTimes(1);
    expect(onRetryImage).toHaveBeenLastCalledWith(item, failedImage);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '发送失败:网络错误,点按重试' }));
    expect(onRetryImage).toHaveBeenCalledTimes(2);
    expect(onRetryImage).toHaveBeenLastCalledWith(item, failedImage);
  });

  it('失败但无重试回调时缩略图安全无操作并向辅助技术声明 disabled', () => {
    const failedImage = makeImage('broken', { status: 'failed', previewUrl: 'blob:broken' });
    render(<MessageBubble item={makeUserItem({ images: [failedImage], sendState: 'failed', error: '网络错误' })} />);
    const thumb = screen.getByRole('button', { name: 'broken.png发送失败' });
    expect(thumb).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(thumb);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('发送失败:网络错误')).toBeInTheDocument();
  });
});

describe('MessageBubble · agent markdown 与操作行', () => {
  it('streaming 气泡不渲染复制操作行', () => {
    const { container } = render(<MessageBubble item={makeAgentItem({ streaming: true })} />);
    expect(container.querySelector('.msg-streaming')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '复制全文' })).toBeNull();
  });

  it('非 streaming 气泡渲染 markdown,复制全文按钮复制原始 markdown 文本', async () => {
    const writeText = mockClipboard();
    const item = makeAgentItem({ text: '**结果** `code`' });
    const { container } = render(<MessageBubble item={item} />);
    expect(container.querySelector('b')?.textContent).toBe('结果');
    expect(container.querySelector('code')?.textContent).toBe('code');

    fireEvent.click(screen.getByRole('button', { name: '复制全文' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('**结果** `code`');
    expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument();
  });
});

describe('ToolGroupCard · 分组状态与展开行为', () => {
  function makeGroup(onLoadBlobTarget = false): { item: ToolGroupItem; tools: ToolItem[] } {
    const tools = [
      makeTool(1, 'in_progress', { hasBlob: onLoadBlobTarget, blobSeq: 10 }),
      makeTool(2, 'in_progress', { interrupted: true }),
      makeTool(3, 'completed'),
    ];
    const item: ToolGroupItem = {
      type: 'tool_group',
      key: 'group-1',
      turnId: 'turn-1',
      toolCount: 3,
      statusCounts: { in_progress: 2, completed: 1 },
      firstTs: tools[0].ts,
      lastTs: tools[2].ts,
      ts: tools[0].ts,
      tools,
    };
    return { item, tools };
  }

  it('interrupted 工具从运行中计数挪到已中断;头部 aria-label 播报准确汇总', () => {
    const { item } = makeGroup();
    render(<ToolGroupCard item={item} />);
    const head = screen.getByRole('button', { name: '3 个工具调用,运行中 1,已中断 1,已完成 1,点按收起' });
    expect(head).toHaveAttribute('aria-expanded', 'true');
  });

  it('默认展开,可收起/再展开;收起时子卡保持挂载以保留内部状态', () => {
    const { item } = makeGroup();
    const { container } = render(<ToolGroupCard item={item} />);
    const head = screen.getByRole('button', { name: /3 个工具调用/ });
    expect(container.querySelectorAll('.tool-row')).toHaveLength(3);

    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('.toolgrp')).not.toHaveClass('toolgrp-open');
    expect(container.querySelectorAll('.tool-row')).toHaveLength(3);

    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'true');
    expect(container.querySelector('.toolgrp')).toHaveClass('toolgrp-open');
  });

  it('onLoadBlob 逐卡透传,blob 占位工具的加载按钮调用回调并携带原 ToolItem', () => {
    const { item, tools } = makeGroup(true);
    const onLoadBlob = vi.fn();
    render(<ToolGroupCard item={item} onLoadBlob={onLoadBlob} />);
    fireEvent.click(screen.getByRole('button', { name: '加载完整输出' }));
    expect(onLoadBlob).toHaveBeenCalledTimes(1);
    expect(onLoadBlob).toHaveBeenCalledWith(tools[0]);
  });
});
