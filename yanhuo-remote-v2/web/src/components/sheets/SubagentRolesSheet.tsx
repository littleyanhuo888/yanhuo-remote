import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProviderSummary, SubagentRole } from '../../lib/types';
import './sheets.css';

export interface SubagentRolesSheetProps {
  open: boolean;
  roles: SubagentRole[];
  providers: ProviderSummary[];
  fallbackDefaultModel?: string;
  busy?: boolean;
  /** 首次加载尚未返回时为 true:展示明确的加载占位,而非空表单。 */
  loading?: boolean;
  error?: string;
  onClose: () => void;
  onSaveRole: (role: SubagentRole) => void;
  onDeleteRole: (id: string) => void;
  onResetRole: (id: string) => void;
  onSaveFallback: (model: string) => void;
  onSaveProvider: (input: { id: string; name: string; protocol: string; baseUrl: string; apiKey?: string; defaultModel?: string }) => void;
  onDeleteProvider?: (id: string) => void;
  onNotify?: (text: string) => void;
}

type RoleDraft = Pick<SubagentRole, 'id' | 'name' | 'description' | 'systemPrompt' | 'defaultModel' | 'defaultEffort' | 'toolPolicy' | 'maxSteps' | 'allowedTools' | 'builtin' | 'enabled' | 'updatedAt'>;

const emptyRoleDraft = (): RoleDraft => ({
  id: '', name: '', description: '', systemPrompt: '', defaultModel: '', defaultEffort: 'medium',
  toolPolicy: 'read_only', maxSteps: 20, allowedTools: ['read_file', 'list_dir', 'glob_files', 'grep_files'], builtin: false, enabled: true, updatedAt: 0,
});

interface ModelGroup {
  provider: ProviderSummary;
  models: string[];
}

/** 按网关分组的可选模型(P2-2:optgroup 分组 + 「网关名 · modelId」友好展示)。 */
function groupModels(providers: ProviderSummary[]): ModelGroup[] {
  const out: ModelGroup[] = [];
  for (const provider of providers) {
    if (!provider.enabled || !provider.hasApiKey) continue;
    const models = provider.models && provider.models.length > 0
      ? provider.models.map((m) => m.id)
      : provider.defaultModel
        ? [provider.defaultModel]
        : [];
    if (models.length > 0) {
      out.push({ provider, models: Array.from(new Set(models)) });
    }
  }
  return out;
}

