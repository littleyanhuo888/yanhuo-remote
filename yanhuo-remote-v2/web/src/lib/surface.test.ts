import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSurface } from './surface';
import * as cloud from './transport/cloud';

vi.mock('./transport/cloud', () => ({
  detectCloudDeployment: vi.fn(),
  loadCloudSession: vi.fn(),
}));

describe('resolveSurface', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    vi.mocked(cloud.detectCloudDeployment).mockResolvedValue(false);
    vi.mocked(cloud.loadCloudSession).mockReturnValue(null);
  });

  it('returns legacy when not cloud deployment, no session, and no ?relay=1', async () => {
    expect(await resolveSurface()).toBe('legacy');
  });

  it('returns relay when ?relay=1 is present', async () => {
    window.history.replaceState({}, '', '/?relay=1');
    expect(await resolveSurface()).toBe('relay');
  });

  it('returns cloud when cloud deployment is detected', async () => {
    vi.mocked(cloud.detectCloudDeployment).mockResolvedValue(true);
    expect(await resolveSurface()).toBe('cloud');
  });

  it('returns cloud when a cached cloud session exists offline', async () => {
    vi.mocked(cloud.loadCloudSession).mockReturnValue({
      token: 't',
      jwt: 'j',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: { id: 'u1', name: 'u1' },
    });
    expect(await resolveSurface()).toBe('cloud');
  });
});
