import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllRemoteCredentials,
  clearConnectionSettings,
  getActiveRelayProfile,
  listRelayProfiles,
  loadConnectionSettings,
  loadCursor,
  loadDraft,
  loadLastCwd,
  loadSessionListUi,
  removeRelayProfile,
  saveConnectionSettings,
  saveCursor,
  saveDraft,
  saveLastCwd,
  saveSessionListUi,
  selectRelayProfile,
  upsertRelayProfile,
} from './storage';

const RELAY_KEY = 'yanhuo-remote-v2.relayUrl';
const TOKEN_KEY = 'yanhuo-remote-v2.ownerToken';
const PROFILES_KEY = 'yanhuo-remote-v2.relayProfiles.v1';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('legacy 连接设置(签名与行为不变)', () => {
  it('save/load/clear 回环', () => {
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
    saveConnectionSettings({ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'tok-1' });
    expect(loadConnectionSettings()).toEqual({ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'tok-1' });
    clearConnectionSettings();
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
  });

  it('saveConnectionSettings 同步建 Profile 并激活', () => {
    saveConnectionSettings({ relayUrl: 'http://127.0.0.1:4735', ownerToken: 'tok-1' });
    const profiles = listRelayProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].relayUrl).toBe('http://127.0.0.1:4735');
    expect(profiles[0].ownerToken).toBe('tok-1');
    expect(getActiveRelayProfile()?.id).toBe(profiles[0].id);
  });

  it('saveConnectionSettings 存非法 relayUrl 时 legacy 照旧生效但不建 Profile', () => {
    saveConnectionSettings({ relayUrl: 'ftp://bad-scheme', ownerToken: 'tok-1' });
    // legacy 两键原样保存,loadConnectionSettings 行为与旧版一致
    expect(loadConnectionSettings()).toEqual({ relayUrl: 'ftp://bad-scheme', ownerToken: 'tok-1' });
    expect(listRelayProfiles()).toHaveLength(0);
    expect(getActiveRelayProfile()).toBeNull();
  });
});

describe('legacy 数据懒迁移', () => {
  it('旧两键齐备时自动合成激活 Profile(relayUrl 规范化、名称取 host)', () => {
    window.localStorage.setItem(RELAY_KEY, 'https://relay.example.com/');
    window.localStorage.setItem(TOKEN_KEY, '  tok-legacy  ');
    const profiles = listRelayProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].relayUrl).toBe('https://relay.example.com');
    expect(profiles[0].ownerToken).toBe('tok-legacy');
    expect(profiles[0].name).toBe('relay.example.com');
    expect(profiles[0].lastUsedAt).toBeGreaterThan(0);
    expect(getActiveRelayProfile()?.id).toBe(profiles[0].id);
    // 迁移是持久的:键已写入
    expect(window.localStorage.getItem(PROFILES_KEY)).toBeTruthy();
  });

  it('legacy 数据不齐(缺 token)时不迁移', () => {
    window.localStorage.setItem(RELAY_KEY, 'http://127.0.0.1:4735');
    expect(listRelayProfiles()).toHaveLength(0);
  });
});

