import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PermissionOption } from '../../lib/types';
import type { ApprovalItem } from '../../lib/viewModels';
import './approval.css';

export interface ApprovalCardProps {
  item: ApprovalItem;
  busy: boolean;
  onRespond: (item: ApprovalItem, optionId: string) => void;
  /**
   * 当前会话待决审批总数(含本卡)。>1 时在标题行尾部显示
   * 「还有 N 个待决」徽章(N = queueCount - 1,镜像补丁 04 syncApprovalStack)。
   * 建议只对最新一张待决卡传入,其余待决卡不传,避免每张卡都挂徽章。
   */
  queueCount?: number;
  /**
   * 深链定位高亮:false→true 沿触发一次 600ms 边框闪烁(ap-flash),
   * 类在组件内自留 1.5s 后摘除;reduced-motion 下退化为停留期间的静态 amber 边框。
   * 再次定位需先回落 false 再置 true(重触发沿)。
   */
  highlighted?: boolean;
  /**
   * 取消审批入口(对应 hostd approvals.cancel):仅 pending 且传入时显示,
   * 采用两段式行内确认(取消审批 → 确认取消/返回),确认后回传完整 item。
   */
  onCancel?: (item: ApprovalItem) => void;
}

/** 点击后按钮先半透明保持 200ms,再上抛 onRespond(镜像补丁 04 的点击响应节奏)。 */
const RESPOND_DELAY_MS = 200;
/** 入场动画类摘除时刻(180ms 动画 + 余量)。 */
const ENTER_REMOVE_MS = 240;
/** amber 左边框强调条保留 1.2s,摘类后 400ms 透明度淡出。 */
const FRESH_REMOVE_MS = 1200;
/** description 超过该字符数折叠为 10 行,提供「展开全部/收起」(镜像 demo AP_DETAIL_CHARS)。 */
const DESC_CLAMP_CHARS = 600;
/** 收拢动画后清理内联高度的时刻(高度过渡 160/200ms + 余量)。 */
const COLLAPSE_CLEANUP_MS = 240;
/** 深链闪烁类驻留时长:正常动效只播 600ms 闪烁;reduced-motion 静态高亮覆盖整个驻留期。 */
const FLASH_DWELL_MS = 1500;
/** 取消确认态无操作自动解除的时长(防止破坏性按钮长期待命误触)。 */
const CANCEL_DISARM_MS = 6000;
/** 取消请求发出后的本地锁定时长:期间不可重复发送,超时回到入口允许重试。 */
const CANCEL_RESET_MS = 2500;

type VerdictKind = 'allow' | 'deny' | 'other';

/** reject 判定:kind 或 optionId 含 reject(镜像 demo isRejectOpt)。 */
function isRejectOption(option: PermissionOption): boolean {
  return String(option.kind ?? '').includes('reject') || String(option.optionId ?? '').includes('reject');
}

/** 选项按钮文案:name 缺省时按 kind 给中文缺省名(镜像 demo approvalOptionName)。 */
function optionLabel(option: PermissionOption): string {
  if (option.name) {
    return option.name;
  }
  const kind = String(option.kind ?? '');
  if (kind.includes('reject')) {
    return '拒绝';
  }
  if (kind.includes('always')) {
    return '本会话总是允许';
  }
  return '允许一次';
}

/** 已决结果 chip:optionId 前缀 allow_ → 已允许(idle 系)、reject_ → 已拒绝(failed 系),
 * 其余 muted「已处理」;chip 内同时显示所选选项 name。 */
