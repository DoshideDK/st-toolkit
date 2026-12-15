/**
 * 分支搜索器检索与高亮引擎（纯内存、无副作用）。
 * 支持谷歌风格布尔与操作符语法、同时间线跨层匹配、分层跨度排序、正则匹配与安全 HTML 高亮。
 */

import { escapeHtml } from '../../shared/utils.js';
import { parseGoogleQuery } from './query-syntax.js';

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHighlightRegexFromTerms(terms, flags) {
  const unique = Array.from(new Set(terms.filter(Boolean)));
  if (!unique.length) return null;
  const sorted = [...unique].sort((a, b) => b.length - a.length);
  return new RegExp(sorted.map(escapeRegExp).join('|'), flags);
}

/**
 * 编译查询条件为统一匹配器（普通模式走谷歌风格语法树，正则模式保持原始正则直通）。
 * @param {string} rawQuery
 * @param {{ caseSensitive?: boolean, useRegex?: boolean }} options
 */
export function compileQuery(rawQuery, { caseSensitive = false, useRegex = false } = {}) {
  const trimmed = String(rawQuery ?? '').trim();
  const emptyDirectives = {
    matchMode: 'timeline',
    includeReasoning: null,
    allChats: false,
    usedReasoningScope: false,
  };

  if (!trimmed) {
    return {
      active: false,
      error: null,
      terms: [],
      highlightRegex: null,
      testRegexes: [],
      mode: 'timeline',
      useRegex: Boolean(useRegex),
      ast: null,
      directives: emptyDirectives,
      positiveLeaves: [],
      hasPositiveText: false,
    };
  }

  const flags = caseSensitive ? 'g' : 'gi';
  const testFlags = caseSensitive ? '' : 'i';

  if (useRegex) {
    try {
      const highlightRegex = new RegExp(trimmed, flags);
      const testRegex = new RegExp(trimmed, testFlags);
      return {
        active: true,
        error: null,
        terms: [trimmed],
        highlightRegex,
        testRegexes: [testRegex],
        mode: 'swipe',
        useRegex: true,
        ast: null,
        directives: { ...emptyDirectives, matchMode: 'swipe' },
        positiveLeaves: [],
        hasPositiveText: true,
      };
    } catch (err) {
      return {
        active: true,
        error: err?.message || '正则表达式语法错误',
        terms: [],
        highlightRegex: null,
        testRegexes: [],
        mode: 'swipe',
        useRegex: true,
        ast: null,
        directives: { ...emptyDirectives, matchMode: 'swipe' },
        positiveLeaves: [],
        hasPositiveText: false,
      };
    }
  }

  const { ast, directives } = parseGoogleQuery(trimmed);
  const positiveLeaves = [];
  const positiveTermList = [];

  function annotateAst(node, inNegation) {
    if (!node) return;
    if (node.kind === 'text') {
      node.regex = new RegExp(escapeRegExp(node.text), testFlags);
      if (!inNegation) {
        node.leafIdx = positiveLeaves.length;
        positiveLeaves.push(node);
        positiveTermList.push(node.text);
      } else {
        node.leafIdx = -1;
      }
      return;
    }
    if (node.kind === 'not') {
      annotateAst(node.child, !inNegation);
      return;
    }
    if (node.kind === 'and' || node.kind === 'or') {
      for (const ch of node.children) annotateAst(ch, inNegation);
    }
  }

  annotateAst(ast, false);

  const terms = Array.from(new Set(positiveTermList));
  const highlightRegex = buildHighlightRegexFromTerms(terms, flags);
  const testRegexes = terms.map(t => new RegExp(escapeRegExp(t), testFlags));

  return {
    active: Boolean(ast),
    error: null,
    terms,
    highlightRegex,
    testRegexes,
    mode: directives.matchMode,
    useRegex: false,
    ast,
    directives,
    positiveLeaves,
    hasPositiveText: positiveLeaves.length > 0,
    highlightFlags: flags,
  };
}

/**
 * 收集文本中所有匹配区间 [{ start, end }]（限制单条最多 2000 处避免极端正则卡顿）。
 */
