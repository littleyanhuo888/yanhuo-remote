import type { CapacitorConfig } from '@capacitor/cli';

const APP_BACKGROUND = '#171717';

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

/**
 * 读取并校验 YH_MOBILE_SERVER_URL。
 *
 * 契约：
 * - 未设置/空白：离线壳模式，加载 webDir(../web/dist)；
 * - 已设置：远程 URL 模式，必须是 https；
 * - 仅 localhost/127.0.0.1/[::1] 允许 http，作为本机开发例外；
 * - 禁止 userinfo/query/hash，避免把 token 或一次性凭据烤进 APK 配置。
 */
function readServerUrl(): string | undefined {
  const raw = process.env.YH_MOBILE_SERVER_URL?.trim();
  if (!raw) {
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('YH_MOBILE_SERVER_URL 不是合法绝对 URL。生产模式请使用 https://host 形式。');
  }

  if (url.username || url.password) {
    throw new Error('YH_MOBILE_SERVER_URL 禁止包含用户名/密码（userinfo）；不得把凭据写进客户端配置。');
  }
  if (url.search || url.hash) {
    throw new Error('YH_MOBILE_SERVER_URL 禁止包含 query/hash；请只配置服务器 origin 或固定路径。');
  }

  const loopbackHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new Error('YH_MOBILE_SERVER_URL 仅允许 https://；http:// 仅限 localhost/127.0.0.1/[::1] 开发例外。');
  }

  // URL 序列化会给根路径补 `/`；Capacitor server.url 不需要这个尾 slash。
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

const serverUrl = readServerUrl();
const server: NonNullable<CapacitorConfig['server']> = {
  hostname: 'localhost',
  androidScheme: 'https',
  cleartext: false,
};

if (serverUrl) {
  server.url = serverUrl;
  server.cleartext = serverUrl.startsWith('http:');
}

const config: CapacitorConfig = {
  appId: 'top.yanhuo.remote.v2',
  appName: '烟火远程',
  webDir: '../web/dist',
  backgroundColor: APP_BACKGROUND,
  android: {
    backgroundColor: APP_BACKGROUND,
    allowMixedContent: false,
    // Android WebView 的 env(safe-area-inset-*) 不可靠覆盖系统栏；
    // 由原生侧始终施加 margin，系统栏本身仍保持 #171717。
    adjustMarginsForEdgeToEdge: 'force',
  },
  server,
};

export default config;
