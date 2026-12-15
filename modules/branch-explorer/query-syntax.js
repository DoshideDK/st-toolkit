/**
 * 分支搜索器谷歌风格搜索语法：词法分析、递归下降 AST 解析、快捷标签切换与候选值补全。
 * 纯 JS 无副作用，供 search.js 与 Vue 界面共用。
 */

const OPERATOR_ALIASES = {
  from: 'from',
  author: 'from',
  by: 'from',
  is: 'is',
  in: 'in',
  has: 'has',
  model: 'model',
  chat: 'chat',
  floor: 'floor',
  mes: 'floor',
  newer_than: 'newer_than',
  newer: 'newer_than',
  older_than: 'older_than',
  older: 'older_than',
  after: 'after',
  before: 'before',
  reasoning: 'reasoning',
};

const KNOWN_OPERATOR_KEYS = new Set(Object.keys(OPERATOR_ALIASES));

const MUTEX_MATCHERS = {
  'match-mode': tok => tok.type === 'OP' && tok.key === 'in' && /^(swipe|timeline)$/i.test(tok.value),
  'from-role': tok => tok.type === 'OP' && tok.key === 'from' && /^(user|assistant|ai)$/i.test(tok.value),
  mainline: tok => tok.type === 'OP' && tok.key === 'is' && /^(mainline|alt|non-mainline)$/i.test(tok.value),
  recency: tok => tok.type === 'OP' && tok.key === 'newer_than',
};

export const QUICK_FILTER_PRESETS = [
  { id: 'in-swipe', label: '仅同 Swipe', token: 'in:swipe', mutexGroup: 'match-mode' },
  { id: 'from-user', label: '我发送的', token: 'from:user', mutexGroup: 'from-role' },
  { id: 'from-assistant', label: '助手回复', token: 'from:assistant', mutexGroup: 'from-role' },
  { id: 'is-alt', label: '仅非主线', token: 'is:alt', mutexGroup: 'mainline' },
  { id: 'newer-7d', label: '近 7 天', token: 'newer_than:7d', mutexGroup: 'recency' },
  { id: 'model-prefix', label: '模型', token: 'model:', isPrefix: true, prefixKey: 'model' },
];

export const SYNTAX_MENU_GROUPS = [
  {
    title: '匹配与内容',
    items: [
      { id: 'm-in-swipe', label: '仅同 Swipe', token: 'in:swipe', mutexGroup: 'match-mode' },
      { id: 'm-in-reasoning', label: '含思考过程', token: 'in:reasoning' },
      { id: 'm-reasoning', label: '仅思考过程', token: 'reasoning:', isPrefix: true, prefixKey: 'reasoning' },
      { id: 'm-phrase', label: '精确短语', token: '""', isQuotePair: true },
      { id: 'm-or', label: '或运算', token: 'OR', isOperatorWord: true },
      { id: 'm-not', label: '排除词', token: '-', isPrefix: true },
    ],
  },
  {
    title: '发言人与模型',
    items: [
      { id: 'm-from-user', label: '我发送的', token: 'from:user', mutexGroup: 'from-role' },
      { id: 'm-from-assistant', label: '助手回复', token: 'from:assistant', mutexGroup: 'from-role' },
      { id: 'm-from-any', label: '指定发言人', token: 'from:', isPrefix: true, prefixKey: 'from' },
      { id: 'm-model', label: '指定模型', token: 'model:', isPrefix: true, prefixKey: 'model' },
    ],
  },
  {
    title: '分支状态与位置',
    items: [
      { id: 'm-is-mainline', label: '当前主线', token: 'is:mainline', mutexGroup: 'mainline' },
      { id: 'm-is-alt', label: '仅非主线', token: 'is:alt', mutexGroup: 'mainline' },
      { id: 'm-is-branch', label: '分叉点', token: 'is:branch' },
      { id: 'm-is-hidden', label: '已隐藏', token: 'is:hidden' },
      { id: 'm-has-reasoning', label: '有思考过程', token: 'has:reasoning' },
      { id: 'm-floor', label: '指定楼层', token: 'floor:', isPrefix: true, prefixKey: 'floor' },
      { id: 'm-chat', label: '指定聊天文件', token: 'chat:', isPrefix: true, prefixKey: 'chat' },
    ],
  },
  {
    title: '时间范围',
    items: [
      { id: 'm-newer-24h', label: '近 24 小时', token: 'newer_than:24h', mutexGroup: 'recency' },
      { id: 'm-newer-7d', label: '近 7 天', token: 'newer_than:7d', mutexGroup: 'recency' },
      { id: 'm-newer-30d', label: '近 30 天', token: 'newer_than:30d', mutexGroup: 'recency' },
      { id: 'm-older-30d', label: '早于 30 天', token: 'older_than:30d' },
    ],
  },
];

