import type { ConnectionSettings } from './api';

const RELAY_URL_KEY = 'yanhuo-remote-v2.relayUrl';
const OWNER_TOKEN_KEY = 'yanhuo-remote-v2.ownerToken';

export function loadConnectionSettings(): ConnectionSettings {
  try {
    return {
      relayUrl: window.localStorage.getItem(RELAY_URL_KEY) ?? '',
      ownerToken: window.localStorage.getItem(OWNER_TOKEN_KEY) ?? '',
    };
  } catch {
    return { relayUrl: '', ownerToken: '' };
  }
}

export function saveConnectionSettings(settings: ConnectionSettings): void {
  try {
    window.localStorage.setItem(RELAY_URL_KEY, settings.relayUrl);
    window.localStorage.setItem(OWNER_TOKEN_KEY, settings.ownerToken);
  } catch {
    throw new Error('无法写入 localStorage。请检查浏览器隐私模式或站点存储权限。');
  }
}

export function clearConnectionSettings(): void {
  try {
    window.localStorage.removeItem(RELAY_URL_KEY);
    window.localStorage.removeItem(OWNER_TOKEN_KEY);
  } catch {
    // 清除失败不影响界面重置。
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * M1:journal 游标与会话草稿持久化。
 * 游标按 主机+会话 分键,断网重连后从 lastSeq 续传(设计 §6.3-2);
 * 草稿按会话分键,发送即清(补丁 03 编辑 12 的 DB 键语义)。
 * ═══════════════════════════════════════════════════════════════════════ */

const CURSOR_PREFIX = 'yanhuo-remote-v2.cursor.';
const DRAFT_PREFIX = 'yanhuo-remote-v2.draft.';

export function loadCursor(hostId: string, sessionId: string): number {
  try {
    const raw = window.localStorage.getItem(`${CURSOR_PREFIX}${hostId}.${sessionId}`);
    const seq = raw === null ? 0 : Number.parseInt(raw, 10);
    return Number.isFinite(seq) && seq > 0 ? seq : 0;
  } catch {
    return 0;
  }
}

export function saveCursor(hostId: string, sessionId: string, seq: number): void {
  try {
    window.localStorage.setItem(`${CURSOR_PREFIX}${hostId}.${sessionId}`, String(seq));
  } catch {
    // 游标写失败不影响运行,内存态继续推进。
  }
}

export function loadDraft(sessionId: string): string {
  try {
    return window.localStorage.getItem(`${DRAFT_PREFIX}${sessionId}`) ?? '';
  } catch {
    return '';
  }
}

export function saveDraft(sessionId: string, text: string): void {
  try {
    if (text) {
      window.localStorage.setItem(`${DRAFT_PREFIX}${sessionId}`, text);
    } else {
      window.localStorage.removeItem(`${DRAFT_PREFIX}${sessionId}`);
    }
  } catch {
    // 隐私模式等场景降级为内存态草稿。
  }
}

export function clearDraft(sessionId: string): void {
  saveDraft(sessionId, '');
}