function findMatchesInText(text, highlightRegex, maxMatches = 2000) {
  if (!text || !highlightRegex) return [];
  const ranges = [];
  const re = new RegExp(highlightRegex.source, highlightRegex.flags);
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      if (re.lastIndex > text.length) break;
      continue;
    }
    ranges.push({ start: m.index, end: m.index + m[0].length });
    if (ranges.length >= maxMatches) break;
  }
  return ranges;
}

/**
 * 生成以首个命中点为中心的上下文高亮摘要 HTML。
 */
export function buildSnippetHtml(text, highlightRegex, { radius = 58, maxLen = 180, markClass = 'stk-be-mark' } = {}) {
  const source = String(text ?? '');
  if (!source) return '';

  const normalized = source.replace(/\s+/g, ' ').trim();
  if (!highlightRegex) {
    const clipped = normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
    return escapeHtml(clipped);
  }

  const ranges = findMatchesInText(normalized, highlightRegex, 60);
  if (ranges.length === 0) {
    const clipped = normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
    return escapeHtml(clipped);
  }

  const first = ranges[0];
  const winStart = Math.max(0, first.start - radius);
  const winEnd = Math.min(normalized.length, Math.max(first.end + radius, winStart + maxLen));
  const slice = normalized.slice(winStart, winEnd);
  const sliceRanges = findMatchesInText(slice, highlightRegex, 40);

  let html = winStart > 0 ? '…' : '';
  let cursor = 0;
  for (const r of sliceRanges) {
    if (r.start < cursor) continue;
    html += escapeHtml(slice.slice(cursor, r.start));
    html += `<mark class="${markClass}">${escapeHtml(slice.slice(r.start, r.end))}</mark>`;
    cursor = r.end;
  }
  html += escapeHtml(slice.slice(cursor));
  if (winEnd < normalized.length) html += '…';
  return html;
}

/**
 * 将完整文本渲染为带序号标记的高亮 HTML，供预览区上下跳转匹配项。
 */
export function highlightFullText(text, highlightRegex, { markClass = 'stk-be-mark', startIdx = 0 } = {}) {
  const source = String(text ?? '');
  if (!source) return { html: '', count: 0 };
  if (!highlightRegex) {
    return { html: escapeHtml(source), count: 0 };
  }

  const ranges = findMatchesInText(source, highlightRegex, 2000);
  if (ranges.length === 0) {
    return { html: escapeHtml(source), count: 0 };
  }

  let html = '';
  let cursor = 0;
  let count = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    html += escapeHtml(source.slice(cursor, r.start));
    html += `<mark class="${markClass}" data-match-idx="${startIdx + count}">${escapeHtml(source.slice(r.start, r.end))}</mark>`;
    cursor = r.end;
    count += 1;
  }
  html += escapeHtml(source.slice(cursor));
  return { html, count };
}

/**
 * 判断单条 FlatSwipeEntry 是否满足角色与分支范围过滤器。
 */
export function passesFilters(entry, { role = 'all', scope = 'all' } = {}) {
  if (!entry) return false;
  if (role === 'user' && !entry.isUser) return false;
  if (role === 'assistant' && entry.isUser) return false;

  if (scope === 'mainline' && !entry.isOnCurrentMainline) return false;
  if (scope === 'non-mainline' && entry.isOnCurrentMainline) return false;
  return true;
}

function testTextLeafOnEntry(leaf, entry, includeReasoning) {
  if (!entry) return false;
  if (leaf.reasoningOnly) {
    return Boolean(entry.reasoning && leaf.regex.test(entry.reasoning));
  }
  if (entry.text && leaf.regex.test(entry.text)) return true;
  if (includeReasoning && entry.reasoning && leaf.regex.test(entry.reasoning)) return true;
  return false;
}