/** 模型下拉:value 保持 <providerId>::<modelId> 协议格式,展示为「网关名 · modelId」。 */
function ModelSelect({ value, groups, disabled, emptyLabel, onChange }: {
  value: string;
  groups: ModelGroup[];
  disabled?: boolean;
  emptyLabel: string;
  onChange: (value: string) => void;
}) {
  return (
    <select className="sheet-input" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{emptyLabel}</option>
      {groups.map((group) => (
        <optgroup key={group.provider.id} label={group.provider.name || group.provider.id}>
          {group.models.map((model) => (
            <option key={`${group.provider.id}::${model}`} value={`${group.provider.id}::${model}`}>
              {`${group.provider.name || group.provider.id} · ${model}`}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

function RoleCard({ role, groups, busy, onSave, onDelete, onReset, onNotify }: {
  role: SubagentRole;
  groups: ModelGroup[];
  busy?: boolean;
  onSave: (role: SubagentRole) => void;
  onDelete: (id: string) => void;
  onReset: (id: string) => void;
  onNotify?: (text: string) => void;
}) {
  const [draft, setDraft] = useState<RoleDraft>({ ...role });
  useEffect(() => setDraft({ ...role }), [role]);
  const patch = (value: Partial<RoleDraft>) => setDraft((previous) => ({ ...previous, ...value }));
  const dirty = JSON.stringify({ ...draft, updatedAt: 0 }) !== JSON.stringify({ ...role, updatedAt: 0 });
  return (
    <div className="subagent-role-card">
      <div className="subagent-role-head">
        <div>
          <div className="subagent-role-name">{role.name} <span className="subagent-role-id">{role.id}</span></div>
          <div className="sheet-muted">{role.description}</div>
        </div>
        <span className={`subagent-policy ${role.toolPolicy}`}>{role.toolPolicy === 'workspace_write' ? '工作区读写' : '只读'}</span>
      </div>
      <label className="sheet-label">默认模型（与主代理独立）</label>
      <ModelSelect
        value={draft.defaultModel ?? ''}
        groups={groups}
        emptyLabel="使用全局兜底"
        onChange={(value) => patch({ defaultModel: value || undefined })}
      />
      <div className="subagent-role-grid">
        <label>
          <span className="sheet-label">推理力度</span>
          <select className="sheet-input" value={draft.defaultEffort || 'medium'} onChange={(e) => patch({ defaultEffort: e.target.value })}>
            <option value="low">low</option><option value="medium">medium</option><option value="high">high</option>
          </select>
        </label>
        <label>
          <span className="sheet-label">最大步数</span>
          <input className="sheet-input" type="number" min={1} max={100} value={draft.maxSteps} onChange={(e) => patch({ maxSteps: Number(e.target.value) || 20 })} />
        </label>
      </div>
      <label className="sheet-label">系统提示词</label>
      <textarea className="sheet-input sheet-textarea" value={draft.systemPrompt} rows={4} onChange={(e) => patch({ systemPrompt: e.target.value })} />
      <div className="subagent-role-actions">
        <button type="button" className="sheet-primary" disabled={busy || !dirty} onClick={() => { onSave({ ...role, ...draft, defaultModel: draft.defaultModel || undefined }); onNotify?.(`角色「${role.name}」已保存`); }}>保存修改</button>
        {role.builtin
          ? <button type="button" className="sheet-secondary" disabled={busy} onClick={() => { onReset(role.id); onNotify?.(`角色「${role.name}」已恢复默认`); }}>恢复默认</button>
          : <button type="button" className="sheet-danger" disabled={busy} onClick={() => { onDelete(role.id); onNotify?.(`角色「${role.name}」已删除`); }}>删除</button>}
      </div>
    </div>
  );
}

export function SubagentRolesSheet({ open, roles, providers, fallbackDefaultModel, busy, loading, error, onClose, onSaveRole, onDeleteRole, onResetRole, onSaveFallback, onSaveProvider, onDeleteProvider, onNotify }: SubagentRolesSheetProps) {
  const [providerDraft, setProviderDraft] = useState({ id: '', name: '', protocol: 'openai', baseUrl: '', apiKey: '', defaultModel: '' });
  const [newRoleOpen, setNewRoleOpen] = useState(false);
  const [newRole, setNewRole] = useState<RoleDraft>(emptyRoleDraft());
  const rootRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) {
      setProviderDraft({ id: '', name: '', protocol: 'openai', baseUrl: '', apiKey: '', defaultModel: '' });
      setNewRole(emptyRoleDraft());
      setNewRoleOpen(false);
    }
  }, [open]);

  /* P2-2:Escape 关闭 + 打开时焦点入弹层。 */
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    rootRef.current?.focus();
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open]);

  const groups = useMemo(() => groupModels(providers), [providers]);
  if (!open) return null;

  const patchNewRole = (value: Partial<RoleDraft>) => setNewRole((previous) => ({ ...previous, ...value }));
  const createRole = () => {
    const id = newRole.id.trim();
    if (!id || !newRole.name.trim()) return;
    onSaveRole({ ...newRole, id, name: newRole.name.trim(), defaultModel: newRole.defaultModel || undefined, builtin: false, enabled: true, updatedAt: Math.floor(Date.now() / 1000) });
    onNotify?.(`角色「${newRole.name.trim()}」已创建`);
    setNewRole(emptyRoleDraft());
    setNewRoleOpen(false);
  };
  const saveProvider = () => {
    onSaveProvider({ ...providerDraft, apiKey: providerDraft.apiKey || undefined, defaultModel: providerDraft.defaultModel || undefined });
    onNotify?.(`网关「${providerDraft.name || providerDraft.id}」已保存`);
    // P2-2:保存成功后清空表单。
    setProviderDraft({ id: '', name: '', protocol: 'openai', baseUrl: '', apiKey: '', defaultModel: '' });
  };

  // 首次加载:角色与网关都还没回来时给明确的占位态,不再像「数据被清空」。
  const initialLoading = Boolean(loading) && roles.length === 0 && providers.length === 0 && !error;

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section className="sheet-root" role="dialog" aria-modal="true" aria-label="子代理角色与默认模型" tabIndex={-1} ref={rootRef}>
        <div className="sheet-grab" aria-hidden="true" />
        {busy ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-head">
          <div className="sheet-title">子代理角色与默认模型</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭">×</button>
        </div>
        <div className="sheet-body">
          {error ? <div className="sheet-error">{error}</div> : null}
          {initialLoading ? (
            <div className="sheet-loading-placeholder">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在加载角色与网关…
            </div>
          ) : (
            <>
              <div className="sheet-section-tight">
                <div className="sheet-section-title">全局兜底模型</div>
                <div className="sheet-muted">角色未绑定模型时使用；仍为空则自动选择首个有 Key 网关。</div>
                <ModelSelect
                  value={fallbackDefaultModel ?? ''}
                  groups={groups}
                  disabled={busy}
                  emptyLabel="自动选择"
                  onChange={(value) => { onSaveFallback(value); onNotify?.('全局兜底模型已更新'); }}
                />
              </div>
              <div className="sheet-section-tight">
                <div className="subagent-section-row">
                  <div>
                    <div className="sheet-section-title">角色独立默认模型</div>
                    <div className="sheet-muted">子代理模型与主代理 CLI 模型完全独立。</div>
                  </div>
                  <button type="button" className="sheet-secondary subagent-add-btn" onClick={() => setNewRoleOpen((value) => !value)}>{newRoleOpen ? '收起' : '新增角色'}</button>
                </div>
                {newRoleOpen ? (
                  <div className="subagent-role-card subagent-new-role">
                    <div className="sheet-section-title">新增自定义角色</div>
                    <input className="sheet-input" placeholder="ID，例如 planner" value={newRole.id} onChange={(e) => patchNewRole({ id: e.target.value })} />
                    <input className="sheet-input" placeholder="名称" value={newRole.name} onChange={(e) => patchNewRole({ name: e.target.value })} />
                    <input className="sheet-input" placeholder="描述" value={newRole.description} onChange={(e) => patchNewRole({ description: e.target.value })} />
                    <label className="sheet-label">默认模型</label>
                    <ModelSelect
                      value={newRole.defaultModel ?? ''}
                      groups={groups}
                      emptyLabel="使用全局兜底"
                      onChange={(value) => patchNewRole({ defaultModel: value || undefined })}
                    />
                    <label className="sheet-label">权限档位</label>
                    <select className="sheet-input" value={newRole.toolPolicy} onChange={(e) => patchNewRole({ toolPolicy: e.target.value, allowedTools: e.target.value === 'workspace_write' ? ['read_file', 'list_dir', 'glob_files', 'grep_files', 'edit_file', 'write_file', 'run_command'] : ['read_file', 'list_dir', 'glob_files', 'grep_files'] })}>
                      <option value="read_only">只读</option><option value="workspace_write">工作区读写</option>
                    </select>
                    <textarea className="sheet-input sheet-textarea" placeholder="系统提示词" rows={4} value={newRole.systemPrompt} onChange={(e) => patchNewRole({ systemPrompt: e.target.value })} />
                    <button type="button" className="sheet-primary" disabled={busy || !newRole.id.trim() || !newRole.name.trim()} onClick={createRole}>创建角色</button>
                  </div>
                ) : null}
                {roles.map((role) => <RoleCard key={role.id} role={role} groups={groups} busy={busy} onSave={onSaveRole} onDelete={onDeleteRole} onReset={onResetRole} onNotify={onNotify} />)}
              </div>
              <div className="sheet-section-tight">
                <div className="sheet-section-title">网关</div>
                {providers.map((provider) => (
                  <div className="subagent-provider-row" key={provider.id}>
                    <span className={`subagent-ready ${provider.hasApiKey ? 'ok' : ''}`} />
                    <div className="subagent-provider-main">
                      <b>{provider.name || provider.id}</b>
                      <span>{provider.protocol} · {provider.baseUrl}</span>
                    </div>
                    <span className="sheet-muted">{provider.hasApiKey ? `已就绪 ···${provider.apiKeyHint ?? ''}` : '缺 Key'}</span>
                    {onDeleteProvider && provider.source === 'custom' && !provider.readOnly ? (
                      <button
                        type="button"
                        className="sheet-danger subagent-provider-delete"
                        disabled={busy}
                        onClick={() => { onDeleteProvider(provider.id); onNotify?.(`网关「${provider.name || provider.id}」已删除`); }}
                      >
                        删除
                      </button>
                    ) : null}
                  </div>
                ))}
                <div className="sheet-section-title">新增自定义网关</div>
                <div className="subagent-form-col">
                  <input className="sheet-input" placeholder="ID，例如 my-openai" value={providerDraft.id} onChange={(e) => setProviderDraft({ ...providerDraft, id: e.target.value })} />
                  <input className="sheet-input" placeholder="名称" value={providerDraft.name} onChange={(e) => setProviderDraft({ ...providerDraft, name: e.target.value })} />
                  <select className="sheet-input" value={providerDraft.protocol} onChange={(e) => setProviderDraft({ ...providerDraft, protocol: e.target.value })}>
                    <option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic 兼容</option>
                  </select>
                  <input className="sheet-input" placeholder="Base URL" value={providerDraft.baseUrl} onChange={(e) => setProviderDraft({ ...providerDraft, baseUrl: e.target.value })} />
                  <input className="sheet-input" placeholder="API Key（只保存在主机）" type="password" value={providerDraft.apiKey} onChange={(e) => setProviderDraft({ ...providerDraft, apiKey: e.target.value })} />
                  <input className="sheet-input" placeholder="默认模型" value={providerDraft.defaultModel} onChange={(e) => setProviderDraft({ ...providerDraft, defaultModel: e.target.value })} />
                  <button type="button" className="sheet-primary" disabled={busy || !providerDraft.id || !providerDraft.baseUrl} onClick={saveProvider}>保存网关</button>
                </div>
              </div>
            </>
          )}
        </div>
      </section>
    </>
  );
}

export default SubagentRolesSheet;
