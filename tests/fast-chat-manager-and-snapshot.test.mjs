import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeSignature,
  getCached,
  markCacheStale,
  normalizeChatItem,
  parseTimestampMs,
  setCached,
  truncatePreview,
} from '../modules/fast-chat-manager/cache.js';
import { selectCharacterById } from '../core/st-bridge.js';
import {
  applyWorldbookSnapshot,
  collectWorldbookEntryStates,
  findCharacterIndex,
  parseSavedEntryState,
  switchCharacter,
} from '../modules/snapshot-manager/worldbook.js';
import {
  buildBackupPayload,
  buildSavedSnapshot,
  characterBadges,
  connectionBadges,
  mergeById,
  parseImportBackup,
  upsertById,
  worldbookBadges,
} from '../modules/snapshot-manager/snapshot-ops.js';

function createMockLocalStorage() {
  const store = new Map();
  return {
    store,
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
}

test('fast-chat-manager/cache：规范化、时间戳解析、截断与签名计算', () => {
  const longText = 'x'.repeat(450);
  const truncated = truncatePreview(longText);
  assert.equal(truncated.startsWith('...'), true);
  assert.equal(truncated.length, 403);
  assert.equal(truncatePreview('短文本'), '短文本');

  const tsNum = parseTimestampMs(1700000000000, () => null);
  assert.equal(tsNum, 1700000000000);

  const tsMoment = parseTimestampMs('2026-01-01', () => ({ valueOf: () => 1767225600000 }));
  assert.equal(tsMoment, 1767225600000);

  const tsFallback = parseTimestampMs('2026-01-02T00:00:00.000Z', () => {
    throw new Error('moment error');
  });
  assert.equal(tsFallback, Date.parse('2026-01-02T00:00:00.000Z'));
  assert.equal(parseTimestampMs('invalid-date', () => null), 0);

  const item = normalizeChatItem(
    {
      file_id: 'chat_01.jsonl',
      file_size: '12 KB',
      chat_items: 42,
      last_mes: 1700000000000,
      mes: '最后一条消息',
    },
    () => null,
  );
  assert.deepEqual(item, {
    file_name: 'chat_01',
    file_size: '12 KB',
    message_count: 42,
    last_mes: 1700000000000,
    preview_message: '最后一条消息',
    sortTs: 1700000000000,
  });
  assert.equal(normalizeChatItem({ file_name: '' }, () => null), null);

  assert.equal(computeSignature([]), '0');
  assert.equal(computeSignature([item]), '1:chat_01|42|12 KB|1700000000000;');
});

test('fast-chat-manager/cache：降序排序、stale 标记、localStorage 恢复与 LRU 淘汰（上限 20 个键）', () => {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const mockLS = createMockLocalStorage();
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLS,
    configurable: true,
    writable: true,
  });

  try {
    const entry = setCached('char:alpha', [
      { file_name: 'old', message_count: 1, file_size: '1B', sortTs: 100 },
      { file_name: 'new', message_count: 2, file_size: '2B', sortTs: 500 },
    ]);
    assert.deepEqual(
      entry.items.map(i => i.file_name),
      ['new', 'old'],
    );
    assert.equal(entry.stale, false);

    markCacheStale('char:alpha');
    assert.equal(getCached('char:alpha').stale, true);

    // 预置一个仅存于 localStorage 的键，首次 getCached 应自动恢复并标记 stale: true
    mockLS.setItem(
      'fcm_chat_cache_v1:char:from_ls',
      JSON.stringify({
        ts: 12345,
        items: [{ file_name: 'persisted', message_count: 3, file_size: '3B', sortTs: 300 }],
      }),
    );
    const restored = getCached('char:from_ls');
    assert.ok(restored);
    assert.equal(restored.stale, true);
    assert.equal(restored.items[0].file_name, 'persisted');

    // 连续写入 22 个键，验证 localStorage 中最早的键被 LRU 淘汰
    for (let i = 0; i < 22; i++) {
      setCached(`char:lru_${i}`, [{ file_name: `f${i}`, message_count: 1, file_size: '1B', sortTs: i }]);
    }
    assert.equal(mockLS.getItem('fcm_chat_cache_v1:char:lru_0'), null);
    assert.equal(mockLS.getItem('fcm_chat_cache_v1:char:lru_1'), null);
    assert.notEqual(mockLS.getItem('fcm_chat_cache_v1:char:lru_21'), null);
  } finally {
    if (prevDesc) {
      Object.defineProperty(globalThis, 'localStorage', prevDesc);
    } else {
      delete globalThis.localStorage;
    }
  }
});