function verdictOf(item: ApprovalItem): { kind: VerdictKind; text: string } {
  const optionId = item.chosen?.optionId ?? '';
  const name = item.chosen?.name ?? '';
  const option = item.options.find((candidate) => candidate.optionId === optionId);
  const kind = String(option?.kind ?? '');
  let verdict: VerdictKind = 'other';
  if (optionId.startsWith('allow_') || (!optionId.includes('reject') && kind.includes('allow'))) {
    verdict = 'allow';
  } else if (optionId.startsWith('reject_') || optionId.includes('reject') || kind.includes('reject')) {
    verdict = 'deny';
  }
  const word = verdict === 'allow' ? '已允许' : verdict === 'deny' ? '已拒绝' : '已处理';
  return { kind: verdict, text: name ? `${word} · ${name}` : word };
}

function ShieldIcon({ size }: { size: number }) {
  return (
    <svg
      className="ap-shield"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="M9.1 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </svg>
  );
}

type CancelPhase = 'idle' | 'confirm' | 'sent';

/**
 * 审批卡(纯展示 + 本地 UI 状态)。
 * 状态切换是同组件内换 props(集成时不要换 key):
 * pending → answered 走 200ms 半透明点击前摇 + 160ms 高度过渡收拢成单行;
 * pending → stale 走 200ms 溶解(底板透明度淡出 + 高度收拢),原地留一行残文。
 * queueCount/highlighted/onCancel 均为可选增强:多审批栈徽章、深链边框闪烁、两段式取消审批。
 */
