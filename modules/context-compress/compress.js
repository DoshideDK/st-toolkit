/**
 * 上下文压缩核心逻辑：范围选择、轮数/Token 计数、执行与写回幽灵摘要。
 */

import { LOG_PREFIX } from '../../core/meta.js';
import { isChatGenerating } from '../../shared/generation.js';
import { acquireKeepAlive, releaseKeepAlive } from '../../shared/keep-alive.js';
import {
  clearGhostSummary,
  getGhostSummary,
  putGhostSummaryToPool,
  renderAllGhostSummaries,
  setGhostIdOnMessage,
} from './ghost.js';
import {
  checkAutoRule,
  resolveConnection,
  runDirectTask,
  runMainPathTask,
  warnConnection,
  withPreset,
} from './connection.js';

const LOG = `${LOG_PREFIX}[上下文压缩]`;
const KEEPALIVE_LEASE_ID = 'context-compress:run';

export function findLastSummaryIndex(chat, stCtx) {
  if (!Array.isArray(chat)) return -1;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (getGhostSummary(chat[i], stCtx)) return i;
  }
  return -1;
}

/**
 * 上一次摘要之后、可见（非隐藏）、非摘要消息中，“user + AI 回复”算一轮。
 */
export function countUserTurns(stCtx) {
  const chat = stCtx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return 0;
  let n = 0;
  let pendingUser = false;
  for (let i = findLastSummaryIndex(chat, stCtx) + 1; i < chat.length; i++) {
    const m = chat[i];
    if (!m || m.is_system === true) continue;
    if (m.is_user) {
      pendingUser = true;
    } else if (pendingUser && String(m.mes ?? '').trim()) {
      n++;
      pendingUser = false;
    }
  }
  return n;
}

/**
 * 历史 token：上一次摘要之后所有可见消息的 token 数（含“保留最近 N 条”，它不影响触发）。
 */
export async function countHistoryTokens(stCtx) {
  const chat = stCtx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return 0;
  const start = findLastSummaryIndex(chat, stCtx) + 1;
  const text = chat
    .slice(start)
    .filter(m => m && m.is_system !== true)
    .map(m => String(m.mes ?? ''))
    .join('\n\n');
  if (!text) return 0;
  try {
    if (typeof stCtx.getTokenCountAsync === 'function') return await stCtx.getTokenCountAsync(text);
    if (typeof stCtx.getTokenCount === 'function') return stCtx.getTokenCount(text);
  } catch (e) {
    console.warn(LOG, 'token 计数失败，按字符估算：', e);
  }
  return Math.ceil(text.length / 3.5);
}

function buildMainPathScopeNote(chat, stCtx, targets, kept, includeKept, countOverride, prevSummaries = []) {
  const hasSummary = findLastSummaryIndex(chat, stCtx) >= 0;
  const mergePrev = prevSummaries.length > 0;
  const partial = Number.isFinite(countOverride) && countOverride > 0;
  const excludeKept = !includeKept && kept.length > 0;
  let scope;

  if (partial) {
    scope = excludeKept
      ? `Summarize ONLY the ${targets.length} message(s) that come right before the final ${kept.length} message(s) of the conversation above.`
      : `Summarize ONLY the last ${targets.length + kept.length} message(s) of the conversation above.`;
  } else if (hasSummary && mergePrev) {
    scope = 'Summarize the most recent memory summary together with the part of the conversation above that comes after it.';
  } else if (hasSummary) {
    scope =
      'Summarize ONLY the part of the conversation above that comes after the most recent memory summary. Treat earlier summaries as background, do not repeat them.';
  } else {
    scope = 'Summarize the entire conversation above.';
  }

  if (excludeKept && !partial) {
    scope += ` Do NOT include the final ${kept.length} message(s); they will be kept verbatim.`;
  }
  if (mergePrev) {
    scope +=
      ` The previous memory summary message(s) (${prevSummaries.length}) will be replaced by your output, ` +
      'so merge their content into ONE consolidated summary covering everything, in chronological order.';
  }
  return `${scope} Output only the summary.`;
}

function collectTargets(stCtx, countOverride, keepLast = 0) {
  const chat = stCtx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return { targets: [], kept: [] };

  const eligible = m => m && m.is_system !== true;

  let skip = Math.max(0, Math.floor(Number(keepLast) || 0));
  let end = chat.length;
  const kept = [];
  for (let i = chat.length - 1; i >= 0 && skip > 0; i--) {
    if (eligible(chat[i])) {
      skip--;
      end = i;
      kept.push(i);
    }
  }
  kept.reverse();
  if (skip > 0) return { targets: [], kept };

  if (Number.isFinite(countOverride) && countOverride > 0) {
    const targets = [];
    for (let i = end - 1; i >= 0 && targets.length < countOverride; i--) {
      if (eligible(chat[i])) targets.push(i);
    }
    targets.reverse();
    return { targets, kept };
  }

  const lastSummary = findLastSummaryIndex(chat, stCtx);
  const targets = [];
  for (let i = lastSummary + 1; i < end; i++) {
    if (eligible(chat[i])) targets.push(i);
  }
  return { targets, kept };
}

