import type { ConnectionSettings } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { HostSummary } from '../lib/types';
import { ErrorBox } from './ErrorBox';
import { HostCard } from './HostCard';

interface HostsPanelProps {
  hosts: HostSummary[];
  loading: boolean;
  error?: string;
  lastUpdated?: string;
  settings: ConnectionSettings;
  actionsDisabled: boolean;
  disabledReason: string;
  onRefresh: () => void;
}

export function HostsPanel({ hosts, loading, error, lastUpdated, settings, actionsDisabled, disabledReason, onRefresh }: HostsPanelProps) {
  const onlineCount = hosts.filter((host) => host.online).length;

  return (
    <section className="card hosts-panel" aria-labelledby="hosts-title">
      <div className="card-title-row hosts-title-row">
        <div>
          <p className="eyebrow">主机</p>
          <h2 id="hosts-title">在线状态</h2>
          <p className="muted-text" aria-live="polite">
            共 {hosts.length} 台，{onlineCount} 台在线{lastUpdated ? ` · ${formatDateTime(lastUpdated)} 更新` : ''}
          </p>
        </div>
        <button className="button secondary" type="button" onClick={onRefresh} disabled={loading || actionsDisabled}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {actionsDisabled ? <div className="warning-box">{disabledReason}</div> : null}
      <ErrorBox title="主机列表加载失败" message={error} />

      {!loading && !error && hosts.length === 0 ? (
        <div className="empty-state">
          <strong>暂无已配对主机</strong>
          <p>生成配对码后，在目标机器运行 hostd 完成配对；主机上线后会显示在这里。</p>
        </div>
      ) : null}

      {loading && hosts.length === 0 ? <div className="empty-state">正在加载主机列表…</div> : null}

      <div className="host-list">
        {hosts.map((host) => (
          <HostCard key={host.id} host={host} settings={settings} disabled={actionsDisabled} disabledReason={disabledReason} />
        ))}
      </div>
    </section>
  );
}
