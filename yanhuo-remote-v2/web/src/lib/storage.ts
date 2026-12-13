import type { ConnectionSettings } from './api';
import { normalizeRelayUrl } from './api';
import { stripConnectHash } from './deepLink';

const RELAY_URL_KEY = 'yanhuo-remote-v2.relayUrl';
const OWNER_TOKEN_KEY = 'yanhuo-remote-v2.ownerToken';
const AUTH_MODE_KEY = 'yanhuo-remote-v2.authMode';
const CLOUD_AUTH_KEY = 'yanhuo-remote-v2.cloudAuth.v1';

/* ═══════════════════════════════════════════════════════════════════════
 * 存储访问 shim:localStorage 不可用时(隐私模式/站点存储被禁)降级为
 * 模块级内存态 —— 当次会话内读写语义不变,刷新即失效。
 * 读路径先查 localStorage,落空再查内存备份;写路径优先 localStorage,
 * 抛错时转入内存备份。正常环境下内存备份始终为空,行为与原实现一致。
 * ═══════════════════════════════════════════════════════════════════════ */

const memoryBacking = new Map<string, string>();

function storageGet(key: string): string | null {
  try {
    const value = window.localStorage.getItem(key);
    if (value !== null) {
      return value;
    }
  } catch {
    // localStorage 读失败,回落内存备份。
  }
  return memoryBacking.get(key) ?? null;
}

function storageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
    return;
  } catch {
    // 隐私模式等场景降级为内存态。
  }
  memoryBacking.set(key, value);
}

function storageRemove(key: string): void {
  memoryBacking.delete(key);
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 清除失败不影响界面重置。
  }
}

interface StoredCloudAuth {
  sessionToken?: unknown;
  controlToken?: unknown;
  userId?: unknown;
  userName?: unknown;
  organizationId?: unknown;
  organizationIds?: unknown;
  expiresAt?: unknown;
}

function readStoredCloudAuth(): StoredCloudAuth | null {
  const raw = storageGet(CLOUD_AUTH_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as StoredCloudAuth) : null;
  } catch {
    return null;
  }
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function loadConnectionSettings(): ConnectionSettings {
  try {
    const settings: ConnectionSettings = {
      relayUrl: storageGet(RELAY_URL_KEY) ?? '',
      ownerToken: storageGet(OWNER_TOKEN_KEY) ?? '',
    };
    if (storageGet(AUTH_MODE_KEY) !== 'cloud') {
      return settings;
    }
    const cloud = readStoredCloudAuth();
    settings.authMode = 'cloud';
    if (cloud) {
      if (typeof cloud.sessionToken === 'string') settings.cloudSessionToken = cloud.sessionToken;
      if (typeof cloud.controlToken === 'string') settings.cloudControlToken = cloud.controlToken;
      if (typeof cloud.userId === 'string') settings.cloudUserId = cloud.userId;
      if (typeof cloud.userName === 'string') settings.cloudUserName = cloud.userName;
      if (typeof cloud.organizationId === 'string') settings.cloudOrganizationId = cloud.organizationId;
      const organizationIds = stringList(cloud.organizationIds);
      if (organizationIds) settings.cloudOrganizationIds = organizationIds;
      if (typeof cloud.expiresAt === 'number' && Number.isFinite(cloud.expiresAt)) settings.cloudExpiresAt = cloud.expiresAt;
    }
    return settings;
  } catch {
    return { relayUrl: '', ownerToken: '' };
  }
}

