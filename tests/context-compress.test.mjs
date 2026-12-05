import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GHOST_EXT_KEY,
  GHOST_POOL_KEY,
  clearGhostSummary,
  getGhostId,
  getGhostSummary,
  injectGhostSummariesIntoChat,
  migrateDeletedGhostAnchors,
  putGhostSummaryToPool,
  resetGhostAnchors,
  setGhostIdOnMessage,
  syncGhostAnchors,
} from '../modules/context-compress/ghost.js';
import {
  countHistoryTokens,
  countUserTurns,
  findLastSummaryIndex,
} from '../modules/context-compress/compress.js';

function makeMsg(mes, { is_user = false, is_system = false, swipe_id = 0 } = {}) {
  return {
    name: is_user ? 'User' : 'Alice',
    is_user,
    is_system,
    mes,
    swipe_id,
    swipes: [mes],
    swipe_info: [{ extra: {} }],
    extra: {},
  };
}

test('ghost.js：幽灵摘要池存取、swipe_info 同步与清理不残留空对象', () => {
  const stCtx = { chatMetadata: {} };
  const msg = makeMsg('原始消息');

  const gid = putGhostSummaryToPool({ text: '摘要内容 A', role: 'assistant', ts: 1700000000000 }, stCtx);
  assert.ok(gid);
  assert.ok(stCtx.chatMetadata[GHOST_POOL_KEY][gid]);

  setGhostIdOnMessage(msg, gid);
  assert.equal(getGhostId(msg), gid);
  assert.equal(msg.extra[GHOST_EXT_KEY].ghostId, gid);
  assert.equal(msg.swipe_info[0].extra[GHOST_EXT_KEY].ghostId, gid);

  const summary = getGhostSummary(msg, stCtx);
  assert.deepEqual(summary, {
    id: gid,
    text: '摘要内容 A',
    role: 'assistant',
    ts: 1700000000000,
  });

  clearGhostSummary(msg);
  assert.equal(getGhostId(msg), null);
  assert.equal(msg.extra[GHOST_EXT_KEY], undefined);
  assert.equal(msg.swipe_info[0].extra[GHOST_EXT_KEY], undefined);
});

test('injectGhostSummariesIntoChat：多锚点从后往前 splice，1:1 对齐在各自锚点楼层之后', () => {
  const stCtx = {
    name1: 'Player',
    name2: 'Narrator',
    chatMetadata: {},
  };
  const m0 = makeMsg('M0', { is_user: true });
  const m1 = makeMsg('M1', { is_user: false });
  const m2 = makeMsg('M2', { is_user: true });
  const m3 = makeMsg('M3', { is_user: false });

  const g0 = putGhostSummaryToPool({ text: '第一段摘要', role: 'assistant', ts: 1000 }, stCtx);
  const g2 = putGhostSummaryToPool({ text: '第二段摘要', role: 'user', ts: 2000 }, stCtx);
  setGhostIdOnMessage(m0, g0);
  setGhostIdOnMessage(m2, g2);

  const chatCopy = [m0, m1, m2, m3];
  injectGhostSummariesIntoChat(chatCopy, stCtx);

  assert.deepEqual(
    chatCopy.map(m => m.mes),
    ['M0', '第一段摘要', 'M1', 'M2', '第二段摘要', 'M3'],
  );
  assert.equal(chatCopy[1].is_user, false);
  assert.equal(chatCopy[1].name, 'Narrator');
  assert.equal(chatCopy[1].extra[GHOST_EXT_KEY].isGhostInjected, true);
  assert.equal(chatCopy[4].is_user, true);
  assert.equal(chatCopy[4].name, 'Player');
});

