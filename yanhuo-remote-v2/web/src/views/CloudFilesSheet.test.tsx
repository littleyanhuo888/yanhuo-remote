import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchWorkspaceRoot,
  getWorkspaceFileMetadata,
  listWorkspaceDirectory,
  readWorkspaceFile,
  searchWorkspaceContent,
  searchWorkspaceFiles,
} from '../lib/files/client';
import { CloudFilesSheet } from './CloudFilesSheet';

vi.mock('../lib/files/client', () => ({
  fetchWorkspaceRoot: vi.fn(),
  getWorkspaceFileMetadata: vi.fn(),
  listWorkspaceDirectory: vi.fn(),
  readWorkspaceFile: vi.fn(),
  searchWorkspaceContent: vi.fn(),
  searchWorkspaceFiles: vi.fn(),
}));

const rootEntries = [
  { absolutePath: '/repo/src', name: 'src', kind: 'directory' },
  { absolutePath: '/repo/README.md', name: 'README.md', kind: 'file' },
];

const srcEntries = [
  { absolutePath: '/repo/src/app.ts', name: 'app.ts', kind: 'file' },
  { absolutePath: '/repo/src/util.ts', name: 'util.ts', kind: 'file' },
];

const fileText = 'line one\nconst needle = true\nline three\n';

function base64OfText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return window.btoa(binary);
}

function base64OfBytes(bytes: number[]): string {
  return window.btoa(bytes.map((byte) => String.fromCharCode(byte)).join(''));
}

function textReadResult(text = fileText, exceededLimit = false) {
  const byteLength = new TextEncoder().encode(text).byteLength;
  return {
    kind: 'bytes',
    content: base64OfText(text),
    byteLength,
    exceededLimit,
    revision: 'revision-1234567890',
  };
}

function renderSheet(extra: Record<string, unknown> = {}) {
  return render(
    <CloudFilesSheet
      hostId="host-1"
      workspaceId="workspace-1"
      rootPath="/repo"
      open={true}
      onClose={() => {}}
      {...extra}
    />,
  );
}

