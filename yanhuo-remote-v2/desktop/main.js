'use strict';

const { app, BrowserWindow, shell, safeStorage } = require('electron');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const RELAY_HOST = '127.0.0.1';
const RELAY_PORT = 4735;
const HOST_PORT = 4880;
const RELAY_ADDR = `${RELAY_HOST}:${RELAY_PORT}`;
const HOST_ADDR = `${RELAY_HOST}:${HOST_PORT}`;
const RELAY_URL = `http://${RELAY_ADDR}`;

const dataDir = path.join(os.homedir(), '.yanhuo-remote-v2');
const logDir = path.join(dataDir, 'logs');
const hostConfigDir = path.join(dataDir, 'host');
const relayStatePath = path.join(dataDir, 'relay-state.json');
const ownerTokenPath = path.join(dataDir, 'owner-token');
const relayPidPath = path.join(dataDir, 'relayd.pid');
const hostPidPath = path.join(dataDir, 'hostd.pid');
const mainLogPath = path.join(logDir, 'desktop.log');

const relayExe = path.join(__dirname, 'bin', process.platform === 'win32' ? 'relayd.exe' : 'relayd');
const hostExe = path.join(__dirname, 'bin', process.platform === 'win32' ? 'hostd.exe' : 'hostd');
const webDir = path.join(__dirname, 'web');

let mainWindow;
let relayProcess;
let hostProcess;
let quitting = false;
let credentialsInjected = false;

const debugPort = Number(process.env.YH_DESKTOP_DEBUG_PORT || 0);
if (Number.isInteger(debugPort) && debugPort > 0) {
  app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
  app.commandLine.appendSwitch('remote-allow-origins', '*');
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    bootstrap().catch((error) => {
      logLine(`bootstrap failed: ${error.stack || error}`);
      showFatal(error);
    });
  });
}

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  stopChildProcesses();
});

process.on('exit', () => {
  stopChildProcesses();
});

async function bootstrap() {
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(hostConfigDir, { recursive: true });
  logLine('desktop bootstrap started');
  createMainWindow();
  showLoading('正在初始化烟火远程 V2…', '首次启动会创建本地 Relay 状态、Owner Token 和主机配对。');

  assertRuntimeFiles();
  stopStaleService('relayd', relayPidPath, relayExe);
  stopStaleService('hostd', hostPidPath, hostExe);

  const ownerToken = ensureOwnerTokenAndState();
  startRelay();
  await waitForRelayReady(15_000);
  logLine('relay is ready');

  showLoading('Relay 已启动，正在连接本机 Host…', '如果之前没有配对，会自动申请一次性配对码并完成本机配对。');
  await startPairedHost(ownerToken);
  const onlineHost = await waitForOnlineHost(ownerToken, 18_000);
  logLine(`host online: ${onlineHost.id || onlineHost.ID || 'unknown'}`);
  try {
    await rpcSelfTest(ownerToken, onlineHost);
  } catch (error) {
    logLine(`rpc self-test failed: ${error.message}`);
  }

  showLoading('主机已上线，正在打开控制台…', '');
  await openConsole(ownerToken);
}

function assertRuntimeFiles() {
  for (const file of [relayExe, hostExe]) {
    if (!fs.existsSync(file)) {
      throw new Error(`缺少运行文件：${file}`);
    }
  }
  if (!fs.existsSync(path.join(webDir, 'index.html'))) {
    throw new Error(`缺少 Web 控制台文件：${path.join(webDir, 'index.html')}`);
  }
}

function ensureOwnerTokenAndState() {
  let token = loadOwnerToken();
  if (!token) {
    token = `yh_owner_${crypto.randomBytes(24).toString('hex')}`;
    saveOwnerToken(token);
    logLine('created new owner token');
  }

  let state = readJsonFile(relayStatePath);
  if (!state || typeof state !== 'object') {
    state = { ownerTokenHash: '', hosts: [] };
  }
  if (!Array.isArray(state.hosts)) {
    state.hosts = [];
  }
  const desiredHash = sha256(token);
  if (state.ownerTokenHash !== desiredHash) {
    state.ownerTokenHash = desiredHash;
    writeJsonFile(relayStatePath, state);
    logLine('updated relay owner token hash');
  } else if (!fs.existsSync(relayStatePath)) {
    writeJsonFile(relayStatePath, state);
  }
  return token;
}

function startRelay() {
  const args = [
    '--addr', RELAY_ADDR,
    '--state', relayStatePath,
    '--web', webDir,
  ];
  relayProcess = startService('relayd', relayExe, args, relayPidPath, 'relayd.log');
}

