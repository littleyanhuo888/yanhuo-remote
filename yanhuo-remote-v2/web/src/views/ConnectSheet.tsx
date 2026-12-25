import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectionSettings } from '../lib/api';
import { defaultRelayUrl, normalizeRelayUrl, probeRelay, toErrorMessage } from '../lib/api';
import { consumeConnectHash, parseConnectPayload } from '../lib/deepLink';
import type { ConnectPayload } from '../lib/deepLink';
import {
  getActiveRelayProfile,
  listRelayProfiles,
  removeRelayProfile,
  selectRelayProfile,
  upsertRelayProfile,
} from '../lib/storage';
import type { RelayProfile } from '../lib/storage';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { ThemeSelect } from '../components/ThemeSelect';
import '../components/sheets/dirPicker.css';

export interface ConnectSheetProps {
  open: boolean;
  settings: ConnectionSettings;
  onClose: () => void;
  onSave: (relayUrl: string, ownerToken: string) => void;
  onUseDemo: () => void;
  /** Wave 3:显式选择/连接某个已存 Profile 后通知应用层;未提供时组件回落 legacy onSave。 */
  onSelectProfile?: (profileId: string) => void;
  /** Wave 3:删除 Profile 后通知应用层(删除当前激活项时尤其需要应用层同步断开)。 */
  onRemoveProfile?: (profileId: string) => void;
}

type Feedback = {
  kind: 'ok' | 'error';
  text: string;
} | null;

type ProbeState = {
  status: 'idle' | 'testing' | 'ok' | 'error';
  text?: string;
};

const CONNECT_HASH_MARKER = '#connect=';
const OAUTH_TICKET_PARAM = 'oauth_ticket';
const OAUTH_TIMEOUT_MS = 8_000;
const AUTH_CONFIG_TIMEOUT_MS = 5_000;

/** 防止任何上游错误把令牌形态文本带到屏幕上;错误本身不进日志。 */
function redactVisibleSecrets(text: string): string {
  return text
    .replace(/(bearer\s+)[^\s,，;；]+/gi, '$1***')
    .replace(/((?:owner\s*token|device\s*token|oauth\s*token|token)\s*[:=]\s*)[^\s,，;；]+/gi, '$1***');
}

function visibleError(cause: unknown, fallback: string): string {
  const message = redactVisibleSecrets(toErrorMessage(cause)).trim();
  if (/[\u4e00-\u9fff]/.test(message)) {
    return message.slice(0, 240);
  }
  return fallback;
}

function relayHostLabel(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return '';
  }
}

/** 判断粘贴内容是否像一键绑定串;裸 base64 也做一次本地试解析,避免把 JSON 凭证误当普通 token 填入。 */
function isConnectBindingText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed.includes(CONNECT_HASH_MARKER) || trimmed.startsWith('connect=') || trimmed.toLowerCase().includes('%23connect%3d')) {
    return true;
  }
  return parseConnectPayload(extractConnectEncoded(trimmed)).ok;
}

function profileDisplayName(profile: RelayProfile): string {
  return profile.name || relayHostLabel(profile.relayUrl) || '未命名 Relay';
}

/** 从 #connect= 片段、完整 URL 或裸 base64 绑定串中提取待解析部分;不回显原文。 */
function extractConnectEncoded(input: string): string {
  const trimmed = input.trim();
  const markerIndex = trimmed.indexOf(CONNECT_HASH_MARKER);
  if (markerIndex >= 0) {
    return trimmed.slice(markerIndex + CONNECT_HASH_MARKER.length).trim();
  }
  if (trimmed.startsWith('connect=')) {
    return trimmed.slice('connect='.length).trim();
  }
  const encodedMarker = '%23connect%3d';
  const encodedIndex = trimmed.toLowerCase().indexOf(encodedMarker);
  if (encodedIndex >= 0) {
    return trimmed.slice(encodedIndex + encodedMarker.length).trim();
  }
  return trimmed;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, credentials: 'same-origin' });
  } finally {
    window.clearTimeout(timer);
  }
}

