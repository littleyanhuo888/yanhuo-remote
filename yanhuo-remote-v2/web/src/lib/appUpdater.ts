import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';

export interface MobileApkRelease {
  versionCode: number;
  versionName: string;
  minSupportedVersionCode: number;
  mandatory: boolean;
  downloadUrl: string;
  sha256?: string;
  changelog?: string;
  publishedAt?: string;
}

export interface MobileReleaseInfo {
  webVersion?: string;
  apk?: MobileApkRelease | null;
}

export interface AppUpdateSnapshot {
  checkedAt: number;
  webVersion?: string;
  currentWebVersion?: string;
  webUpdateAvailable: boolean;
  webUpdateReady: boolean;
  apk?: MobileApkRelease | null;
  apkDownloadUrl?: string;
  nativeVersionCode?: number;
  apkUpdateAvailable: boolean;
  apkBlocking: boolean;
}

export const emptyAppUpdateSnapshot: AppUpdateSnapshot = {
  checkedAt: 0,
  webUpdateAvailable: false,
  webUpdateReady: false,
  apkUpdateAvailable: false,
  apkBlocking: false,
};

export interface AppUpdateEvaluation {
  webUpdate: boolean;
  apkUpdate: boolean;
  apkBlocking: boolean;
}

/** 纯判定逻辑单独导出:云端版本比较不归并原生/Web 两条通道,避免互相误触发。 */
export function evaluateReleaseUpdate(
  release: MobileReleaseInfo,
  currentWebVersion: string | undefined,
  nativeVersionCode: number | undefined,
  dismissedWebVersion?: string,
  dismissedApkVersionCode?: number,
): AppUpdateEvaluation {
  const serverWeb = typeof release.webVersion === 'string' ? release.webVersion.trim() : '';
  const currentWeb = typeof currentWebVersion === 'string' ? currentWebVersion.trim() : '';
  const webUpdate = Boolean(
    serverWeb &&
      currentWeb &&
      serverWeb !== currentWeb &&
      serverWeb !== dismissedWebVersion,
  );
  const apk = release.apk ?? null;
  const apkUpdate = Boolean(
    apk &&
      typeof nativeVersionCode === 'number' &&
      Number.isFinite(nativeVersionCode) &&
      apk.versionCode > nativeVersionCode &&
      apk.versionCode !== dismissedApkVersionCode,
  );
  const apkBlocking = Boolean(
    apk &&
      typeof nativeVersionCode === 'number' &&
      Number.isFinite(nativeVersionCode) &&
      ((apk.minSupportedVersionCode > 0 && nativeVersionCode < apk.minSupportedVersionCode) ||
        (apk.mandatory && apk.versionCode > nativeVersionCode)),
  );
  return { webUpdate, apkUpdate, apkBlocking };
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface AppUpdaterOptions {
  /** 云端 controld origin;空字符串表示与页面同源。 */
  baseUrl: string;
  fetcher?: FetchLike;
  serviceWorker?: ServiceWorkerContainer | null;
  isNative?: boolean;
  nativeVersionCode?: number;
  reload?: () => void;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
  checkThrottleMs?: number;
  onSnapshot?: (snapshot: AppUpdateSnapshot) => void;
}

const RELEASE_TIMEOUT_MS = 8_000;
const DEFAULT_CHECK_THROTTLE_MS = 10_000;
const WAITING_SW_TIMEOUT_MS = 5_000;
const DISMISS_KEY = 'yanhuo-remote-v2.update-dismissed.v1';

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function safeStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function readDismissed(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined): { web?: string; apk?: number } {
  if (!storage) {
    return {};
  }
  try {
    const raw = storage.getItem(DISMISS_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as { web?: unknown; apk?: unknown };
    return {
      web: typeof parsed.web === 'string' ? parsed.web : undefined,
      apk: typeof parsed.apk === 'number' ? parsed.apk : undefined,
    };
  } catch {
    return {};
  }
}

function writeDismissed(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, value: { web?: string; apk?: number }): void {
  try {
    storage?.setItem(DISMISS_KEY, JSON.stringify(value));
  } catch {
    // 隐私模式下写入失败只意味着横幅下次仍出现,不影响更新链路。
  }
}

function releaseUrlFor(baseUrl: string): string {
  const base = trimTrailingSlash(baseUrl.trim());
  if (!base) {
    return '/api/mobile/release';
  }
  return `${base}/api/mobile/release`;
}

function absoluteDownloadUrl(baseUrl: string, downloadUrl: string): string {
  try {
    const base = trimTrailingSlash(baseUrl.trim()) || (typeof window !== 'undefined' ? window.location.origin : '');
    return new URL(downloadUrl, `${base}/`).toString();
  } catch {
    return downloadUrl;
  }
}

function parseVersionCode(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function serviceWorkerContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  return navigator.serviceWorker;
}

function queryWorkerBuildHash(worker: ServiceWorker, container: ServiceWorkerContainer, timeoutMs = 900): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      container.removeEventListener('message', onMessage);
      window.clearTimeout(timer);
    };
    const finish = (value: string | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; buildHash?: unknown };
      if (data?.type === 'BUILD_HASH' && typeof data.buildHash === 'string') {
        finish(data.buildHash);
      }
    };
    const timer = window.setTimeout(() => finish(undefined), timeoutMs);
    container.addEventListener('message', onMessage);
    try {
      worker.postMessage({ type: 'GET_BUILD_HASH' });
    } catch {
      finish(undefined);
    }
  });
}

