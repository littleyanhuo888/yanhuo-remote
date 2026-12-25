import { useEffect, useState } from 'react';
import { loadConnectionSettings } from './storage';
import type { HostSummary } from './types';
export interface View {
  name: 'hosts' | 'sessions' | 'chat';
  hostId?: string;
  sessionId?: string;
}

/** history.pushState 携带的视图快照(应用内导航写入历史条目的 state)。 */
export interface HistoryState {
  root?: boolean;
  view?: View;
  prevView?: View;
}

/** 视图层级深度:主机 0 / 会话 1 / 聊天 2;popstate 回放时据此判定进入动画方向。 */
export function viewDepth(candidate: View): number {
  if (candidate.name === 'chat') {
    return 2;
  }
  if (candidate.name === 'sessions') {
    return 1;
  }
  return 0;
}

/** 启动模式:有完整 Relay 配置走真实模式,否则演示(行为与旧内联初始化一致)。 */
export function initialMode(): 'demo' | 'real' {
  const saved = loadConnectionSettings();
  return saved.relayUrl && saved.ownerToken ? 'real' : 'demo';
}

/** manifest shortcuts 声明的 ?view= 参数(挂载时解析一次)。 */
export function readViewParam(): string | null {
  try {
    return new URLSearchParams(window.location.search).get('view');
  } catch {
    return null;
  }
}

/**
 * 初始视图:仅 hosts/sessions 两种合法值,其他一律忽略回落 hosts
 * (刷新后落在当前 URL 的兜底;chat 不可深链)。
 * sessions 快捷方式在挂载时用可解析的主机进入会话列表:
 * 演示模式取首个在线演示主机;真实模式主机尚未加载(空列表),回落 hosts。
 */
export function initialView(
  startMode: 'demo' | 'real',
  DEMO_HOSTS: HostSummary[],
): View {
  if (readViewParam() !== 'sessions') {
    return { name: 'hosts' };
  }
  const pool = startMode === 'demo' ? DEMO_HOSTS : [];
  const host = pool.find((item) => item.online) ?? pool[0];
  return host ? { name: 'sessions', hostId: host.id } : { name: 'hosts' };
}
export function hasConnectHash(): boolean {
  try {
    return window.location.hash.startsWith('#connect=');
  } catch {
    return false;
  }
}

/** split 双栏断点:≥900px 宽且 ≥600px 高(平板/折叠屏/桌面窗口)。 */
const SPLIT_MEDIA_QUERY = '(min-width: 900px) and (min-height: 600px)';

function detectSplitViewport(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  try {
    return window.matchMedia(SPLIT_MEDIA_QUERY).matches;
  } catch {
    return false;
  }
}
export function useSplitViewport() {
  const [splitViewport, setSplitViewport] = useState(detectSplitViewport);
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return undefined;
    }
    let media: MediaQueryList | null = null;
    try {
      media = window.matchMedia(SPLIT_MEDIA_QUERY);
    } catch {
      return undefined;
    }
    const update = () => setSplitViewport(media?.matches === true);
    update();
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', update);
      return () => media?.removeEventListener('change', update);
    }
    return undefined;
  }, []);

  return splitViewport;
}