export function saveConnectionSettings(settings: ConnectionSettings): void {
  //  legacy 契约保持不变:localStorage 直写,失败即抛错。
  try {
    window.localStorage.setItem(RELAY_URL_KEY, settings.relayUrl);
    window.localStorage.setItem(OWNER_TOKEN_KEY, settings.ownerToken);
    if (settings.authMode === 'cloud') {
      window.localStorage.setItem(AUTH_MODE_KEY, 'cloud');
      window.localStorage.setItem(CLOUD_AUTH_KEY, JSON.stringify({
        sessionToken: settings.cloudSessionToken ?? '',
        controlToken: settings.cloudControlToken ?? '',
        userId: settings.cloudUserId ?? '',
        userName: settings.cloudUserName ?? '',
        organizationId: settings.cloudOrganizationId ?? '',
        organizationIds: settings.cloudOrganizationIds ?? [],
        expiresAt: settings.cloudExpiresAt ?? 0,
      }));
    } else {
      window.localStorage.removeItem(AUTH_MODE_KEY);
      window.localStorage.removeItem(CLOUD_AUTH_KEY);
    }
  } catch {
    throw new Error('无法写入 localStorage。请检查浏览器隐私模式或站点存储权限。');
  }
  if (settings.authMode === 'cloud') {
    // 云端账号连接不是桌面 relay Owner Token 凭证,不进入 Relay Profile 簿。
    try {
      const store = readProfileStore();
      if (store.activeId !== null) {
        writeProfileStore({ ...store, activeId: null });
      }
    } catch {
      // 激活指针清理失败不影响云端登录结果。
    }
    return;
  }
  // Wave 2:旧入口保存连接时同步进 Profile 库(best-effort,绝不破坏 legacy 契约):
  // relayUrl 可规范化则 upsert 并激活;非法输入(如缺 scheme 之外的坏值)仅置空激活指针,
  // legacy 两键仍是当前连接的事实源,loadConnectionSettings 行为与旧版完全一致。
  try {
    const profile = upsertRelayProfile({ relayUrl: settings.relayUrl, ownerToken: settings.ownerToken });
    activateProfile(profile.id, { mirrorLegacy: false });
  } catch {
    try {
      const store = readProfileStore();
      if (store.activeId !== null) {
        writeProfileStore({ ...store, activeId: null });
      }
    } catch {
      // 激活指针清理失败不影响 legacy 保存结果。
    }
  }
}

