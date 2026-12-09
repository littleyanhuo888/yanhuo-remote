import { Fragment, memo, useMemo, useState } from 'react';
import type { ToolItem } from '../../lib/viewModels';

/** 预览截断阈值(补丁 02:超 40 行时预览截断,amber 胶囊单向展开) */
const PREVIEW_LINES = 40;

export interface ToolCardProps {
  item: ToolItem;
}

/**
 * 头部 aria-label 的状态中文标注(补丁 02 R1 欠账):
 * 与 ToolStatusIcon 的四分支一一对应(pending/in_progress 均为旋转圈 → 执行中)。
 */
function toolStatusLabel(status: string): string {
  if (status === 'completed') {
    return '已完成';
  }
  if (status === 'failed') {
    return '失败';
  }
  if (status === 'declined' || status === 'rejected') {
    return '已拒绝';
  }
  return '执行中';
}

/**
 * 工具卡:整行可点的头部(状态图标 + name + title + chevron),
 * 展开区 grid-template-rows 0fr→1fr 160ms;
 * rawInput / 实时输出 / rawOutput 各一块等宽区,按行首特征着色 diff;
 * 超 40 行给「+N 行已折叠 · 点击展开全部」amber 胶囊(单向展开)。
 * memo:工具补丁只换受影响工具卡的引用,流式期间其余工具卡不重渲染。
 */
function ToolCardInner({ item }: ToolCardProps) {
  const [open, setOpen] = useState(false);
  const hasDetail = item.rawInput !== '' || item.rawOutput !== '' || item.contentLines.length > 0;
  // contentLines 各 chunk 可能内嵌换行:合并后按行拆开,尾部空行收敛
  const liveLines = useMemo(
    () => item.contentLines.join('').replace(/\n+$/, '').split('\n'),
    [item.contentLines],
  );
  const showLive = liveLines.length > 0 && liveLines[0] !== '';
  const headTitle = `${item.name}${item.name && item.title ? ' — ' : ''}${item.title}`;
  const headName = item.name && item.title ? `${item.name}: ${item.title}` : item.name || item.title;
  // 补丁 02 R1 欠账:头部 aria-label = 工具名 + 状态 + 展开意图(如"工具 Bash: rm -rf,执行中,点按展开详情")
  const headLabel = `工具${headName ? ` ${headName}` : ''},${toolStatusLabel(item.status)}${
    hasDetail ? `,${open ? '点按折叠详情' : '点按展开详情'}` : ''
  }`;

  return (
    <div className={open ? 'tool-row tool-open' : 'tool-row'}>
      <button
        type="button"
        className="tool-head hit"
        disabled={!hasDetail}
        aria-expanded={open}
        aria-label={headLabel}
        onClick={() => setOpen(!open)}
      >
        <ToolStatusIcon status={item.status} />
        <span className="tool-title">{headTitle}</span>
        {hasDetail && (
          <svg
            className="tool-chev"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>
      <div className="tool-body">
        <div className="tool-clip">
          {hasDetail && (
            <div className="tool-pad">
              {item.rawInput !== '' && (
                <ToolIoBlock key={`${item.key}:in`} lines={item.rawInput.split('\n')} />
              )}
              {showLive && (
                <ToolIoBlock key={`${item.key}:live`} lines={liveLines} caption="实时输出" />
              )}
              {item.rawOutput !== '' && (
                <ToolIoBlock key={`${item.key}:out`} lines={item.rawOutput.split('\n')} />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** memo 包裹:仅当 item 引用变化(tool_call 状态/输出补丁命中)时重渲染。 */
export const ToolCard = memo(ToolCardInner);

/** 状态图标:pending/in_progress 旋转圈;completed 绿勾;failed 红叉;declined/rejected 灰点。 */
function ToolStatusIcon({ status }: { status: string }) {
  if (status === 'completed') {
    return (
      <svg
        className="tool-st tool-st-done"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg
        className="tool-st tool-st-fail"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <path d="m15 9-6 6" />
        <path d="m9 9 6 6" />
      </svg>
    );
  }
  if (status === 'declined' || status === 'rejected') {
    return (
      <svg className="tool-st tool-st-off" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="4.5" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg
      className="tool-st tool-st-run"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-9-9" />
    </svg>
  );
}

/**
 * 等宽输出块:pre-wrap、--bg-deep 底、11.5px;
 * 超 40 行时预览截断,底部 amber 胶囊「+N 行已折叠 · 点击展开全部」单向展开。
 */
function ToolIoBlock({ lines, caption }: { lines: string[]; caption?: string }) {
  const [expandedAll, setExpandedAll] = useState(false);
  const over = lines.length - PREVIEW_LINES;
  const showPill = over > 0 && !expandedAll;
  const shown = showPill ? lines.slice(0, PREVIEW_LINES) : lines;
  return (
    <div className="tool-io-wrap">
      {caption !== undefined && <div className="tool-cap">{caption}</div>}
      <pre className="tool-io">
        {shown.map((line, index) => (
          <Fragment key={index}>
            {index > 0 ? '\n' : null}
            <ToolIoLine line={line} />
          </Fragment>
        ))}
      </pre>
      {showPill && (
        <button type="button" className="tool-more hit" onClick={() => setExpandedAll(true)}>
          +{over} 行已折叠 · 点击展开全部
        </button>
      )}
    </div>
  );
}

/**
 * 行首特征着色(补丁 02):
 *  - 行首 + → var(--idle);行首 - → var(--destructive);行首 @@ → #7ab8ff(任务指定例外)
 *  - 行号前缀(如 12: / 7| / N\t)灰 var(--faint)
 *  - 终端 "$ " 命令行加粗前景色;其余默认 muted
 */
function ToolIoLine({ line }: { line: string }) {
  if (/^\$/.test(line)) {
    return <span className="tool-ln tool-ln-cmd">{line}</span>;
  }
  const numbered = line.match(/^(\s*\d+[:|\t])([\s\S]*)$/);
  if (numbered) {
    return (
      <span className="tool-ln">
        <span className="tool-lnum">{numbered[1]}</span>
        {numbered[2]}
      </span>
    );
  }
  if (/^@@/.test(line)) {
    return <span className="tool-ln tool-ln-hunk">{line}</span>;
  }
  if (/^\+/.test(line)) {
    return <span className="tool-ln tool-ln-add">{line}</span>;
  }
  if (/^-/.test(line)) {
    return <span className="tool-ln tool-ln-del">{line}</span>;
  }
  return <span className="tool-ln">{line}</span>;
}
