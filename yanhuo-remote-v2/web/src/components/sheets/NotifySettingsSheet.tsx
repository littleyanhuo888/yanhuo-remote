import { useEffect, useId, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import type { NotifyConfig, NotifyConfigPatch, NotifyEvents, NotifyProvider, NotifyTestResult } from '../../lib/types';
import './sheets.css';

/**
 * 通知配置弹层(Wave 3)。
 *
 * 秘密字段严格 write-only:主机只回传脱敏状态与 hint;输入框留空表示
 * 保持不变,只有勾选显式"清除"控件才在 patch 中提交空字符串。组件不会把
 * secret 拼入 URL、写日志或明文回显;本地异常文本也会先按当前输入值脱敏。
 */

export type NotifyTestHandler = () => void | NotifyTestResult | Promise<void | NotifyTestResult>;

export interface NotifySettingsSheetProps {
  open: boolean;
  onClose: () => void;
  /** notify.config.get/save 的脱敏配置;null 表示尚未加载。 */
  config: NotifyConfig | null;
  loading?: boolean;
  saving?: boolean;
  testing?: boolean;
  /** RPC 编排层错误(应已由 host/调用方脱敏)。 */
  error?: string | null;
  /** 保存部分补丁。provider/secret 的缺省=保持语义由组件按本契约生成。 */
  onSave: (patch: NotifyConfigPatch) => void | Promise<void>;
  /** 发送固定测试通知;若返回 NotifyTestResult,组件会识别其中的 ok/error。 */
  onTest: NotifyTestHandler;
  /** 云端模式不支持 Web Push,为 true 时隐藏该渠道选项与字段。 */
  hideWebPush?: boolean;
}

interface SecretDraft {
  value: string;
  clear: boolean;
}

interface NotifyDraft {
  enabled: boolean;
  provider: NotifyProvider | '';
  webhookUrl: SecretDraft;
  signingSecret: SecretDraft;
  botToken: SecretDraft;
  chatId: SecretDraft;
  webPushEndpoint: SecretDraft;
  webPushAuth: SecretDraft;
  webPushP256dh: SecretDraft;
  deepLinkBaseUrl: string;
  events: NotifyEvents;
  minTurnDurationMs: string;
  includePreview: boolean;
}

type ProviderKind = 'none' | 'webhook-url' | 'telegram' | 'webpush';

interface ProviderMeta {
  id: NotifyProvider | '';
  label: string;
  description: string;
  kind: ProviderKind;
}

interface Feedback {
  kind: 'success' | 'error';
  text: string;
}

const emptySecret = (): SecretDraft => ({ value: '', clear: false });

const defaultEvents = (): NotifyEvents => ({
  approvalRequested: true,
  turnCompleted: true,
  turnFailed: true,
  turnCancelled: true,
  processExit: true,
  hostReconnected: false,
});

const providerOptions: ProviderMeta[] = [
  { id: '', label: '不配置渠道', description: '保存时会清除当前渠道及其秘密;只想暂停请改用上方启用开关。', kind: 'none' },
  { id: 'bark', label: 'Bark', description: 'iOS Bark Webhook 地址。', kind: 'webhook-url' },
  { id: 'feishu', label: '飞书机器人', description: '自定义机器人 Webhook,可选签名 Secret。', kind: 'webhook-url' },
  { id: 'dingtalk', label: '钉钉机器人', description: '自定义机器人 Webhook,可选加签 Secret。', kind: 'webhook-url' },
  { id: 'telegram', label: 'Telegram Bot', description: 'Bot Token 与 Chat ID 分开保存。', kind: 'telegram' },
  { id: 'wecom', label: '企业微信机器人', description: '群机器人 Webhook 地址。', kind: 'webhook-url' },
  { id: 'webhook', label: '通用 Webhook', description: '向任意 HTTPS/HTTP 端点 POST JSON。', kind: 'webhook-url' },
  { id: 'webpush', label: 'Web Push(协议预留)', description: '浏览器 Push 订阅字段;需要主机支持 VAPID。', kind: 'webpush' },
];

const eventLabels: { key: keyof NotifyEvents; label: string; description: string }[] = [
  { key: 'approvalRequested', label: '审批请求', description: 'Agent 等待你批准操作时立即提醒。' },
  { key: 'turnCompleted', label: 'Turn 完成', description: '一轮任务成功结束。' },
  { key: 'turnFailed', label: 'Turn 失败', description: '一轮任务因错误结束。' },
  { key: 'turnCancelled', label: 'Turn 已取消', description: '用户主动取消;可单独静音。' },
  { key: 'processExit', label: '进程退出', description: 'Agent 进程异常退出或结束。' },
  { key: 'hostReconnected', label: '主机重连', description: '主机恢复在线时提醒。' },
];

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

function draftFromConfig(config: NotifyConfig | null): NotifyDraft {
  return {
    enabled: config?.enabled ?? false,
    provider: config?.provider ?? '',
    webhookUrl: emptySecret(),
    signingSecret: emptySecret(),
    botToken: emptySecret(),
    chatId: emptySecret(),
    webPushEndpoint: emptySecret(),
    webPushAuth: emptySecret(),
    webPushP256dh: emptySecret(),
    deepLinkBaseUrl: config?.deepLinkBaseUrl ?? config?.publicBaseUrl ?? '',
    events: { ...defaultEvents(), ...(config?.events ?? {}) },
    minTurnDurationMs: String(config?.minTurnDurationMs ?? 0),
    includePreview: config?.includePreview ?? false,
  };
}

function providerMeta(provider: NotifyProvider | ''): ProviderMeta {
  return providerOptions.find((item) => item.id === provider) ?? providerOptions[0];
}

function secretWillExist(hasSaved: boolean, draft: SecretDraft): boolean {
  if (draft.clear) {
    return false;
  }
  return draft.value.trim() !== '' || hasSaved;
}

function validDeepLinkBaseUrl(value: string): boolean {
  if (!value) {
    return true;
  }
  try {
    const url = new URL(value);
    // Go net/url 会把 Path 百分号解码后再检查 token;JS URL.pathname 保留
    // 编码,因此这里显式解码以对齐 hostd 的拒绝边界。非法百分号序列同样拒绝。
    const decodedPath = decodeURIComponent(url.pathname);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:')
      && Boolean(url.host)
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && !decodedPath.toLowerCase().includes('token')
    );
  } catch {
    return false;
  }
}

function validHttpEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && Boolean(url.host) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validCompactSecret(value: string): boolean {
  // 对齐 hostd 的 unicode.IsSpace/IsControl 校验,包含 C0/C1 控制字符。
  return value !== '' && !/[\s\p{Cc}]/u.test(value);
}

function secretValuesInDraft(draft: NotifyDraft): string[] {
  return [
    draft.webhookUrl.value,
    draft.signingSecret.value,
    draft.botToken.value,
    draft.chatId.value,
    draft.webPushEndpoint.value,
    draft.webPushAuth.value,
    draft.webPushP256dh.value,
  // 不因长度豁免任何输入:即使是很短的 secret/chatId,也不能在本地异常文本里原样出现。
  ].map((value) => value.trim()).filter((value) => value.length > 0);
}

function redactDraftSecrets(message: string, draft: NotifyDraft): string {
  let redacted = message;
  for (const secret of secretValuesInDraft(draft)) {
    redacted = redacted.split(secret).join('***');
  }
  return redacted;
}

function describeNotifyError(error: unknown, draft: NotifyDraft, fallback: string): string {
  let detail = '';
  if (error instanceof Error) {
    detail = error.message.trim();
  } else if (typeof error === 'string') {
    detail = error.trim();
  }
  if (!detail) {
    return `${fallback},请稍后重试。`;
  }
  return `${fallback}:${redactDraftSecrets(detail, draft)}`;
}

