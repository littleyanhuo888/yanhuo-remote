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

/* ═══════════════════════════════════════════════════════════════════════
 * M1-b:会话列表 UI 本地状态(补丁 05"仅列表层过滤,不动引擎数据"语义)。
 * 键 yanhuo-remote-v2.listUi.v1,JSON 结构:
 *   { "pins":    { "<sessionId>": true },        // 置顶分组(组内按 updatedAt 排序)
 *     "renames": { "<sessionId>": "新标题" },      // 显示层标题覆盖(≤40 字符)
 *     "hidden":  { "<sessionId>": true } }         // 列表层隐藏(删除),仅过滤显示
 * 只影响手机端显示层,不写引擎/journal 数据;真实后端的同步语义见 M2 集成说明。
 * ═══════════════════════════════════════════════════════════════════════ */

const LIST_UI_KEY = 'yanhuo-remote-v2.listUi.v1';

/** 会话列表显示层状态(localStorage JSON 结构,见上方键说明)。 */
export interface SessionListUi {
  /** 置顶分组:sessionId → true。 */
  pins: Record<string, true>;
  /** 显示层标题覆盖:sessionId → 自定义标题(输入层限 40 字符)。 */
  renames: Record<string, string>;
  /** 列表层隐藏(删除):sessionId → true;仅过滤显示,不动引擎数据。 */
  hidden: Record<string, true>;
}

const RENAME_MAX_LENGTH = 40;

function emptySessionListUi(): SessionListUi {
  return { pins: {}, renames: {}, hidden: {} };
}

function isTrueRecord(value: unknown): value is Record<string, true> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((item) => item === true);
}

function isRenameRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((item) => typeof item === 'string');
}

/** 读取列表层 UI 状态;键缺失、结构非法或 storage 不可用时返回空对象(内存态)。 */
export function loadSessionListUi(): SessionListUi {
  try {
    const raw = window.localStorage.getItem(LIST_UI_KEY);
    if (!raw) {
      return emptySessionListUi();
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptySessionListUi();
    }
    const record = parsed as Record<string, unknown>;
    const renames: Record<string, string> = {};
    if (isRenameRecord(record.renames)) {
      for (const [sessionId, title] of Object.entries(record.renames)) {
        if (title) {
          renames[sessionId] = title.slice(0, RENAME_MAX_LENGTH);
        }
      }
    }
    return {
      pins: isTrueRecord(record.pins) ? record.pins : {},
      renames,
      hidden: isTrueRecord(record.hidden) ? record.hidden : {},
    };
  } catch {
    // 隐私模式 / JSON 损坏等场景降级为内存态。
    return emptySessionListUi();
  }
}

/** 写入列表层 UI 状态;写失败(隐私模式等)静默降级为内存态,交互当场仍生效。 */
export function saveSessionListUi(ui: SessionListUi): void {
  try {
    window.localStorage.setItem(LIST_UI_KEY, JSON.stringify(ui));
  } catch {
    // 隐私模式等场景降级为内存态。
  }
}