const STATIC_VALUE_COMPLETIONS = {
  is: [
    { value: 'mainline', label: '当前主线' },
    { value: 'alt', label: '仅非主线' },
    { value: 'branch', label: '分叉点' },
    { value: 'hidden', label: '已隐藏' },
  ],
  in: [
    { value: 'swipe', label: '仅同 Swipe' },
    { value: 'timeline', label: '时间线' },
    { value: 'reasoning', label: '含思考过程' },
    { value: 'all-chats', label: '全部聊天文件' },
  ],
  has: [
    { value: 'reasoning', label: '有思考过程' },
    { value: 'branch', label: '有分叉' },
  ],
  newer_than: [
    { value: '24h', label: '近 24 小时' },
    { value: '7d', label: '近 7 天' },
    { value: '30d', label: '近 30 天' },
    { value: '90d', label: '近 90 天' },
  ],
  older_than: [
    { value: '24h', label: '早于 24 小时' },
    { value: '7d', label: '早于 7 天' },
    { value: '30d', label: '早于 30 天' },
    { value: '90d', label: '早于 90 天' },
  ],
};

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function readQuoted(src, startIdx) {
  let i = startIdx + 1;
  let value = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      value += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value, end: i + 1, closed: true };
    }
    value += ch;
    i += 1;
  }
  return { value, end: i, closed: false };
}

/**
 * 将搜索字符串切分为结构化 Token 列表（含原始字符起止位置，供补全与标签替换使用）。
 */
