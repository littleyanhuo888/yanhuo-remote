import '@testing-library/jest-dom/vitest';
import { Fragment, createElement } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderMarkdownLite, safeMarkdownHref } from '../../components/chat/markdown';

/**
 * markdown.tsx 位于 components/chat,但 renderMarkdownLite 是纯解析/渲染核心。
 * 本文件刻意不使用 JSX,以满足 lib/__tests__/*.test.ts 的落位约束。
 */
function renderMarkdown(text: string) {
  return render(createElement(Fragment, null, renderMarkdownLite(text)));
}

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

describe('renderMarkdownLite · 行内格式与安全边界', () => {
  it('粗体/删除线/斜体/行内码/安全链接渲染为 React 节点,HTML 原文保持转义文本', () => {
    const { container } = renderMarkdown(
      '**bold** ~~gone~~ *em* _under_ `const x=1` [ok](https://example.com/a) <img src=x onerror=alert(1)>',
    );

    expect(container.querySelector('b')?.textContent).toBe('bold');
    expect(container.querySelector('del')?.textContent).toBe('gone');
    expect(container.querySelector('em')?.textContent).toBe('em');
    expect(container.querySelector('code')?.textContent).toBe('const x=1');
    const link = screen.getByRole('link', { name: 'ok' });
    expect(link).toHaveAttribute('href', 'https://example.com/a');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('javascript/data/file 等 scheme 降级为原始文本,相对与 mailto 链接放行', () => {
    expect(safeMarkdownHref('javascript:alert(1)')).toBeNull();
    expect(safeMarkdownHref('data:text/html;base64,xx')).toBeNull();
    expect(safeMarkdownHref('file:///c:/x')).toBeNull();
    expect(safeMarkdownHref('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(safeMarkdownHref('/relative/path')).toBe('/relative/path');

    const text = '[bad](javascript:alert(1)) [rel](../docs)';
    const { container } = renderMarkdown(text);
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.querySelector('a')?.getAttribute('href')).toBe('../docs');
    expect(container.textContent).toContain('[bad](javascript:alert(1))');
  });

  it('词内星号/下划线不误判斜体,边界处的斜体仍生效', () => {
    const { container } = renderMarkdown('foo_bar_baz 2*3*4 与 _ok_ 和 *fine*');
    const ems = [...container.querySelectorAll('em')].map((node) => node.textContent);
    expect(ems).toEqual(['ok', 'fine']);
    expect(container.textContent).toContain('foo_bar_baz 2*3*4');
  });

  it('__init__ 字面量之后独立出现的下划线斜体仍应生效', () => {
    const { container } = renderMarkdown('__init__ 与 _ok_');
    expect(container.textContent).toContain('__init__');
    expect([...container.querySelectorAll('em')].map((node) => node.textContent)).toEqual(['ok']);
  });

  it('行内码内容不会被粗体/链接规则二次解析', () => {
    const { container } = renderMarkdown('`**not-bold** [x](javascript:bad)` 外 **yes**');
    expect(container.querySelector('code')?.textContent).toBe('**not-bold** [x](javascript:bad)');
    expect(container.querySelector('b')?.textContent).toBe('yes');
    expect(container.querySelector('a')).toBeNull();
  });
});

describe('renderMarkdownLite · 块级结构', () => {
  it('GFM 表格支持转义 pipe、左右对齐与单元格行内格式', () => {
    const { container } = renderMarkdown('| Name | Value |\n| :--- | ---: |\n| a\\|b | **x** |');
    const table = container.querySelector('table.chat-md-table');
    expect(table).not.toBeNull();
    const heads = container.querySelectorAll('th');
    expect(heads).toHaveLength(2);
    expect((heads[0] as HTMLElement).style.textAlign).toBe('left');
    expect((heads[1] as HTMLElement).style.textAlign).toBe('right');
    const cells = container.querySelectorAll('td');
    expect(cells[0]?.textContent).toBe('a|b');
    expect(cells[1]?.querySelector('b')?.textContent).toBe('x');
  });

  it('列数不一致的分隔行不会误判为表格,缺失/多余数据列按表头宽度规整', () => {
    const notTable = renderMarkdown('a|b\n|---|\nbody');
    expect(notTable.container.querySelector('table')).toBeNull();
    notTable.unmount();

    const { container } = renderMarkdown('a|b\n|-|-|\n1|\n2|3|4');
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelectorAll('td')).toHaveLength(2);
    expect(rows[0]?.textContent).toBe('1');
    expect(rows[1]?.querySelectorAll('td')).toHaveLength(2);
    expect(rows[1]?.textContent).toBe('23');
  });

  it('列表、H1-H4 与水平线按块渲染,CRLF 已归一化', () => {
    const { container } = renderMarkdown('### 标题 ###\r\n\r\n- one\r\n- two\r\n\r\n1. first\r\n2. second\r\n\r\n---');
    expect(container.querySelector('.chat-md-h3')?.textContent).toBe('标题');
    expect(container.querySelectorAll('ul.chat-md-ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol.chat-md-ol li')).toHaveLength(2);
    expect(container.querySelector('hr.chat-md-hr')).not.toBeNull();
  });

  it('引用块可嵌套但深度封顶为 3,更深层标记按原文保留', () => {
    const { container } = renderMarkdown('> l1\n> > l2\n> > > l3\n> > > > l4');
    const quotes = container.querySelectorAll('blockquote');
    expect(quotes).toHaveLength(3);
    expect(container.textContent).toContain('l1');
    expect(container.textContent).toContain('l2');
    expect(container.textContent).toContain('l3');
    expect(container.textContent).toContain('> l4');
  });
});

describe('renderMarkdownLite · 围栏代码块', () => {
  it('闭合围栏长度感知:短于开口长度的同字符行不会提前闭合', () => {
    const { container } = renderMarkdown('````ts\nconst a = 1;\n```\nstill inside\n````\nafter');
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toContain('const a = 1;');
    expect(pre?.textContent).toContain('```');
    expect(pre?.textContent).toContain('still inside');
    expect(screen.getByText('after')).toBeInTheDocument();
    expect(container.querySelector('.chat-md-lang')?.textContent).toBe('ts');
  });

  it('未闭合围栏安全渲染到结尾,不吞掉已输入内容', () => {
    const { container } = renderMarkdown('~~~python\nprint("streaming"\ntail');
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toContain('print("streaming"');
    expect(pre?.textContent).toContain('tail');
    expect(container.querySelector('.chat-md-lang')?.textContent).toBe('python');
  });

  it('已知语言做轻量着色,未知语言安全降级为纯文本角标', () => {
    const ts = renderMarkdown('```typescript\nconst answer = 42;\n```');
    expect(ts.container.querySelector('.chat-md-lang')?.textContent).toBe('ts');
    expect(ts.container.querySelector('.chat-md-tk-kw')?.textContent).toBe('const');
    ts.unmount();

    const unknown = renderMarkdown('```notalanguage\nconst answer = 42;\n```');
    expect(unknown.container.querySelector('.chat-md-lang')?.textContent).toBe('notalanguage');
    expect(unknown.container.querySelector('.chat-md-tk-kw')).toBeNull();
    expect(unknown.container.querySelector('pre')?.textContent).toBe('const answer = 42;');
  });

  it('diff/patch 语言按行首语义着色 add/del/hunk/meta', () => {
    const { container } = renderMarkdown('```patch\ndiff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new\n```');
    expect(container.querySelector('.chat-md-tk-meta')?.textContent).toContain('diff --git');
    expect(container.querySelector('.chat-md-tk-hunk')?.textContent).toBe('@@ -1 +1 @@');
    expect(container.querySelector('.chat-md-tk-del')?.textContent).toBe('-old');
    expect(container.querySelector('.chat-md-tk-add')?.textContent).toBe('+new');
  });

  it('超过 30 行默认折叠,展开胶囊显示准确隐藏行数且单向展开', () => {
    const lines = Array.from({ length: 35 }, (_, index) => `line-${index + 1}`);
    const { container } = renderMarkdown(`\`\`\`text\n${lines.join('\n')}\n\`\`\``);
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toContain('line-30');
    expect(pre?.textContent).not.toContain('line-31');
    const more = screen.getByRole('button', { name: '+5 行已折叠 · 点击展开全部' });
    fireEvent.click(more);
    expect(screen.queryByRole('button', { name: /行已折叠/ })).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('line-35');
  });

  it('复制按钮始终复制完整原文,成功状态 600ms 回落', async () => {
    vi.useFakeTimers();
    const writeText = mockClipboard();
    const lines = Array.from({ length: 35 }, (_, index) => `line-${index + 1}`);
    const code = lines.join('\n');
    renderMarkdown(`\`\`\`text\n${code}\n\`\`\``);

    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(code);
    expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByRole('button', { name: '复制代码' })).toBeInTheDocument();
  });

  it('超过 100k 字符的代码跳过高亮但保留复制/折叠结构', () => {
    const code = `const ${'x'.repeat(100_001)}`;
    const { container } = renderMarkdown(`\`\`\`ts\n${code}\n\`\`\``);
    expect(container.querySelector('.chat-md-tk-kw')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe(code);
    expect(screen.getByRole('button', { name: '复制代码' })).toBeInTheDocument();
  });
});
