import { useCallback, useEffect, useRef, useState } from 'react';

export interface MobileAPKRelease {
  versionCode: number;
  versionName: string;
  minSupportedVersionCode: number;
  mandatory: boolean;
  downloadUrl: string;
  sha256?: string;
  changelog?: string;
  publishedAt?: string;
}

export interface MobileRelease {
  webVersion: string;
  apk: MobileAPKRelease | null;
}

export interface AppUpdateState {
  webVersion: string;
  apk: MobileAPKRelease | null;
  nativeVersionCode: number;
  webUpdate: boolean;
  apkUpdate: boolean;
  forced: boolean;
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  Plugins?: {
    App?: {
      getInfo?: () => Promise<{ version?: string; build?: string; name?: string }>;
    };
  };
}

declare global {
  interface Window {
    Capacitor?: CapacitorGlobal;
    __YH_NATIVE_VERSION__?: { versionCode?: number; versionName?: string };
  }
}

const WEB_VERSION_KEY = 'yanhuo-remote-v2.webVersion.v1';
const RELEASE_TIMEOUT_MS = 8_000;

function readCachedWebVersion(): string {
  try {
    return window.sessionStorage.getItem(WEB_VERSION_KEY) ?? '';
  } catch {
    return '';
  }
}

function cacheWebVersion(version: string): void {
  try {
    window.sessionStorage.setItem(WEB_VERSION_KEY, version);
  } catch {
    // ignore
  }
}

async function runningWebVersion(): Promise<string> {
  if ('caches' in window) {
    try {
      const keys = await caches.keys();
      const match = keys.find((key) => key.startsWith('yanhuo-remote-v2-'));
      if (match) {
        const version = match.slice('yanhuo-remote-v2-'.length);
        if (version && !version.includes('__YH_')) {
          return version;
        }
      }
    } catch {
      // fall back to the session marker
    }
  }
  return readCachedWebVersion();
}

export function isNativeShell(): boolean {
  return window.Capacitor?.isNativePlatform?.() === true;
}

export async function nativeVersionCode(): Promise<number> {
  const injected = window.__YH_NATIVE_VERSION__?.versionCode;
  if (typeof injected === 'number' && Number.isFinite(injected)) {
    return injected;
  }
  const app = window.Capacitor?.Plugins?.App;
  if (!app?.getInfo) {
    return 0;
  }
  try {
    const info = await app.getInfo();
    const build = Number.parseInt(info.build ?? '', 10);
    return Number.isFinite(build) ? build : 0;
  } catch {
    return 0;
  }
}

export async function fetchMobileRelease(): Promise<MobileRelease | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), RELEASE_TIMEOUT_MS);
  try {
    const response = await fetch('/api/mobile/release', { cache: 'no-store', signal: controller.signal });
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as Partial<MobileRelease>;
    if (typeof payload.webVersion !== 'string') {
      return null;
    }
    return {
      webVersion: payload.webVersion,
      apk: payload.apk && typeof payload.apk.versionCode === 'number' ? payload.apk : null,
    };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

export function downloadApk(apk: MobileAPKRelease): void {
  const target = new URL(apk.downloadUrl || '/download/YanhuoRemote-latest.apk', window.location.origin).toString();
  window.open(target, '_blank', 'noopener');
}

export async function requestServiceWorkerUpdate(): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    return;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration?.update();
  } catch {
    // The banner still offers a hard refresh.
  }
}

export function useAppUpdater(enabled: boolean): {
  state: AppUpdateState | null;
  check: () => Promise<void>;
  refresh: () => void;
  dismiss: () => void;
} {
  const [state, setState] = useState<AppUpdateState | null>(null);
  const dismissedRef = useRef('');
  const checkingRef = useRef(false);

  const check = useCallback(async (): Promise<void> => {
    if (!enabled || checkingRef.current) {
      return;
    }
    checkingRef.current = true;
    try {
      const release = await fetchMobileRelease();
      if (!release) {
        return;
      }
      const current = (await runningWebVersion()) || release.webVersion;
      if (!readCachedWebVersion()) {
        cacheWebVersion(current);
      }
      const native = await nativeVersionCode();
      const apk = release.apk;
      const apkUpdate = Boolean(apk && native > 0 && apk.versionCode > native);
      const forced = Boolean(
        apk &&
          native > 0 &&
          ((apk.mandatory && native < apk.versionCode) ||
            (apk.minSupportedVersionCode > 0 && native < apk.minSupportedVersionCode)),
      );
      const webUpdate = current !== '' && release.webVersion !== '' && release.webVersion !== current;
      const key = `${release.webVersion}:${apk?.versionCode ?? 0}:${forced ? 1 : 0}`;
      if (!webUpdate && !apkUpdate && !forced) {
        setState(null);
        return;
      }
      if (!forced && dismissedRef.current === key) {
        return;
      }
      setState({
        webVersion: release.webVersion,
        apk,
        nativeVersionCode: native,
        webUpdate,
        apkUpdate,
        forced,
      });
      if (webUpdate) {
        void requestServiceWorkerUpdate();
      }
    } finally {
      checkingRef.current = false;
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    void check();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void check();
      }
    };
    const onAppUpdate = () => {
      void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('app-update-available', onAppUpdate);
    const timer = window.setInterval(() => void check(), 5 * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('app-update-available', onAppUpdate);
      window.clearInterval(timer);
    };
  }, [enabled, check]);

  const refresh = useCallback(() => {
    window.location.reload();
  }, []);

  const dismiss = useCallback(() => {
    if (!state) {
      return;
    }
    dismissedRef.current = `${state.webVersion}:${state.apk?.versionCode ?? 0}:0`;
    setState(null);
  }, [state]);

  return { state, check, refresh, dismiss };
}