describe('upsertRelayProfile', () => {
  it('新建:规范化 relayUrl、trim token、补齐时间戳', () => {
    const profile = upsertRelayProfile({ relayUrl: 'https://relay.example.com/', ownerToken: '  tok-a  ', name: '  家NAS ' });
    expect(profile.id).toMatch(/^prof-/);
    expect(profile.relayUrl).toBe('https://relay.example.com');
    expect(profile.ownerToken).toBe('tok-a');
    expect(profile.name).toBe('家NAS');
    expect(profile.createdAt).toBeGreaterThan(0);
    expect(profile.updatedAt).toBeGreaterThan(0);
    expect(profile.lastUsedAt).toBe(0);
    expect(listRelayProfiles()).toHaveLength(1);
  });

  it('拒绝 userinfo / 非 http(s) / 空 token', () => {
    expect(() => upsertRelayProfile({ relayUrl: 'http://user:pw@example.com', ownerToken: 't' })).toThrow();
    expect(() => upsertRelayProfile({ relayUrl: 'ftp://example.com', ownerToken: 't' })).toThrow();
    expect(() => upsertRelayProfile({ relayUrl: 'http://example.com', ownerToken: '   ' })).toThrow();
    expect(listRelayProfiles()).toHaveLength(0);
  });

  it('按 relayUrl 自然键去重:同地址 upsert 刷新 token 而非新建', () => {
    const first = upsertRelayProfile({ relayUrl: 'https://relay.example.com', ownerToken: 'tok-1', name: '旧名' });
    const second = upsertRelayProfile({ relayUrl: 'https://relay.example.com/', ownerToken: 'tok-2' });
    expect(second.id).toBe(first.id);
    expect(second.ownerToken).toBe('tok-2');
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
    // 未提供新名时保留旧名
    expect(second.name).toBe('旧名');
    expect(listRelayProfiles()).toHaveLength(1);
  });

  it('按 id 更新;id 不存在或撞地址时抛错', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    const b = upsertRelayProfile({ relayUrl: 'https://b.example.com', ownerToken: 'tok-b' });
    const updated = upsertRelayProfile({ id: a.id, relayUrl: 'https://a2.example.com', ownerToken: 'tok-a2', name: '新名' });
    expect(updated.relayUrl).toBe('https://a2.example.com');
    expect(updated.ownerToken).toBe('tok-a2');
    expect(updated.name).toBe('新名');
    expect(listRelayProfiles()).toHaveLength(2);
    expect(() => upsertRelayProfile({ id: 'prof-missing', relayUrl: 'https://x.example.com', ownerToken: 't' })).toThrow();
    expect(() => upsertRelayProfile({ id: a.id, relayUrl: 'https://b.example.com', ownerToken: 't' })).toThrow();
    expect(b.id).not.toBe(a.id);
  });

  it('upsert 不改变激活状态', () => {
    upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    expect(getActiveRelayProfile()).toBeNull();
  });
});

describe('selectRelayProfile / getActiveRelayProfile', () => {
  it('激活时镜像 legacy 两键并刷新 lastUsedAt', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    upsertRelayProfile({ relayUrl: 'https://b.example.com', ownerToken: 'tok-b' });
    const selected = selectRelayProfile(a.id);
    expect(selected?.id).toBe(a.id);
    expect(selected?.lastUsedAt).toBeGreaterThan(0);
    expect(loadConnectionSettings()).toEqual({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    expect(window.localStorage.getItem(RELAY_KEY)).toBe('https://a.example.com');
    expect(window.localStorage.getItem(TOKEN_KEY)).toBe('tok-a');
    expect(getActiveRelayProfile()?.id).toBe(a.id);
  });

  it('select(null) 断开连接但保留库', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    selectRelayProfile(a.id);
    expect(selectRelayProfile(null)).toBeNull();
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
    expect(getActiveRelayProfile()).toBeNull();
    expect(listRelayProfiles()).toHaveLength(1);
  });

  it('未知 id 抛错', () => {
    expect(() => selectRelayProfile('prof-missing')).toThrow();
  });
});