test('snapshot-manager/worldbook：parseSavedEntryState 兼容旧版 boolean 与新版策略对象', () => {
  assert.deepEqual(parseSavedEntryState(true), { enabled: true });
  assert.deepEqual(parseSavedEntryState(false), { enabled: false });
  assert.deepEqual(parseSavedEntryState({ enabled: true, strategy: 'constant' }), {
    enabled: true,
    strategy: 'constant',
  });
  assert.deepEqual(parseSavedEntryState({ enabled: false, strategy: 'invalid_mode' }), {
    enabled: false,
  });
  assert.deepEqual(parseSavedEntryState(null), {});
});

test('snapshot-manager/worldbook：collectWorldbookEntryStates 与 applyWorldbookSnapshot', async () => {
  const prevST = globalThis.SillyTavern;
  const prevJq = globalThis.$;

  const worldInfoStore = {
    BookA: {
      entries: {
        '0': { uid: 0, disable: false, constant: true, selective: false, vectorized: false },
        '1': { uid: 1, disable: true, constant: false, selective: false, vectorized: true },
        bad: { disable: false }, // 缺少 uid 应忽略
      },
    },
    BookB: {
      entries: {
        '10': { uid: 10, disable: false, constant: false, selective: true, vectorized: false },
      },
    },
    BookEmpty: {
      entries: {
        '20': { uid: 20, disable: true, constant: false, selective: true, vectorized: false },
      },
    },
  };

  const savedBooks = [];
  const reloadedBooks = [];
  let selectedIndices = null;

  globalThis.$ = () => ({
    val: v => {
      selectedIndices = v;
      return { trigger: () => {} };
    },
  });
  globalThis.SillyTavern = {
    getContext: () => ({
      getWorldInfoNames: () => ['BookA', 'BookB', 'BookEmpty'],
      loadWorldInfo: async name => worldInfoStore[name],
      saveWorldInfo: async (name, data, immediate) => {
        savedBooks.push({ name, immediate });
      },
      reloadWorldInfoEditor: name => reloadedBooks.push(name),
    }),
  };

  try {
    // 白名单收集：仅记录已启用条目；全禁用的世界书仍保留空映射以便恢复时拦截新增条目
    const collected = await collectWorldbookEntryStates(['BookA', 'BookEmpty', 'MissingBook'], ['BookA', 'BookB', 'BookEmpty']);
    assert.deepEqual(collected, {
      BookA: {
        0: { enabled: true, strategy: 'constant' },
      },
      BookEmpty: {},
    });

    // 模拟拍照后在 BookA 和 BookEmpty 各自新建启用条目，并关闭原启用条目 0、开启原禁用条目 1
    worldInfoStore.BookA.entries['0'].disable = true;
    worldInfoStore.BookA.entries['1'].disable = false;
    worldInfoStore.BookA.entries['2'] = { uid: 2, disable: false, constant: false, selective: true, vectorized: false };
    worldInfoStore.BookEmpty.entries['21'] = { uid: 21, disable: false, constant: true, selective: false, vectorized: false };

    const whitelistRes = await applyWorldbookSnapshot(
      {
        global: ['BookA', 'BookEmpty'],
        recordEntries: true,
        entryStates: collected,
      },
      ['BookA', 'BookB', 'BookEmpty'],
    );

    assert.deepEqual(selectedIndices, ['0', '2']);
    assert.deepEqual(whitelistRes, { changedEntries: 4, missing: [] });
    assert.equal(worldInfoStore.BookA.entries['0'].disable, false);
    assert.equal(worldInfoStore.BookA.entries['0'].constant, true);
    assert.equal(worldInfoStore.BookA.entries['1'].disable, true);
    assert.equal(worldInfoStore.BookA.entries['2'].disable, true);
    assert.equal(worldInfoStore.BookEmpty.entries['20'].disable, true);
    assert.equal(worldInfoStore.BookEmpty.entries['21'].disable, true);

    // 兼容历史快照（显式 enabled: false / boolean），且未记录的新增条目 2 同样按黑名单禁用
    savedBooks.length = 0;
    reloadedBooks.length = 0;
    worldInfoStore.BookA.entries['2'].disable = false;
    const res = await applyWorldbookSnapshot(
      {
        global: ['BookA', 'GhostBook'],
        recordEntries: true,
        entryStates: {
          BookA: {
            0: { enabled: false, strategy: 'selective' },
            1: true, // 旧版 boolean 兼容：仅改 enabled，保持原 vectorized 策略
          },
          BookB: {
            10: { enabled: true, strategy: 'selective' }, // 与现状一致，无变化
          },
        },
      },
      ['BookA', 'BookB', 'BookEmpty'],
    );

    assert.deepEqual(selectedIndices, ['0']);
    assert.deepEqual(res, { changedEntries: 3, missing: ['GhostBook'] });
    assert.deepEqual(savedBooks, [{ name: 'BookA', immediate: true }]);
    assert.deepEqual(reloadedBooks, ['BookA']);

    // 验证 BookA 条目状态确实被更新，未记录条目 2 已被禁用
    assert.equal(worldInfoStore.BookA.entries['0'].disable, true);
    assert.equal(worldInfoStore.BookA.entries['0'].constant, false);
    assert.equal(worldInfoStore.BookA.entries['0'].selective, true);
    assert.equal(worldInfoStore.BookA.entries['1'].disable, false);
    assert.equal(worldInfoStore.BookA.entries['1'].vectorized, true);
    assert.equal(worldInfoStore.BookA.entries['2'].disable, true);
  } finally {
    globalThis.SillyTavern = prevST;
    globalThis.$ = prevJq;
  }
});

