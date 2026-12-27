import { act, render } from '@testing-library/react';
import { vi, test, expect, afterEach } from 'vitest';
import { CloudApp } from './CloudApp';
import { cloudTransport, CloudAuthError } from '../lib/transport/cloud';
vi.mock('../lib/transport/cloud', async (original) => ({
  ...await original<typeof import('../lib/transport/cloud')>(),
  loadCloudSession: () => ({jwt:'test',user:{name:'test'}}),
  cloudTransport: {
    listHosts: async () => [], listSessions: async () => [],
    subscribeUserEvents: vi.fn(), getItems: vi.fn(), openStream: vi.fn(),
  },
}));
vi.mock('../lib/appUpdater', () => ({useAppUpdater: () => ({state:{}})}));
vi.mock('../lib/navigation', () => ({useSplitViewport: () => false}));
vi.mock('./ChatView', () => ({default: ({vm}: {vm:unknown}) => <div>{JSON.stringify(vm)}</div>}));
afterEach(() => { vi.useRealTimers(); history.replaceState({}, '', '/'); });
async function start(error:Error) {
  vi.useFakeTimers();
  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  vi.mocked(cloudTransport.getItems).mockRejectedValueOnce(error).mockResolvedValue({
    ok:true, envelopes:[{event:{type:'item', item:{kind:'agent_message',id:'a',text:'recovered'}}}],
  } as unknown as Awaited<ReturnType<typeof cloudTransport.getItems>>);
  const app = render(<CloudApp />);
  await act(async () => {});
  return app;
}
test('503 retries and opens stream', async () => {
  const app = await start(new Error('503'));
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(2);
  expect(cloudTransport.openStream).toHaveBeenCalledTimes(1);
  expect(app.container.textContent).toContain('recovered');
});
test('unmount clears retry', async () => {
  (await start(new Error('503'))).unmount();
  window.dispatchEvent(new Event('online'));
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(1);
});
test('expired login stops retries', async () => {
  await start(new CloudAuthError('expired'));
  window.dispatchEvent(new Event('online'));
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(1);
});

test.each(['online', 'visibilitychange'])('%s wakes backoff immediately', async (event) => {
  await start(new Error('503'));
  await act(async () => {
    (event === 'online' ? window : document).dispatchEvent(new Event(event));
  });
  expect(cloudTransport.openStream).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(2);
});
