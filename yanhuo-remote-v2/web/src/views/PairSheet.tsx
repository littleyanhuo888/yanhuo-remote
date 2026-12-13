import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectionSettings } from '../lib/api';
import { createPairingCode, listHosts, toErrorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { HostSummary, PairingCode } from '../lib/types';
import { useFocusTrap } from '../hooks/useFocusTrap';
import '../components/sheets/dirPicker.css';

export interface PairSheetProps {
  open: boolean;
  settings: ConnectionSettings;
  onClose: () => void;
  /** Wave 3:应用层已有的主机列表;未提供时弹层自己调用 GET /api/hosts。 */
  hosts?: HostSummary[];
  /** Wave 3:应用层刷新主机列表;提供后轮询/手动刷新优先走该回调。 */
  onHostsRefresh?: () => void | Promise<void>;
}

const HOST_POLL_INTERVAL_MS = 4_000;
const COUNTDOWN_TICK_MS = 500;
const EMPTY_HOSTS: HostSummary[] = [];

/** 上游错误先掩码再上屏;配对流程的错误不应携带任何 token 形态。 */
function redactVisibleSecrets(text: string): string {
  return text
    .replace(/(bearer\s+)[^\s,，;；]+/gi, '$1***')
    .replace(/((?:owner\s*token|device\s*token|token)\s*[:=]\s*)[^\s,，;；]+/gi, '$1***');
}

function visibleError(cause: unknown, fallback: string): string {
  const message = redactVisibleSecrets(toErrorMessage(cause)).trim();
  if (/[\u4e00-\u9fff]/.test(message)) {
    return message.slice(0, 240);
  }
  return fallback;
}

function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function hostLabel(host: HostSummary): string {
  const name = host.name.trim();
  return (name || '未命名主机').slice(0, 48);
}

/** 配对弹层:一次性配对码、实时倒计时、轮询主机上线提示。 */
export function PairSheet({ open, settings, onClose, hosts, onHostsRefresh }: PairSheetProps) {
  const [code, setCode] = useState<PairingCode | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState<'code' | 'cmd' | null>(null);
  const [internalHosts, setInternalHosts] = useState<HostSummary[] | null>(null);
  const [hostsRefreshing, setHostsRefreshing] = useState(false);
  const [hostsError, setHostsError] = useState<string | undefined>(undefined);
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hostRequestRef = useRef(0);
  /** 生成配对码那一刻的主机 id 基线;之后出现的新在线主机才视为配对成功。 */
  const pairBaselineRef = useRef<Set<string> | null>(null);

  const expiresMs = code ? Date.parse(code.expiresAt) : Number.NaN;
  const remainingMs = code && Number.isFinite(expiresMs) ? Math.max(0, expiresMs - nowMs) : 0;
  const expired = Boolean(code) && (!Number.isFinite(expiresMs) || remainingMs <= 0);

  useEffect(() => {
    if (open) {
      setCode(null);
      setError(undefined);
      setCreating(false);
      setCopied(null);
      setInternalHosts(null);
      setHostsError(undefined);
      setPairNotice(null);
      setNowMs(Date.now());
      pairBaselineRef.current = null;
    } else {
      hostRequestRef.current += 1;
    }
  }, [open]);

  /* 复制反馈 1.6s 后复位;若倒计时先到 0,立即撤下“已复制”的可交互态。 */
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = window.setTimeout(() => setCopied(null), 1_600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (expired) {
      setCopied(null);
    }
  }, [expired]);

  const hasExternalHosts = hosts !== undefined;
  const refreshHostsList = useCallback(
    async (silent: boolean): Promise<void> => {
      const requestId = ++hostRequestRef.current;
      setHostsRefreshing(true);
      if (!silent) {
        setHostsError(undefined);
      }
      try {
        /* 数据源策略:
         * - hosts prop + onHostsRefresh 齐备:完全交给应用层,避免重复请求;
         * - 否则必须由弹层直读 relayd,保证轮询/手动刷新在无完整接线时仍有效;
         * - 仅缺 hosts prop 时同时调用 onHostsRefresh,让应用层也保持新鲜。 */
        const readDirectly = !onHostsRefresh || !hasExternalHosts;
        let directError: unknown;
        if (readDirectly) {
          try {
            const items = await listHosts(settings);
            if (requestId === hostRequestRef.current) {
              setInternalHosts(items);
            }
          } catch (cause) {
            directError = cause;
          }
        }
        if (onHostsRefresh) {
          try {
            await onHostsRefresh();
          } catch (cause) {
            if (!readDirectly) {
              throw cause;
            }
            // 弹层已有直读数据时,应用层回调失败不影响本面板;应用层可自行提示。
          }
        }
        if (directError) {
          throw directError;
        }
        if (requestId === hostRequestRef.current) {
          setHostsError(undefined);
        }
      } catch (cause) {
        if (!silent && requestId === hostRequestRef.current) {
          setHostsError(visibleError(cause, '主机列表刷新失败，请稍后重试。'));
        }
      } finally {
        if (requestId === hostRequestRef.current) {
          setHostsRefreshing(false);
        }
      }
    },
    [hasExternalHosts, onHostsRefresh, settings],
  );

  /* 打开期间轮询主机列表。优先让应用层刷新;没有回调时弹层直接调用 relayd。 */
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    void refreshHostsList(true);
    const timer = window.setInterval(() => void refreshHostsList(true), HOST_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [open, refreshHostsList]);

  /* 配对码实时倒计时;500ms 滴答保证 9:59 → 0:00 的秒级显示不漂移。 */
  useEffect(() => {
    if (!open || !code) {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), COUNTDOWN_TICK_MS);
    return () => window.clearInterval(timer);
  }, [open, code]);

  const effectiveHosts = internalHosts ?? hosts ?? EMPTY_HOSTS;

  /* 新生成的配对码开始追踪主机基线:新 id 且 online=true 时给出中文成功提示。
   * 主机先离线出现、后上线也能正确触发;已提示过的 id 会并入基线避免重复。 */
  useEffect(() => {
    if (!open) {
      return;
    }
    const baseline = pairBaselineRef.current;
    if (!baseline) {
      return;
    }
    const newlyOnline = effectiveHosts.filter((host) => !baseline.has(host.id) && host.online);
    if (newlyOnline.length === 0) {
      return;
    }
    for (const host of newlyOnline) {
      baseline.add(host.id);
    }
    const names = newlyOnline.map(hostLabel).join('、');
    setPairNotice(newlyOnline.length === 1 ? `配对成功：${names} 已上线。` : `配对成功：${names} 等 ${newlyOnline.length} 台主机已上线。`);
  }, [open, effectiveHosts]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusTrap = useFocusTrap<HTMLDivElement>({
    active: open,
    containerRef: rootRef,
    initialFocus: () => rootRef.current,
    onClose,
  });

  if (!open) {
    return null;
  }

  const copyText = async (text: string, kind: 'code' | 'cmd'): Promise<void> => {
    if (expired) {
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
    } catch {
      // 剪贴板不可用(非安全上下文)时退化为选中文本,交由用户手动复制。
      window.prompt('复制以下内容:', text);
    }
  };

  const generate = async (): Promise<void> => {
    setCreating(true);
    setError(undefined);
    try {
      const nextCode = await createPairingCode(settings);
      /* 基线必须是“code 已生成但用户尚无法使用”的主机快照。
       * 直接重读一次可避免打开弹层后首轮列表尚未返回时把既有在线主机误报为新配对;
       * 读取失败则回落当前已知快照。 */
      let baselineHosts = effectiveHosts;
      try {
        baselineHosts = await listHosts(settings);
      } catch {
        // 基线快照失败不影响配对码展示,后续轮询仍会尝试刷新。
      }
      pairBaselineRef.current = new Set(baselineHosts.map((host) => host.id));
      setCode(nextCode);
      setNowMs(Date.now());
      setCopied(null);
      setPairNotice(null);
      void refreshHostsList(true);
    } catch (cause) {
      setError(visibleError(cause, '配对码生成失败，请稍后重试。'));
    } finally {
      setCreating(false);
    }
  };

  const command = code ? `hostd --relay ${settings.relayUrl || '<Relay 地址>'} --pair ${code.code} --name 我的电脑` : '';
  const onlineCount = effectiveHosts.filter((host) => host.online).length;

  return (
    <>
      <div className="app-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div className="app-sheet" role="dialog" aria-modal="true" aria-label="配对新主机" ref={focusTrap.ref} tabIndex={-1}>
        <div className="app-sheet-head">
          <span className="app-sheet-title">配对新主机</span>
          <button type="button" className="app-sheet-close hit" aria-label="关闭" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        {error ? <p className="app-sheet-error" role="alert">{error}</p> : null}
        {code ? (
          <>
            <div className={`pair-code${expired ? ' pair-code-expired' : ''}`} aria-live="polite">
              {code.code}
            </div>
            <div className={`pair-countdown${expired ? ' pair-countdown-expired' : ''}`} aria-live="off">
              {expired ? '配对码已过期，请重新生成。' : `剩余有效时间 ${formatRemaining(remainingMs)}`}
            </div>
            <span className="dirp-sr-only" role="status">{expired ? '配对码已过期，请重新生成。' : ''}</span>
            <p className="pair-meta">有效期至 {formatDateTime(code.expiresAt)}</p>
            <p className="pair-tip">
              在目标电脑上运行:
              <br />
              <code className="pair-cmd">{command}</code>
            </p>
            <div className="pair-copy-row">
              <button type="button" className="app-btn app-btn-ghost pair-copy-btn" onClick={() => void copyText(code.code, 'code')} disabled={expired}>
                {copied === 'code' ? '✓ 已复制配对码' : '复制配对码'}
              </button>
              <button type="button" className="app-btn app-btn-ghost pair-copy-btn" onClick={() => void copyText(command, 'cmd')} disabled={expired}>
                {copied === 'cmd' ? '✓ 已复制命令' : '复制完整命令'}
              </button>
            </div>
            <button type="button" className="app-btn app-btn-ghost" onClick={() => void generate()} disabled={creating}>
              {creating ? '生成中…' : '重新生成配对码'}
            </button>
          </>
        ) : (
          <>
            <p className="pair-tip">
              生成一次性 8 位配对码,然后在 Windows 主机上运行 hostd 完成配对。配对码一次有效,过期可重新生成。
            </p>
            <button type="button" className="app-btn" onClick={() => void generate()} disabled={creating}>
              {creating ? '生成中…' : '生成配对码'}
            </button>
          </>
        )}

        <div className="pair-hosts-panel">
          <div className="pair-hosts-head">
            <span className="pair-hosts-title">主机状态</span>
            <button type="button" className="pair-refresh-btn" onClick={() => void refreshHostsList(false)} disabled={hostsRefreshing}>
              {hostsRefreshing ? '刷新中…' : '刷新'}
            </button>
          </div>
          {pairNotice ? <div className="pair-success" role="status">{pairNotice}</div> : null}
          {hostsError ? <div className="pair-refresh-error" role="alert">{hostsError}</div> : null}
          <div className="pair-host-summary">
            {effectiveHosts.length > 0
              ? `已发现 ${effectiveHosts.length} 台主机，其中 ${onlineCount} 台在线。`
              : '尚未发现主机。完成配对后，新主机会在这里提示。'}
          </div>
          {effectiveHosts.length > 0 ? (
            <div className="pair-host-list" aria-label="主机列表">
              {effectiveHosts.slice(0, 4).map((host) => (
                <div className="pair-host-row" key={host.id}>
                  <span className={`pair-host-dot${host.online ? ' pair-host-online' : ''}`} aria-hidden="true" />
                  <span className="pair-host-name">{hostLabel(host)}</span>
                  <span className="pair-host-state">{host.online ? '在线' : '离线'}</span>
                </div>
              ))}
              {effectiveHosts.length > 4 ? <div className="pair-host-more">其余 {effectiveHosts.length - 4} 台主机请在主机列表查看。</div> : null}
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

export default PairSheet;
