import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatBranchTree,
  BRANCH_TAIL_KEY,
  PREFIX_HIDDEN_KEY,
  PREFIX_GHOSTS_KEY,
} from '../shared/swipe-branch.js';
import { searchEntries } from '../modules/branch-explorer/search.js';
import { mergeChatTrees } from '../modules/branch-explorer/chat-loader.js';
import {
  analyzeMutationImpact,
  buildDetachedChatMessages,
  applyDeleteInChatArray,
  parseDetachedTargetInput,
} from '../modules/branch-explorer/mutations.js';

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