describe('CloudFilesSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWorkspaceRoot).mockResolvedValue('/repo' as never);
    vi.mocked(getWorkspaceFileMetadata).mockResolvedValue({
      absolutePath: '/repo/src/app.ts',
      kind: 'file',
      size: 100,
      modifiedAt: null,
      revision: 'meta-rev',
    } as never);
    vi.mocked(listWorkspaceDirectory).mockImplementation(async (_host, input) => {
      if (input.absolutePath === '/repo') return rootEntries as never;
      if (input.absolutePath === '/repo/src') return srcEntries as never;
      return [] as never;
    });
    vi.mocked(readWorkspaceFile).mockResolvedValue(textReadResult() as never);
    vi.mocked(searchWorkspaceFiles).mockResolvedValue([
      {
        absolutePath: '/repo/src/app.ts',
        relativePath: 'src/app.ts',
        name: 'app.ts',
        kind: 'file',
        score: 0.9,
      },
    ] as never);
    vi.mocked(searchWorkspaceContent).mockResolvedValue([
      {
        absolutePath: '/repo/src/app.ts',
        relativePath: 'src/app.ts',
        line: 2,
        column: 7,
        preview: 'const needle = true',
      },
    ] as never);
  });

  it('renders nothing when closed', () => {
    render(
      <CloudFilesSheet hostId="host-1" workspaceId="workspace-1" rootPath="/repo" open={false} onClose={() => {}} />,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('resolves the workspace root through workspace.get when rootPath is omitted', async () => {
    render(
      <CloudFilesSheet hostId="host-1" workspaceId="workspace-1" open={true} onClose={() => {}} />,
    );
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(fetchWorkspaceRoot).toHaveBeenCalledWith('host-1', 'workspace-1');
    expect(listWorkspaceDirectory).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      absolutePath: '/repo',
    });
  });

  it('lazily loads a directory only when the user expands it', async () => {
    renderSheet();
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(listWorkspaceDirectory).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('app.ts')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '展开文件夹 src' }));
    expect(await screen.findByText('app.ts')).toBeInTheDocument();
    expect(listWorkspaceDirectory).toHaveBeenCalledTimes(2);
    expect(listWorkspaceDirectory).toHaveBeenLastCalledWith('host-1', {
      workspaceId: 'workspace-1',
      absolutePath: '/repo/src',
    });
  });

  it('manually refreshes expanded directories without collapsing the tree', async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: '展开文件夹 src' }));
    await screen.findByText('app.ts');
    expect(listWorkspaceDirectory).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: '刷新文件树' }));
    await waitFor(() => expect(listWorkspaceDirectory).toHaveBeenCalledTimes(4));
    expect(screen.getByText('app.ts')).toBeInTheDocument();
  });

  it('opens a text file with line numbers, breadcrumbs, and metadata', async () => {
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: '展开文件夹 src' }));
    fireEvent.click(await screen.findByRole('button', { name: '打开文件 app.ts' }));

    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledWith('host-1', expect.objectContaining({
      workspaceId: 'workspace-1',
      absolutePath: '/repo/src/app.ts',
      maxBytes: 256 * 1024,
    })));
    expect(await screen.findByText('const needle = true')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '工作区' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'src' })).toBeInTheDocument();
    expect(document.querySelector('[data-line-number="1"]')).toBeInTheDocument();
    expect(screen.getByText('utf-8')).toBeInTheDocument();
  });

  it('inserts a repo-relative path reference through the lead callback', async () => {
    const onInsertPathReference = vi.fn();
    renderSheet({ onInsertPathReference });
    fireEvent.click(await screen.findByRole('button', { name: '展开文件夹 src' }));
    fireEvent.click(await screen.findByRole('button', { name: '打开文件 app.ts' }));
    fireEvent.click(await screen.findByRole('button', { name: '引用' }));

    await waitFor(() => expect(onInsertPathReference).toHaveBeenCalledTimes(1));
    expect(onInsertPathReference).toHaveBeenCalledWith('@src/app.ts', expect.objectContaining({
      absolutePath: '/repo/src/app.ts',
      relativePath: 'src/app.ts',
    }));
    expect(await screen.findByText('已插入 @src/app.ts')).toBeInTheDocument();
  });

  it('disables insert actions honestly when the composer callback is not wired', async () => {
    renderSheet();
    expect(await screen.findByText(/尚未接线路径引用回调/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '插入 README.md 路径引用' })).toBeDisabled();
  });

  it('searches file names and opens a matching file', async () => {
    renderSheet({ onInsertPathReference: vi.fn() });
    await screen.findByText('README.md');
    fireEvent.change(screen.getByLabelText('搜索工作区'), { target: { value: 'app' } });

    await waitFor(() => expect(searchWorkspaceFiles).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      query: 'app',
      limit: 50,
      includeHidden: false,
    }), { timeout: 1500 });
    fireEvent.click(await screen.findByText('app.ts'));
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalled());
    expect(await screen.findByText('line one')).toBeInTheDocument();
  });

  it('searches file content and jumps to the matched line', async () => {
    renderSheet();
    await screen.findByText('README.md');
    fireEvent.click(screen.getByRole('button', { name: '内容' }));
    fireEvent.change(screen.getByLabelText('搜索工作区'), { target: { value: 'needle' } });

    await waitFor(() => expect(searchWorkspaceContent).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      query: 'needle',
      limit: 50,
      includeHidden: false,
    }), { timeout: 1500 });
    fireEvent.click(await screen.findByText('const needle = true'));

    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalled());
    await screen.findByText('line three');
    expect(document.querySelector('[data-line-number="2"]')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('第 2 行')).toBeInTheDocument();
  });

  it('does not render binary bytes as fake text', async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({
      kind: 'bytes',
      content: base64OfBytes([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      byteLength: 6,
      exceededLimit: false,
      revision: 'bin-rev',
    } as never);
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: '打开文件 README.md' }));
    expect(await screen.findByText('二进制文件')).toBeInTheDocument();
    expect(screen.getByText(/不把二进制文件渲染成文本/)).toBeInTheDocument();
  });

  it('fails invalid legacy encodings honestly instead of rendering mojibake', async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({
      kind: 'bytes',
      content: base64OfBytes([0xc4, 0xe3, 0xba, 0x61]), // GBK-ish bytes, not valid UTF-8.
      byteLength: 4,
      exceededLimit: false,
      revision: 'legacy-rev',
    } as never);
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: '打开文件 README.md' }));
    expect(await screen.findByText('编码不受支持')).toBeInTheDocument();
    expect(screen.getByText(/不猜测 legacy 编码/)).toBeInTheDocument();
  });

  it('states oversized-file truncation instead of pretending the file is complete', async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue(textReadResult('partial text\n', true) as never);
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: '打开文件 README.md' }));
    expect(await screen.findByText(/手机端安全上限/)).toBeInTheDocument();
    expect(screen.getByText('已截断')).toBeInTheDocument();
    expect(screen.getByText('partial text')).toBeInTheDocument();
  });

  it('uses metadata to open an initial file path at the requested line', async () => {
    renderSheet({ initialPath: '/repo/src/app.ts', initialLine: 2 });
    // initialLine is authoritative enough to skip the kind probe.
    await waitFor(() => expect(readWorkspaceFile).toHaveBeenCalled());
    expect(getWorkspaceFileMetadata).not.toHaveBeenCalled();
    expect(await screen.findByText('line three')).toBeInTheDocument();
    expect(document.querySelector('[data-line-number="2"]')).toHaveAttribute('aria-current', 'true');
  });

  it('uses metadata to distinguish an initial directory path from a file', async () => {
    vi.mocked(getWorkspaceFileMetadata).mockResolvedValue({
      absolutePath: '/repo/src',
      kind: 'directory',
      size: null,
      modifiedAt: null,
      revision: 'dir-rev',
    } as never);
    renderSheet({ initialPath: '/repo/src' });
    expect(await screen.findByText('app.ts')).toBeInTheDocument();
    expect(getWorkspaceFileMetadata).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      absolutePath: '/repo/src',
    });
  });

  it('shows a root-resolution error instead of an empty fake tree', async () => {
    vi.mocked(fetchWorkspaceRoot).mockResolvedValue(null as never);
    render(
      <CloudFilesSheet hostId="host-1" workspaceId="workspace-1" open={true} onClose={() => {}} />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('主机没有返回该工作区的根目录');
    expect(listWorkspaceDirectory).not.toHaveBeenCalled();
  });

  it('caps large directory rendering but can reveal more entries on demand', async () => {
    const manyEntries = Array.from({ length: 101 }, (_, index) => ({
      absolutePath: `/repo/file-${String(index).padStart(3, '0')}.txt`,
      name: `file-${String(index).padStart(3, '0')}.txt`,
      kind: 'file',
    }));
    vi.mocked(listWorkspaceDirectory).mockImplementation(async (_host, input) => {
      if (input.absolutePath === '/repo') return manyEntries as never;
      return [] as never;
    });
    renderSheet();
    expect(await screen.findByText('file-099.txt')).toBeInTheDocument();
    expect(screen.queryByText('file-100.txt')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再显示 1 项' }));
    expect(await screen.findByText('file-100.txt')).toBeInTheDocument();
  }, 10_000);
});