export function ApprovalCard({ item, busy, onRespond, queueCount, highlighted, onCancel }: ApprovalCardProps) {
  const pending = item.state === 'pending';
  const [entering, setEntering] = useState(true);
  const [fresh, setFresh] = useState(true);
  const [descOpen, setDescOpen] = useState(false);
  const [respondOptionId, setRespondOptionId] = useState<string | null>(null);
  const [collapsing, setCollapsing] = useState(false);
  const [flashing, setFlashing] = useState(false);
  const [cancelPhase, setCancelPhase] = useState<CancelPhase>('idle');
  const cardRef = useRef<HTMLDivElement | null>(null);
  const pendingHeightRef = useRef<number | null>(null);
  const respondTimerRef = useRef<number | undefined>(undefined);
  const collapseTimerRef = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const cancelDisarmRef = useRef<number | undefined>(undefined);
  const cancelResetRef = useRef<number | undefined>(undefined);
  const prevStateRef = useRef(item.state);
  const prevBusyRef = useRef(false);

  /* 入场:ap-enter(translateY(8px)+180ms 淡入)与 ap-fresh(amber 左边框)按 demo 节奏摘类。 */
  useEffect(() => {
    const enterTimer = window.setTimeout(() => setEntering(false), ENTER_REMOVE_MS);
    const freshTimer = window.setTimeout(() => setFresh(false), FRESH_REMOVE_MS);
    return () => {
      window.clearTimeout(enterTimer);
      window.clearTimeout(freshTimer);
    };
  }, []);

  /* 持续记录 pending 态自然卡高,作为收拢动画的起点(布局期量取,先于翻转提交生效)。 */
  useLayoutEffect(() => {
    if (item.state === 'pending' && cardRef.current) {
      pendingHeightRef.current = cardRef.current.offsetHeight;
    }
  });

  /* pending → answered/stale:量高后挂 ap-collapsing,以 160/200ms 高度过渡收拢(镜像 demo)。 */
  useLayoutEffect(() => {
    const el = cardRef.current;
    const previous = prevStateRef.current;
    prevStateRef.current = item.state;
    if (!el || previous === item.state || previous !== 'pending' || item.state === 'pending') {
      return;
    }
    const h0 = pendingHeightRef.current;
    if (h0 === null || h0 <= 0) {
      return;
    }
    const h1 = el.offsetHeight;
    el.style.height = `${h0}px`;
    setCollapsing(true);
    void el.offsetHeight;
    requestAnimationFrame(() => {
      el.style.height = `${h1}px`;
    });
    window.clearTimeout(collapseTimerRef.current);
    collapseTimerRef.current = window.setTimeout(() => {
      el.style.height = '';
      setCollapsing(false);
    }, COLLAPSE_CLEANUP_MS);
  }, [item.state]);

  /* 状态离开 pending 后清除本地响应锁。 */
  useEffect(() => {
    if (item.state !== 'pending' && respondOptionId !== null) {
      setRespondOptionId(null);
    }
  }, [item.state, respondOptionId]);

  /* busy 回落但状态仍未回填:本轮响应未生效,解除按钮锁允许重试。 */
  useEffect(() => {
    if (prevBusyRef.current && !busy && item.state === 'pending') {
      setRespondOptionId(null);
    }
    prevBusyRef.current = busy;
  }, [busy, item.state]);

  /* 深链定位:highlighted 上升沿挂 ap-flash,驻留 1.5s 后摘除(锁存语义:
   * 一旦触发必播完整驻留期,highlighted 提前回落不打断;重复上升沿重置驻留计时)。
   * 正常动效播一次 600ms 边框闪烁;reduced-motion 下 CSS 把它降级为驻留期静态 amber 高亮。 */
  useEffect(() => {
    if (!highlighted) {
      return;
    }
    setFlashing(true);
    window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlashing(false), FLASH_DWELL_MS);
  }, [highlighted]);

  /* 响应选项已锁定(允许/拒绝在途)时,取消入口退场并复位,避免与回答路径竞争。 */
  useEffect(() => {
    if (respondOptionId !== null && cancelPhase !== 'idle') {
      window.clearTimeout(cancelDisarmRef.current);
      window.clearTimeout(cancelResetRef.current);
      setCancelPhase('idle');
    }
  }, [respondOptionId, cancelPhase]);

  /* 防御:同实例被复用(item.key 变化)时复位本地 UI 态与收拢残高。 */
  useEffect(() => {
    window.clearTimeout(respondTimerRef.current);
    window.clearTimeout(collapseTimerRef.current);
    window.clearTimeout(cancelDisarmRef.current);
    window.clearTimeout(cancelResetRef.current);
    setRespondOptionId(null);
    setDescOpen(false);
    setCollapsing(false);
    setFlashing(false);
    setCancelPhase('idle');
    if (cardRef.current) {
      cardRef.current.style.height = '';
    }
  }, [item.key]);

  /* 卸载清理。 */
  useEffect(
    () => () => {
      window.clearTimeout(respondTimerRef.current);
      window.clearTimeout(collapseTimerRef.current);
      window.clearTimeout(flashTimerRef.current);
      window.clearTimeout(cancelDisarmRef.current);
      window.clearTimeout(cancelResetRef.current);
    },
    [],
  );

  function handleRespond(optionId: string): void {
    if (!pending || busy || respondOptionId !== null) {
      return;
    }
    setRespondOptionId(optionId);
    window.clearTimeout(respondTimerRef.current);
    respondTimerRef.current = window.setTimeout(() => {
      onRespond(item, optionId);
    }, RESPOND_DELAY_MS);
  }

  /* 取消审批一段:进入行内确认态,6s 无操作自动解除(防破坏性按钮待命误触)。 */
  function handleCancelAsk(): void {
    if (!pending || busy || respondOptionId !== null || cancelPhase !== 'idle') {
      return;
    }
    setCancelPhase('confirm');
    window.clearTimeout(cancelDisarmRef.current);
    cancelDisarmRef.current = window.setTimeout(() => setCancelPhase('idle'), CANCEL_DISARM_MS);
  }

  /* 取消确认态返回:拆除自动解除计时,回到一段入口。 */
  function handleCancelBack(): void {
    window.clearTimeout(cancelDisarmRef.current);
    setCancelPhase('idle');
  }

  /* 取消二段确认:上抛完整 item 后进入 sent 锁定(防连点重发),2.5s 后回落允许重试。 */
  function handleCancelConfirm(): void {
    if (!onCancel || !pending || busy || cancelPhase !== 'confirm') {
      return;
    }
    window.clearTimeout(cancelDisarmRef.current);
    window.clearTimeout(cancelResetRef.current);
    setCancelPhase('sent');
    onCancel(item);
    cancelResetRef.current = window.setTimeout(() => setCancelPhase('idle'), CANCEL_RESET_MS);
  }

  const sortedOptions = [...item.options].sort((a, b) => Number(isRejectOption(b)) - Number(isRejectOption(a)));
  const descLong = item.description.length > DESC_CLAMP_CHARS;
  const descClamped = descLong && !descOpen;
  const verdict = item.state === 'answered' ? verdictOf(item) : null;
  /* 多审批栈徽章:queueCount 为含本卡的待决总数,>1 时显示「还有 N 个待决」(N = 其余待决数)。 */
  const queueExtra = (queueCount ?? 0) - 1;
  const showQueueBadge = pending && queueExtra >= 1;
  /* 取消入口:仅 pending、父级注入 onCancel 且本地无响应锁定时出现。 */
  const showCancel = pending && onCancel !== undefined && respondOptionId === null;

  const cardClass = [
    'ap-card',
    `ap-${item.state}`,
    pending && entering ? 'ap-enter' : '',
    pending && fresh ? 'ap-fresh' : '',
    collapsing ? 'ap-collapsing' : '',
    flashing ? 'ap-flash' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={cardRef} className={cardClass}>
      {pending ? (
        <>
          <div className="ap-top">
            <ShieldIcon size={16} />
            <span className="ap-title">{item.title}</span>
            {showQueueBadge ? <span className="ap-count">还有 {queueExtra} 个待决</span> : null}
          </div>
          {item.description ? (
            <p className={descClamped ? 'ap-desc ap-desc-clamped' : 'ap-desc'}>{item.description}</p>
          ) : null}
          {descLong ? (
            <button type="button" className="ap-more hit" onClick={() => setDescOpen((open) => !open)}>
              {descOpen ? '收起' : '展开全部'}
            </button>
          ) : null}
          <div className="ap-options">
            {sortedOptions.map((option) => {
              const responding = respondOptionId === option.optionId;
              const classes = ['ap-btn', isRejectOption(option) ? 'ap-btn-deny' : 'ap-btn-allow'];
              if (responding) {
                classes.push('ap-pressed', 'ap-dim');
              }
              return (
                <button
                  key={option.optionId}
                  type="button"
                  className={classes.join(' ')}
                  disabled={busy || respondOptionId !== null}
                  onClick={() => handleRespond(option.optionId)}
                >
                  {optionLabel(option)}
                </button>
              );
            })}
          </div>
          {showCancel ? (
            cancelPhase === 'sent' ? (
              <div className="ap-cancel-sent" role="status">
                取消请求已发送,等待生效…
              </div>
            ) : cancelPhase === 'confirm' ? (
              <div className="ap-cancel-confirm">
                <span className="ap-cancel-tip">确认取消该审批请求?取消后代理将无法执行对应操作。</span>
                <div className="ap-cancel-row">
                  <button type="button" className="ap-cancel-do" disabled={busy} onClick={handleCancelConfirm}>
                    确认取消
                  </button>
                  <button type="button" className="ap-cancel-back" onClick={handleCancelBack}>
                    返回
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className="ap-cancel-link" disabled={busy} onClick={handleCancelAsk}>
                取消审批
              </button>
            )
          ) : null}
          {busy ? <div className="ap-busybar" aria-hidden="true" /> : null}
        </>
      ) : null}
      {item.state === 'answered' && verdict ? (
        <div className="ap-done">
          <ShieldIcon size={12} />
          <span className="ap-done-title">{item.title}</span>
          <span className={`ap-chip ap-chip-${verdict.kind}`}>{verdict.text}</span>
        </div>
      ) : null}
      {item.state === 'stale' ? <span className="ap-wline">代理已撤回该请求</span> : null}
    </div>
  );
}