async function startPairedHost(ownerToken) {
  const existing = readJsonFile(path.join(hostConfigDir, 'config.json'));
  const hasCredentials = Boolean(
    existing &&
    typeof existing.hostId === 'string' && existing.hostId &&
    typeof existing.deviceToken === 'string' && existing.deviceToken,
  );

  if (hasCredentials) {
    startHost();
    try {
      await waitForOnlineHost(ownerToken, 9_000);
      return;
    } catch (error) {
      logLine(`existing host credentials did not come online: ${error.message}; re-pairing`);
      stopServiceProcess(hostProcess, hostPidPath);
      hostProcess = undefined;
      backupBrokenHostConfig();
    }
  }

  const pairing = await requestJson('POST', `${RELAY_URL}/api/pairing-codes`, ownerToken);
  if (!pairing || typeof pairing.code !== 'string' || !pairing.code) {
    throw new Error('Relay 没有返回有效配对码。');
  }
  startHost(pairing.code);
}

function startHost(pairCode) {
  const args = [
    '--config-dir', hostConfigDir,
    '--local', HOST_ADDR,
    '--relay', RELAY_URL,
    '--name', os.hostname() || 'Windows-PC',
  ];
  if (pairCode) {
    args.push('--pair', pairCode);
  }
  hostProcess = startService('hostd', hostExe, args, hostPidPath, 'hostd.log');
}

function startService(name, exe, args, pidPath, logName) {
  logLine(`starting ${name}: ${exe} ${args.map(redactArg).join(' ')}`);
  const child = spawn(exe, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  fs.writeFileSync(pidPath, String(child.pid), { mode: 0o600 });

  const logStream = fs.createWriteStream(path.join(logDir, logName), { flags: 'a' });
  child.stdout.on('data', (chunk) => logStream.write(chunk));
  child.stderr.on('data', (chunk) => logStream.write(chunk));
  child.on('error', (error) => logLine(`${name} spawn error: ${error.message}`));
  child.on('exit', (code, signal) => {
    logLine(`${name} exited code=${code} signal=${signal}`);
    logStream.end();
    try { fs.unlinkSync(pidPath); } catch {}
    if (!quitting && !child.yhExpectedExit) {
      showFatal(new Error(`${name} 意外退出（code=${code ?? 'null'}）。请查看日志：${path.join(logDir, logName)}`));
    }
  });
  return child;
}

function redactArg(arg) {
  return /^yh_|^\d{8}$/.test(arg) ? '<redacted>' : arg;
}

async function waitForRelayReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '尚未连接';
  while (Date.now() < deadline) {
    try {
      const health = await requestJson('GET', `${RELAY_URL}/healthz`, undefined, undefined, 1200);
      if (health && health.ok && health.service === 'yanhuo-relayd') {
        return;
      }
      lastError = '端口上有其他服务';
    } catch (error) {
      lastError = error.message;
    }
    await delay(250);
  }
  throw new Error(`relayd 未能在 ${Math.round(timeoutMs / 1000)} 秒内就绪：${lastError}`);
}

async function rpcSelfTest(ownerToken, host) {
  const hostId = host.id || host.ID;
  if (!hostId) return;
  const response = await requestJson('POST', `${RELAY_URL}/api/hosts/${encodeURIComponent(hostId)}/rpc`, ownerToken, {
    id: 'desktop-self-test',
    kind: 'rpc',
    method: 'agents.list',
  }, 10_000);
  if (response && response.error) {
    throw new Error(response.error.message || response.error.code || 'RPC error');
  }
  const agents = response && Array.isArray(response.result) ? response.result : [];
  const installed = agents.filter((agent) => agent && agent.installed).length;
  logLine(`rpc self-test agents.list ok: total=${agents.length} installed=${installed}`);
}

async function waitForOnlineHost(ownerToken, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '尚未出现在线主机';
  while (Date.now() < deadline) {
    try {
      const hosts = await requestJson('GET', `${RELAY_URL}/api/hosts`, ownerToken, undefined, 1500);
      if (Array.isArray(hosts)) {
        const online = hosts.find((host) => host && host.online);
        if (online) return online;
        lastError = hosts.length ? '主机已注册但隧道未连接' : '主机尚未注册';
      }
    } catch (error) {
      lastError = error.message;
    }
    await delay(350);
  }
  throw new Error(`hostd 未能在 ${Math.round(timeoutMs / 1000)} 秒内上线：${lastError}`);
}

async function openConsole(ownerToken) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.removeAllListeners('did-finish-load');
  mainWindow.webContents.on('did-finish-load', async () => {
    if (credentialsInjected) return;
    const currentUrl = mainWindow?.webContents.getURL() || '';
    if (!currentUrl.startsWith(RELAY_URL)) return;
    credentialsInjected = true;
    try {
      const result = await mainWindow.webContents.executeJavaScript(`
        (() => {
          const relayKey = 'yanhuo-remote-v2.relayUrl';
          const tokenKey = 'yanhuo-remote-v2.ownerToken';
          const relayValue = ${JSON.stringify(RELAY_URL)};
          const tokenValue = ${JSON.stringify(ownerToken)};
          if (localStorage.getItem(relayKey) === relayValue && localStorage.getItem(tokenKey) === tokenValue) {
            return 'same';
          }
          localStorage.setItem(relayKey, relayValue);
          localStorage.setItem(tokenKey, tokenValue);
          return 'written';
        })()
      `, true);
      if (result === 'written' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reload();
      }
    } catch (error) {
      logLine(`credential injection failed: ${error.message}`);
    }
  });
  await mainWindow.loadURL(RELAY_URL);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 390,
    minHeight: 620,
    title: '烟火远程',
    autoHideMenuBar: true,
    backgroundColor: '#0f172a',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
}