function testMetaLeafOnEntry(leaf, entry, now) {
  if (!entry) return false;
  const valLower = leaf.valueLower || '';

  switch (leaf.op) {
    case 'from':
      if (valLower === 'user') return Boolean(entry.isUser);
      if (valLower === 'assistant' || valLower === 'ai') return !entry.isUser;
      return String(entry.name || '').toLowerCase().includes(valLower);

    case 'is':
      if (valLower === 'mainline') return Boolean(entry.isOnCurrentMainline);
      if (valLower === 'alt' || valLower === 'non-mainline') return !entry.isOnCurrentMainline;
      if (valLower === 'hidden') return Boolean(entry.isSystem);
      if (valLower === 'branch') {
        return Boolean(entry.isBranchPoint || entry.swipeCount > 1 || entry.childEntryCount > 0);
      }
      if (valLower === 'user') return Boolean(entry.isUser);
      if (valLower === 'assistant' || valLower === 'ai') return !entry.isUser;
      if (valLower === 'current-chat') return Boolean(entry.isCurrentChat);
      return false;

    case 'has':
      if (valLower === 'reasoning') return Boolean(entry.reasoning && entry.reasoning.trim().length > 0);
      if (valLower === 'branch' || valLower === 'swipes') {
        return Boolean(entry.isBranchPoint || entry.swipeCount > 1 || entry.childEntryCount > 0);
      }
      return false;

    case 'model':
      return String(entry.model || '').toLowerCase().includes(valLower);

    case 'chat':
      return String(entry.chatFile || '').toLowerCase().includes(valLower);

    case 'floor':
      return entry.mesId >= leaf.parsed.min && entry.mesId <= leaf.parsed.max;

    case 'newer_than':
      return typeof entry.timestamp === 'number' && entry.timestamp >= now - leaf.parsed.durationMs;

    case 'older_than':
      return typeof entry.timestamp === 'number' && entry.timestamp <= now - leaf.parsed.durationMs;

    case 'after':
      return typeof entry.timestamp === 'number' && entry.timestamp >= leaf.parsed.boundaryMs;

    case 'before':
      return typeof entry.timestamp === 'number' && entry.timestamp <= leaf.parsed.boundaryMs;

    default:
      return false;
  }
}

const EMPTY_SOURCES = new Map();

function singleSourceMap(entry, leafIdx) {
  const m = new Map();
  m.set(entry.id, { entry, leafIndices: new Set([leafIdx]) });
  return m;
}

function mergeSourceMaps(results) {
  const merged = new Map();
  for (const r of results) {
    if (!r.sources || r.sources.size === 0) continue;
    for (const [id, item] of r.sources.entries()) {
      const prev = merged.get(id);
      if (!prev) {
        merged.set(id, { entry: item.entry, leafIndices: new Set(item.leafIndices) });
      } else {
        for (const idx of item.leafIndices) prev.leafIndices.add(idx);
      }
    }
  }
  return merged;
}

function measureBranchSpan(res, anchorEntry) {
  let minMesId = anchorEntry.mesId;
  let externalCount = 0;
  if (res.sources) {
    for (const [id, item] of res.sources.entries()) {
      if (id !== anchorEntry.id) {
        externalCount += 1;
        if (item.entry.mesId < minMesId) minMesId = item.entry.mesId;
      }
    }
  }
  return {
    span: Math.max(0, anchorEntry.mesId - minMesId),
    externalCount,
  };
}

function isBetterOrCandidate(cand, best, anchorEntry) {
  if (!best) return true;
  if (cand.selfContributed !== best.selfContributed) return cand.selfContributed;
  const cMetric = measureBranchSpan(cand, anchorEntry);
  const bMetric = measureBranchSpan(best, anchorEntry);
  if (cMetric.span !== bMetric.span) return cMetric.span < bMetric.span;
  if (cMetric.externalCount !== bMetric.externalCount) return cMetric.externalCount < bMetric.externalCount;
  return false;
}

