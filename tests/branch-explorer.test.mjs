import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatBranchTree,
  parseMessageTimestamp,
  BRANCH_TAIL_KEY,
  PREFIX_HIDDEN_KEY,
  PREFIX_GHOSTS_KEY,
} from '../shared/swipe-branch.js';
import {
  compileQuery,
  formatEntryTime,
  searchEntries,
  sortResultItems,
} from '../modules/branch-explorer/search.js';
import {
  QUICK_FILTER_PRESETS,
  applyCompletion,
  buildCompletionCandidates,
  detectActiveCompletion,
  isPresetActiveInQuery,
  toggleQueryToken,
} from '../modules/branch-explorer/query-syntax.js';
import { mergeChatTrees } from '../modules/branch-explorer/chat-loader.js';
import { bus } from '../core/bus.js';
import {
  analyzeMutationImpact,
  buildDetachedChatMessages,
  applyDeleteInChatArray,
  parseDetachedTargetInput,
} from '../modules/branch-explorer/mutations.js';
import {
  handlePendingBranchExplorerJumpOnChatChanged,
  jumpToBranchEntry,
} from '../modules/branch-explorer/jump.js';

function makeNestedChat() {
  return [
    { name: 'Alice', is_user: false, mes: '开场白', swipes: ['开场白'], swipe_id: 0, swipe_info: [{}] },
    { name: 'User', is_user: true, mes: '你好', swipes: ['你好'], swipe_id: 0, swipe_info: [{}] },
    {
      name: 'Alice',
      is_user: false,
      mes: '主线回复 A',
      swipe_id: 0,
      swipes: ['主线回复 A', '分支回复 B（藏着密室线索）', '分支回复 C'],
      swipe_info: [
        { extra: { reasoning: '主线思考过程' } },
        {
          extra: { reasoning: '隐藏思考：钥匙在书架后面' },
          [BRANCH_TAIL_KEY]: [
            { name: 'User', is_user: true, mes: '进入密室看看', swipes: ['进入密室看看'], swipe_id: 0, swipe_info: [{}] },
            {
              name: 'Alice',
              is_user: false,
              mes: '二级分支里的宝箱',
              swipe_id: 0,
              swipes: ['二级分支里的宝箱', '二级分支另一种结局：龙出现了'],
              swipe_info: [{}, {}],
            },
          ],
        },
        {},
      ],
    },
    { name: 'User', is_user: true, mes: '继续主线', swipes: ['继续主线'], swipe_id: 0, swipe_info: [{}] },
  ];
}

