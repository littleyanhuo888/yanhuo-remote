import { detectCloudDeployment, loadCloudSession } from './transport/cloud';

export type AppSurface = 'cloud' | 'relay' | 'legacy';

export async function resolveSurface(): Promise<AppSurface> {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('relay') === '1') {
      return 'relay';
    }
  } catch {
    // ignore
  }
  if (await detectCloudDeployment()) {
    return 'cloud';
  }
  return loadCloudSession() ? 'cloud' : 'legacy';
}