function evalAstNode(node, entry, selfLeafSet, timelineArr, matchMode, includeReasoning, now) {
  if (!node) {
    return { matched: false, selfContributed: false, needsText: false, sources: EMPTY_SOURCES };
  }

  if (node.kind === 'meta') {
    return {
      matched: testMetaLeafOnEntry(node, entry, now),
      selfContributed: false,
      needsText: false,
      sources: EMPTY_SOURCES,
    };
  }

  if (node.kind === 'text') {
    if (node.leafIdx >= 0) {
      if (selfLeafSet.has(node.leafIdx)) {
        return {
          matched: true,
          selfContributed: true,
          needsText: true,
          sources: singleSourceMap(entry, node.leafIdx),
        };
      }
      if (matchMode === 'timeline' && timelineArr?.[node.leafIdx]) {
        return {
          matched: true,
          selfContributed: false,
          needsText: true,
          sources: singleSourceMap(timelineArr[node.leafIdx], node.leafIdx),
        };
      }
      return { matched: false, selfContributed: false, needsText: true, sources: EMPTY_SOURCES };
    }
    // 处于否定子树内：直接针对当前 Swipe 判定
    const ok = testTextLeafOnEntry(node, entry, includeReasoning);
    return { matched: ok, selfContributed: false, needsText: false, sources: EMPTY_SOURCES };
  }

  if (node.kind === 'not') {
    const childOnSelf = evalAstNode(node.child, entry, selfLeafSet, null, 'swipe', includeReasoning, now);
    return {
      matched: !childOnSelf.matched,
      selfContributed: false,
      needsText: false,
      sources: EMPTY_SOURCES,
    };
  }

  if (node.kind === 'and') {
    const subResults = [];
    let selfContributed = false;
    let needsText = false;
    for (const ch of node.children) {
      const r = evalAstNode(ch, entry, selfLeafSet, timelineArr, matchMode, includeReasoning, now);
      if (!r.matched) {
        return { matched: false, selfContributed: false, needsText: false, sources: EMPTY_SOURCES };
      }
      if (r.selfContributed) selfContributed = true;
      if (r.needsText) needsText = true;
      subResults.push(r);
    }
    return {
      matched: true,
      selfContributed,
      needsText,
      sources: mergeSourceMaps(subResults),
    };
  }

  if (node.kind === 'or') {
    let best = null;
    for (const ch of node.children) {
      const r = evalAstNode(ch, entry, selfLeafSet, timelineArr, matchMode, includeReasoning, now);
      if (!r.matched) continue;
      if (isBetterOrCandidate(r, best, entry)) {
        best = r;
      }
    }
    return best || { matched: false, selfContributed: false, needsText: false, sources: EMPTY_SOURCES };
  }

  return { matched: false, selfContributed: false, needsText: false, sources: EMPTY_SOURCES };
}

/**
 * 在全树扁平节点列表上执行检索。
 *
 * @param {Array<object>} flatEntries buildChatBranchTree 返回的 flatEntries（前序 DFS 顺序）
 * @param {string} rawQuery
 * @param {{
 *   role?: 'all' | 'assistant' | 'user',
 *   scope?: 'all' | 'mainline' | 'non-mainline' | 'all-chats',
 *   caseSensitive?: boolean,
 *   useRegex?: boolean,
 *   includeReasoning?: boolean,
 *   markClass?: string,
 *   now?: number,
 * }} options
 */