export function tokenizeQuery(rawQuery) {
  const src = String(rawQuery ?? '');
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    if (isSpace(src[i])) {
      i += 1;
      continue;
    }

    const start = i;
    const ch = src[i];

    if (ch === '(') {
      tokens.push({ type: 'LPAREN', raw: '(', start, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === ')') {
      tokens.push({ type: 'RPAREN', raw: ')', start, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === '|') {
      tokens.push({ type: 'OR', raw: '|', start, end: i + 1 });
      i += 1;
      continue;
    }

    if (ch === '"') {
      const q = readQuoted(src, i);
      tokens.push({
        type: 'TERM',
        value: q.value,
        quoted: true,
        raw: src.slice(start, q.end),
        start,
        end: q.end,
      });
      i = q.end;
      continue;
    }

    if (ch === '-') {
      const next = src[i + 1];
      const dangling = !next || isSpace(next) || next === ')' || next === '|';
      tokens.push({ type: 'NOT', raw: '-', start, end: i + 1, dangling });
      i += 1;
      continue;
    }

    // 读取普通词或 key:value 操作符
    let end = i;
    let colonIdx = -1;
    while (end < src.length) {
      const c = src[end];
      if (isSpace(c) || c === '(' || c === ')' || c === '|') break;
      if (c === ':' && colonIdx === -1) {
        const candidateKey = src.slice(start, end).toLowerCase();
        if (KNOWN_OPERATOR_KEYS.has(candidateKey)) {
          colonIdx = end;
          // 操作符值以双引号开头：支持 from:"Alice Smith"
          if (src[end + 1] === '"') {
            const q = readQuoted(src, end + 1);
            const key = OPERATOR_ALIASES[candidateKey];
            tokens.push({
              type: 'OP',
              key,
              rawKey: src.slice(start, end),
              value: q.value,
              quotedValue: true,
              raw: src.slice(start, q.end),
              start,
              end: q.end,
            });
            i = q.end;
            end = -1;
            break;
          }
        }
      }
      end += 1;
    }

    if (end === -1) continue;

    const raw = src.slice(start, end);
    if (colonIdx !== -1) {
      const rawKey = src.slice(start, colonIdx);
      const key = OPERATOR_ALIASES[rawKey.toLowerCase()];
      const value = src.slice(colonIdx + 1, end);
      tokens.push({
        type: 'OP',
        key,
        rawKey,
        value,
        quotedValue: false,
        raw,
        start,
        end,
      });
    } else if (raw === 'OR') {
      tokens.push({ type: 'OR', raw, start, end });
    } else if (raw === 'AND') {
      tokens.push({ type: 'AND', raw, start, end });
    } else {
      tokens.push({ type: 'TERM', value: raw, quoted: false, raw, start, end });
    }
    i = end;
  }

  return tokens;
}

export function parseDurationMs(raw) {
  const m = String(raw ?? '').trim().match(/^(\d+(?:\.\d+)?)(h|d|w|m|y)$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = m[2].toLowerCase();
  const unitMs =
    unit === 'h'
      ? 3600 * 1000
      : unit === 'd'
        ? 86400 * 1000
        : unit === 'w'
          ? 7 * 86400 * 1000
          : unit === 'm'
            ? 30 * 86400 * 1000
            : 365 * 86400 * 1000;
  return num * unitMs;
}

export function parseDateBoundaryMs(raw, isUpperBound = false) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = m[3] ? Number(m[3]) : isUpperBound ? new Date(year, month + 1, 0).getDate() : 1;
  const dt = isUpperBound
    ? new Date(year, month, day, 23, 59, 59, 999)
    : new Date(year, month, day, 0, 0, 0, 0);
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function parseFloorSpec(raw) {
  const s = String(raw ?? '').trim().replace(/^#/, '');
  if (!s) return null;
  const range = s.match(/^#?(\d+)\s*(?:-|\.\.)\s*#?(\d+)$/);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const cmp = s.match(/^(>=|<=|>|<)\s*#?(\d+)$/);
  if (cmp) {
    const op = cmp[1];
    const n = Number(cmp[2]);
    if (op === '>=') return { min: n, max: Infinity };
    if (op === '>') return { min: n + 1, max: Infinity };
    if (op === '<=') return { min: -Infinity, max: n };
    return { min: -Infinity, max: n - 1 };
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return { min: n, max: n };
  }
  return null;
}

/**
 * 将搜索词解析为布尔 AST 与全局指令。
 * 优先级对齐谷歌：- 否定 > OR / | > 空格隐式 AND。
 */
export function parseGoogleQuery(rawQuery) {
  const tokens = tokenizeQuery(rawQuery);
  const directives = {
    matchMode: 'timeline',
    includeReasoning: null,
    allChats: false,
    usedReasoningScope: false,
  };

  let pos = 0;
  let sawInReasoningStandalone = false;

  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++] || null;

  function buildOpNode(tok, negated) {
    const key = tok.key;
    const val = String(tok.value ?? '').trim();
    if (!val) return null;

    if (key === 'in') {
      const lower = val.toLowerCase();
      if (lower === 'swipe') {
        directives.matchMode = negated ? 'timeline' : 'swipe';
        return null;
      }
      if (lower === 'timeline') {
        directives.matchMode = negated ? 'swipe' : 'timeline';
        return null;
      }
      if (lower === 'all-chats' || lower === 'allchats') {
        if (!negated) directives.allChats = true;
        return null;
      }
      if (lower === 'reasoning') {
        directives.includeReasoning = !negated;
        if (!negated) {
          directives.usedReasoningScope = true;
          sawInReasoningStandalone = true;
        }
        return null;
      }
      if (lower === 'text') {
        directives.includeReasoning = negated;
        return null;
      }
      return null;
    }

    if (key === 'reasoning') {
      directives.usedReasoningScope = true;
      return { kind: 'text', text: val, reasoningOnly: true };
    }

    if (key === 'floor') {
      const parsed = parseFloorSpec(val);
      if (!parsed) return null;
      return { kind: 'meta', op: 'floor', value: val, parsed };
    }

    if (key === 'newer_than' || key === 'older_than') {
      const durationMs = parseDurationMs(val);
      if (durationMs === null) return null;
      return { kind: 'meta', op: key, value: val, parsed: { durationMs } };
    }

    if (key === 'after' || key === 'before') {
      const boundaryMs = parseDateBoundaryMs(val, key === 'before');
      if (boundaryMs === null) return null;
      return { kind: 'meta', op: key, value: val, parsed: { boundaryMs } };
    }

    return { kind: 'meta', op: key, value: val, valueLower: val.toLowerCase() };
  }

  function parsePrimary(negated = false) {
    const tok = peek();
    if (!tok) return null;

    if (tok.type === 'LPAREN') {
      consume();
      const inner = parseExpr(true);
      if (peek()?.type === 'RPAREN') consume();
      return inner;
    }

    if (tok.type === 'TERM') {
      consume();
      if (!tok.value) return null;
      return { kind: 'text', text: tok.value, reasoningOnly: false };
    }

    if (tok.type === 'OP') {
      consume();
      return buildOpNode(tok, negated);
    }

    return null;
  }

  function parseUnary() {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === 'NOT') {
      consume();
      if (tok.dangling) return null;
      // 处理 -in:reasoning 这类全局指令取反，直接传入 negated=true 不再额外包裹 NOT
      if (peek()?.type === 'OP' && peek().key === 'in') {
        const opTok = consume();
        return buildOpNode(opTok, true);
      }
      const child = parseUnary();
      if (!child) return null;
      return { kind: 'not', child };
    }
    return parsePrimary(false);
  }

  function parseOr() {
    let first = parseUnary();
    while (peek()?.type === 'OR') {
      consume();
      const rhs = parseUnary();
      if (!rhs) continue;
      if (!first) {
        first = rhs;
      } else if (first.kind === 'or') {
        first.children.push(rhs);
      } else {
        first = { kind: 'or', children: [first, rhs] };
      }
    }
    return first;
  }

  function parseExpr(stopAtRparen = false) {
    const items = [];
    while (pos < tokens.length) {
      const tok = peek();
      if (tok.type === 'RPAREN') {
        if (stopAtRparen) break;
        consume();
        continue;
      }
      if (tok.type === 'AND' || tok.type === 'OR') {
        consume();
        continue;
      }
      const prevPos = pos;
      const node = parseOr();
      if (node) {
        items.push(node);
      } else if (pos === prevPos) {
        consume();
      }
    }
    if (items.length === 0) return null;
    if (items.length === 1) return items[0];
    return { kind: 'and', children: items };
  }

  let ast = parseExpr(false);

  // 仅输入 in:reasoning 且无其他词或过滤条件时，退化为筛选所有含思考过程的 Swipe
  if (!ast && sawInReasoningStandalone) {
    ast = { kind: 'meta', op: 'has', value: 'reasoning', valueLower: 'reasoning' };
  }

  return { tokens, ast, directives };
}

/**
 * 判断某个快捷预设在当前查询字符串中是否处于激活态。
 */
export function isPresetActiveInQuery(rawQuery, preset) {
  if (!preset || preset.isQuotePair || preset.isOperatorWord) return false;
  const tokens = tokenizeQuery(rawQuery);
  if (preset.isPrefix) {
    if (!preset.prefixKey) return false;
    return tokens.some(t => t.type === 'OP' && t.key === preset.prefixKey && t.value.length > 0);
  }
  const targetLower = preset.token.toLowerCase();
  return tokens.some(t => t.raw.toLowerCase() === targetLower);
}

function cleanQuerySpacing(str) {
  return str.replace(/\s{2,}/g, ' ').trim();
}

/**
 * 点击谷歌风格标签时，自动在搜索框中切换、互斥替换或键入对应语法。
 */
export function toggleQueryToken(rawQuery, preset) {
  const src = String(rawQuery ?? '');
  if (!preset) return { query: src, cursor: src.length, openCompletion: false };

  if (preset.isQuotePair) {
    const trimmed = src.trimEnd();
    const sep = trimmed ? ' ' : '';
    const next = `${trimmed}${sep}""`;
    return { query: next, cursor: next.length - 1, openCompletion: false };
  }

  if (preset.isOperatorWord) {
    const trimmed = src.trimEnd();
    const sep = trimmed ? ' ' : '';
    const next = `${trimmed}${sep}${preset.token} `;
    return { query: next, cursor: next.length, openCompletion: false };
  }

  if (preset.isPrefix) {
    const tokens = tokenizeQuery(src);
    // 若末尾已是同一空前缀，直接保留并触发补全
    const last = tokens[tokens.length - 1];
    if (last && last.raw.toLowerCase() === preset.token.toLowerCase() && last.end === src.trimEnd().length) {
      const next = src.trimEnd();
      return { query: next, cursor: next.length, openCompletion: Boolean(preset.prefixKey) };
    }
    const trimmed = src.trimEnd();
    const sep = trimmed ? ' ' : '';
    const next = `${trimmed}${sep}${preset.token}`;
    return { query: next, cursor: next.length, openCompletion: Boolean(preset.prefixKey) };
  }

  const tokens = tokenizeQuery(src);
  const targetLower = preset.token.toLowerCase();

  // 1. 已存在完全相同的 token -> 移除
  const exactIdx = tokens.findIndex(t => t.raw.toLowerCase() === targetLower);
  if (exactIdx !== -1) {
    const tok = tokens[exactIdx];
    const before = src.slice(0, tok.start);
    const after = src.slice(tok.end);
    const merged = cleanQuerySpacing(`${before} ${after}`);
    return { query: merged ? `${merged} ` : '', cursor: merged ? merged.length + 1 : 0, openCompletion: false };
  }

  // 2. 存在同互斥组的 token -> 原地替换
  const mutexFn = preset.mutexGroup ? MUTEX_MATCHERS[preset.mutexGroup] : null;
  if (mutexFn) {
    const conflictIdx = tokens.findIndex(mutexFn);
    if (conflictIdx !== -1) {
      const tok = tokens[conflictIdx];
      const before = src.slice(0, tok.start);
      const after = src.slice(tok.end);
      const next = `${before}${preset.token}${after}`;
      const normalized = cleanQuerySpacing(next);
      return { query: `${normalized} `, cursor: normalized.length + 1, openCompletion: false };
    }
  }

  // 3. 追加到末尾并留一个空格方便继续输入关键词
  const trimmed = src.trimEnd();
  const sep = trimmed ? ' ' : '';
  const next = `${trimmed}${sep}${preset.token} `;
  return { query: next, cursor: next.length, openCompletion: false };
}

/**
 * 检测光标处是否正在输入带值操作符（如 model:cl、from:、chat:、is:），供候选浮层使用。
 */
export function detectActiveCompletion(rawQuery, cursorPos) {
  const src = String(rawQuery ?? '');
  const pos = typeof cursorPos === 'number' ? Math.max(0, Math.min(cursorPos, src.length)) : src.length;
  const tokens = tokenizeQuery(src);

  for (const tok of tokens) {
    if (tok.type !== 'OP') continue;
    if (pos >= tok.start + tok.rawKey.length + 1 && pos <= tok.end) {
      if (tok.key === 'floor' || tok.key === 'after' || tok.key === 'before' || tok.key === 'reasoning') {
        return null;
      }
      return {
        key: tok.key,
        rawKey: tok.rawKey,
        prefix: tok.value,
        tokenStart: tok.start,
        tokenEnd: tok.end,
      };
    }
  }
  return null;
}

/**
 * 依据当前对话树或已加载的多聊天数据集，为光标处操作符生成候选补全项。
 */
export function buildCompletionCandidates(completion, treeData, { limit = 12 } = {}) {
  if (!completion) return [];
  const prefixLower = String(completion.prefix ?? '').toLowerCase();

  if (STATIC_VALUE_COMPLETIONS[completion.key]) {
    return STATIC_VALUE_COMPLETIONS[completion.key]
      .filter(it => !prefixLower || it.value.toLowerCase().includes(prefixLower) || it.label.toLowerCase().includes(prefixLower))
      .slice(0, limit);
  }

  const flatEntries = Array.isArray(treeData?.flatEntries) ? treeData.flatEntries : [];

  if (completion.key === 'model') {
    const counts = new Map();
    for (const en of flatEntries) {
      if (!en?.model) continue;
      counts.set(en.model, (counts.get(en.model) || 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .filter(([val]) => !prefixLower || val.toLowerCase().includes(prefixLower))
      .slice(0, limit)
      .map(([value, count]) => ({ value, label: value, meta: `${count} 条` }));
  }

  if (completion.key === 'from') {
    const items = [
      { value: 'user', label: '我发送的', meta: 'from:user' },
      { value: 'assistant', label: '助手回复', meta: 'from:assistant' },
    ];
    const counts = new Map();
    for (const en of flatEntries) {
      if (!en?.name) continue;
      counts.set(en.name, (counts.get(en.name) || 0) + 1);
    }
    const speakers = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, count]) => ({ value, label: value, meta: `${count} 条` }));
    return [...items, ...speakers]
      .filter(it => !prefixLower || it.value.toLowerCase().includes(prefixLower) || it.label.toLowerCase().includes(prefixLower))
      .slice(0, limit);
  }

  if (completion.key === 'chat') {
    const files = new Map();
    if (treeData?.isMultiChat && Array.isArray(treeData.chatTrees)) {
      for (const ct of treeData.chatTrees) {
        if (ct?.chatFile) files.set(ct.chatFile, ct.stats?.totalEntries || 0);
      }
    } else {
      for (const en of flatEntries) {
        if (en?.chatFile) files.set(en.chatFile, (files.get(en.chatFile) || 0) + 1);
      }
    }
    return Array.from(files.entries())
      .filter(([val]) => !prefixLower || val.toLowerCase().includes(prefixLower))
      .slice(0, limit)
      .map(([value, count]) => ({ value, label: value, meta: `${count} 条` }));
  }

  return [];
}

/**
 * 将选中的候选值写回光标所在操作符位置，含空格值自动补双引号。
 */
export function applyCompletion(rawQuery, completion, value) {
  const src = String(rawQuery ?? '');
  if (!completion) return { query: src, cursor: src.length };
  const safeVal = /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
  const replacement = `${completion.rawKey}:${safeVal}`;
  const before = src.slice(0, completion.tokenStart);
  const after = src.slice(completion.tokenEnd);
  const needSpaceAfter = after.length === 0 || !isSpace(after[0]);
  const query = `${before}${replacement}${needSpaceAfter ? ' ' : ''}${after}`;
  const cursor = before.length + replacement.length + (needSpaceAfter ? 1 : 0);
  return { query, cursor };
}