function applySecretPatch(value: SecretDraft, assign: (secret: string) => void): void {
  if (value.clear) {
    assign('');
    return;
  }
  const trimmed = value.value.trim();
  if (trimmed) {
    assign(trimmed);
  }
}

function buildNotifyPatch(draft: NotifyDraft, config: NotifyConfig | null, hideWebPush = false): { patch?: NotifyConfigPatch; error?: string } {
  const provider = draft.provider;
  if (hideWebPush && provider === 'webpush') {
    return { error: '云端模式不支持 Web Push。' };
  }
  const meta = providerMeta(provider);
  const minText = draft.minTurnDurationMs.trim();
  const minTurnDurationMs = minText === '' ? 0 : Number(minText);
  if (!Number.isFinite(minTurnDurationMs) || !Number.isSafeInteger(minTurnDurationMs) || minTurnDurationMs < 0) {
    return { error: '短 Turn 静默阈值必须是非负整数毫秒。' };
  }
  const deepLinkBaseUrl = draft.deepLinkBaseUrl.trim();
  if (!validDeepLinkBaseUrl(deepLinkBaseUrl)) {
    return { error: '公开访问地址必须是绝对 http/https 地址,且不能包含用户名密码、token、查询参数或 fragment。' };
  }
  if (draft.enabled && provider === '') {
    return { error: '启用通知前请先选择通知渠道;如只想保存草稿,请关闭「启用通知」。' };
  }

  const newWebhookUrl = draft.webhookUrl.clear ? '' : draft.webhookUrl.value.trim();
  const newSigningSecret = draft.signingSecret.clear ? '' : draft.signingSecret.value.trim();
  const newBotToken = draft.botToken.clear ? '' : draft.botToken.value.trim();
  const newChatId = draft.chatId.clear ? '' : draft.chatId.value.trim();
  const newWebPushEndpoint = draft.webPushEndpoint.clear ? '' : draft.webPushEndpoint.value.trim();
  const newWebPushAuth = draft.webPushAuth.clear ? '' : draft.webPushAuth.value.trim();
  const newWebPushP256dh = draft.webPushP256dh.clear ? '' : draft.webPushP256dh.value.trim();
  if (meta.kind === 'webhook-url' && newWebhookUrl && !validHttpEndpoint(newWebhookUrl)) {
    return { error: 'Webhook URL 必须是绝对 http/https 地址,且不能包含用户名密码。' };
  }
  if ((provider === 'feishu' || provider === 'dingtalk') && newSigningSecret && !validCompactSecret(newSigningSecret)) {
    return { error: '签名 Secret 不能包含空白或控制字符。' };
  }
  if (meta.kind === 'telegram') {
    if (newBotToken && !validCompactSecret(newBotToken)) {
      return { error: 'Bot Token 不能包含空白或控制字符。' };
    }
    if (newChatId && !validCompactSecret(newChatId)) {
      return { error: 'Chat ID 不能包含空白或控制字符。' };
    }
  }
  if (meta.kind === 'webpush') {
    if (newWebPushEndpoint && !validHttpEndpoint(newWebPushEndpoint)) {
      return { error: 'Push Endpoint 必须是绝对 http/https 地址,且不能包含用户名密码。' };
    }
    if ((newWebPushAuth && !validCompactSecret(newWebPushAuth)) || (newWebPushP256dh && !validCompactSecret(newWebPushP256dh))) {
      return { error: 'Web Push auth/p256dh 不能包含空白或控制字符。' };
    }
    if (!config?.hasWebPushVapidKeyPair) {
      return { error: '当前主机尚未报告 Web Push/VAPID 支持,暂不能保存该渠道。' };
    }
  }

  if (draft.enabled && meta.kind === 'webhook-url' && !secretWillExist(config?.hasWebhookUrl ?? false, draft.webhookUrl)) {
    return { error: `启用 ${meta.label} 需要 Webhook 地址;请输入新地址,或取消清除已保存地址。` };
  }
  if (draft.enabled && meta.kind === 'telegram') {
    if (!secretWillExist(config?.hasBotToken ?? false, draft.botToken)) {
      return { error: '启用 Telegram Bot 需要 Bot Token;请输入新 Token,或取消清除已保存 Token。' };
    }
    if (!secretWillExist(config?.hasChatId ?? false, draft.chatId)) {
      return { error: '启用 Telegram Bot 需要 Chat ID;请输入新 Chat ID,或取消清除已保存 ID。' };
    }
  }
  if (draft.enabled && meta.kind === 'webpush') {
    if (!secretWillExist(config?.hasWebPushEndpoint ?? false, draft.webPushEndpoint)) {
      return { error: '启用 Web Push 需要订阅 endpoint;请输入新 endpoint,或取消清除。' };
    }
    if (!secretWillExist(config?.hasWebPushAuth ?? false, draft.webPushAuth)) {
      return { error: '启用 Web Push 需要 auth secret;请输入新 secret,或取消清除。' };
    }
    if (!secretWillExist(config?.hasWebPushP256dh ?? false, draft.webPushP256dh)) {
      return { error: '启用 Web Push 需要 p256dh key;请输入新 key,或取消清除。' };
    }
  }

  const patch: NotifyConfigPatch = {
    enabled: draft.enabled,
    events: { ...draft.events },
    minTurnDurationMs,
    includePreview: draft.includePreview,
  };
  const originalProvider = config?.provider ?? '';
  if (provider !== originalProvider) {
    patch.provider = provider;
  }
  const originalBaseUrl = config?.deepLinkBaseUrl ?? config?.publicBaseUrl ?? '';
  if (deepLinkBaseUrl !== originalBaseUrl) {
    patch.deepLinkBaseUrl = deepLinkBaseUrl;
  }

  // 只提交当前可见 provider 的秘密字段。切换渠道时隐藏在表单外的输入/清除
  // 状态不得意外生效;provider:"" 自身仍按协议承担清空全部秘密的语义。
  if (meta.kind === 'webhook-url') {
    applySecretPatch(draft.webhookUrl, (secret) => { patch.webhookUrl = secret; });
    if (provider === 'feishu' || provider === 'dingtalk') {
      applySecretPatch(draft.signingSecret, (secret) => { patch.signingSecret = secret; });
    }
  } else if (meta.kind === 'telegram') {
    applySecretPatch(draft.botToken, (secret) => { patch.botToken = secret; });
    applySecretPatch(draft.chatId, (secret) => { patch.chatId = secret; });
  } else if (meta.kind === 'webpush') {
    applySecretPatch(draft.webPushEndpoint, (secret) => { patch.webPushEndpoint = secret; });
    applySecretPatch(draft.webPushAuth, (secret) => { patch.webPushAuth = secret; });
    applySecretPatch(draft.webPushP256dh, (secret) => { patch.webPushP256dh = secret; });
  }
  return { patch };
}

