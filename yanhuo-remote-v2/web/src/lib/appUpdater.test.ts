import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppUpdater } from './appUpdater';

describe('useAppUpdater', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    delete window.__YH_NATIVE_VERSION__;
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not prompt when installed version equals latest even if mandatory=true', async () => {
    window.__YH_NATIVE_VERSION__ = { versionCode: 5, versionName: '1.5.0' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          webVersion: 'v1',
          apk: {
            versionCode: 5,
            versionName: '1.5.0',
            minSupportedVersionCode: 1,
            mandatory: true,
            downloadUrl: '/download/YanhuoRemote-latest.apk',
          },
        }),
      })),
    );

    const { result } = renderHook(() => useAppUpdater(true));
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.state).toBeNull();
  });

  it('forces update when installed version is below latest and mandatory=true', async () => {
    window.__YH_NATIVE_VERSION__ = { versionCode: 4, versionName: '1.4.0' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          webVersion: 'v1',
          apk: {
            versionCode: 5,
            versionName: '1.5.0',
            minSupportedVersionCode: 1,
            mandatory: true,
            downloadUrl: '/download/YanhuoRemote-latest.apk',
          },
        }),
      })),
    );

    const { result } = renderHook(() => useAppUpdater(true));
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.state?.apkUpdate).toBe(true);
    expect(result.current.state?.forced).toBe(true);
  });

  it('does not prompt when installed version is higher than latest even if mandatory=true', async () => {
    window.__YH_NATIVE_VERSION__ = { versionCode: 6, versionName: '1.6.0' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          webVersion: 'v1',
          apk: {
            versionCode: 5,
            versionName: '1.5.0',
            minSupportedVersionCode: 1,
            mandatory: true,
            downloadUrl: '/download/YanhuoRemote-latest.apk',
          },
        }),
      })),
    );

    const { result } = renderHook(() => useAppUpdater(true));
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.state).toBeNull();
  });
});
