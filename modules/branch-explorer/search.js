/**
 * 分支搜索器检索与高亮引擎（纯内存、无副作用）。
 * 支持关键词分词 AND 匹配、正则匹配、大小写敏感、角色/分支范围过滤、思考过程检索与安全 HTML 高亮。
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 编译查询条件为统一匹配器。
 * @param {string} rawQuery
 * @param {{ caseSensitive?: boolean, useRegex?: boolean }} options
 */
export function compileQuery(rawQuery, { caseSensitive = false, useRegex = false } = {}) {
  const trimmed = String(rawQuery ?? '').trim();
  if (!trimmed) {
    return { active: false, error: null, terms: [], highlightRegex: null, testRegexes: [] };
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
      };
    } catch (err) {
      return {
        active: true,
        error: err?.message || '正则表达式语法错误',
        terms: [],
        highlightRegex: null,
        testRegexes: [],
      };
    }
  }

  // 普通模式：按空白拆词（AND 逻辑），高亮正则按词长降序防止短词截断长词
  const terms = Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)));
  const sortedForHighlight = [...terms].sort((a, b) => b.length - a.length);
  const highlightRegex = new RegExp(sortedForHighlight.map(escapeRegExp).join('|'), flags);
  const testRegexes = terms.map(t => new RegExp(escapeRegExp(t), testFlags));

  return {
    active: true,
    error: null,
    terms,
    highlightRegex,
    testRegexes,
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
  // 'all' 与 'all-chats' 均包含各自范围内的全部主线与非主线分支
  return true;
}

/**
 * 在全树扁平节点列表上执行检索。
 *
 * @param {Array<object>} flatEntries buildChatBranchTree 返回的 flatEntries
 * @param {string} rawQuery
 * @param {{
 *   role?: 'all' | 'assistant' | 'user',
 *   scope?: 'all' | 'mainline' | 'non-mainline',
 *   caseSensitive?: boolean,
 *   useRegex?: boolean,
 *   includeReasoning?: boolean,
 *   markClass?: string,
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
  } = options;

  const compiled = compileQuery(rawQuery, { caseSensitive, useRegex });
  const matchById = new Map();
  const matches = [];

  if (compiled.error) {
    return {
      compiled,
      error: compiled.error,
      matches,
      matchById,
      totalOccurrences: 0,
    };
  }

  let totalOccurrences = 0;

  for (const entry of flatEntries) {
    if (!passesFilters(entry, { role, scope })) continue;

    if (!compiled.active) {
      continue;
    }

    const combined = includeReasoning && entry.reasoning
      ? `${entry.text}\n${entry.reasoning}`
      : entry.text;

    let allMatched = true;
    for (const re of compiled.testRegexes) {
      if (!re.test(combined)) {
        allMatched = false;
        break;
      }
    }
    if (!allMatched) continue;

    const textRanges = findMatchesInText(entry.text, compiled.highlightRegex, 500);
    const reasoningRanges =
      includeReasoning && entry.reasoning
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
    totalOccurrences,
  };
}