function formatUnixMs(value: number | undefined): string {
  if (!value || !Number.isFinite(value)) {
    return '—';
  }
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function secretStatusText(hasSaved: boolean, hint?: string): string {
  if (!hasSaved) {
    return '未保存';
  }
  return hint ? `已保存(${hint})` : '已保存';
}

function SecretInput({
  label,
  value,
  hasSaved,
  hint,
  disabled,
  placeholder,
  onChange,
}: {
  label: string;
  value: SecretDraft;
  hasSaved: boolean;
  hint?: string;
  disabled?: boolean;
  placeholder: string;
  onChange: (next: SecretDraft) => void;
}) {
  const inputId = useId();
  const clearId = useId();
  return (
    <div className="notify-secret-field">
      <div className="notify-secret-head">
        <label className="sheet-label" htmlFor={inputId}>{label}</label>
        <span className={hasSaved ? 'notify-secret-status saved' : 'notify-secret-status'}>{secretStatusText(hasSaved, hint)}</span>
      </div>
      <input
        id={inputId}
        className="sheet-input"
        type="password"
        value={value.value}
        disabled={disabled || value.clear}
        placeholder={placeholder}
        autoComplete="new-password"
        spellCheck={false}
        onChange={(event) => onChange({ ...value, value: event.target.value })}
      />
      <label className="notify-clear-row" htmlFor={clearId}>
        <input
          id={clearId}
          type="checkbox"
          checked={value.clear}
          disabled={disabled || !hasSaved}
          onChange={(event) => onChange({ ...value, clear: event.target.checked })}
        />
        <span>清除已保存的{label}</span>
      </label>
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="notify-toggle-row">
      <span className="notify-toggle-main">
        <span className="notify-toggle-label">{label}</span>
        {description ? <span className="notify-toggle-description">{description}</span> : null}
      </span>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

export function NotifySettingsSheet({
  open,
  onClose,
  config,
  loading = false,
  saving = false,
  testing = false,
  error,
  onSave,
  onTest,
  hideWebPush = false,
}: NotifySettingsSheetProps) {
  const [draft, setDraft] = useState<NotifyDraft>(() => draftFromConfig(config));
  const [formError, setFormError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [localSaving, setLocalSaving] = useState(false);
  const [localTesting, setLocalTesting] = useState(false);
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose });
  const providerSelectId = useId();
  const deepLinkInputId = useId();
  const minDurationInputId = useId();

  const configResetKey = `${config ? 'loaded' : 'empty'}:${config?.updatedAt ?? 0}`;

  /* 打开或配置保存版本变化时重建表单。秘密输入永远不从 config 回填。 */
  useEffect(() => {
    if (!open) {
      return;
    }
    setDraft(draftFromConfig(config));
    setFormError(null);
    setFeedback(null);
    // configResetKey 刻意代替 config 对象引用:测试通知只更新 lastTest* 时
    // 不应打断用户正在编辑的表单;保存成功 updatedAt 变化后才重置。
  }, [open, configResetKey]);

  if (!open) {
    return null;
  }

  const busy = saving || localSaving;
  const testBusy = testing || localTesting;
  /* config=null 只表示"尚未成功读取",不是一份可信的空配置。此时锁定表单,
   * 避免缺省=保持语义把界面上看似"不配置渠道"的状态解释成保留旧秘密。 */
  const controlsDisabled = busy || !config;
  const selectedProvider = providerMeta(draft.provider);
  const showWebhookFields = selectedProvider.kind === 'webhook-url';
  const showSigningSecret = draft.provider === 'feishu' || draft.provider === 'dingtalk';
  const showTelegramFields = selectedProvider.kind === 'telegram';
  const showWebPushFields = !hideWebPush && selectedProvider.kind === 'webpush';
  const visibleProviderOptions = hideWebPush
    ? providerOptions.filter((option) => option.id !== 'webpush')
    : providerOptions;
  const initialLoading = loading && !config;

  function patchDraft(patch: Partial<NotifyDraft>): void {
    setDraft((previous) => ({ ...previous, ...patch }));
    setFormError(null);
    setFeedback(null);
  }

  function patchSecret(key: 'webhookUrl' | 'signingSecret' | 'botToken' | 'chatId' | 'webPushEndpoint' | 'webPushAuth' | 'webPushP256dh', value: SecretDraft): void {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setFormError(null);
    setFeedback(null);
  }

  function clearSecretInputsAfterSave(): void {
    setDraft((previous) => ({
      ...previous,
      webhookUrl: emptySecret(),
      signingSecret: emptySecret(),
      botToken: emptySecret(),
      chatId: emptySecret(),
      webPushEndpoint: emptySecret(),
      webPushAuth: emptySecret(),
      webPushP256dh: emptySecret(),
    }));
  }

  async function handleSave(): Promise<void> {
    if (busy) {
      return;
    }
    if (!config) {
      setFormError('通知配置尚未成功加载,为避免误清或误保留秘密,当前不能保存。');
      setFeedback(null);
      return;
    }
    const built = buildNotifyPatch(draft, config, hideWebPush);
    if (built.error || !built.patch) {
      setFormError(built.error ?? '通知配置不完整。');
      setFeedback(null);
      return;
    }
    setFormError(null);
    setFeedback(null);
    setLocalSaving(true);
    try {
      await onSave(built.patch);
      clearSecretInputsAfterSave();
      setFeedback({ kind: 'success', text: '通知配置已保存;秘密输入已清空,不会明文回显。' });
    } catch (saveError) {
      setFeedback({ kind: 'error', text: describeNotifyError(saveError, draft, '通知配置保存失败') });
    } finally {
      setLocalSaving(false);
    }
  }

  async function handleTest(): Promise<void> {
    if (testBusy) {
      return;
    }
    setFormError(null);
    setFeedback(null);
    setLocalTesting(true);
    try {
      const result = await onTest();
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok) {
          const latency = typeof result.latencyMs === 'number' ? `,耗时 ${result.latencyMs}ms` : '';
          setFeedback({ kind: 'success', text: `测试通知发送成功${latency}。` });
        } else {
          const detail = redactDraftSecrets(result.error?.trim() ?? '', draft);
          setFeedback({ kind: 'error', text: detail ? `测试通知发送失败:${detail}` : '测试通知发送失败。' });
        }
      } else {
        setFeedback({ kind: 'success', text: '测试通知请求已完成。' });
      }
    } catch (testError) {
      setFeedback({ kind: 'error', text: describeNotifyError(testError, draft, '测试通知发送失败') });
    } finally {
      setLocalTesting(false);
    }
  }

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="通知配置"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        {busy || testBusy || loading ? <div className="sheet-busy" role="progressbar" aria-label="处理中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">通知配置</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body">
          {error ? <div className="sheet-error" role="alert">{redactDraftSecrets(error, draft)}</div> : null}
          {!initialLoading && !config ? (
            <div className="sheet-hint-inline">通知配置尚未成功读取,表单已锁定;请检查连接后关闭并重新打开。</div>
          ) : null}
          {initialLoading ? (
            <div className="sheet-loading-placeholder">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在读取通知配置…
            </div>
          ) : (
            <>
              <div className="notify-status-card">
                <div className="notify-status-row">
                  <span className={draft.enabled ? 'notify-state enabled' : 'notify-state'}>{draft.enabled ? '通知已启用' : '通知已停用'}</span>
                  <span className={config?.configured ? 'notify-state enabled' : 'notify-state'}>{config?.configured ? '渠道已配齐' : '渠道未配齐'}</span>
                </div>
                <div className="sheet-muted">
                  当前渠道:{config?.provider ? providerMeta(config.provider).label : '未配置'}
                  {config?.lastTestAt ? ` · 上次测试 ${formatUnixMs(config.lastTestAt)} ${config.lastTestOk ? '成功' : '失败'}` : ' · 尚未测试'}
                </div>
                {config?.lastTestError ? <div className="notify-last-error">上次测试错误:{config.lastTestError}</div> : null}
              </div>

              <div className="sheet-section-tight">
                <ToggleRow
                  label="启用通知"
                  description="关闭后保留配置与秘密,不发送任何通知。"
                  checked={draft.enabled}
                  disabled={controlsDisabled}
                  onChange={(enabled) => patchDraft({ enabled })}
                />
              </div>

              <div className="sheet-section">
                <label className="sheet-field-label" htmlFor={providerSelectId}>通知渠道</label>
                <select
                  id={providerSelectId}
                  className="sheet-input"
                  value={draft.provider}
                  disabled={controlsDisabled}
                  onChange={(event) => patchDraft({ provider: event.target.value as NotifyProvider | '' })}
                >
                  {visibleProviderOptions.map((option) => (
                    <option key={option.id || 'none'} value={option.id}>{option.label}</option>
                  ))}
                </select>
                <div className="sheet-faint-note">{selectedProvider.description}</div>
                {draft.provider === '' && config?.provider ? (
                  <div className="sheet-hint-inline">保存「不配置渠道」会按协议清除已保存的渠道秘密;如仅想暂停推送,请关闭「启用通知」。</div>
                ) : null}
                {draft.provider !== '' && config?.provider && draft.provider !== config.provider ? (
                  <div className="sheet-hint-inline">切换非空渠道不会清空已保存秘密;请核对 hint 是否确实属于新渠道,必要时输入新秘密替换。</div>
                ) : null}
              </div>

              {showWebhookFields ? (
                <div className="sheet-section">
                  <div className="sheet-section-title">Webhook 地址</div>
                  <SecretInput
                    label="Webhook URL"
                    value={draft.webhookUrl}
                    hasSaved={config?.hasWebhookUrl ?? false}
                    hint={config?.webhookUrlHint}
                    disabled={controlsDisabled}
                    placeholder={config?.hasWebhookUrl ? '留空保持不变;输入新地址则替换' : '输入完整 Webhook 地址'}
                    onChange={(value) => patchSecret('webhookUrl', value)}
                  />
                  {showSigningSecret ? (
                    <SecretInput
                      label="签名 Secret"
                      value={draft.signingSecret}
                      hasSaved={config?.hasSigningSecret ?? false}
                      hint={config?.signingSecretHint}
                      disabled={controlsDisabled}
                      placeholder="可选;留空保持不变"
                      onChange={(value) => patchSecret('signingSecret', value)}
                    />
                  ) : null}
                </div>
              ) : null}

              {showTelegramFields ? (
                <div className="sheet-section">
                  <div className="sheet-section-title">Telegram Bot</div>
                  <SecretInput
                    label="Bot Token"
                    value={draft.botToken}
                    hasSaved={config?.hasBotToken ?? false}
                    hint={config?.botTokenHint}
                    disabled={controlsDisabled}
                    placeholder={config?.hasBotToken ? '留空保持不变;输入新 Token 则替换' : '输入 Bot Token'}
                    onChange={(value) => patchSecret('botToken', value)}
                  />
                  <SecretInput
                    label="Chat ID"
                    value={draft.chatId}
                    hasSaved={config?.hasChatId ?? false}
                    hint={config?.chatIdHint}
                    disabled={controlsDisabled}
                    placeholder={config?.hasChatId ? '留空保持不变;输入新 Chat ID 则替换' : '输入 Chat ID'}
                    onChange={(value) => patchSecret('chatId', value)}
                  />
                </div>
              ) : null}

              {showWebPushFields ? (
                <div className="sheet-section">
                  <div className="sheet-section-title">Web Push 订阅</div>
                  <div className="sheet-faint-note">
                    Web Push 是协议预留能力;这些字段通常应由浏览器 Push 订阅流程填充。VAPID 公钥不是秘密,主机私钥不会离开主机。
                  </div>
                  {config?.webPushVapidPublicKey ? <div className="notify-vapid mono">VAPID 公钥:{config.webPushVapidPublicKey}</div> : null}
                  {config && !config.hasWebPushVapidKeyPair ? <div className="sheet-hint-inline">主机尚未报告可用 VAPID key pair;保存后仍可能无法发送 Web Push。</div> : null}
                  <SecretInput
                    label="Push Endpoint"
                    value={draft.webPushEndpoint}
                    hasSaved={config?.hasWebPushEndpoint ?? false}
                    hint={config?.webPushEndpointHint}
                    disabled={controlsDisabled}
                    placeholder="输入浏览器 Push endpoint"
                    onChange={(value) => patchSecret('webPushEndpoint', value)}
                  />
                  <SecretInput
                    label="Push Auth"
                    value={draft.webPushAuth}
                    hasSaved={config?.hasWebPushAuth ?? false}
                    disabled={controlsDisabled}
                    placeholder="输入 auth secret"
                    onChange={(value) => patchSecret('webPushAuth', value)}
                  />
                  <SecretInput
                    label="Push P256dh"
                    value={draft.webPushP256dh}
                    hasSaved={config?.hasWebPushP256dh ?? false}
                    disabled={controlsDisabled}
                    placeholder="输入 p256dh key"
                    onChange={(value) => patchSecret('webPushP256dh', value)}
                  />
                </div>
              ) : null}

              <div className="sheet-section">
                <div className="sheet-section-title">通知事件</div>
                <div className="notify-events-list">
                  {eventLabels.map((item) => (
                    <ToggleRow
                      key={item.key}
                      label={item.label}
                      description={item.description}
                      checked={draft.events[item.key]}
                      disabled={controlsDisabled}
                      onChange={(checked) => patchDraft({ events: { ...draft.events, [item.key]: checked } })}
                    />
                  ))}
                </div>
              </div>

              <div className="sheet-section">
                <div className="sheet-section-title">静默与内容</div>
                <label className="sheet-field-label" htmlFor={minDurationInputId}>短 Turn 静默阈值(毫秒)</label>
                <input
                  id={minDurationInputId}
                  className="sheet-input"
                  type="number"
                  min={0}
                  step={500}
                  inputMode="numeric"
                  value={draft.minTurnDurationMs}
                  disabled={controlsDisabled}
                  onChange={(event) => patchDraft({ minTurnDurationMs: event.target.value })}
                />
                <div className="sheet-faint-note">短于此耗时的完成/取消/失败 Turn 不推送;0 表示不静默。</div>
                <div className="notify-toggle-spacer">
                  <ToggleRow
                    label="包含简短内容预览"
                    description="可能把极短 Prompt/结果摘要发给第三方推送服务;默认关闭。"
                    checked={draft.includePreview}
                    disabled={controlsDisabled}
                    onChange={(includePreview) => patchDraft({ includePreview })}
                  />
                </div>
              </div>

              <div className="sheet-section">
                <label className="sheet-field-label" htmlFor={deepLinkInputId}>公开访问地址(publicBaseUrl)</label>
                <input
                  id={deepLinkInputId}
                  className="sheet-input"
                  type="url"
                  value={draft.deepLinkBaseUrl}
                  disabled={controlsDisabled}
                  placeholder="https://relay.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => patchDraft({ deepLinkBaseUrl: event.target.value })}
                />
                <div className="sheet-faint-note">用于通知深链;必须是公开 http/https 地址,不得包含账号密码、token、查询参数或 fragment。清空后保存即清除覆盖。</div>
              </div>
            </>
          )}
        </div>
        <div className="sheet-foot">
          {formError ? <div className="sheet-err" role="alert">{formError}</div> : null}
          {feedback ? (
            <div className={feedback.kind === 'success' ? 'sheet-inline-success' : 'sheet-err'} role={feedback.kind === 'success' ? 'status' : 'alert'}>
              {feedback.text}
            </div>
          ) : null}
          {config?.configured && !formError ? (
            <div className="sheet-faint-note notify-test-note">测试使用主机上已保存的配置;若刚修改表单,请先保存。</div>
          ) : null}
          <div className="sheet-footer-actions">
            <button
              type="button"
              className="sheet-secondary sheet-action-button"
              disabled={busy || testBusy || initialLoading || !config?.configured}
              onClick={() => void handleTest()}
              title={config?.configured ? '发送固定测试通知' : '请先保存完整渠道配置'}
            >
              {testBusy ? '正在测试…' : '发送测试通知'}
            </button>
            <button
              type="button"
              className="sheet-primary sheet-footer-primary"
              disabled={busy || testBusy || initialLoading || !config}
              onClick={() => void handleSave()}
            >
              {busy ? '正在保存…' : '保存通知配置'}
            </button>
          </div>
        </div>
      </section>
    </>
  );
}

export default NotifySettingsSheet;