test('migrateDeletedGhostAnchors：删除中间/首层锚点自动顺延，前层已有摘要时按序合并', async () => {
  resetGhostAnchors();
  try {
    // 场景 1：删除中间锚点 -> 顺延到前一层并保存
    let saveCalls = 0;
    const m0 = makeMsg('M0');
    const m1 = makeMsg('M1');
    const m2 = makeMsg('M2');
    const stCtx = {
      chatId: 'chat_1',
      chat: [m0, m1, m2],
      chatMetadata: {},
      saveChat: async () => {
        saveCalls++;
      },
    };
    const g1 = putGhostSummaryToPool({ text: '摘要1', role: 'assistant', ts: 1000 }, stCtx);
    setGhostIdOnMessage(m1, g1);
    syncGhostAnchors(stCtx);

    stCtx.chat.splice(1, 1); // 删除 m1
    const migrated1 = await migrateDeletedGhostAnchors(stCtx);
    assert.equal(migrated1, true);
    assert.equal(getGhostId(m0), g1);
    assert.equal(saveCalls, 1);

    // 场景 2：删除第 0 层锚点 -> 落到新的第 0 层 (原 m2)
    stCtx.chat.splice(0, 1);
    const migrated2 = await migrateDeletedGhostAnchors(stCtx);
    assert.equal(migrated2, true);
    assert.equal(getGhostId(m2), g1);
    assert.equal(saveCalls, 2);

    // 场景 3：前一层已有更早摘要，删除后一层锚点 -> 合并为新条目，不丢失旧摘要
    const a0 = makeMsg('A0');
    const a1 = makeMsg('A1');
    const stCtx2 = {
      chatId: 'chat_2',
      chat: [a0, a1],
      chatMetadata: {},
      saveChat: async () => {
        saveCalls++;
      },
    };
    const ga0 = putGhostSummaryToPool({ text: '早期摘要', role: 'assistant', ts: 1000 }, stCtx2);
    const ga1 = putGhostSummaryToPool({ text: '后续摘要', role: 'assistant', ts: 2000 }, stCtx2);
    setGhostIdOnMessage(a0, ga0);
    setGhostIdOnMessage(a1, ga1);
    syncGhostAnchors(stCtx2);

    stCtx2.chat.splice(1, 1); // 删除 a1
    const migrated3 = await migrateDeletedGhostAnchors(stCtx2);
    assert.equal(migrated3, true);
    const merged = getGhostSummary(a0, stCtx2);
    assert.ok(merged);
    assert.notEqual(merged.id, ga0);
    assert.notEqual(merged.id, ga1);
    assert.equal(merged.text, '早期摘要\n\n后续摘要');

    // 场景 4：切换聊天（chatId 变化）后不应误迁移
    const stCtx3 = {
      chatId: 'chat_other',
      chat: [makeMsg('Other')],
      chatMetadata: stCtx2.chatMetadata,
      saveChat: async () => {
        saveCalls++;
      },
    };
    const migrated4 = await migrateDeletedGhostAnchors(stCtx3);
    assert.equal(migrated4, false);
  } finally {
    resetGhostAnchors();
  }
});

test('compress.js：findLastSummaryIndex、countUserTurns 与 countHistoryTokens 计数边界', async () => {
  const m0 = makeMsg('开场', { is_user: false });
  const m1 = makeMsg('问题1', { is_user: true });
  const m2 = makeMsg('回答1', { is_user: false });
  const m3 = makeMsg('隐藏消息', { is_user: true, is_system: true });
  const m4 = makeMsg('问题2', { is_user: true });
  const m5 = makeMsg('   ', { is_user: false }); // 空白 AI 回复不计一轮
  const m6 = makeMsg('回答2', { is_user: false });
  const m7 = makeMsg('问题3（尚未回复）', { is_user: true });

  const stCtx = {
    chat: [m0, m1, m2, m3, m4, m5, m6, m7],
    chatMetadata: {},
    getTokenCountAsync: async text => text.length,
  };

  assert.equal(findLastSummaryIndex(stCtx.chat, stCtx), -1);
  assert.equal(countUserTurns(stCtx), 2);

  // 在 m2 挂上幽灵摘要后，仅统计 m2 之后的新轮次（m4+m6 = 1 轮）
  const gid = putGhostSummaryToPool({ text: '前情提要', role: 'assistant' }, stCtx);
  setGhostIdOnMessage(m2, gid);
  assert.equal(findLastSummaryIndex(stCtx.chat, stCtx), 2);
  assert.equal(countUserTurns(stCtx), 1);

  // countHistoryTokens 只统计摘要之后且非 is_system 的消息（m4, m5, m6, m7）
  const expectedText = ['问题2', '   ', '回答2', '问题3（尚未回复）'].join('\n\n');
  assert.equal(await countHistoryTokens(stCtx), expectedText.length);

  // token 计数函数抛错时，退回字符估算 Math.ceil(len / 3.5)
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    stCtx.getTokenCountAsync = async () => {
      throw new Error('tokenizer unavailable');
    };
    assert.equal(await countHistoryTokens(stCtx), Math.ceil(expectedText.length / 3.5));
  } finally {
    console.warn = origWarn;
  }
});