function collectPrevSummaries(chat, stCtx, targets) {
  if (!Array.isArray(chat) || targets.length === 0) return [];
  const first = targets[0];
  const last = targets[targets.length - 1];
  const out = [];

  for (let i = first - 1; i >= 0; i--) {
    const m = chat[i];
    if (!m) continue;
    if (getGhostSummary(m, stCtx)) {
      out.push(i);
      continue;
    }
    if (m.is_system === true) continue;
    break;
  }
  out.reverse();

  for (let i = first; i <= last; i++) {
    const m = chat[i];
    if (m && getGhostSummary(m, stCtx) && !out.includes(i)) {
      out.push(i);
    }
  }
  return out;
}

function getChatId(stCtx) {
  try {
    return typeof stCtx.getCurrentChatId === 'function' ? stCtx.getCurrentChatId() : stCtx.chatId;
  } catch {
    return undefined;
  }
}

export function createCompressionRunner(modCtx, { onAfterCompress } = {}) {
  let compressing = false;
  let pendingTaskInjection = null;
  let userGenerating = false;

  function waitUserGenerationIdle(timeoutMs = 10 * 60 * 1000) {
    if (!userGenerating && !isChatGenerating()) return Promise.resolve();
    const start = Date.now();
    return new Promise(resolve => {
      const tick = () => {
        if ((!userGenerating && !isChatGenerating()) || Date.now() - start > timeoutMs) {
          return resolve();
        }
        setTimeout(tick, 300);
      };
      tick();
    });
  }

  async function runCompression(countOverride, { silent = false, auto = false } = {}) {
    if (compressing) {
      if (!silent) toastr.warning('已有任务在进行中');
      return;
    }
    const stCtx = modCtx.st.getContext();
    const s = modCtx.settings;
    const chat = stCtx.chat;

    const keepLast = Math.max(
      0,
      Math.floor(Number(auto ? s.compressKeepLastAuto : s.compressKeepLastManual) || 0),
    );
    const { targets, kept } = collectTargets(stCtx, countOverride, keepLast);
    const includeKept = Boolean(s.compressIncludeKept && kept.length > 0);

    if (targets.length === 0) {
      if (!silent) {
        toastr.warning(
          keepLast > 0
            ? `上次压缩之后没有新消息可压缩（最近 ${keepLast} 条保留不压缩）`
            : '上次压缩之后没有新消息可压缩',
        );
      }
      return;
    }

    const prevSummaries = s.compressIncludePrevSummary ? collectPrevSummaries(chat, stCtx, targets) : [];
    const byIndex = (a, b) => a - b;
    const prevSummarySet = new Set(prevSummaries);
    const summarized = Array.from(
      new Set([...prevSummaries, ...targets, ...(includeKept ? kept : [])]),
    ).sort(byIndex);
    const toHide = [...targets].sort(byIndex);

    const transcriptParts = [];
    for (const i of summarized) {
      const m = chat[i];
      if (!m) continue;
      if (targets.includes(i) || (includeKept && kept.includes(i))) {
        const who = m.is_user ? (stCtx.name1 || 'User') : (m.name || stCtx.name2 || 'Character');
        transcriptParts.push(`${who}: ${m.mes ?? ''}`);
      }
      if (prevSummarySet.has(i)) {
        const ghost = getGhostSummary(m, stCtx);
        if (ghost) transcriptParts.push(`[Earlier memory summary]\n${ghost.text}`);
      }
    }
    const transcript = transcriptParts.join('\n\n');

    const chatIdAtStart = getChatId(stCtx);
    const targetRefs = targets.map(i => chat[i]);
    const hideRefs = toHide.map(i => chat[i]);
    const prevGhostRefs = prevSummaries.map(i => chat[i]);

    let result = '';
    if (!silent) toastr.info('压缩已在后台开始，可以继续聊天', '', { timeOut: 2500 });

    compressing = true;
    acquireKeepAlive(KEEPALIVE_LEASE_ID);
    const conn = await resolveConnection(stCtx, s, 'connCompress');
    if (conn) warnConnection(conn, '压缩');

    try {
      result = await withPreset(stCtx, s.compressPreset, async () => {
        if (s.compressUseMainPreset) {
          pendingTaskInjection = [
            s.compressPrompt,
            buildMainPathScopeNote(chat, stCtx, targets, kept, includeKept, countOverride, prevSummaries),
          ].join('\n\n');
          return await runMainPathTask(stCtx, { conn, tag: '压缩' });
        }
        return await runDirectTask(stCtx, {
          conn,
          presetName: s.compressPreset,
          systemPrompt: s.compressPrompt,
          userPrompt: transcript,
          maxTokens: Number(stCtx.chatCompletionSettings?.openai_max_tokens) || 2048,
        });
      });
    } catch (e) {
      console.error(LOG, '压缩生成失败：', e);
      if (!silent) toastr.error('压缩生成失败，详见控制台');
      return;
    } finally {
      compressing = false;
      pendingTaskInjection = null;
      releaseKeepAlive(KEEPALIVE_LEASE_ID, { notify: false });
    }

    if (!result || !String(result).trim()) {
      if (!silent) toastr.error('压缩失败：模型返回为空');
      return;
    }

    await waitUserGenerationIdle();
    const ctxNow = modCtx.st.getContext();
    if (getChatId(ctxNow) !== chatIdAtStart || ctxNow.chat !== chat) {
      toastr.warning('压缩完成时聊天已切换，结果已丢弃');
      return;
    }

    const liveTargets = targetRefs
      .map(m => chat.indexOf(m))
      .filter(i => i >= 0)
      .sort(byIndex);
    const liveHide = hideRefs
      .map(m => chat.indexOf(m))
      .filter(i => i >= 0 && chat[i].is_system !== true)
      .sort(byIndex);
    if (liveTargets.length === 0) {
      toastr.warning('压缩期间原消息已被删除，结果已丢弃');
      return;
    }

    const summaryText = (s.summaryPrefix || '') + String(result).trim();
    const role = s.compressRole === 'user' ? 'user' : 'assistant';

    if (s.hideOriginals && liveHide.length > 0) {
      const runs = [];
      let runStart = liveHide[0];
      let prev = liveHide[0];
      for (const i of liveHide.slice(1)) {
        if (i === prev + 1) {
          prev = i;
          continue;
        }
        runs.push([runStart, prev]);
        runStart = prev = i;
      }
      runs.push([runStart, prev]);

      let hid = false;
      try {
        if (ctxNow.executeSlashCommandsWithOptions) {
          for (const [a, b] of runs) {
            await ctxNow.executeSlashCommandsWithOptions(a === b ? `/hide ${a}` : `/hide ${a}-${b}`);
          }
          hid = true;
        }
      } catch (e) {
        console.warn(LOG, '/hide 调用失败，退回手动隐藏：', e);
      }
      if (!hid) {
        for (const i of liveHide) {
          chat[i].is_system = true;
          $(`#chat > .mes[mesid="${i}"]`).attr('is_system', 'true');
        }
      }
    }

    for (const ref of prevGhostRefs) {
      const idx = chat.indexOf(ref);
      if (idx >= 0) clearGhostSummary(chat[idx]);
    }

    const anchorIdx = liveTargets[liveTargets.length - 1];
    const anchorMsg = chat[anchorIdx];
    const ghostId = putGhostSummaryToPool({ text: summaryText, role, ts: Date.now() }, ctxNow);
    if (ghostId) {
      setGhostIdOnMessage(anchorMsg, ghostId);
    }

    try {
      if (ctxNow.saveChat) await ctxNow.saveChat();
    } catch (e) {
      console.warn(LOG, 'saveChat 失败：', e);
    }

    renderAllGhostSummaries(ctxNow);
    onAfterCompress?.();

    const msgCount = targets.length + (includeKept ? kept.length : 0);
    let doneText = includeKept
      ? `已压缩 ${msgCount} 条消息（其中最近 ${kept.length} 条保留可见）`
      : `已压缩 ${msgCount} 条消息`;
    if (prevSummaries.length > 0) doneText += `，并合并了 ${prevSummaries.length} 条旧摘要`;
    toastr.success(doneText);
  }

  async function runAutoCompression() {
    const stCtx = modCtx.st.getContext();
    const rule = await checkAutoRule(stCtx, modCtx.settings);
    if (!rule.ok) {
      console.debug(LOG, `自动压缩被规则跳过：${rule.reason}`);
      return;
    }
    await runCompression(undefined, { silent: true, auto: true });
  }

  function injectPendingTaskIntoChat(chat, stCtx, type) {
    if (compressing && pendingTaskInjection && type === 'quiet') {
      chat.push({
        name: stCtx?.name1 || 'User',
        is_user: true,
        is_system: false,
        send_date: stCtx?.getMessageTimeStamp ? stCtx.getMessageTimeStamp() : new Date().toISOString(),
        mes: pendingTaskInjection,
        extra: {},
      });
    }
  }

  return {
    runCompression,
    runAutoCompression,
    injectPendingTaskIntoChat,
    setUserGenerating: v => {
      userGenerating = Boolean(v);
    },
    isCompressing: () => compressing,
  };
}