function makePrefixChat() {
  return [
    { name: 'Alice', is_user: false, mes: '开场白', swipes: ['开场白'], swipe_id: 0, swipe_info: [{}] },
    { name: 'User', is_user: true, mes: '楼层1', swipes: ['楼层1'], swipe_id: 0, swipe_info: [{}] },
    {
      name: 'Alice',
      is_user: false,
      mes: '楼层2-主线S0',
      swipe_id: 0,
      swipes: ['楼层2-主线S0', '楼层2-分支S1'],
      swipe_info: [
        {},
        {
          [PREFIX_HIDDEN_KEY]: [0, 1],
          [BRANCH_TAIL_KEY]: [
            { name: 'User', is_user: true, mes: '隐藏楼层3', swipes: ['隐藏楼层3'], swipe_id: 0, swipe_info: [{}] },
            {
              name: 'Alice',
              is_user: false,
              mes: '隐藏楼层4-S0',
              swipe_id: 0,
              swipes: ['隐藏楼层4-S0', '隐藏楼层4-S1'],
              swipe_info: [
                {},
                {
                  [PREFIX_HIDDEN_KEY]: [1, 2, 3],
                  [PREFIX_GHOSTS_KEY]: { '1': 'g1', '3': 'g3' },
                  [BRANCH_TAIL_KEY]: [
                    { name: 'User', is_user: true, mes: '深层5', swipes: ['深层5'], swipe_id: 0, swipe_info: [{}] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    { name: 'User', is_user: true, mes: '主线楼层3', swipes: ['主线楼层3'], swipe_id: 0, swipe_info: [{}] },
  ];
}

test('buildChatBranchTree 与 searchEntries：单聊天多层嵌套分支、思考过程与范围过滤', () => {
  const tree = buildChatBranchTree(makeNestedChat());
  assert.equal(tree.stats.totalEntries, 9);
  assert.equal(tree.stats.mainlineFloors, 4);
  assert.equal(tree.stats.branchPoints, 2);
  assert.equal(tree.stats.hiddenEntries, 3);
  assert.equal(tree.stats.altSwipeEntries, 2);

  // 搜索嵌套在二级隐藏分支中的非激活 Swipe
  const r1 = searchEntries(tree.flatEntries, '龙出现了');
  assert.equal(r1.matches.length, 1);
  assert.deepEqual(r1.matches[0].entry.steps, [
    { mesId: 2, swipeIndex: 1 },
    { mesId: 4, swipeIndex: 1 },
  ]);

  // 搜索隐藏分支中的思考过程
  const r2 = searchEntries(tree.flatEntries, '书架后面', { includeReasoning: true });
  assert.equal(r2.matches.length, 1);
  assert.equal(r2.matches[0].hitReasoning, true);

  // 未开启思考过程时不命中
  const r2Off = searchEntries(tree.flatEntries, '书架后面', { includeReasoning: false });
  assert.equal(r2Off.matches.length, 0);

  // 仅非主线范围过滤
  const r3 = searchEntries(tree.flatEntries, '密室', { scope: 'non-mainline' });
  assert.equal(r3.matches.length, 2);
});

test('mergeChatTrees 与跨聊天检索：全聊天记录 ID 隔离与路径保留', () => {
  const chatA = [
    { name: 'Alice', is_user: false, mes: '今天天气真好', swipes: ['今天天气真好', '备用开场：雨夜密室'], swipe_id: 0, swipe_info: [{}, {}] },
  ];
  const chatB = [
    {
      name: 'Alice',
      is_user: false,
      mes: '旧聊天主线',
      swipe_id: 0,
      swipes: ['旧聊天主线', '旧聊天隐藏分支起点'],
      swipe_info: [
        {},
        {
          [BRANCH_TAIL_KEY]: [
            { name: 'User', is_user: true, mes: '旧聊天里的雨夜密室线索', swipes: ['旧聊天里的雨夜密室线索'], swipe_id: 0, swipe_info: [{}] },
          ],
        },
      ],
    },
  ];

  const tA = buildChatBranchTree(chatA, { chatFile: 'chat_a', isCurrentChat: true, idPrefix: 'chat_a' });
  const tB = buildChatBranchTree(chatB, { chatFile: 'chat_b', isCurrentChat: false, idPrefix: 'chat_b' });
  const merged = mergeChatTrees([tA, tB]);

  assert.equal(merged.stats.chatCount, 2);
  assert.equal(merged.entryById.size, 5);

  const res = searchEntries(merged.flatEntries, '雨夜密室', { scope: 'all-chats' });
  assert.equal(res.matches.length, 2);
  assert.equal(res.matches[0].entry.chatFile, 'chat_a');
  assert.equal(res.matches[0].entry.isCurrentChat, true);
  assert.equal(res.matches[1].entry.chatFile, 'chat_b');
  assert.equal(res.matches[1].entry.isCurrentChat, false);
  assert.deepEqual(res.matches[1].entry.steps, [
    { mesId: 0, swipeIndex: 1 },
    { mesId: 1, swipeIndex: 0 },
  ]);
});

test('buildDetachedChatMessages 与原地递归删除：前缀隐藏与幽灵摘要索引偏移重算', () => {
  const chat = makePrefixChat();
  const tree = buildChatBranchTree(chat);
  const entry = tree.entryById.get('2:1');

  const detached = buildDetachedChatMessages(chat, entry);
  assert.equal(detached.messages.length, 3);
  assert.equal(detached.messages[0].mes, '楼层2-分支S1');
  assert.deepEqual(detached.messages[0].swipes, ['楼层2-分支S1']);

  const newFloor2S1 = detached.messages[2].swipe_info[1];
  assert.deepEqual(newFloor2S1[PREFIX_HIDDEN_KEY], [0, 1]);
  assert.deepEqual(newFloor2S1[PREFIX_GHOSTS_KEY], { '1': 'g3' });

  const delRes = applyDeleteInChatArray(chat, entry, { recursive: true });
  assert.equal(delRes.deletedCount, 5);
  assert.equal(chat[2].swipes.length, 1);
  assert.equal(chat[2].swipe_id, 0);
});

test('applyDeleteInChatArray：非递归删除单层与激活 Swipe 递归删除自动还原相邻分支', () => {
  // 1. 非递归删除单 Swipe 楼层 #1 -> 后续楼层上移且前缀索引 -1
  {
    const chat = makePrefixChat();
    const tree = buildChatBranchTree(chat);
    const entry = tree.entryById.get('1:0');
    const res = applyDeleteInChatArray(chat, entry, { recursive: false });
    assert.equal(res.deletedCount, 1);
    assert.equal(chat.length, 3);

    const s1Info = chat[1].swipe_info[1];
    const deepInfo = s1Info[BRANCH_TAIL_KEY][1].swipe_info[1];
    assert.deepEqual(s1Info[PREFIX_HIDDEN_KEY], [0]);
    assert.deepEqual(deepInfo[PREFIX_HIDDEN_KEY], [1, 2]);
    assert.deepEqual(deepInfo[PREFIX_GHOSTS_KEY], { '2': 'g3' });
  }

  // 2. 递归删除激活 Swipe (#2 S0) -> 自动切到 S1 并恢复 S1 的隐藏分支与前缀隐藏态
  {
    const chat = makePrefixChat();
    const tree = buildChatBranchTree(chat);
    const entry = tree.entryById.get('2:0');
    applyDeleteInChatArray(chat, entry, { recursive: true });
    assert.equal(chat[2].mes, '楼层2-分支S1');
    assert.equal(chat[2].swipe_id, 0);
    assert.equal(chat[2].swipes.length, 1);
    assert.equal(chat.length, 5);
    assert.equal(chat[3].mes, '隐藏楼层3');
    assert.equal(chat[0].is_system, true);
  }

  // 3. 带子分支的非激活 Swipe 禁止非递归删除
  {
    const chat = makePrefixChat();
    const tree = buildChatBranchTree(chat);
    const entry = tree.entryById.get('2:1');
    const impact = analyzeMutationImpact(chat, entry);
    assert.equal(impact.canNonRecursive, false);
  }
});

test('parseDetachedTargetInput：本目录、角色目录 xxx/新名、xxx/ 自动补全与非法路径拦截', () => {
  const chars = [
    { name: 'Alice', avatar: 'Alice_v2.png' },
    { name: 'Bob', avatar: 'Bob.png' },
  ];

  const r1 = parseDetachedTargetInput('新聊天1', { fallbackChatName: '默认名', characters: chars });
  assert.equal(r1.isCrossFolder, false);
  assert.equal(r1.fileName, '新聊天1');

  const r2 = parseDetachedTargetInput('Alice/支线A', { fallbackChatName: '默认名', characters: chars });
  assert.equal(r2.isCrossFolder, true);
  assert.equal(r2.targetAvatarUrl, 'Alice_v2.png');
  assert.equal(r2.targetCharIndex, 0);
  assert.equal(r2.fileName, '支线A');

  const r3 = parseDetachedTargetInput('Bob/', { fallbackChatName: '默认名', characters: chars });
  assert.equal(r3.isCrossFolder, true);
  assert.equal(r3.targetAvatarUrl, 'Bob.png');
  assert.equal(r3.fileName, '默认名');

  const r4 = parseDetachedTargetInput('CustomDir/自定义名', { fallbackChatName: '默认名', characters: chars });
  assert.equal(r4.isCrossFolder, true);
  assert.equal(r4.targetAvatarUrl, 'CustomDir.png');
  assert.equal(r4.targetCharIndex, -1);

  for (const invalid of ['', '   ', 'a/b/c', '/新聊天', './新聊天', '../新聊天', 'Alice:1/新聊天', '.jsonl']) {
    assert.throws(() => parseDetachedTargetInput(invalid, { fallbackChatName: '默认名', characters: chars }));
  }
});

test('buildChatBranchTree：补齐 parentId、model、timestamp 与 isBranchPoint', () => {
  const nowIso = '2026-12-10T10:00:00.000Z';
  const oldStr = 'March 15, 2024 10:30pm';
  const chat = [
    {
      name: 'Alice',
      is_user: false,
      mes: '开场白',
      send_date: oldStr,
      extra: { model: 'claude-3.5-sonnet' },
      swipes: ['开场白'],
      swipe_id: 0,
      swipe_info: [{ send_date: oldStr, extra: { model: 'claude-3.5-sonnet' } }],
    },
    {
      name: 'User',
      is_user: true,
      mes: '提问 aaa',
      send_date: nowIso,
      swipes: ['提问 aaa'],
      swipe_id: 0,
      swipe_info: [{ send_date: nowIso }],
    },
    {
      name: 'Alice',
      is_user: false,
      mes: '回答 bbb',
      swipe_id: 0,
      swipes: ['回答 bbb', '备选回答 ccc'],
      swipe_info: [
        { send_date: nowIso, extra: { model: 'gemini-2.5-pro' } },
        {
          send_date: nowIso,
          extra: { model: 'deepseek-r1' },
          [BRANCH_TAIL_KEY]: [
            { name: 'User', is_user: true, mes: '追问 ddd', swipes: ['追问 ddd'], swipe_id: 0, swipe_info: [{}] },
          ],
        },
      ],
    },
  ];

  const tree = buildChatBranchTree(chat, { chatFile: 'demo' });
  const e0 = tree.entryById.get('0:0');
  const e1 = tree.entryById.get('1:0');
  const e2s0 = tree.entryById.get('2:0');
  const e2s1 = tree.entryById.get('2:1');
  const e3Hidden = tree.entryById.get('2:1/3:0');

  assert.equal(e0.parentId, null);
  assert.equal(e1.parentId, '0:0');
  assert.equal(e2s0.parentId, '1:0');
  assert.equal(e2s1.parentId, '1:0');
  assert.equal(e3Hidden.parentId, '2:1');

  assert.equal(e0.model, 'claude-3.5-sonnet');
  assert.equal(e2s0.model, 'gemini-2.5-pro');
  assert.equal(e2s1.model, 'deepseek-r1');
  assert.equal(e1.isBranchPoint, false);
  assert.equal(e2s0.isBranchPoint, true);
  assert.equal(e2s1.isBranchPoint, true);
  assert.equal(e1.timestamp, Date.parse(nowIso));
  assert.equal(typeof e0.timestamp, 'number');
  assert.equal(parseMessageTimestamp('2024-03-15 @10h 30m 00s') > 0, true);
});

test('searchEntries 时间线检索：支持跨层倒序拼词、防结果爆炸、严禁跨同层平行 Swipe 或跨聊天文件', () => {
  const tree1 = buildChatBranchTree(makeNestedChat(), { chatFile: 'chat-a', idPrefix: 'chat-a' });
  const tree2 = buildChatBranchTree(
    [{ name: 'Bob', is_user: false, mes: '龙与远方', swipes: ['龙与远方'], swipe_id: 0, swipe_info: [{}] }],
    { chatFile: 'chat-b', isCurrentChat: false, idPrefix: 'chat-b' },
  );
  const merged = mergeChatTrees([tree1, tree2]);

  // 1. #2(Swipe 1) 有「密室线索」，#4(Swipe 1) 有「龙出现了」；反序搜「龙 密室线索」应命中 #4(Swipe 1) 并附带 #2(Swipe 1) 上文
  const cross = searchEntries(merged.flatEntries, '龙 密室线索');
  assert.deepEqual(
    cross.matches.map(m => m.entry.id),
    ['chat-a::2:1/4:1'],
  );
  assert.equal(cross.matches[0].isCrossFloor, true);
  assert.equal(cross.matches[0].span, 2);
  assert.deepEqual(
    cross.matches[0].contextMatches.map(c => c.entry.id),
    ['chat-a::2:1'],
  );
  assert.equal(cross.contextHitById.has('chat-a::2:1'), true);

  // 2. 防爆炸：#1 有「你好」，#2(Swipe 0) 有「主线回复 A」，#3「继续主线」不含任一词，绝不能被连带命中
  const antiExplosion = searchEntries(tree1.flatEntries, '主线回复 你好');
  assert.deepEqual(
    antiExplosion.matches.map(m => m.entry.id),
    ['chat-a::2:0'],
  );

  // 3. 严格隔离同楼层平行 Swipe：#2(Swipe 0)「主线回复 A」与 #2(Swipe 1)「分支回复 B」互不拼词
  const siblingIsolated = searchEntries(tree1.flatEntries, '主线回复 分支回复');
  assert.equal(siblingIsolated.matches.length, 0);

  // 4. 严格隔离平行子分支：#4(Swipe 0)「宝箱」与 #4(Swipe 1)「龙出现了」互不拼词
  const parallelLeafIsolated = searchEntries(tree1.flatEntries, '宝箱 龙出现了');
  assert.equal(parallelLeafIsolated.matches.length, 0);

  // 5. 严格隔离不同聊天文件：chat-a 的「你好」不能和 chat-b 的「远方」拼词
  const crossChatIsolated = searchEntries(merged.flatEntries, '你好 远方');
  assert.equal(crossChatIsolated.matches.length, 0);

  // 6. in:swipe 收窄回单条 Swipe 内全词匹配
  const swipeOnly = searchEntries(merged.flatEntries, 'in:swipe 龙 密室线索');
  assert.equal(swipeOnly.matches.length, 0);
});

test('searchEntries 分层排序：同 Swipe 精准命中置顶，跨层命中按楼层跨度升序', () => {
  const chat = [
    { name: 'User', is_user: true, mes: '魔法 起点', swipes: ['魔法 起点'], swipe_id: 0, swipe_info: [{}] },
    { name: 'Alice', is_user: false, mes: '普通对白', swipes: ['普通对白'], swipe_id: 0, swipe_info: [{}] },
    { name: 'Alice', is_user: false, mes: '这里有 龙', swipes: ['这里有 龙'], swipe_id: 0, swipe_info: [{}] },
    { name: 'User', is_user: true, mes: '再次提起 魔法', swipes: ['再次提起 魔法'], swipe_id: 0, swipe_info: [{}] },
    { name: 'Alice', is_user: false, mes: '紧邻出现 龙', swipes: ['紧邻出现 龙'], swipe_id: 0, swipe_info: [{}] },
    { name: 'Alice', is_user: false, mes: '同条包含 魔法 与 龙', swipes: ['同条包含 魔法 与 龙'], swipe_id: 0, swipe_info: [{}] },
  ];
  const tree = buildChatBranchTree(chat);
  const res = searchEntries(tree.flatEntries, '魔法 龙');

  // #5 同条精准命中 (span=0) 置顶 -> #3 (span=1, 上文 #2 龙) -> #4 (span=1, 上文 #3 魔法) -> #2 (span=2, 上文 #0 魔法)
  assert.deepEqual(
    res.matches.map(m => [m.entry.mesId, m.isCrossFloor, m.span]),
    [
      [5, false, 0],
      [3, true, 1],
      [4, true, 1],
      [2, true, 2],
    ],
  );
  assert.equal(res.exactCount, 1);
  assert.equal(res.crossFloorCount, 3);
});

test('searchEntries 谷歌语法：OR、括号分组、引号短语、排除词、操作符与纯筛选查询', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const recentIso = '2026-12-13T12:00:00.000Z';
  const oldIso = '2026-10-01T12:00:00.000Z';

  const chat = [
    {
      name: 'User',
      is_user: true,
      mes: '主角 拿起了 武器 12:30 出发',
      send_date: oldIso,
      swipes: ['主角 拿起了 武器 12:30 出发'],
      swipe_id: 0,
      swipe_info: [{ send_date: oldIso }],
    },
    {
      name: 'Alice',
      is_user: false,
      mes: '她挥出 剑 光，没有 剧透',
      send_date: recentIso,
      is_system: false,
      extra: { model: 'claude-sonnet-4', reasoning: '内心盘算着秘密钥匙' },
      swipes: ['她挥出 剑 光，没有 剧透', '备选 魔法 释放'],
      swipe_id: 0,
      swipe_info: [
        { send_date: recentIso, extra: { model: 'claude-sonnet-4', reasoning: '内心盘算着秘密钥匙' } },
        { send_date: oldIso, extra: { model: 'gemini-2.5-pro' } },
      ],
    },
    {
      name: 'Bob',
      is_user: false,
      is_system: true,
      mes: 'hello world 隐藏台词',
      send_date: recentIso,
      extra: { model: 'gemini-2.5-pro' },
      swipes: ['hello world 隐藏台词'],
      swipe_id: 0,
      swipe_info: [{ send_date: recentIso, extra: { model: 'gemini-2.5-pro' } }],
    },
  ];
  const tree = buildChatBranchTree(chat, { chatFile: 'story-alpha' });

  // 谷歌 OR 优先级：主角 剑 OR 魔法 === 主角 AND (剑 OR 魔法)
  const orRes = searchEntries(tree.flatEntries, '主角 剑 OR 魔法', { now });
  assert.deepEqual(
    orRes.matches.map(m => m.entry.id).sort(),
    ['1:0', '1:1'],
  );

  // 括号分组 + |
  const groupRes = searchEntries(tree.flatEntries, '(from:Bob "hello world") | model:claude', { now });
  assert.deepEqual(
    groupRes.matches.map(m => m.entry.id),
    ['1:0', '1:0/2:0'],
  );

  // from:assistant 锚定在助手楼层，仍允许用户上文提供「武器」
  const roleCross = searchEntries(tree.flatEntries, 'from:assistant 剑 武器', { now });
  assert.deepEqual(
    roleCross.matches.map(m => m.entry.id),
    ['1:0'],
  );

  // 排除词 -剧透
  const negated = searchEntries(tree.flatEntries, '主角 剑 OR 魔法 -剧透', { now });
  assert.deepEqual(
    negated.matches.map(m => m.entry.id),
    ['1:1'],
  );

  // 未知冒号字面量 12:30 保留为普通词，未完操作符 model: 不报错不清空结果
  const literalColon = searchEntries(tree.flatEntries, '12:30 model:', { now });
  assert.deepEqual(
    literalColon.matches.map(m => m.entry.id),
    ['0:0'],
  );

  // reasoning: 跨层组合 + in:reasoning 独立筛选
  const reasoningCross = searchEntries(tree.flatEntries, 'reasoning:秘密钥匙 隐藏台词', { now });
  assert.deepEqual(
    reasoningCross.matches.map(m => m.entry.id),
    ['1:0/2:0'],
  );
  assert.equal(reasoningCross.matches[0].contextMatches[0].snippetFromReasoning, true);

  const onlyReasoning = searchEntries(tree.flatEntries, 'in:reasoning', { now });
  assert.deepEqual(
    onlyReasoning.matches.map(m => m.entry.id),
    ['1:0'],
  );

  // 纯元数据筛选：时间、楼层、隐藏、分叉点、模型、聊天文件
  assert.deepEqual(
    searchEntries(tree.flatEntries, 'newer_than:7d', { now }).matches.map(m => m.entry.id),
    ['1:0', '1:0/2:0'],
  );
  assert.deepEqual(
    searchEntries(tree.flatEntries, 'older_than:30d from:user', { now }).matches.map(m => m.entry.id),
    ['0:0'],
  );
  assert.deepEqual(
    searchEntries(tree.flatEntries, 'is:hidden', { now }).matches.map(m => m.entry.id),
    ['1:0/2:0'],
  );
  assert.deepEqual(
    searchEntries(tree.flatEntries, 'is:alt model:gemini', { now }).matches.map(m => m.entry.id),
    ['1:1'],
  );
  assert.deepEqual(
    searchEntries(tree.flatEntries, 'floor:1-2 is:branch chat:alpha', { now }).matches.map(m => m.entry.id),
    ['1:0', '1:1'],
  );
  assert.equal(compileQuery('in:all-chats 武器').directives.allChats, true);
});

test('query-syntax：谷歌风格快捷标签自动键入、互斥替换与候选值补全', () => {
  const fromUserPreset = QUICK_FILTER_PRESETS.find(p => p.id === 'from-user');
  const fromAiPreset = QUICK_FILTER_PRESETS.find(p => p.id === 'from-assistant');
  const modelPreset = QUICK_FILTER_PRESETS.find(p => p.id === 'model-prefix');

  // 1. 点击插入
  const step1 = toggleQueryToken('魔法', fromUserPreset);
  assert.equal(step1.query, '魔法 from:user ');
  assert.equal(isPresetActiveInQuery(step1.query, fromUserPreset), true);

  // 2. 互斥替换 from:user -> from:assistant
  const step2 = toggleQueryToken(step1.query, fromAiPreset);
  assert.equal(step2.query, '魔法 from:assistant ');
  assert.equal(isPresetActiveInQuery(step2.query, fromUserPreset), false);
  assert.equal(isPresetActiveInQuery(step2.query, fromAiPreset), true);

  // 3. 再点已激活标签移除
  const step3 = toggleQueryToken(step2.query, fromAiPreset);
  assert.equal(step3.query.trim(), '魔法');

  // 4. 点击前缀标签 model: 触发候选补全并支持含空格值自动加引号
  const step4 = toggleQueryToken('魔法', modelPreset);
  assert.equal(step4.query, '魔法 model:');
  assert.equal(step4.openCompletion, true);

  const comp = detectActiveCompletion(step4.query, step4.cursor);
  assert.equal(comp?.key, 'model');
  const fakeTree = {
    flatEntries: [
      { model: 'claude-sonnet-4', name: 'Alice', chatFile: 'demo' },
      { model: 'claude-sonnet-4', name: 'Alice', chatFile: 'demo' },
      { model: 'My Local Model', name: 'User', chatFile: 'demo' },
    ],
  };
  const cands = buildCompletionCandidates(comp, fakeTree);
  assert.equal(cands[0].value, 'claude-sonnet-4');
  assert.equal(cands[1].value, 'My Local Model');

  const applied = applyCompletion(step4.query, comp, 'My Local Model');
  assert.equal(applied.query, '魔法 model:"My Local Model" ');
});

test('sortResultItems 与 formatEntryTime：支持相关优先、最新/最早、楼层正倒序与命中最多', () => {
  const tOld = Date.parse('2025-11-01T10:00:00.000Z');
  const tMid = Date.parse('2026-12-10T10:00:00.000Z');
  const tNew = Date.parse('2026-12-15T10:00:00.000Z');

  const items = [
    { entry: { id: 'a', mesId: 0, swipeIndex: 0, timestamp: null, sendDate: '' }, isCrossFloor: false, span: 0, matchCount: 1 },
    { entry: { id: 'b', mesId: 1, swipeIndex: 0, timestamp: tOld, sendDate: '' }, isCrossFloor: false, span: 0, matchCount: 4 },
    { entry: { id: 'c', mesId: 2, swipeIndex: 0, timestamp: tNew, sendDate: '' }, isCrossFloor: true, span: 1, matchCount: 2 },
    { entry: { id: 'd', mesId: 3, swipeIndex: 0, timestamp: tMid, sendDate: '' }, isCrossFloor: false, span: 0, matchCount: 1 },
  ];

  // 相关优先（有正文搜索）：同 Swipe 精准命中置顶且内部按最新优先，跨层排后
  assert.deepEqual(
    sortResultItems(items, 'relevance', { hasActiveTextQuery: true }).map(x => x.entry.id),
    ['d', 'b', 'a', 'c'],
  );

  // 最新优先：纯时间降序，无时间戳的 #0 开场白自动落在最后
  assert.deepEqual(
    sortResultItems(items, 'newest').map(x => x.entry.id),
    ['c', 'd', 'b', 'a'],
  );

  // 最早优先：与最新严格对称，无时间戳开场白在最前，其余时间升序
  assert.deepEqual(
    sortResultItems(items, 'oldest').map(x => x.entry.id),
    ['a', 'b', 'd', 'c'],
  );

  // 楼层倒序 / 正序：无视重Roll时间，纯按楼层深度排
  assert.deepEqual(
    sortResultItems(items, 'floor-desc').map(x => x.entry.id),
    ['d', 'c', 'b', 'a'],
  );
  assert.deepEqual(
    sortResultItems(items, 'floor-asc').map(x => x.entry.id),
    ['a', 'b', 'c', 'd'],
  );

  // 命中最多
  assert.deepEqual(
    sortResultItems(items, 'hits-desc', { hasActiveTextQuery: true }).map(x => x.entry.id),
    ['b', 'c', 'd', 'a'],
  );

  // formatEntryTime：当年省略年份，跨年保留年份
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  assert.match(formatEntryTime({ timestamp: tMid }, { now }), /^\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(formatEntryTime({ timestamp: tOld }, { now }), /^2025-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('jumpToBranchEntry：切聊失败严禁污染旧聊天，成功时在 CHAT_CHANGED 首帧前展开隐藏分支', async () => {
  const prevToastr = globalThis.toastr;
  const toasts = { error: [], warning: [], info: [] };
  globalThis.toastr = {
    error: m => toasts.error.push(m),
    warning: m => toasts.warning.push(m),
    info: m => toasts.info.push(m),
  };

  const pendingSignals = [];
  const offPending = bus.on('chat:jump-pending', detail => pendingSignals.push(detail));
  const revealCalls = [];
  let activeChatFile = 'chat_old';

  const makeCtx = ({ selectResult, fireChatChanged = false }) => {
    const ctx = {
      st: {
        getContext: () => ({
          characterId: 0,
          groupId: null,
          characters: [{ name: 'Alice', avatar: 'alice.png', chat: activeChatFile }],
          getCurrentChatId: () => activeChatFile,
        }),
        getActiveChatContext: () => ({
          isGroup: false,
          characterId: 0,
          avatarUrl: 'alice.png',
          currentFile: activeChatFile,
        }),
        normalizeFileName: f => String(f ?? '').replace(/\.jsonl$/i, ''),
        makeChatKey: (a, f) => `char:${a}:${String(f ?? '').replace(/\.jsonl$/i, '')}`,
        computeCurrentChatKey: () => `char:alice.png:${activeChatFile}`,
        selectCharacterChat: async (_charId, file) => {
          if (!selectResult) return false;
          activeChatFile = file;
          if (fireChatChanged) {
            await handlePendingBranchExplorerJumpOnChatChanged(ctx);
          }
          return true;
        },
      },
      getService: id => {
        if (id === 'global-swipe') {
          return {
            flushPendingSave: async () => {},
            revealBranchPath: async (steps, opts) => {
              revealCalls.push({ steps, awaitSave: opts.awaitSave, file: activeChatFile });
              return true;
            },
            scrollToMessage: () => true,
          };
        }
        return null;
      },
    };
    return ctx;
  };

  const hiddenEntry = {
    isCurrentChat: false,
    isOnCurrentMainline: false,
    swipeable: true,
    chatFile: 'chat_target',
    mesId: 2,
    steps: [{ mesId: 1, swipeIndex: 1 }, { mesId: 2, swipeIndex: 0 }],
  };

  try {
    // 1. selectCharacterChat 返回 false：中止跳转并清理 chat:jump-pending，绝不调用 revealBranchPath
    const failCtx = makeCtx({ selectResult: false });
    const okFail = await jumpToBranchEntry(failCtx, hiddenEntry);
    assert.equal(okFail, false);
    assert.equal(revealCalls.length, 0);
    assert.equal(toasts.error.length, 1);
    assert.equal(pendingSignals[pendingSignals.length - 1], null);

    // 2. 切聊成功且 CHAT_CHANGED 首帧前命中：以 awaitSave:false 展开一次且不重复展开
    const okCtx = makeCtx({ selectResult: true, fireChatChanged: true });
    const okJump = await jumpToBranchEntry(okCtx, hiddenEntry);
    assert.equal(okJump, true);
    assert.equal(revealCalls.length, 1);
    assert.equal(revealCalls[0].file, 'chat_target');
    assert.equal(revealCalls[0].awaitSave, false);
    assert.equal(pendingSignals[pendingSignals.length - 1], null);
  } finally {
    offPending();
    if (prevToastr === undefined) delete globalThis.toastr;
    else globalThis.toastr = prevToastr;
  }
});