test('snapshot-manager/worldbook：findCharacterIndex（avatar 优先）与 switchCharacter 状态分支', async () => {
  const prevST = globalThis.SillyTavern;
  const prevDoc = globalThis.document;
  const switchedCalls = [];
  const dataset = {};
  const state = {
    groupId: null,
    characterId: 0,
    characters: [
      { name: 'Alice', avatar: 'alice_v1.png' },
      { name: 'Alice', avatar: 'alice_v2.png' },
    ],
    selectCharacterById: async (id, opts) => {
      switchedCalls.push({ id, opts });
    },
  };

  globalThis.SillyTavern = { getContext: () => state };
  globalThis.document = {
    body: { dataset },
    getElementById: () => null,
  };
  try {
    // 同名角色按 avatar 优先定位到索引 1
    assert.equal(findCharacterIndex('Alice', 'alice_v2.png'), 1);
    assert.equal(findCharacterIndex('Alice', 'unknown.png'), 0);
    assert.equal(findCharacterIndex('Nobody', ''), -1);

    assert.equal(await switchCharacter('Nobody', ''), 'missing');
    assert.equal(await switchCharacter('Alice', 'alice_v1.png'), 'already');

    // 原生忙碌时返回 busy
    dataset.generating = 'true';
    assert.equal(await switchCharacter('Alice', 'alice_v2.png'), 'busy');

    // 空闲时正常切换并传 switchMenu: false
    delete dataset.generating;
    assert.equal(await switchCharacter('Alice', 'alice_v2.png'), 'switched');
    assert.deepEqual(switchedCalls, [{ id: '1', opts: { switchMenu: false } }]);
  } finally {
    globalThis.SillyTavern = prevST;
    globalThis.document = prevDoc;
  }
});