describe('listRelayProfiles 排序与累积', () => {
  it('按 lastUsedAt 降序(MRU 优先)', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
      vi.setSystemTime(2_000);
      const b = upsertRelayProfile({ relayUrl: 'https://b.example.com', ownerToken: 'tok-b' });
      // 都未使用时:createdAt 新的在前
      expect(listRelayProfiles().map((p) => p.id)).toEqual([b.id, a.id]);
      vi.setSystemTime(3_000);
      selectRelayProfile(a.id);
      // a 被激活过,MRU 排到最前
      expect(listRelayProfiles().map((p) => p.id)).toEqual([a.id, b.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('不同 relay 的多次保存累积为多个 Profile', () => {
    saveConnectionSettings({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    saveConnectionSettings({ relayUrl: 'https://b.example.com', ownerToken: 'tok-b' });
    expect(listRelayProfiles()).toHaveLength(2);
    expect(getActiveRelayProfile()?.relayUrl).toBe('https://b.example.com');
    // 同地址再保存:去重不新增
    saveConnectionSettings({ relayUrl: 'https://a.example.com/', ownerToken: 'tok-a2' });
    expect(listRelayProfiles()).toHaveLength(2);
    expect(getActiveRelayProfile()?.ownerToken).toBe('tok-a2');
  });
});

describe('removeRelayProfile', () => {
  it('删除非激活 Profile 不影响当前连接', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    const b = upsertRelayProfile({ relayUrl: 'https://b.example.com', ownerToken: 'tok-b' });
    selectRelayProfile(a.id);
    removeRelayProfile(b.id);
    expect(listRelayProfiles()).toHaveLength(1);
    expect(loadConnectionSettings()).toEqual({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    expect(getActiveRelayProfile()?.id).toBe(a.id);
  });

  it('删除激活 Profile 视同断开:清 legacy 两键并停用', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    selectRelayProfile(a.id);
    removeRelayProfile(a.id);
    expect(listRelayProfiles()).toHaveLength(0);
    expect(getActiveRelayProfile()).toBeNull();
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
  });

  it('删除不存在的 id 静默无副作用', () => {
    upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    removeRelayProfile('prof-missing');
    expect(listRelayProfiles()).toHaveLength(1);
  });
});

describe('clearConnectionSettings(切演示模式)', () => {
  it('断开连接但保留 Profile 库', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    selectRelayProfile(a.id);
    clearConnectionSettings();
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
    expect(getActiveRelayProfile()).toBeNull();
    expect(listRelayProfiles()).toHaveLength(1);
  });
});

describe('clearAllRemoteCredentials(核选项)', () => {
  it('清 Profile/legacy/连接 hash,但绝不动草稿、列表 UI、游标、最近目录', () => {
    const a = upsertRelayProfile({ relayUrl: 'https://a.example.com', ownerToken: 'tok-a' });
    selectRelayProfile(a.id);
    saveDraft('sess-1', '草稿内容');
    saveCursor('host-1', 'sess-1', 42);
    saveSessionListUi({ pins: { 'sess-1': true }, renames: { 'sess-1': '改名' }, hidden: {} });
    saveLastCwd('C:\\work');
    window.location.hash = '#connect=AAAA';

    clearAllRemoteCredentials();

    expect(listRelayProfiles()).toHaveLength(0);
    expect(getActiveRelayProfile()).toBeNull();
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
    expect(window.localStorage.getItem(RELAY_KEY)).toBeNull();
    expect(window.localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(window.localStorage.getItem(PROFILES_KEY)).toBeNull();
    expect(window.location.hash).toBe('');
    // 非凭证数据全部保留(cursor 不含密码)
    expect(loadDraft('sess-1')).toBe('草稿内容');
    expect(loadCursor('host-1', 'sess-1')).toBe(42);
    expect(loadSessionListUi().renames['sess-1']).toBe('改名');
    expect(loadLastCwd()).toBe('C:\\work');
  });
});

describe('localStorage 不可用时的内存态降级', () => {
  it('Profile API 经内存备份继续工作;legacy save 仍按契约抛错', async () => {
    vi.resetModules();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const fresh = await import('./storage');

    // legacy 契约:写不动即抛错
    expect(() => fresh.saveConnectionSettings({ relayUrl: 'http://x', ownerToken: 't' })).toThrow();

    // Profile API 降级内存态,当次会话内可用
    const profile = fresh.upsertRelayProfile({ relayUrl: 'https://mem.example.com', ownerToken: 'tok-mem' });
    expect(fresh.listRelayProfiles()).toHaveLength(1);
    fresh.selectRelayProfile(profile.id);
    expect(fresh.getActiveRelayProfile()?.id).toBe(profile.id);
    expect(fresh.loadConnectionSettings()).toEqual({ relayUrl: 'https://mem.example.com', ownerToken: 'tok-mem' });
    fresh.clearAllRemoteCredentials();
    expect(fresh.listRelayProfiles()).toHaveLength(0);
    expect(fresh.loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
  });
});