export function clearConnectionSettings(): void {
  storageRemove(RELAY_URL_KEY);
  storageRemove(OWNER_TOKEN_KEY);
  storageRemove(AUTH_MODE_KEY);
  storageRemove(CLOUD_AUTH_KEY);
  // 仅断开当前连接(切演示模式等场景),Profile 库本身保留。
  try {
    const store = readProfileStore();
    if (store.activeId !== null) {
      writeProfileStore({ ...store, activeId: null });
    }
  } catch {
    // 清除失败不影响界面重置。
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * Wave 2:多 Relay Profile 库(SA-13)。
 * 键 yanhuo-remote-v2.relayProfiles.v1,JSON 结构:
 *   { "version": 1, "activeId": "<id|null>", "profiles": [ RelayProfile ] }
 *
 * 与 legacy 两键的关系:
 *   - legacy 两键 = "当前连接"事实源,现有 App 无需改动即可工作;
 *   - Profile 库 = 凭证簿 + activeId 指针;激活(selectRelayProfile)时把
 *     凭证镜像进 legacy 两键,loadConnectionSettings 随之返回所选 Profile;
 *   - upsert 以规范化 relayUrl 为自然键去重(重扫同一台 Relay 的绑定码
 *     只刷新 token/name,不产生重复条目);
 *   - clearConnectionSettings(切演示模式)只断开连接,绝不清库;
 *     clearAllRemoteCredentials 才是一键清除全部本地凭据的核选项。
 * ═══════════════════════════════════════════════════════════════════════ */

const PROFILES_KEY = 'yanhuo-remote-v2.relayProfiles.v1';

/** Relay Profile:一套可复用的 Relay 连接凭证。 */
export interface RelayProfile {
  /** 稳定随机 id(创建时生成,不随编辑变化)。 */
  id: string;
  /** 显示名(可空串,UI 层可回落到 host 派生名)。 */
  name: string;
  /** 规范化后的绝对 http/https URL:无尾 slash、无 userinfo、无 query/hash。 */
  relayUrl: string;
  /** Owner Token(存储前已 trim)。 */
  ownerToken: string;
  /** 创建时间(ms epoch)。 */
  createdAt: number;
  /** 最近一次编辑时间(ms epoch)。 */
  updatedAt: number;
  /** 最近一次激活/使用时间(ms epoch);0 表示从未使用。 */
  lastUsedAt: number;
}

/** upsertRelayProfile 的入参;id 缺省 = 新建(按 relayUrl 去重)。 */
export interface RelayProfileInput {
  /** 传 id 则更新该 Profile;id 不存在会抛错。 */
  id?: string;
  /** 显示名;更新时缺省表示保持原值。 */
  name?: string;
  relayUrl: string;
  ownerToken: string;
}

interface ProfileStore {
  version: 1;
  activeId: string | null;
  profiles: RelayProfile[];
}

function emptyProfileStore(): ProfileStore {
  return { version: 1, activeId: null, profiles: [] };
}

function createProfileId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `prof-${crypto.randomUUID()}`;
  }
  return `prof-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isValidProfile(value: unknown): value is RelayProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    typeof record.name === 'string' &&
    typeof record.relayUrl === 'string' &&
    record.relayUrl.length > 0 &&
    typeof record.ownerToken === 'string' &&
    record.ownerToken.length > 0 &&
    typeof record.createdAt === 'number' &&
    typeof record.updatedAt === 'number' &&
    typeof record.lastUsedAt === 'number'
  );
}

/**
 * 读取 Profile 库;键缺失/结构非法时返回空库(内存态语义,绝不抛错)。
 * 首次读取时懒迁移:无库但 legacy 两键齐备且可规范化 → 合成一个 Profile
 * 并置为激活(老用户升级后,既有连接自动出现在凭证簿中)。
 */
function readProfileStore(): ProfileStore {
  const raw = storageGet(PROFILES_KEY);
  if (raw === null) {
    return migrateLegacyProfile() ?? emptyProfileStore();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyProfileStore();
    }
    const record = parsed as Record<string, unknown>;
    const profiles = Array.isArray(record.profiles) ? record.profiles.filter(isValidProfile) : [];
    const activeId =
      typeof record.activeId === 'string' && profiles.some((profile) => profile.id === record.activeId)
        ? record.activeId
        : null;
    return { version: 1, activeId, profiles };
  } catch {
    return emptyProfileStore();
  }
}

/** legacy 两键 → Profile 的一次性懒迁移;数据不齐或 relayUrl 不可规范化时放弃。 */
function migrateLegacyProfile(): ProfileStore | null {
  try {
    const relayUrl = storageGet(RELAY_URL_KEY) ?? '';
    const ownerToken = storageGet(OWNER_TOKEN_KEY) ?? '';
    if (!relayUrl.trim() || !ownerToken.trim()) {
      return null;
    }
    const normalized = normalizeRelayUrl(relayUrl);
    const now = Date.now();
    const profile: RelayProfile = {
      id: createProfileId(),
      name: new URL(normalized).host,
      relayUrl: normalized,
      ownerToken: ownerToken.trim(),
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    };
    const store: ProfileStore = { version: 1, activeId: profile.id, profiles: [profile] };
    writeProfileStore(store);
    return store;
  } catch {
    return null;
  }
}

/** 写 Profile 库;localStorage 不可用时经 shim 降级为内存态,不抛错。 */
function writeProfileStore(store: ProfileStore): void {
  try {
    storageSet(PROFILES_KEY, JSON.stringify(store));
  } catch {
    // 序列化失败等极端场景静默降级(内存态语义)。
  }
}

function copyProfile(profile: RelayProfile): RelayProfile {
  return { ...profile };
}

/** 激活/停用 Profile 的内部实现;mirrorLegacy 控制是否同步 legacy 两键。 */
function activateProfile(id: string | null, options: { mirrorLegacy: boolean }): RelayProfile | null {
  const store = readProfileStore();
  if (id === null) {
    writeProfileStore({ ...store, activeId: null });
    if (options.mirrorLegacy) {
      storageRemove(RELAY_URL_KEY);
      storageRemove(OWNER_TOKEN_KEY);
    }
    return null;
  }
  const profile = store.profiles.find((item) => item.id === id);
  if (!profile) {
    throw new Error('未找到指定的 Relay Profile。');
  }
  const now = Date.now();
  const next: RelayProfile = { ...profile, lastUsedAt: now };
  writeProfileStore({
    ...store,
    activeId: id,
    profiles: store.profiles.map((item) => (item.id === id ? next : item)),
  });
  if (options.mirrorLegacy) {
    storageSet(RELAY_URL_KEY, next.relayUrl);
    storageSet(OWNER_TOKEN_KEY, next.ownerToken);
  }
  return copyProfile(next);
}

/**
 * 列出全部 Profile。返回副本,按最近使用排序
 * (lastUsedAt 降序,并列时 createdAt 降序;UI 层可自行重排)。
 */
export function listRelayProfiles(): RelayProfile[] {
  const store = readProfileStore();
  return store.profiles
    .map(copyProfile)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.createdAt - a.createdAt);
}

/**
 * 新建或更新 Profile。
 * - relayUrl 经 normalizeRelayUrl 规范化(绝对 http/https、无尾 slash、
 *   拒绝 userinfo/query/hash);ownerToken trim 且必须非空;两者非法即抛错。
 * - 不传 id:按规范化 relayUrl 自然键去重 —— 命中已有条目则刷新其
 *   token/name 而非新建重复条目(重扫同一台 Relay 绑定码的场景)。
 * - 传 id:更新该 Profile;id 不存在抛错;改 relayUrl 撞上其他条目也抛错。
 * - 本函数只写库,不改变激活状态;激活走 selectRelayProfile。
 */
export function upsertRelayProfile(input: RelayProfileInput): RelayProfile {
  const relayUrl = normalizeRelayUrl(input.relayUrl);
  const ownerToken = input.ownerToken.trim();
  if (!ownerToken) {
    throw new Error('Owner Token 不能为空。');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : undefined;

  const store = readProfileStore();
  const now = Date.now();
  let nextProfile: RelayProfile;
  let nextProfiles: RelayProfile[];

  if (input.id !== undefined) {
    const existing = store.profiles.find((item) => item.id === input.id);
    if (!existing) {
      throw new Error('未找到指定的 Relay Profile。');
    }
    const collision = store.profiles.find((item) => item.id !== input.id && item.relayUrl === relayUrl);
    if (collision) {
      throw new Error('另一个 Relay Profile 已使用该地址。');
    }
    nextProfile = {
      ...existing,
      name: name === undefined ? existing.name : name,
      relayUrl,
      ownerToken,
      updatedAt: now,
    };
    nextProfiles = store.profiles.map((item) => (item.id === input.id ? nextProfile : item));
  } else {
    const duplicate = store.profiles.find((item) => item.relayUrl === relayUrl);
    if (duplicate) {
      nextProfile = {
        ...duplicate,
        name: name === undefined || name === '' ? duplicate.name : name,
        ownerToken,
        updatedAt: now,
      };
      nextProfiles = store.profiles.map((item) => (item.id === duplicate.id ? nextProfile : item));
    } else {
      nextProfile = {
        id: createProfileId(),
        name: name ?? '',
        relayUrl,
        ownerToken,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: 0,
      };
      nextProfiles = [...store.profiles, nextProfile];
    }
  }

  writeProfileStore({ ...store, profiles: nextProfiles });
  return copyProfile(nextProfile);
}

/**
 * 删除 Profile。删除当前激活的 Profile 视同断开该连接:
 * activeId 置空并清掉 legacy 两键(凭证已删除,不应继续镜像);
 * 不影响其他 Profile,也不触碰草稿/游标/列表 UI 等非凭证数据。
 */
export function removeRelayProfile(id: string): void {
  const store = readProfileStore();
  const remaining = store.profiles.filter((item) => item.id !== id);
  if (remaining.length === store.profiles.length) {
    return;
  }
  const wasActive = store.activeId === id;
  writeProfileStore({ ...store, activeId: wasActive ? null : store.activeId, profiles: remaining });
  if (wasActive) {
    storageRemove(RELAY_URL_KEY);
    storageRemove(OWNER_TOKEN_KEY);
  }
}

/**
 * 激活指定 Profile:置 activeId、刷新 lastUsedAt,并把凭证镜像进
 * legacy 两键 —— 现有 App 的 loadConnectionSettings 随即返回该 Profile,
 * 无需改动即可接管连接。id 不存在抛错;传 null 表示断开(停用激活并
 * 清掉 legacy 两键,库本身保留)。返回激活后的 Profile 副本(null 输入返回 null)。
 */
export function selectRelayProfile(id: string | null): RelayProfile | null {
  return activateProfile(id, { mirrorLegacy: true });
}

/** 当前激活的 Profile 副本;无激活项返回 null。 */
export function getActiveRelayProfile(): RelayProfile | null {
  const store = readProfileStore();
  if (store.activeId === null) {
    return null;
  }
  const profile = store.profiles.find((item) => item.id === store.activeId);
  return profile ? copyProfile(profile) : null;
}

/**
 * 一键清除全部本地凭据(核选项):
 * - 清空 Profile 库与 legacy owner token/relayUrl 两键;
 * - 剥离 URL 上残留的 #connect= 连接 hash(token 不得滞留);
 * - 绝不清草稿、列表 UI、游标、最近目录等非凭证数据(cursor 不含密码)。
 */
export function clearAllRemoteCredentials(): void {
  storageRemove(PROFILES_KEY);
  storageRemove(RELAY_URL_KEY);
  storageRemove(OWNER_TOKEN_KEY);
  storageRemove(AUTH_MODE_KEY);
  storageRemove(CLOUD_AUTH_KEY);
  stripConnectHash();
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

/* ═══════════════════════════════════════════════════════════════════════
 * P1-8:上次创建成功的工作目录。NewSessionSheet 以此作为初始值,
 * 不再硬编码假 CWD;留空时 hostd 回落宿主家目录。
 * ═══════════════════════════════════════════════════════════════════════ */

const LAST_CWD_KEY = 'yanhuo-remote-v2.lastCwd';

export function loadLastCwd(): string {
  try {
    return window.localStorage.getItem(LAST_CWD_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveLastCwd(cwd: string): void {
  try {
    if (cwd) {
      window.localStorage.setItem(LAST_CWD_KEY, cwd);
    }
  } catch {
    // 记忆失败不影响创建流程。
  }
}