function waitForWaitingWorker(registration: ServiceWorkerRegistration, timeoutMs = WAITING_SW_TIMEOUT_MS): Promise<ServiceWorker | null> {
  if (registration.waiting) {
    return Promise.resolve(registration.waiting);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (worker: ServiceWorker | null) => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(timer);
      registration.removeEventListener('updatefound', onUpdateFound);
      resolve(worker);
    };
    const watchInstalling = (worker: ServiceWorker) => {
      const onStateChange = () => {
        if (worker.state === 'installed' && registration.waiting) {
          finish(registration.waiting);
        }
      };
      worker.addEventListener('statechange', onStateChange);
      window.setTimeout(() => worker.removeEventListener('statechange', onStateChange), timeoutMs + 500);
      onStateChange();
    };
    const onUpdateFound = () => {
      if (registration.installing) {
        watchInstalling(registration.installing);
      }
    };
    const timer = window.setTimeout(() => finish(registration.waiting), timeoutMs);
    registration.addEventListener('updatefound', onUpdateFound);
    if (registration.installing) {
      watchInstalling(registration.installing);
    }
  });
}

/** 云端 Web/APK 更新协调器。网络失败只记录 checkedAt,绝不伪造无更新。 */
export class AppUpdater {
  private readonly options: AppUpdaterOptions;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  private readonly serviceWorker: ServiceWorkerContainer | null;
  private snapshot: AppUpdateSnapshot = emptyAppUpdateSnapshot;
  private registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
  private nativeVersionPromise: Promise<number | undefined> | null = null;
  private inFlight: Promise<void> | null = null;
  private lastCheckAt = 0;
  private running = false;
  private readonly onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      void this.checkNow();
    }
  };
  private readonly onOnline = () => {
    void this.checkNow();
  };

  constructor(options: AppUpdaterOptions) {
    this.options = options;
    this.storage = options.storage ?? safeStorage();
    this.serviceWorker = options.serviceWorker === undefined ? serviceWorkerContainer() : options.serviceWorker;
  }

  getSnapshot(): AppUpdateSnapshot {
    return this.snapshot;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('online', this.onOnline);
    void this.checkNow(true);
  }

  stop(): void {
    this.running = false;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('online', this.onOnline);
  }

  /** 启动/回前台/app.update_available 推送共用的主动检查入口。 */
  async checkNow(force = false): Promise<void> {
    if (!this.running && !force) {
      return;
    }
    const throttleMs = this.options.checkThrottleMs ?? DEFAULT_CHECK_THROTTLE_MS;
    if (!force && Date.now() - this.lastCheckAt < throttleMs) {
      return;
    }
    if (this.inFlight) {
      return this.inFlight;
    }
    this.lastCheckAt = Date.now();
    this.inFlight = this.performCheck().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  dismissWebUpdate(): void {
    const dismissed = readDismissed(this.storage);
    if (this.snapshot.webVersion) {
      dismissed.web = this.snapshot.webVersion;
      writeDismissed(this.storage, dismissed);
    }
    this.setSnapshot({ ...this.snapshot, webUpdateAvailable: false, webUpdateReady: false });
  }

  dismissApkUpdate(): void {
    if (!this.snapshot.apk || this.snapshot.apkBlocking) {
      return;
    }
    const dismissed = readDismissed(this.storage);
    dismissed.apk = this.snapshot.apk.versionCode;
    writeDismissed(this.storage, dismissed);
    this.setSnapshot({ ...this.snapshot, apkUpdateAvailable: false });
  }

  /** 用户确认 Web 更新:让 waiting SW 接管,controllerchange 后刷新到同代资源。 */
  async refreshWeb(): Promise<void> {
    const reload = this.options.reload ?? (() => window.location.reload());
    const registration = await this.registration();
    if (!registration || !this.serviceWorker) {
      reload();
      return;
    }
    try {
      await registration.update();
    } catch {
      // update() 失败时仍按当前 waiting 状态处理;没有新版本则最后退化为普通刷新。
    }
    const waiting = await waitForWaitingWorker(registration);
    if (!waiting) {
      reload();
      return;
    }
    let reloaded = false;
    const reloadOnce = () => {
      if (!reloaded) {
        reloaded = true;
        reload();
      }
    };
    this.serviceWorker.addEventListener('controllerchange', reloadOnce, { once: true });
    waiting.postMessage({ type: 'SKIP_WAITING' });
    window.setTimeout(reloadOnce, 4_000);
  }

  private async performCheck(): Promise<void> {
    const [release, registration, nativeVersionCode] = await Promise.all([
      this.fetchRelease(),
      this.registration(),
      this.nativeVersionCode(),
    ]);
    if (registration) {
      try {
        await registration.update();
      } catch {
        // 浏览器周期性 update 仍会执行;waiting SW 检测不依赖 release 接口可用。
      }
    }
    const worker = registration?.active ?? this.serviceWorker?.controller ?? null;
    const currentWebVersion = worker && this.serviceWorker ? await queryWorkerBuildHash(worker, this.serviceWorker) : undefined;
    const dismissed = readDismissed(this.storage);
    const evaluation = evaluateReleaseUpdate(release ?? {}, currentWebVersion, nativeVersionCode, dismissed.web, dismissed.apk);
    const apk = release?.apk ?? null;
    const serverWebVersion = typeof release?.webVersion === 'string' ? release.webVersion : undefined;
    const waitingUpdate = Boolean(registration?.waiting) && (!serverWebVersion || serverWebVersion !== dismissed.web);
    this.setSnapshot({
      checkedAt: Date.now(),
      webVersion: serverWebVersion,
      currentWebVersion,
      webUpdateAvailable: evaluation.webUpdate || waitingUpdate,
      webUpdateReady: Boolean(registration?.waiting),
      apk,
      apkDownloadUrl: apk ? absoluteDownloadUrl(this.options.baseUrl, apk.downloadUrl) : undefined,
      nativeVersionCode,
      apkUpdateAvailable: evaluation.apkUpdate || evaluation.apkBlocking,
      apkBlocking: evaluation.apkBlocking,
    });
  }

  private async fetchRelease(): Promise<MobileReleaseInfo | null> {
    const fetcher = this.options.fetcher ?? fetch;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), RELEASE_TIMEOUT_MS);
    try {
      const response = await fetcher(releaseUrlFor(this.options.baseUrl), {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const body = (await response.json()) as MobileReleaseInfo;
      return body && typeof body === 'object' ? body : null;
    } catch {
      return null;
    } finally {
      window.clearTimeout(timer);
    }
  }

  private registration(): Promise<ServiceWorkerRegistration | null> {
    if (!this.serviceWorker) {
      return Promise.resolve(null);
    }
    this.registrationPromise ??= this.serviceWorker
      .register('/sw.js')
      .catch(() => null);
    return this.registrationPromise;
  }

  private nativeVersionCode(): Promise<number | undefined> {
    if (this.options.nativeVersionCode !== undefined) {
      return Promise.resolve(this.options.nativeVersionCode);
    }
    const native = this.options.isNative ?? Capacitor.isNativePlatform();
    if (!native) {
      return Promise.resolve(undefined);
    }
    this.nativeVersionPromise ??= CapacitorApp.getInfo()
      .then((info) => parseVersionCode(info.build))
      .catch(() => undefined);
    return this.nativeVersionPromise;
  }

  private setSnapshot(next: AppUpdateSnapshot): void {
    this.snapshot = next;
    this.options.onSnapshot?.(next);
  }
}
