import { useMemo, useState } from 'react';
import { callHostRpc, toErrorMessage, type ConnectionSettings } from '../lib/api';
import { formatDateTime, formatFullDateTime } from '../lib/format';
import { isAgentStatusArray, isHostInfo, type AgentStatus, type HostInfo, type HostSummary } from '../lib/types';
import { ErrorBox } from './ErrorBox';

interface HostCardProps {
  host: HostSummary;
  settings: ConnectionSettings;
  disabled: boolean;
  disabledReason: string;
}

interface AsyncState<T> {
  loading: boolean;
  data?: T;
  error?: string;
  updatedAt?: string;
}

const idleState = { loading: false };

export function HostCard({ host, settings, disabled, disabledReason }: HostCardProps) {
  const [infoState, setInfoState] = useState<AsyncState<HostInfo>>(idleState);
  const [agentsState, setAgentsState] = useState<AsyncState<AgentStatus[]>>(idleState);

  const sortedAgents = useMemo(() => {
    if (!agentsState.data) {
      return [];
    }
    return [...agentsState.data].sort((a, b) => Number(b.installed) - Number(a.installed) || a.driverTier - b.driverTier || a.label.localeCompare(b.label));
  }, [agentsState.data]);

  const rpcDisabled = disabled || !host.online;
  const rpcDisabledReason = !host.online ? '主机离线，无法调用 RPC。' : disabledReason;

  async function loadHostInfo() {
    setInfoState((previous) => ({ ...previous, loading: true, error: undefined }));
    try {
      const result = await callHostRpc(settings, host.id, 'host.info');
      if (!isHostInfo(result)) {
        throw new Error('host.info 返回格式不正确。');
      }
      setInfoState({ loading: false, data: result, updatedAt: new Date().toISOString() });
    } catch (error) {
      setInfoState((previous) => ({ ...previous, loading: false, error: toErrorMessage(error) }));
    }
  }

  async function loadAgents() {
    setAgentsState((previous) => ({ ...previous, loading: true, error: undefined }));
    try {
      const result = await callHostRpc(settings, host.id, 'agents.list');
      if (!isAgentStatusArray(result)) {
        throw new Error('agents.list 返回格式不正确。');
      }
      setAgentsState({ loading: false, data: result, updatedAt: new Date().toISOString() });
    } catch (error) {
      setAgentsState((previous) => ({ ...previous, loading: false, error: toErrorMessage(error) }));
    }
  }

  return (
    <article className={`host-card ${host.online ? 'is-online' : 'is-offline'}`}>
      <div className="host-card-header">
        <div>
          <h3>{host.name || host.id}</h3>
          <p className="host-id">{host.id}</p>
        </div>
        <span className={`status-pill ${host.online ? 'online' : 'offline'}`}>{host.online ? '在线' : '离线'}</span>
      </div>

      <dl className="host-meta">
        <div>
          <dt>连接时间</dt>
          <dd>{formatDateTime(host.connectedAt)}</dd>
        </div>
        <div>
          <dt>最近在线</dt>
          <dd>{formatDateTime(host.lastSeen)}</dd>
        </div>
      </dl>

      <div className="rpc-actions" aria-label={`${host.name} RPC 操作`}>
        <button className="button primary small" type="button" disabled={rpcDisabled || infoState.loading} onClick={() => void loadHostInfo()}>
          {infoState.loading ? '查询中…' : 'host.info'}
        </button>
        <button className="button secondary small" type="button" disabled={rpcDisabled || agentsState.loading} onClick={() => void loadAgents()}>
          {agentsState.loading ? '扫描中…' : 'agents.list'}
        </button>
      </div>
      {rpcDisabled ? <p className="muted-text">{rpcDisabledReason}</p> : null}

      <ErrorBox title="host.info 调用失败" message={infoState.error} />
      {infoState.data ? (
        <section className="result-block" aria-label="主机信息">
          <div className="result-header">
            <h4>主机信息</h4>
            <span>更新于 {formatDateTime(infoState.updatedAt)}</span>
          </div>
          <dl className="detail-grid">
            <div>
              <dt>名称</dt>
              <dd>{infoState.data.name}</dd>
            </div>
            <div>
              <dt>版本</dt>
              <dd>{infoState.data.version}</dd>
            </div>
            <div>
              <dt>系统</dt>
              <dd>
                {infoState.data.os}/{infoState.data.arch}
              </dd>
            </div>
            <div>
              <dt>启动时间</dt>
              <dd>{formatFullDateTime(infoState.data.startedAt)}</dd>
            </div>
            <div className="wide">
              <dt>Host ID</dt>
              <dd>{infoState.data.hostId || host.id}</dd>
            </div>
          </dl>
        </section>
      ) : null}

      <ErrorBox title="agents.list 调用失败" message={agentsState.error} />
      {agentsState.data ? (
        <section className="result-block" aria-label="Agent 列表">
          <div className="result-header">
            <h4>Agent 列表</h4>
            <span>
              {agentsState.data.filter((agent) => agent.installed).length}/{agentsState.data.length} 已安装 · 更新于 {formatDateTime(agentsState.updatedAt)}
            </span>
          </div>
          <ul className="agent-list">
            {sortedAgents.map((agent) => (
              <li className="agent-item" key={agent.id}>
                <div className="agent-title-row">
                  <strong>{agent.label}</strong>
                  <span className={agent.installed ? 'pill success' : 'pill neutral'}>{agent.installed ? '已安装' : '未安装'}</span>
                </div>
                <div className="agent-meta">
                  <span>ID：{agent.id}</span>
                  <span>driverTier：{agent.driverTier}</span>
                  <span>binary：{agent.binary}</span>
                </div>
                <div className="agent-path">
                  <span>path：</span>
                  <code>{agent.path || '未在 PATH 或常见安装目录中找到'}</code>
                </div>
                {agent.acpCommand?.length ? <p className="muted-text">ACP：{agent.acpCommand.join(' ')}</p> : null}
                {agent.installed && agent.loginHint ? <p className="muted-text">登录提示：{agent.loginHint}</p> : null}
              </li>
            ))}
          </ul>
          <details className="raw-details">
            <summary>原始 JSON</summary>
            <pre>{JSON.stringify(agentsState.data, null, 2)}</pre>
          </details>
        </section>
      ) : null}
    </article>
  );
}
