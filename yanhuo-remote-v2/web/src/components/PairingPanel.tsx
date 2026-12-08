import type { FormEvent } from 'react';
import { useState } from 'react';
import { createPairingCode, pairHost, toErrorMessage, type ConnectionSettings } from '../lib/api';
import { formatFullDateTime } from '../lib/format';
import type { HostCredentials, PairingCode } from '../lib/types';
import { ErrorBox } from './ErrorBox';

interface PairingPanelProps {
  settings: ConnectionSettings;
  disabled: boolean;
  disabledReason: string;
}

export function PairingPanel({ settings, disabled, disabledReason }: PairingPanelProps) {
  const [generating, setGenerating] = useState(false);
  const [generatedCode, setGeneratedCode] = useState<PairingCode | null>(null);
  const [generateError, setGenerateError] = useState<string>();
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [pairing, setPairing] = useState(false);
  const [pairResult, setPairResult] = useState<HostCredentials | null>(null);
  const [pairError, setPairError] = useState<string>();
  const [copyMessage, setCopyMessage] = useState('');

  const pairCommand = generatedCode ? buildPairCommand(settings.relayUrl, generatedCode.code, deviceName) : '';

  async function handleGenerateCode() {
    if (disabled) {
      setGenerateError(disabledReason);
      return;
    }
    setGenerating(true);
    setGenerateError(undefined);
    setCopyMessage('');
    try {
      const code = await createPairingCode(settings);
      setGeneratedCode(code);
      setPairCodeInput(code.code);
    } catch (error) {
      setGenerateError(toErrorMessage(error));
    } finally {
      setGenerating(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage(`${label}已复制。`);
    } catch {
      setCopyMessage(`${label}复制失败，请手动复制。`);
    }
  }

  async function handlePairSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPairError(undefined);
    setPairResult(null);
    setCopyMessage('');

    if (!settings.relayUrl) {
      setPairError('请先保存 Relay URL。');
      return;
    }
    if (!pairCodeInput.trim()) {
      setPairError('请输入配对码。');
      return;
    }

    setPairing(true);
    try {
      const credentials = await pairHost(settings.relayUrl, pairCodeInput, deviceName);
      setPairResult(credentials);
    } catch (error) {
      setPairError(toErrorMessage(error));
    } finally {
      setPairing(false);
    }
  }

  return (
    <section className="card pairing-card" aria-labelledby="pairing-title">
      <div className="card-title-row">
        <div>
          <p className="eyebrow">配对</p>
          <h2 id="pairing-title">添加主机</h2>
        </div>
        <span className="pill neutral">可选辅助</span>
      </div>

      <ol className="pairing-steps">
        <li>使用 Owner Token 生成一次性配对码。</li>
        <li>在目标主机运行下方 hostd 命令。</li>
        <li>主机连接 Relay 后，回到主机列表刷新。</li>
      </ol>

      {disabled ? <div className="warning-box">{disabledReason}</div> : null}

      <button className="button primary full-width" type="button" disabled={disabled || generating} onClick={() => void handleGenerateCode()}>
        {generating ? '生成中…' : '生成 8 位配对码'}
      </button>
      <ErrorBox title="配对码生成失败" message={generateError} />

      {generatedCode ? (
        <div className="pairing-code-box">
          <span>配对码</span>
          <strong>{generatedCode.code}</strong>
          <small>有效期至 {formatFullDateTime(generatedCode.expiresAt)}</small>
        </div>
      ) : null}

      {pairCommand ? (
        <div className="command-block">
          <div className="result-header">
            <h3>在目标主机运行</h3>
            <button className="link-button" type="button" onClick={() => void copyText(pairCommand, '命令')}>
              复制命令
            </button>
          </div>
          <pre>{pairCommand}</pre>
          <p className="muted-text">配对码 10 分钟内有效且只能使用一次。</p>
        </div>
      ) : null}

      <details className="advanced-pairing">
        <summary>高级：直接调用 POST /api/pair</summary>
        <p className="muted-text">
          通常应由 hostd 自己调用 /api/pair。这里主要用于调试；如果此表单消耗了配对码，hostd 不能再次使用同一个配对码。
        </p>
        <form onSubmit={(event) => void handlePairSubmit(event)} noValidate>
          <label className="field">
            <span>配对码</span>
            <input
              value={pairCodeInput}
              onChange={(event) => setPairCodeInput(event.target.value)}
              placeholder="8 位数字"
              inputMode="numeric"
              autoComplete="off"
            />
          </label>
          <label className="field">
            <span>主机名称（可选）</span>
            <input value={deviceName} onChange={(event) => setDeviceName(event.target.value)} placeholder="例如：办公室 Windows" autoComplete="off" />
          </label>
          <button className="button secondary full-width" type="submit" disabled={pairing}>
            {pairing ? '配对中…' : '调用 POST /api/pair'}
          </button>
        </form>
        <ErrorBox title="配对失败" message={pairError} />
        {pairResult ? (
          <div className="pair-result">
            <h3>配对成功</h3>
            <dl className="detail-grid">
              <div className="wide">
                <dt>Host ID</dt>
                <dd>{pairResult.hostId}</dd>
              </div>
              <div className="wide">
                <dt>Device Token</dt>
                <dd className="break-all">{pairResult.deviceToken}</dd>
              </div>
            </dl>
            <p className="warning-box">请立即保存 Device Token。Relay 只保存哈希，之后无法再次查看。</p>
            <button className="link-button" type="button" onClick={() => void copyText(pairResult.deviceToken, 'Device Token')}>
              复制 Device Token
            </button>
          </div>
        ) : null}
      </details>

      {copyMessage ? <div className="success-box">{copyMessage}</div> : null}
    </section>
  );
}

function buildPairCommand(relayUrl: string, code: string, name: string): string {
  const parts = ['hostd', '--relay', shellQuote(relayUrl), '--pair', shellQuote(code)];
  if (name.trim()) {
    parts.push('--name', shellQuote(name.trim()));
  }
  return parts.join(' ');
}

function shellQuote(value: string): string {
  if (!/\s/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}
