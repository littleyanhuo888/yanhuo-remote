import { describe, expect, it } from 'vitest';
import { AppUpdater, evaluateReleaseUpdate, type AppUpdateSnapshot, type AppUpdaterOptions, type MobileReleaseInfo } from './appUpdater';

const apk = {
  versionCode: 12,
  versionName: '1.2.0',
  minSupportedVersionCode: 10,
  mandatory: false,
  downloadUrl: '/download/yanhuo.apk',
  changelog: '修复同步问题',
};

describe('evaluateReleaseUpdate', () => {
  it('Web 版本只有两端都存在且不同才提示; dismissed 同版本不重复提示', () => {
    expect(evaluateReleaseUpdate({ webVersion: 'new' }, 'old', undefined).webUpdate).toBe(true);
    expect(evaluateReleaseUpdate({ webVersion: 'same' }, 'same', undefined).webUpdate).toBe(false);
    expect(evaluateReleaseUpdate({ webVersion: 'new' }, undefined, undefined).webUpdate).toBe(false);
    expect(evaluateReleaseUpdate({ webVersion: 'new' }, 'old', undefined, 'new').webUpdate).toBe(false);
  });

  it('APK 高版本提示升级;低于最低支持版或 mandatory 高版本构成阻断', () => {
    expect(evaluateReleaseUpdate({ apk }, undefined, 11)).toEqual({ webUpdate: false, apkUpdate: true, apkBlocking: false });
    expect(evaluateReleaseUpdate({ apk }, undefined, 9)).toEqual({ webUpdate: false, apkUpdate: true, apkBlocking: true });
    expect(evaluateReleaseUpdate({ apk: { ...apk, mandatory: true } }, undefined, 11).apkBlocking).toBe(true);
    expect(evaluateReleaseUpdate({ apk }, undefined, 12).apkUpdate).toBe(false);
    expect(evaluateReleaseUpdate({ apk }, undefined, 11, undefined, 12).apkUpdate).toBe(false);
  });
});

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

function releaseFetcher(release: MobileReleaseInfo): NonNullable<AppUpdaterOptions['fetcher']> {
  return async () => new Response(JSON.stringify(release), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function startUpdater(release: MobileReleaseInfo, options: Partial<ConstructorParameters<typeof AppUpdater>[0]> = {}) {
  const snapshots: AppUpdateSnapshot[] = [];
  const updater = new AppUpdater({
    baseUrl: 'https://cloud.example',
    fetcher: releaseFetcher(release),
    serviceWorker: null,
    nativeVersionCode: 11,
    storage: memoryStorage(),
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    ...options,
  });
  updater.start();
  await updater.checkNow(true);
  return { updater, snapshots };
}

function fakeServiceWorkerEnvironment(activeHash: string, waiting = false) {
  const container = new EventTarget() as EventTarget & ServiceWorkerContainer;
  const active = {
    postMessage: (message: { type?: string }) => {
      if (message.type === 'GET_BUILD_HASH') {
        queueMicrotask(() => {
          container.dispatchEvent(new MessageEvent('message', { data: { type: 'BUILD_HASH', buildHash: activeHash } }));
        });
      }
    },
  } as ServiceWorker;
  const waitingWorker = waiting ? ({ postMessage: () => undefined } as unknown as ServiceWorker) : null;
  const registration = {
    active,
    waiting: waitingWorker,
    installing: null,
    update: async () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as ServiceWorkerRegistration;
  Object.defineProperty(container, 'register', { value: async () => registration });
  Object.defineProperty(container, 'controller', { value: active });
  return { container, registration };
}

describe('AppUpdater', () => {
  it('拉取 release 后计算原生 APK 更新并生成绝对下载地址', async () => {
    const { snapshots } = await startUpdater({ webVersion: 'web-new', apk });
    const snapshot = snapshots.at(-1);
    expect(snapshot?.apkUpdateAvailable).toBe(true);
    expect(snapshot?.apkBlocking).toBe(false);
    expect(snapshot?.apkDownloadUrl).toBe('https://cloud.example/download/yanhuo.apk');
    expect(snapshot?.nativeVersionCode).toBe(11);
  });

  it('当前 SW BUILD_HASH 与云端 webVersion 不同时提示 Web 更新', async () => {
    const environment = fakeServiceWorkerEnvironment('web-old');
    const { snapshots } = await startUpdater({ webVersion: 'web-new', apk: null }, { serviceWorker: environment.container, nativeVersionCode: undefined });
    expect(snapshots.at(-1)?.currentWebVersion).toBe('web-old');
    expect(snapshots.at(-1)?.webUpdateAvailable).toBe(true);
    const same = await startUpdater({ webVersion: 'web-old', apk: null }, { serviceWorker: fakeServiceWorkerEnvironment('web-old').container, nativeVersionCode: undefined });
    expect(same.snapshots.at(-1)?.webUpdateAvailable).toBe(false);
  });

  it('无可用 SW hash 时不误报 Web 更新;release 拉取失败保持空状态', async () => {
    const { snapshots } = await startUpdater({ webVersion: 'web-new', apk: null });
    expect(snapshots.at(-1)?.webUpdateAvailable).toBe(false);

    const failedSnapshots: AppUpdateSnapshot[] = [];
    const updater = new AppUpdater({
      baseUrl: 'https://cloud.example',
      fetcher: async () => new Response('no', { status: 503 }),
      serviceWorker: null,
      nativeVersionCode: 11,
      storage: memoryStorage(),
      onSnapshot: (snapshot) => failedSnapshots.push(snapshot),
    });
    updater.start();
    await updater.checkNow(true);
    expect(failedSnapshots).toHaveLength(1);
    expect(failedSnapshots[0].webUpdateAvailable).toBe(false);
    expect(failedSnapshots[0].apkUpdateAvailable).toBe(false);
    expect(failedSnapshots[0].checkedAt).toBeGreaterThan(0);
    updater.stop();
  });

  it('非强制 APK 更新可 dismissed;强制升级不可 dismissed', async () => {
    const storage = memoryStorage();
    const first = await startUpdater({ apk }, { storage });
    first.updater.dismissApkUpdate();
    expect(first.snapshots.at(-1)?.apkUpdateAvailable).toBe(false);

    const second = await startUpdater({ apk }, { storage });
    expect(second.snapshots.at(-1)?.apkUpdateAvailable).toBe(false);

    const mandatoryStorage = memoryStorage();
    const mandatory = await startUpdater({ apk: { ...apk, mandatory: true } }, { storage: mandatoryStorage });
    mandatory.updater.dismissApkUpdate();
    expect(mandatory.snapshots.at(-1)?.apkBlocking).toBe(true);
    expect(mandatory.snapshots.at(-1)?.apkUpdateAvailable).toBe(true);
  });
});