export function searchEntries(flatEntries, rawQuery, options = {}) {
  const {
    role = 'all',
    scope = 'all',
    caseSensitive = false,
    useRegex = false,
    includeReasoning = false,
    markClass = 'stk-be-mark',
    now = Date.now(),
  } = options;

  const compiled = compileQuery(rawQuery, { caseSensitive, useRegex });
  const matchById = new Map();
  const contextHitById = new Map();
  const matches = [];

  const effectiveIncludeReasoning =
    compiled.directives.includeReasoning !== null
      ? compiled.directives.includeReasoning
      : Boolean(includeReasoning);
  const highlightReasoning = effectiveIncludeReasoning || compiled.directives.usedReasoningScope;

  if (compiled.error) {
    return {
      compiled,
      error: compiled.error,
      matches,
      matchById,
      contextHitById,
      totalOccurrences: 0,
      exactCount: 0,
      crossFloorCount: 0,
      effectiveIncludeReasoning: highlightReasoning,
    };
  }

  if (!compiled.active) {
    return {
      compiled,
      error: null,
      matches,
      matchById,
      contextHitById,
      totalOccurrences: 0,
      exactCount: 0,
      crossFloorCount: 0,
      effectiveIncludeReasoning: highlightReasoning,
    };
  }

  let totalOccurrences = 0;

  // 正则模式：保持原始单条 Swipe 直通检索
  if (compiled.useRegex) {
    const testRe = compiled.testRegexes[0];
    for (const entry of flatEntries) {
      if (!passesFilters(entry, { role, scope })) continue;
      const combined = effectiveIncludeReasoning && entry.reasoning ? `${entry.text}\n${entry.reasoning}` : entry.text;
      if (!testRe.test(combined)) continue;

      const textRanges = findMatchesInText(entry.text, compiled.highlightRegex, 500);
      const reasoningRanges =
        effectiveIncludeReasoning && entry.reasoning
          ? findMatchesInText(entry.reasoning, compiled.highlightRegex, 500)
          : [];
      const matchCount = textRanges.length + reasoningRanges.length;
      if (matchCount === 0) continue;

      const hitReasoning = reasoningRanges.length > 0;
      const snippetSource = textRanges.length > 0 ? entry.text : entry.reasoning;
      const snippetHtml = buildSnippetHtml(snippetSource, compiled.highlightRegex, { markClass });

      const info = {
        entry,
        matchCount,
        textMatchCount: textRanges.length,
        reasoningMatchCount: reasoningRanges.length,
        hitReasoning,
        snippetFromReasoning: textRanges.length === 0 && hitReasoning,
        snippetHtml,
        isCrossFloor: false,
        span: 0,
        contextMatches: [],
        filterOnly: false,
      };
      matches.push(info);
      matchById.set(entry.id, info);
      totalOccurrences += matchCount;
    }

    return {
      compiled,
      error: null,
      matches,
      matchById,
      contextHitById,
      totalOccurrences,
      exactCount: matches.length,
      crossFloorCount: 0,
      effectiveIncludeReasoning: highlightReasoning,
    };
  }

  // 谷歌语法 + 时间线感知检索（写时复制维护每条时间线的最近命中祖先）
  const leafCount = compiled.positiveLeaves.length;
  const ancestorLastSeen = new Map();
  const focusRegexCache = new Map();

  function getContextFocusRegex(leafIndices) {
    const key = Array.from(leafIndices).sort((a, b) => a - b).join(',');
    let re = focusRegexCache.get(key);
    if (re !== undefined) return re;
    const leafTerms = [];
    for (const idx of leafIndices) {
      const leaf = compiled.positiveLeaves[idx];
      if (leaf?.text) leafTerms.push(leaf.text);
    }
    re = buildHighlightRegexFromTerms(leafTerms, compiled.highlightFlags || 'gi') || compiled.highlightRegex;
    focusRegexCache.set(key, re);
    return re;
  }

  for (let i = 0; i < flatEntries.length; i++) {
    const entry = flatEntries[i];
    if (!entry) continue;

    // 1. 无论当前 Swipe 是否通过外层过滤，先按真实时间线记录它贡献的关键词，供同时间线下文回溯
    const selfLeafSet = new Set();
    if (leafCount > 0) {
      for (let k = 0; k < leafCount; k++) {
        if (testTextLeafOnEntry(compiled.positiveLeaves[k], entry, effectiveIncludeReasoning)) {
          selfLeafSet.add(k);
        }
      }
    }

    let timelineArr = entry.parentId ? ancestorLastSeen.get(entry.parentId) || null : null;
    if (selfLeafSet.size > 0) {
      timelineArr = timelineArr ? timelineArr.slice() : new Array(leafCount).fill(null);
      for (const idx of selfLeafSet) {
        timelineArr[idx] = entry;
      }
    }
    if (timelineArr) {
      ancestorLastSeen.set(entry.id, timelineArr);
    }

    // 2. 应用外层范围与角色过滤
    if (!passesFilters(entry, { role, scope })) continue;

    // 3. 在当前 Swipe 与其唯一上文时间线上求值 AST
    const evalRes = evalAstNode(
      compiled.ast,
      entry,
      selfLeafSet,
      timelineArr,
      compiled.mode,
      effectiveIncludeReasoning,
      now,
    );
    if (!evalRes.matched) continue;
    if (evalRes.needsText && !evalRes.selfContributed) continue;

    const externalItems = [];
    if (evalRes.sources) {
      for (const [srcId, item] of evalRes.sources.entries()) {
        if (srcId !== entry.id) externalItems.push(item);
      }
    }
    externalItems.sort((a, b) => a.entry.mesId - b.entry.mesId);

    const isCrossFloor = externalItems.length > 0;
    const span = isCrossFloor ? Math.max(0, entry.mesId - externalItems[0].entry.mesId) : 0;
    const filterOnly = !evalRes.needsText;

    const selfHighlightRe = filterOnly ? null : compiled.highlightRegex;
    const textRanges = selfHighlightRe ? findMatchesInText(entry.text, selfHighlightRe, 500) : [];
    const reasoningRanges =
      selfHighlightRe && highlightReasoning && entry.reasoning
        ? findMatchesInText(entry.reasoning, selfHighlightRe, 500)
        : [];
    const matchCount = textRanges.length + reasoningRanges.length;

    const hitReasoning = reasoningRanges.length > 0;
    const snippetFromReasoning = textRanges.length === 0 && hitReasoning;
    const snippetSource = snippetFromReasoning ? entry.reasoning : entry.text;
    const snippetHtml = buildSnippetHtml(snippetSource, selfHighlightRe, { markClass });

    const contextMatches = externalItems.map(item => {
      const ctxEntry = item.entry;
      const focusRe = getContextFocusRegex(item.leafIndices);
      const ctxTextRanges = findMatchesInText(ctxEntry.text, focusRe, 100);
      const ctxReasoningRanges =
        highlightReasoning && ctxEntry.reasoning
          ? findMatchesInText(ctxEntry.reasoning, focusRe, 100)
          : [];
      const ctxFromReasoning = ctxTextRanges.length === 0 && ctxReasoningRanges.length > 0;
      const ctxSource = ctxFromReasoning ? ctxEntry.reasoning : ctxEntry.text;
      const ctxSnippetHtml = buildSnippetHtml(ctxSource, focusRe, { radius: 34, maxLen: 108, markClass });

      const existingCtx = contextHitById.get(ctxEntry.id);
      if (!existingCtx) {
        contextHitById.set(ctxEntry.id, {
          entry: ctxEntry,
          anchorIds: new Set([entry.id]),
          snippetHtml: ctxSnippetHtml,
          snippetFromReasoning: ctxFromReasoning,
        });
      } else {
        existingCtx.anchorIds.add(entry.id);
      }

      return {
        entry: ctxEntry,
        floorDelta: Math.max(0, entry.mesId - ctxEntry.mesId),
        snippetHtml: ctxSnippetHtml,
        snippetFromReasoning: ctxFromReasoning,
      };
    });

    const info = {
      entry,
      matchCount,
      textMatchCount: textRanges.length,
      reasoningMatchCount: reasoningRanges.length,
      hitReasoning,
      snippetFromReasoning,
      snippetHtml,
      isCrossFloor,
      span,
      contextMatches,
      filterOnly,
      _orderIdx: matches.length,
    };
    matches.push(info);
    matchById.set(entry.id, info);
    totalOccurrences += matchCount;
  }

  // 时间线模式下：同 Swipe 全命中置顶，跨层命中按楼层跨度升序排列，同跨度保持原树顺序
  if (compiled.mode === 'timeline' && compiled.hasPositiveText) {
    matches.sort((a, b) => {
      if (a.isCrossFloor !== b.isCrossFloor) return a.isCrossFloor ? 1 : -1;
      if (a.span !== b.span) return a.span - b.span;
      return a._orderIdx - b._orderIdx;
    });
  }

  let exactCount = 0;
  let crossFloorCount = 0;
  for (const m of matches) {
    delete m._orderIdx;
    if (m.isCrossFloor) crossFloorCount += 1;
    else exactCount += 1;
  }

  return {
    compiled,
    error: null,
    matches,
    matchById,
    contextHitById,
    totalOccurrences,
    exactCount,
    crossFloorCount,
    effectiveIncludeReasoning: highlightReasoning,
  };
}

