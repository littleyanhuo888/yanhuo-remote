import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NotifySettingsSheet } from './NotifySettingsSheet';
import type { NotifyConfig } from '../../lib/types';

function makeConfig(overrides: Partial<NotifyConfig> = {}): NotifyConfig {
  return {
    enabled: true,
    provider: 'webhook',
    configured: true,
    hasWebhookUrl: true,
    webhookUrlHint: 'https://hooks.example.com',
    hasSigningSecret: false,
    hasBotToken: false,
    hasChatId: false,
    hasWebPushEndpoint: false,
    hasWebPushAuth: false,
    hasWebPushP256dh: false,
    hasWebPushVapidKeyPair: false,
    events: {
      approvalRequested: true,
      turnCompleted: true,
      turnFailed: true,
      turnCancelled: true,
      processExit: false,
      hostReconnected: false,
    },
    minTurnDurationMs: 0,
    includePreview: false,
    publicBaseUrl: 'https://cloud.example.com',
    deepLinkBaseUrl: 'https://cloud.example.com',
    updatedAt: 100,
    lastTestOk: false,
    ...overrides,
  };
}

describe('NotifySettingsSheet', () => {
  it('hides webpush option when hideWebPush is true', () => {
    render(
      <NotifySettingsSheet
        open={true}
        onClose={() => {}}
        config={makeConfig()}
        hideWebPush={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
      />,
    );

    const select = screen.getByLabelText('通知渠道') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((option) => option.value);
    expect(optionValues).not.toContain('webpush');
    expect(optionValues).toContain('webhook');
  });

  it('sends patch without untouched secrets when only toggling enabled', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <NotifySettingsSheet
        open={true}
        onClose={() => {}}
        config={makeConfig()}
        hideWebPush={true}
        onSave={onSave}
        onTest={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText(/启用通知/));
    fireEvent.click(screen.getByRole('button', { name: '保存通知配置' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const patch = onSave.mock.calls[0][0];
    expect(patch.enabled).toBe(false);
    expect(patch).not.toHaveProperty('webhookUrl');
    expect(patch).not.toHaveProperty('signingSecret');
  });

  it('displays test result feedback from onTest', async () => {
    const onTest = vi.fn().mockResolvedValue({
      ok: true,
      provider: 'webhook',
      sentAt: Date.now(),
      latencyMs: 42,
    });
    render(
      <NotifySettingsSheet
        open={true}
        onClose={() => {}}
        config={makeConfig()}
        hideWebPush={true}
        onSave={vi.fn()}
        onTest={onTest}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '发送测试通知' }));
    await waitFor(() => expect(screen.getByText(/测试通知发送成功.*42ms/)).toBeInTheDocument());
  });
});