test('core/st-bridge：selectCharacterById 切换成功后同步 active_character 并持久化设置', async () => {
  const prevST = globalThis.SillyTavern;
  const activeCharCalls = [];
  const activeGroupCalls = [];
  let saveCalls = 0;
  let shouldSwitch = true;

  const state = {
    groupId: 'grp-1',
    characterId: 0,
    characters: [
      { name: 'Alice', avatar: 'alice.png' },
      { name: 'Bob', avatar: 'bob.png' },
    ],
    selectCharacterById: async id => {
      if (!shouldSwitch) return;
      state.groupId = null;
      state.characterId = Number(id);
    },
    saveSettingsDebounced: () => {
      saveCalls += 1;
    },
  };

  const loadNative = async () => ({
    setActiveCharacter: key => activeCharCalls.push(key),
    setActiveGroup: key => activeGroupCalls.push(key),
  });

  globalThis.SillyTavern = { getContext: () => state };
  try {
    // 宿主拒绝切换时，不覆盖 active_character
    shouldSwitch = false;
    assert.equal(await selectCharacterById('1', { switchMenu: false }, { loadNative }), false);
    assert.deepEqual(activeCharCalls, []);
    assert.equal(saveCalls, 0);

    // 正常切换成功后，同步 active_character、清空 active_group 并触发防抖保存
    shouldSwitch = true;
    assert.equal(await selectCharacterById('1', { switchMenu: false }, { loadNative }), true);
    assert.deepEqual(activeCharCalls, ['bob.png']);
    assert.deepEqual(activeGroupCalls, [null]);
    assert.equal(saveCalls, 1);
  } finally {
    globalThis.SillyTavern = prevST;
  }
});

test('snapshot-manager/snapshot-ops：徽章生成、保存构造、集合合并与导入备份校验', () => {
  const wbBadges = worldbookBadges({ global: ['A', 'B'], recordEntries: true, entryStates: { A: {} } });
  assert.deepEqual(
    wbBadges.map(b => b.label),
    ['全局 2 本', '含条目状态 · 1 本'],
  );

  const connBadges = connectionBadges(
    { connectionProfileName: 'DeepSeek', recordWorldbooks: false },
    { checkConnection: name => name === 'DeepSeek' },
  );
  assert.equal(connBadges[0].variant, 'conn');
  assert.equal(connBadges[1].label, '仅切换预设');

  const charBadges = characterBadges(
    { characterName: 'Alice', characterAvatar: 'a.png', recordConnection: false, recordWorldbooks: false },
    { checkCharacter: () => true, checkConnection: () => false },
  );
  assert.deepEqual(
    charBadges.map(b => b.label),
    ['角色: Alice', '仅切换角色'],
  );

  const saved = buildSavedSnapshot(
    {
      kind: 'worldbook',
      isUpdate: false,
      name: '  预设1 ',
      defaultName: '默认',
      currentGlobal: ['Book1'],
      recordEntries: true,
    },
    { Book1: { 0: { enabled: true } } },
    1000,
  );
  assert.equal(saved.collectionKey, 'worldbookPresets');
  assert.equal(saved.item.name, '预设1');
  const list = [];
  upsertById(list, saved.item, false);
  assert.equal(list.length, 1);

  const backup = buildBackupPayload({
    worldbookPresets: list,
    connectionSnapshots: [{ id: 'c1', name: 'C1' }],
    characterSnapshots: [],
  });
  const parsed = parseImportBackup(JSON.stringify(backup), {
    worldbookPresets: [{ id: saved.item.id }],
    connectionSnapshots: [],
    characterSnapshots: [],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.includes('新增全局世界书 0 个、连接预设 1 个'), true);
  assert.equal(parseImportBackup('{bad', { worldbookPresets: [], connectionSnapshots: [], characterSnapshots: [] }).ok, false);

  const merged = mergeById(
    [{ id: '1', name: 'old' }],
    [
      { id: '1', name: 'new' },
      { id: '2', name: 'add' },
    ],
  );
  assert.deepEqual(merged, [
    { id: '1', name: 'new' },
    { id: '2', name: 'add' },
  ]);
});