async function readJsonPayload(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** GET /api/auth-config;失败、非 JSON、非 2xx 都按 OAuth 不可用处理(按钮隐藏)。 */
async function fetchYanhuoOAuthEnabled(relayUrl: string): Promise<boolean> {
  let baseUrl: string;
  try {
    baseUrl = normalizeRelayUrl(relayUrl);
  } catch {
    return false;
  }
  try {
    const response = await fetchWithTimeout(`${baseUrl}/api/auth-config`, { method: 'GET', cache: 'no-store' }, AUTH_CONFIG_TIMEOUT_MS);
    if (!response.ok) {
      return false;
    }
    const payload = await readJsonPayload(response);
    return Boolean(payload && typeof payload === 'object' && (payload as { yanhuoOAuth?: unknown }).yanhuoOAuth === true);
  } catch {
    return false;
  }
}

interface OAuthExchangeResult {
  relayUrl: string;
  token: string;
  name?: string;
}

/**
 * POST /api/oauth/exchange。ticket 只进请求体;所有错误都是静态中文,
 * 绝不把 ticket、session token 或响应原文拼进错误消息。
 */
export async function exchangeOAuthTicket(relayUrl: string, ticket: string): Promise<OAuthExchangeResult> {
  const baseUrl = normalizeRelayUrl(relayUrl);
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${baseUrl}/api/oauth/exchange`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      },
      OAUTH_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('烟火登录超时。请确认 Relay 在线后重试。');
    }
    throw new Error('无法连接 Relay 完成烟火登录。请检查网络后重试。');
  }

  const payload = await readJsonPayload(response);
  if (!response.ok) {
    if (response.status === 401) {
      throw new Error('烟火登录票据无效或已过期，请重新登录。');
    }
    if (response.status === 503) {
      throw new Error('当前 Relay 未启用烟火 OAuth 登录。');
    }
    if (response.status === 400) {
      throw new Error('烟火登录票据格式不正确，请重新登录。');
    }
    throw new Error('烟火登录失败，请稍后重试。');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('烟火登录响应格式不正确。');
  }
  const record = payload as { token?: unknown; name?: unknown };
  if (typeof record.token !== 'string' || !record.token || /[\x00-\x1F\x7F-\x9F]/.test(record.token)) {
    throw new Error('烟火登录响应缺少有效凭证。');
  }
  return {
    relayUrl: baseUrl,
    token: record.token,
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 80) : undefined,
  };
}

/** 复制 ticket 后第一时间从 query 剥离;返回内存中的 ticket,绝不写入 history。 */
function consumeOAuthTicketFromLocation(): string | null {
  try {
    const url = new URL(window.location.href);
    const ticket = url.searchParams.get(OAUTH_TICKET_PARAM);
    if (!ticket) {
      return null;
    }
    url.searchParams.delete(OAUTH_TICKET_PARAM);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    return ticket;
  } catch {
    return null;
  }
}

function probeFailureText(error: string | undefined): string {
  const safe = redactVisibleSecrets(error ?? '');
  if (safe.includes('请求超时') || /timed?\s*out|timeout/i.test(safe)) {
    return '连接测试超时。请确认 Relay 在线且网络可达。';
  }
  if (safe.includes('无法连接 Relay') || /failed to fetch|network\s*error|econnrefused/i.test(safe)) {
    return '无法连接 Relay。请检查地址、服务状态、网络或跨域配置。';
  }
  if (safe.includes('Relay URL')) {
    return safe;
  }
  if (safe.includes('HTTP 404')) {
    return 'Relay 接口不存在。请确认地址正确并升级 Relay 版本。';
  }
  if (/[\u4e00-\u9fff]/.test(safe)) {
    return safe.slice(0, 240);
  }
  return '连接测试失败。请确认 Relay 地址、服务状态和网络可达。';
}

/** 连接设置弹层:多 Relay Profile、测试连接、一键绑定与烟火 OAuth。 */
export function ConnectSheet({ open, settings, onClose, onSave, onUseDemo, onSelectProfile, onRemoveProfile }: ConnectSheetProps) {
  const [profiles, setProfiles] = useState<RelayProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [profileName, setProfileName] = useState('');
  const [relayUrl, setRelayUrl] = useState(settings.relayUrl);
  const [ownerToken, setOwnerToken] = useState(settings.ownerToken);
  const [bindInput, setBindInput] = useState('');
  const [bindFeedback, setBindFeedback] = useState<Feedback>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [probe, setProbe] = useState<ProbeState>({ status: 'idle' });
  const [oauthEnabled, setOauthEnabled] = useState(false);
  const [oauthChecking, setOauthChecking] = useState(false);
  const [oauthExchanging, setOauthExchanging] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const probeRequestRef = useRef(0);
  /** StrictMode 会重放打开 effect;初始化只允许每次真正打开执行一次,
   * 否则第一次消费掉的 #connect= 会在第二次重放时被既有 Profile 覆盖。 */
  const openInitializedRef = useRef(false);

  const refreshProfiles = useCallback((): { items: RelayProfile[]; active: RelayProfile | null } => {
    const items = listRelayProfiles();
    const active = getActiveRelayProfile();
    setProfiles(items);
    setActiveProfileId(active?.id ?? null);
    return { items, active };
  }, []);

  const applyProfileToForm = useCallback((profile: RelayProfile): void => {
    probeRequestRef.current += 1;
    setEditingProfileId(profile.id);
    setProfileName(profile.name);
    setRelayUrl(profile.relayUrl);
    setOwnerToken(profile.ownerToken);
    setProbe({ status: 'idle' });
  }, []);

  const importConnectPayload = useCallback(
    (payload: ConnectPayload, source: 'hash' | 'paste'): boolean => {
      try {
        const profile = upsertRelayProfile({
          relayUrl: payload.relayUrl,
          ownerToken: payload.ownerToken,
          name: payload.name,
        });
        applyProfileToForm(profile);
        refreshProfiles();
        setFormError(null);
        setBindFeedback({
          kind: 'ok',
          text: source === 'hash'
            ? '已安全读取链接中的连接信息，并填入当前表单。请确认后保存并连接。'
            : '绑定串解析成功，已填入当前表单。请确认后保存并连接。',
        });
        return true;
      } catch (cause) {
        setBindFeedback({ kind: 'error', text: visibleError(cause, '连接信息无法保存，请检查绑定串后重试。') });
        return false;
      }
    },
    [applyProfileToForm, refreshProfiles],
  );

  /* 打开时重建编辑上下文:Profile 库 → 激活项 → 与 legacy settings 匹配项 → 空白草稿。
   * 同时消费 URL 上的 #connect=;consumeConnectHash 会先剥离 hash,再验证 payload。 */
  useEffect(() => {
    if (!open) {
      openInitializedRef.current = false;
      probeRequestRef.current += 1;
      return;
    }
    if (openInitializedRef.current) {
      return;
    }
    openInitializedRef.current = true;
    setFormError(null);
    setBindFeedback(null);
    setProbe({ status: 'idle' });
    setOauthError(null);
    setOauthEnabled(false);
    setOauthChecking(false);
    setOauthExchanging(false);
    setBindInput('');

    let imported = false;
    const hashResult = consumeConnectHash();
    if (hashResult.ok && hashResult.payload) {
      imported = importConnectPayload(hashResult.payload, 'hash');
    } else if (hashResult.error) {
      setBindFeedback({ kind: 'error', text: hashResult.error });
    }

    const { items, active } = refreshProfiles();
    if (!imported) {
      let current = active;
      if (!current && settings.relayUrl.trim()) {
        try {
          const normalized = normalizeRelayUrl(settings.relayUrl);
          current = items.find((profile) => profile.relayUrl === normalized) ?? null;
        } catch {
          current = null;
        }
      }
      current = current ?? items[0] ?? null;
      if (current) {
        applyProfileToForm(current);
      } else {
        setEditingProfileId(null);
        setProfileName('');
        setRelayUrl(settings.relayUrl);
        setOwnerToken(settings.ownerToken);
      }
    }
  }, [open, settings.relayUrl, settings.ownerToken, importConnectPayload, refreshProfiles, applyProfileToForm]);

  /* 弹层已经打开时又扫码/放入新的 #connect=:hashchange 立即消费,
   * 不让 token 因“弹层本次已初始化”而滞留在地址栏。 */
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const consumePendingHash = (): void => {
      const result = consumeConnectHash();
      if (result.ok && result.payload) {
        importConnectPayload(result.payload, 'hash');
      } else if (result.error) {
        setBindFeedback({ kind: 'error', text: result.error });
      }
    };
    window.addEventListener('hashchange', consumePendingHash);
    return () => window.removeEventListener('hashchange', consumePendingHash);
  }, [open, importConnectPayload]);

  /* OAuth 登录回跳:ticket 先剥离 query,再一次性交换。即使 StrictMode 重放 effect
   * 或用户中途关闭弹层,也让这次交换完成;ticket 不会回到 URL/history。 */
  useEffect(() => {
    if (!open) {
      return;
    }
    const ticket = consumeOAuthTicketFromLocation();
    if (!ticket) {
      return;
    }
    setOauthExchanging(true);
    setOauthError(null);
    void (async () => {
      try {
        let relayCandidate = defaultRelayUrl();
        try {
          const normalized = normalizeRelayUrl(relayUrl.trim() || settings.relayUrl || relayCandidate);
          if (new URL(normalized).origin === window.location.origin) {
            relayCandidate = normalized;
          }
        } catch {
          // 回跳票据属于当前 Relay 页面;表单地址非法时安全回落当前源。
        }
        const result = await exchangeOAuthTicket(relayCandidate, ticket);
        const profile = upsertRelayProfile({ relayUrl: result.relayUrl, ownerToken: result.token });
        selectRelayProfile(profile.id);
        applyProfileToForm(profile);
        refreshProfiles();
        setBindFeedback({
          kind: 'ok',
          text: result.name ? `烟火账号 ${result.name} 登录成功，正在连接。` : '烟火账号登录成功，正在连接。',
        });
        onSave(result.relayUrl, result.token);
      } catch (cause) {
        setOauthError(visibleError(cause, '烟火登录失败，请稍后重试。'));
      } finally {
        setOauthExchanging(false);
      }
    })();
  }, [open, relayUrl, settings.relayUrl, applyProfileToForm, refreshProfiles, onSave]);

  /* 按当前编辑的 Relay 地址探测 /api/auth-config;输入抖动 350ms,失败即隐藏按钮。 */
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    let cancelled = false;
    setOauthChecking(true);
    const timer = window.setTimeout(() => {
      const candidate = relayUrl.trim() || defaultRelayUrl();
      void fetchYanhuoOAuthEnabled(candidate).then((enabled) => {
        if (cancelled) {
          return;
        }
        setOauthEnabled(enabled);
        setOauthChecking(false);
      });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, relayUrl]);

  const [removing, setRemoving] = useState<RelayProfile | null>(null);
  useEffect(() => {
    if (!open) setRemoving(null);
  }, [open]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusTrap = useFocusTrap<HTMLDivElement>({
    active: open && !removing,
    containerRef: rootRef,
    initialFocus: () => rootRef.current,
    onClose,
  });

  const confirmRef = useRef<HTMLDivElement | null>(null);
  const confirmFocusTrap = useFocusTrap<HTMLDivElement>({
    active: open && Boolean(removing),
    containerRef: confirmRef,
    initialFocus: () => confirmRef.current,
    onClose: () => setRemoving(null),
  });

  const resetProbe = (): void => {
    probeRequestRef.current += 1;
    setProbe({ status: 'idle' });
  };

  const handleBindText = (text: string): void => {
    const raw = text.trim();
    setBindInput('');
    if (!raw) {
      setBindFeedback({ kind: 'error', text: '绑定串为空。' });
      return;
    }
    const result = parseConnectPayload(extractConnectEncoded(raw));
    if (!result.ok || !result.payload) {
      setBindFeedback({ kind: 'error', text: result.error ?? '绑定串格式不正确。' });
      return;
    }
    importConnectPayload(result.payload, 'paste');
  };

  const interceptConnectPaste = (event: React.ClipboardEvent<HTMLInputElement>): void => {
    const text = event.clipboardData.getData('text');
    const trimmed = text.trim();
    if (isConnectBindingText(trimmed)) {
      event.preventDefault();
      handleBindText(text);
    }
  };

  const startNewProfile = (): void => {
    setEditingProfileId(null);
    setProfileName('');
    setRelayUrl('');
    setOwnerToken('');
    setFormError(null);
    setBindFeedback(null);
    resetProbe();
  };

  const editProfile = (profile: RelayProfile): void => {
    applyProfileToForm(profile);
    setFormError(null);
    setBindFeedback(null);
  };

  const useProfile = (profile: RelayProfile): void => {
    try {
      const activated = selectRelayProfile(profile.id);
      if (!activated) {
        throw new Error('未找到指定的 Relay Profile。');
      }
      refreshProfiles();
      applyProfileToForm(activated);
      setFormError(null);
      if (onSelectProfile) {
        onSelectProfile(activated.id);
      } else {
        // 旧应用层尚未接 onSelectProfile 时,legacy onSave 是唯一的重连入口。
        onSave(activated.relayUrl, activated.ownerToken);
      }
    } catch (cause) {
      setFormError(visibleError(cause, '无法使用该 Relay 配置，请重试。'));
    }
  };


  const removeProfile = (profile: RelayProfile): void => {
    if (profile.id === editingProfileId) {
      return;
    }
    setRemoving(null);
    const wasActive = activeProfileId === profile.id;
    // 先通知应用层,再删除本地 Profile:应用层需要读到被删条目才能判断
    // “删除的是当前激活连接”并同步断开;反过来会在查找时拿到 undefined。
    onRemoveProfile?.(profile.id);
    removeRelayProfile(profile.id);
    refreshProfiles();
    if (wasActive) {
      setEditingProfileId(null);
      setProfileName('');
      setRelayUrl('');
      setOwnerToken('');
      if (!onRemoveProfile) {
        // 旧应用层没有删除回调时,只能显式回到演示模式以反映“凭据已删除”。
        onUseDemo();
      }
    }
  };

  const handleTest = async (): Promise<void> => {
    const candidate = relayUrl.trim();
    if (!candidate || probe.status === 'testing') {
      return;
    }
    const requestId = ++probeRequestRef.current;
    setProbe({ status: 'testing', text: '正在测试连接…' });
    const result = await probeRelay({ relayUrl: candidate, ownerToken: '' });
    if (requestId !== probeRequestRef.current) {
      return;
    }
    if (!result.ok) {
      setProbe({ status: 'error', text: probeFailureText(result.error) });
      return;
    }
    const parts = [`${result.latencyMs} 毫秒`];
    if (typeof result.proto === 'number') {
      parts.push(`协议 v${result.proto}`);
    }
    parts.push(result.version ? `版本 ${result.version.slice(0, 60)}` : '版本未知');
    setProbe({ status: 'ok', text: `连接正常 · ${parts.join(' · ')}` });
  };

  const handleSave = (): void => {
    if (!relayUrl.trim() || !ownerToken.trim()) {
      return;
    }
    try {
      const profile = upsertRelayProfile({
        id: editingProfileId ?? undefined,
        relayUrl,
        ownerToken,
        name: profileName,
      });
      selectRelayProfile(profile.id);
      refreshProfiles();
      setEditingProfileId(profile.id);
      setFormError(null);
      onSave(profile.relayUrl, profile.ownerToken);
    } catch (cause) {
      setFormError(visibleError(cause, '保存 Relay 配置失败，请检查输入后重试。'));
    }
  };

  const startOAuth = (): void => {
    try {
      const baseUrl = normalizeRelayUrl(relayUrl.trim() || defaultRelayUrl());
      /* 常规同源部署严格使用契约中的相对路径;只有当用户显式把 Relay 指到
       * 其他源/反向代理子路径时才补全绝对地址。redirect 本身不含任何凭据。 */
      const sameOriginRoot = baseUrl === window.location.origin;
      window.location.assign(sameOriginRoot ? '/auth/yanhuo/start?redirect=/' : `${baseUrl}/auth/yanhuo/start?redirect=/`);
    } catch {
      setFormError('Relay 地址不正确，无法启动烟火登录。');
    }
  };

  if (!open) {
    return null;
  }

  const valid = relayUrl.trim() !== '' && ownerToken.trim() !== '';
  let plaintextWarning = false;
  try {
    const parsed = new URL(relayUrl.trim());
    plaintextWarning = parsed.protocol === 'http:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost';
  } catch {
    plaintextWarning = false;
  }

  return (
    <>
      <div className="app-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div className="app-sheet" role="dialog" aria-modal="true" aria-label="连接设置" ref={focusTrap.ref} tabIndex={-1}>
        <div className="app-sheet-head">
          <span className="app-sheet-title">连接设置</span>
          <button type="button" className="app-sheet-close hit" aria-label="关闭" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="connect-section">
          <div className="connect-section-head">
            <span className="connect-section-title">已保存的 Relay</span>
            <button type="button" className="connect-add-btn" onClick={startNewProfile}>新增</button>
          </div>
          {profiles.length > 0 ? (
            <div className="connect-profile-list">
              {profiles.map((profile) => {
                const editing = profile.id === editingProfileId;
                const active = profile.id === activeProfileId;
                const displayName = profileDisplayName(profile);
                return (
                  <div className={`connect-profile-row${editing ? ' connect-profile-editing' : ''}`} key={profile.id}>
                    <button type="button" className="connect-profile-main" onClick={() => editProfile(profile)} aria-pressed={editing} aria-label={`编辑 Relay 配置 ${displayName}`}>
                      <span className="connect-profile-name-row">
                        <span className="connect-profile-name">{displayName}</span>
                        {active ? <span className="connect-badge">当前</span> : null}
                        {editing ? <span className="connect-badge connect-badge-edit">编辑中</span> : null}
                      </span>
                      <span className="connect-profile-url">{profile.relayUrl}</span>
                    </button>
                    <div className="connect-profile-actions">
                      <button type="button" className="connect-mini-btn" onClick={() => useProfile(profile)} aria-label={`连接 ${displayName}`}>连接</button>
                      {!editing ? (
                        <button type="button" className="connect-mini-btn connect-danger" onClick={() => setRemoving(profile)} aria-label={`删除 Relay 配置 ${displayName}`}>删除</button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="connect-empty">暂无已保存配置。保存后，下次可直接选择连接。</div>
          )}
        </div>

        <label className="app-field">
          <span className="app-field-label">一键绑定串(可选)</span>
          <input
            className="app-field-input"
            value={bindInput}
            type="password"
            placeholder="粘贴 #connect= 或完整绑定链接"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(event) => setBindInput(event.target.value)}
            onPaste={(event) => {
              event.preventDefault();
              handleBindText(event.clipboardData.getData('text'));
            }}
          />
        </label>
        {bindInput ? (
          <button type="button" className="app-btn app-btn-ghost" onClick={() => handleBindText(bindInput)}>
            解析绑定串
          </button>
        ) : null}
        {bindFeedback ? (
          <div className={`connect-feedback ${bindFeedback.kind === 'error' ? 'connect-feedback-error' : 'connect-feedback-ok'}`} role={bindFeedback.kind === 'error' ? 'alert' : 'status'}>
            {bindFeedback.text}
          </div>
        ) : null}

        <label className="app-field">
          <span className="app-field-label">配置名称(可选)</span>
          <input
            className="app-field-input"
            value={profileName}
            placeholder="例如 家里 Windows"
            maxLength={80}
            autoComplete="off"
            onChange={(event) => { setProfileName(event.target.value); setFormError(null); }}
          />
        </label>
        <label className="app-field">
          <span className="app-field-label">Relay 地址</span>
          <input
            className="app-field-input"
            value={relayUrl}
            placeholder="http://192.168.1.10:4735"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(event) => { setRelayUrl(event.target.value); setFormError(null); resetProbe(); }}
            onPaste={interceptConnectPaste}
          />
        </label>
        <label className="app-field">
          <span className="app-field-label">Owner Token</span>
          <input
            className="app-field-input"
            value={ownerToken}
            type="password"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => { setOwnerToken(event.target.value); setFormError(null); }}
            onPaste={interceptConnectPaste}
          />
        </label>
        {plaintextWarning ? (
          <div className="app-inline-warning" role="alert">
            当前 Relay 使用非本机明文 http://，Owner Token 与会话内容可能在局域网中暴露；仅建议在受信调试网络中临时使用，正式远程访问请改用 https://。
          </div>
        ) : null}
        {formError ? <p className="app-sheet-error" role="alert">{formError}</p> : null}
        {probe.status !== 'idle' ? (
          <div className={`connect-probe connect-probe-${probe.status}`} role={probe.status === 'error' ? 'alert' : 'status'}>
            {probe.text}
          </div>
        ) : null}
        <div className="connect-action-row">
          <button type="button" className="app-btn app-btn-ghost" disabled={!relayUrl.trim() || probe.status === 'testing'} onClick={() => void handleTest()}>
            {probe.status === 'testing' ? '测试中…' : '测试连接'}
          </button>
          <button type="button" className="app-btn" disabled={!valid} onClick={handleSave}>
            保存并连接
          </button>
        </div>
        {oauthEnabled ? (
          <button type="button" className="app-btn app-btn-ghost connect-oauth-btn" onClick={startOAuth} disabled={oauthExchanging || oauthChecking}>
            {oauthExchanging ? '正在完成烟火登录…' : '使用烟火账号登录'}
          </button>
        ) : null}
        {oauthError ? <p className="app-sheet-error" role="alert">{oauthError}</p> : null}
        <ThemeSelect />
        <button type="button" className="app-btn app-btn-ghost" onClick={onUseDemo}>
          使用演示模式
        </button>
      </div>
      {removing ? (
        <>
          <div
            className="app-sheet-backdrop"
            style={{ zIndex: 70 }}
            onClick={() => setRemoving(null)}
            aria-hidden="true"
          />
          <div
            className="app-sheet"
            style={{ zIndex: 71 }}
            role="alertdialog"
            aria-modal="true"
            aria-label="删除连接配置"
            ref={confirmFocusTrap.ref}
            tabIndex={-1}
          >
            <div className="app-sheet-head">
              <span className="app-sheet-title">删除连接配置</span>
            </div>
            <p className="pair-tip">
              确定删除连接配置“{profileDisplayName(removing)}”吗？其他配置不受影响。
            </p>
            <div className="connect-action-row">
              <button
                type="button"
                className="app-btn app-btn-ghost"
                onClick={() => setRemoving(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="app-btn connect-danger"
                onClick={() => removeProfile(removing)}
              >
                确认删除
              </button>
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}

export default ConnectSheet;