export const SORT_OPTIONS = [
  { value: 'relevance', label: '相关优先', title: '同 Swipe 精准命中置顶，跨层按跨度升序，同级最新在前' },
  { value: 'newest', label: '最新优先', title: '按消息时间从新到旧排列' },
  { value: 'oldest', label: '最早优先', title: '按消息时间从旧到新排列' },
  { value: 'floor-desc', label: '楼层倒序', title: '从末层向 #0 倒序排列' },
  { value: 'floor-asc', label: '楼层正序', title: '从 #0 向末层正序排列' },
  { value: 'hits-desc', label: '命中最多', title: '按关键词命中次数从多到少排列' },
];

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 将消息时间戳格式化为简洁本地时间字符串（当年显示 MM-DD HH:mm，跨年显示 YYYY-MM-DD HH:mm）。
 */
export function formatEntryTime(entry, { now = Date.now() } = {}) {
  const ts = entry?.timestamp;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const dt = new Date(ts);
    const curYear = new Date(now).getFullYear();
    const mdhm = `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
    return dt.getFullYear() === curYear ? mdhm : `${dt.getFullYear()}-${mdhm}`;
  }
  return String(entry?.sendDate || '').trim();
}

/**
 * 按指定策略对结果列表排序（纯函数、不修改入参数组，保证严格弱序与稳定性）。
 *
 * @param {Array<{ entry: object, isCrossFloor?: boolean, span?: number, matchCount?: number }>} items
 * @param {string} sortBy
 * @param {{ hasActiveTextQuery?: boolean, chatOrderMap?: Map<string, number> | null }} options
 */
export function sortResultItems(items, sortBy = 'relevance', { hasActiveTextQuery = false, chatOrderMap = null } = {}) {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? [...items] : [];

  const decorated = items.map((item, idx) => ({ item, idx }));
  const getTimeKey = en => (typeof en?.timestamp === 'number' && Number.isFinite(en.timestamp) ? en.timestamp : -Infinity);
  const getChatOrd = en => (chatOrderMap && en?.chatFile ? (chatOrderMap.get(en.chatFile) ?? 0) : 0);

  const cmpNewest = (a, b) => {
    const ea = a.item.entry;
    const eb = b.item.entry;
    const ta = getTimeKey(ea);
    const tb = getTimeKey(eb);
    if (ta !== tb) return tb - ta;
    const ca = getChatOrd(ea);
    const cb = getChatOrd(eb);
    if (ca !== cb) return ca - cb;
    if (ea.mesId !== eb.mesId) return eb.mesId - ea.mesId;
    if (ea.swipeIndex !== eb.swipeIndex) return eb.swipeIndex - ea.swipeIndex;
    return b.idx - a.idx;
  };

  const cmpOldest = (a, b) => {
    const ea = a.item.entry;
    const eb = b.item.entry;
    const ta = getTimeKey(ea);
    const tb = getTimeKey(eb);
    if (ta !== tb) return ta - tb;
    const ca = getChatOrd(ea);
    const cb = getChatOrd(eb);
    if (ca !== cb) return cb - ca;
    if (ea.mesId !== eb.mesId) return ea.mesId - eb.mesId;
    if (ea.swipeIndex !== eb.swipeIndex) return ea.swipeIndex - eb.swipeIndex;
    return a.idx - b.idx;
  };

  const cmpFloorDesc = (a, b) => {
    const ea = a.item.entry;
    const eb = b.item.entry;
    const ca = getChatOrd(ea);
    const cb = getChatOrd(eb);
    if (ca !== cb) return ca - cb;
    if (ea.mesId !== eb.mesId) return eb.mesId - ea.mesId;
    if (ea.swipeIndex !== eb.swipeIndex) return eb.swipeIndex - ea.swipeIndex;
    return b.idx - a.idx;
  };

  const cmpFloorAsc = (a, b) => {
    const ea = a.item.entry;
    const eb = b.item.entry;
    const ca = getChatOrd(ea);
    const cb = getChatOrd(eb);
    if (ca !== cb) return ca - cb;
    if (ea.mesId !== eb.mesId) return ea.mesId - eb.mesId;
    if (ea.swipeIndex !== eb.swipeIndex) return ea.swipeIndex - eb.swipeIndex;
    return a.idx - b.idx;
  };

  const cmpRelevance = (a, b) => {
    if (hasActiveTextQuery) {
      const ca = Boolean(a.item.isCrossFloor);
      const cb = Boolean(b.item.isCrossFloor);
      if (ca !== cb) return ca ? 1 : -1;
      const sa = a.item.span || 0;
      const sb = b.item.span || 0;
      if (sa !== sb) return sa - sb;
    }
    return cmpNewest(a, b);
  };

  const cmpHitsDesc = (a, b) => {
    const ha = a.item.matchCount || 0;
    const hb = b.item.matchCount || 0;
    if (ha !== hb) return hb - ha;
    return cmpRelevance(a, b);
  };

  const comparator =
    sortBy === 'newest'
      ? cmpNewest
      : sortBy === 'oldest'
        ? cmpOldest
        : sortBy === 'floor-desc'
          ? cmpFloorDesc
          : sortBy === 'floor-asc'
            ? cmpFloorAsc
            : sortBy === 'hits-desc'
              ? cmpHitsDesc
              : cmpRelevance;

  decorated.sort(comparator);
  return decorated.map(d => d.item);
}