function showLoading(title, detail) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.loadURL(statusDataUrl(title, detail, false)).catch(() => {});
}

function showFatal(error) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const detail = `${error.message || error}\n\n日志目录：${logDir}`;
  mainWindow.loadURL(statusDataUrl('烟火远程启动失败', detail, true)).catch(() => {});
}

function statusDataUrl(title, detail, isError) {
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}.card{max-width:680px;padding:32px;border:1px solid #334155;border-radius:18px;background:#111c33;box-shadow:0 20px 60px #0007}h1{font-size:24px;margin:0 0 12px;color:${isError ? '#fca5a5' : '#e2e8f0'}}p{white-space:pre-wrap;line-height:1.7;color:#cbd5e1}.hint{color:#94a3b8;font-size:13px;margin-top:18px}
</style></head><body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail || '请稍候。')}</p><p class="hint">YanhuoRemote V2 本地桌面运行时会自动管理 relayd 与 hostd。</p></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function stopStaleService(name, pidPath, expectedExe) {
  if (!fs.existsSync(pidPath)) return;
  const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
  if (Number.isInteger(pid) && pid > 0 && processImageMatches(pid, expectedExe)) {
    logLine(`stopping stale ${name} pid=${pid}`);
    killProcessTree(pid);
  }
  try { fs.unlinkSync(pidPath); } catch {}
}

function processImageMatches(pid, expectedExe) {
  if (process.platform !== 'win32') return true;
  try {
    const command = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`;
    const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    }).trim();
    return output && path.basename(output).toLowerCase() === path.basename(expectedExe).toLowerCase();
  } catch {
    return false;
  }
}

function stopChildProcesses() {
  stopServiceProcess(hostProcess, hostPidPath);
  stopServiceProcess(relayProcess, relayPidPath);
  hostProcess = undefined;
  relayProcess = undefined;
}

function stopServiceProcess(child, pidPath) {
  if (child && child.pid) {
    child.yhExpectedExit = true;
    killProcessTree(child.pid);
  } else if (fs.existsSync(pidPath)) {
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) killProcessTree(pid);
  }
  try { fs.unlinkSync(pidPath); } catch {}
}

function killProcessTree(pid) {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        timeout: 5000,
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

function requestJson(method, url, token, body, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const request = http.request(url, { method, headers, timeout: timeoutMs }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        let payload;
        try {
          payload = text.trim() ? JSON.parse(text) : undefined;
        } catch {
          payload = text;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const detail = payload && typeof payload === 'object' && payload.error ? payload.error : text;
          reject(new Error(`HTTP ${response.statusCode}${detail ? `：${detail}` : ''}`));
          return;
        }
        resolve(payload);
      });
    });
    request.on('timeout', () => request.destroy(new Error('请求超时')));
    request.on('error', reject);
    if (body !== undefined) request.write(JSON.stringify(body));
    request.end();
  });
}

function loadOwnerToken() {
  try {
    if (!fs.existsSync(ownerTokenPath)) return '';
    const raw = fs.readFileSync(ownerTokenPath, 'utf8').trim();
    if (raw.startsWith('enc:')) {
      if (!safeStorage.isEncryptionAvailable()) return '';
      return safeStorage.decryptString(Buffer.from(raw.slice(4), 'base64'));
    }
    if (raw.startsWith('plain:')) return raw.slice(6);
    return raw;
  } catch (error) {
    logLine(`failed to load owner token: ${error.message}`);
    return '';
  }
}

function saveOwnerToken(token) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (safeStorage.isEncryptionAvailable()) {
    fs.writeFileSync(ownerTokenPath, `enc:${safeStorage.encryptString(token).toString('base64')}`, { mode: 0o600 });
  } else {
    fs.writeFileSync(ownerTokenPath, `plain:${token}`, { mode: 0o600 });
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

function backupBrokenHostConfig() {
  const file = path.join(hostConfigDir, 'config.json');
  if (!fs.existsSync(file)) return;
  const backup = `${file}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    fs.renameSync(file, backup);
    logLine(`host config backed up to ${backup}`);
  } catch (error) {
    logLine(`failed to back up host config: ${error.message}`);
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function logLine(message) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(mainLogPath, `[${new Date().toISOString()}] ${message}\n`);
  } catch {}
}
