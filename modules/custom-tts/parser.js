/**
 * 自定义多角色 TTS 文本解析、角色映射与引号过滤（纯函数，便于测试）。
 */

export const DEFAULT_CHAR_MAP = Object.freeze({});

const MATCH_QUOTES_RE = /"([^"]+)"|「([^」]+)」|“([^”]+)”/g;
const HAS_PUNCT_OR_SYMBOL_RE = /[^\p{L}\p{M}\p{N}\s]/u;
const ONLY_PUNCT_OR_SPACE_RE = /^[\p{P}\s]*$/u;
const STANDARD_QUOTES_RE = /"([^"]+)"|“([^”]+)”|＂([^＂]+)＂/g;

/**
 * 将角色映射对象格式化为多行文本（每行「角色名=音色ID」）。
 * @param {Record<string, string>} map
 * @returns {string}
 */
export function formatCharMapText(map) {
  if (!map || typeof map !== 'object') return '';
  return Object.entries(map)
    .filter(([k, v]) => String(k).trim() && String(v).trim())
    .map(([k, v]) => `${String(k).trim()}=${String(v).trim()}`)
    .join('\n');
}

/**
 * 解析角色映射文本（支持 JSON 对象，或每行 `角色名=音色ID` / `角色名: 音色ID`，忽略空行与 `#` 注释）。
 * @param {string} raw
 * @returns {Record<string, string>}
 */
export function parseCharMapText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return {};

  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result = {};
        for (const [k, v] of Object.entries(parsed)) {
          const key = String(k).trim();
          const val = String(v ?? '').trim();
          if (key && val) result[key] = val;
        }
        return result;
      }
    } catch (_) {
      // JSON 不合法时回退按行解析
    }
  }

  const result = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    let sepIndex = line.indexOf('=');
    if (sepIndex === -1) sepIndex = line.indexOf(':');
    if (sepIndex === -1) sepIndex = line.indexOf('：');
    if (sepIndex === -1) continue;

    const charName = line.slice(0, sepIndex).trim().replace(/^["']|["']$/g, '');
    const voiceId = line.slice(sepIndex + 1).trim().replace(/,$/, '').replace(/^["']|["']$/g, '');
    if (charName && voiceId) {
      result[charName] = voiceId;
    }
  }
  return result;
}

/**
 * 按段落解析多角色对话片段：
 * 1. 按空行 (\n\n) 分段；
 * 2. 提取同种配对引号（英文 ""、日文 「」、中文 “”）；
 * 3. 过滤不含标点/符号的纯文字短引号，并跳过仅含标点/空白的合并文本；
 * 4. 在剔除引号后的旁白文本中，按最早出现位置匹配角色映射表中的角色名。
 *
 * @param {string} message
 * @param {Record<string, string>} charMap
 * @returns {Array<{ text: string, voiceId: string, charName: string }>}
 */
export function parseCustomModeSegments(message, charMap) {
  if (!message || typeof message !== 'string') return [];
  if (!charMap || typeof charMap !== 'object') return [];

  const charNames = Object.keys(charMap);
  if (charNames.length === 0) return [];

  const paragraphs = message.split(/\n\n/);
  const segments = [];

  for (const paragraph of paragraphs) {
    const quotes = paragraph.match(MATCH_QUOTES_RE);
    if (!quotes) continue;

    const quotesContent = quotes.map(q =>
      q
        .replace(/^"([^"]+)"$/, '$1')
        .replace(/^「([^」]+)」$/, '$1')
        .replace(/^“([^”]+)”$/, '$1'),
    );

    const filteredQuotes = quotesContent.filter(content => HAS_PUNCT_OR_SYMBOL_RE.test(content));
    const textToSpeak = filteredQuotes.join(' ');
    if (!textToSpeak || ONLY_PUNCT_OR_SPACE_RE.test(textToSpeak)) {
      continue;
    }

    const leftover = paragraph.replace(MATCH_QUOTES_RE, '');

    let matchedCharName = null;
    let earliestPosition = Infinity;
    for (const candidateCharName of charNames) {
      if (!candidateCharName) continue;
      const position = leftover.indexOf(candidateCharName);
      if (position !== -1 && position < earliestPosition) {
        earliestPosition = position;
        matchedCharName = candidateCharName;
      }
    }

    if (!matchedCharName) continue;
    const voiceId = charMap[matchedCharName];
    if (!voiceId) continue;

    segments.push({
      text: textToSpeak,
      voiceId,
      charName: matchedCharName,
    });
  }

  return segments;
}

/**
 * 仅提取标准双引号（"" / “” / ＂＂），忽略 « » / 「 」 / 『 』。
 * 无匹配时返回空字符串，保持沉默。
 *
 * @param {string} text
 * @param {string} [separator=' ... ']
 * @returns {string}
 */
export function filterStandardQuotes(text, separator = ' ... ') {
  if (!text || typeof text !== 'string') return '';
  const matches = [];
  let match;
  STANDARD_QUOTES_RE.lastIndex = 0;
  while ((match = STANDARD_QUOTES_RE.exec(text)) !== null) {
    const inner = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (inner) matches.push(inner);
  }
  return matches.join(separator);
}
