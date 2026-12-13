import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectSheet from './ConnectSheet';
import { clearAllRemoteCredentials, getActiveRelayProfile, loadConnectionSettings, selectRelayProfile, upsertRelayProfile } from '../lib/storage';

beforeEach(() => {
  cleanup();
  clearAllRemoteCredentials();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ConnectSheet · 删除当前激活 Profile(M3 P1)', () => {
  it('正在编辑的激活 Profile 也显示删除按钮,确认后传递 wasActive 并清空表单/legacy 凭据', () => {
    const profile = upsertRelayProfile({ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'owner-secret', name: '家里电脑' });
    selectRelayProfile(profile.id);
    expect(getActiveRelayProfile()?.id).toBe(profile.id);
    expect(loadConnectionSettings().ownerToken).toBe('owner-secret');
    vi.stubGlobal('confirm', vi.fn(() => true));
    const onRemoveProfile = vi.fn();

    render(
      <ConnectSheet
        open
        settings={{ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'owner-secret' }}
        onClose={() => undefined}
        onSave={() => undefined}
        onUseDemo={() => undefined}
        onRemoveProfile={onRemoveProfile}
      />,
    );

    const deleteButton = screen.getByRole('button', { name: '删除 Relay 配置 家里电脑' });
    expect(deleteButton).toBeTruthy();
    fireEvent.click(deleteButton);

    expect(window.confirm).toHaveBeenCalled();
    expect(onRemoveProfile).toHaveBeenCalledWith(profile.id, true);
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
    expect(screen.queryByText('家里电脑')).toBeNull();
  });

  it('取消确认时不删除', () => {
    const profile = upsertRelayProfile({ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'owner-secret', name: '家里电脑' });
    selectRelayProfile(profile.id);
    vi.stubGlobal('confirm', vi.fn(() => false));
    const onRemoveProfile = vi.fn();
    render(
      <ConnectSheet
        open
        settings={{ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'owner-secret' }}
        onClose={() => undefined}
        onSave={() => undefined}
        onUseDemo={() => undefined}
        onRemoveProfile={onRemoveProfile}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除 Relay 配置 家里电脑' }));
    expect(onRemoveProfile).not.toHaveBeenCalled();
    expect(getActiveRelayProfile()?.id).toBe(profile.id);
  });
});
