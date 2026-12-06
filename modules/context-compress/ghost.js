/**
 * 幽灵摘要（Ghost Summary）存储与卡片 UI 管理。
 *
 * 数据格式与原独立扩展保持 100% 兼容：
 * - 摘要正文存于 chatMetadata.compress_ghosts[ghostId]
 * - 锚点楼层仅在 msg.extra.compress_cache.ghostId（及当前 swipe_info.extra）中保存引用
 * - 生成前通过 generate_interceptor 临时注入 chat 副本，绝不污染真实 ctx.chat 与 .jsonl
 */

import { CSS_PREFIX } from '../../core/meta.js';

export const GHOST_EXT_KEY = 'compress_cache';
export const GHOST_POOL_KEY = 'compress_ghosts';

const EVENT_NS = `.${CSS_PREFIX}GhostCard`;
const CARD_CLASS = `${CSS_PREFIX}-ghost-card`;

// 记录当前聊天最近一次同步时的幽灵锚点快照，用于删楼时自动顺延迁移、避免幽灵摘要随锚点楼层丢失
let trackedChatId = null;
let trackedAnchors = []; // Array<{ msgRef: object, idx: number, ghostId: string }>

function getCurrentChatId(stCtx) {
  try {
    return typeof stCtx?.getCurrentChatId === 'function' ? stCtx.getCurrentChatId() : stCtx?.chatId ?? null;
  } catch {
    return null;
  }
}

export function syncGhostAnchors(stCtx) {
  trackedChatId = getCurrentChatId(stCtx);
  const chat = stCtx?.chat;
  if (!Array.isArray(chat)) {
    trackedAnchors = [];
    return;
  }
  const next = [];
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i];
    const ghostId = getGhostId(m);
    if (ghostId) {
      next.push({ msgRef: m, idx: i, ghostId });
    }
  }
  trackedAnchors = next;
}

export function resetGhostAnchors() {
  trackedChatId = null;
  trackedAnchors = [];
}

/**
 * 仅在 MESSAGE_DELETED 发生时调用：
 * 若被删除的楼层上挂有幽灵摘要，自动将其顺延迁移到紧邻的前一层（删第 0 层则落到新的第 0 层），
 * 确保摘要不会因删楼而意外丢失，且显示位置与实际注入位置保持一致。
 * @returns {Promise<boolean>} 是否发生了顺延迁移
 */
export async function migrateDeletedGhostAnchors(stCtx) {
  const curChatId = getCurrentChatId(stCtx);
  const chat = stCtx?.chat;
  if (!curChatId || curChatId !== trackedChatId || !Array.isArray(chat) || trackedAnchors.length === 0) {
    syncGhostAnchors(stCtx);
    return false;
  }

  if (chat.length === 0) {
    trackedAnchors = [];
    return false;
  }

  let migrated = false;
  for (const anchor of trackedAnchors) {
    if (chat.includes(anchor.msgRef)) continue;
    // 该锚点楼层已被删除，但对应的幽灵正文仍在 chatMetadata 池中
    const poolEntry = getGhostPool(stCtx, false)?.[anchor.ghostId];
    if (!poolEntry || !String(poolEntry.text ?? '').trim()) continue;

    const targetIdx = Math.min(chat.length - 1, Math.max(0, anchor.idx - 1));
    const targetMsg = chat[targetIdx];
    if (!targetMsg) continue;

    const existingGhost = getGhostSummary(targetMsg, stCtx);
    if (existingGhost && existingGhost.id !== anchor.ghostId) {
      // 目标楼层上已有另一条更早的幽灵摘要：按时间顺序合并为新条目，避免覆盖丢失
      const mergedText = `${existingGhost.text.trim()}\n\n${String(poolEntry.text).trim()}`;
      const mergedId = putGhostSummaryToPool(
        {
          text: mergedText,
          role: poolEntry.role === 'user' ? 'user' : 'assistant',
          ts: Number(poolEntry.ts) || Date.now(),
        },
        stCtx,
      );
      if (mergedId) {
        setGhostIdOnMessage(targetMsg, mergedId);
        migrated = true;
      }
    } else if (!existingGhost) {
      setGhostIdOnMessage(targetMsg, anchor.ghostId);
      migrated = true;
    }
  }

  syncGhostAnchors(stCtx);

  if (migrated) {
    try {
      if (stCtx.saveChat) await stCtx.saveChat();
    } catch {
      // 忽略保存异常
    }
  }
  return migrated;
}

export function getGhostPool(stCtx, create = false) {
  const meta = stCtx?.chatMetadata;
  if (!meta || typeof meta !== 'object') return null;
  if (!meta[GHOST_POOL_KEY] || typeof meta[GHOST_POOL_KEY] !== 'object') {
    if (!create) return null;
    meta[GHOST_POOL_KEY] = {};
  }
  return meta[GHOST_POOL_KEY];
}

function createGhostId() {
  return `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getGhostId(msg) {
  const id = msg?.extra?.[GHOST_EXT_KEY]?.ghostId;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

export function getGhostSummary(msg, stCtx) {
  const id = getGhostId(msg);
  if (!id) return null;
  const entry = getGhostPool(stCtx, false)?.[id];
  if (!entry || typeof entry !== 'object' || !String(entry.text ?? '').trim()) return null;
  return {
    id,
    text: String(entry.text),
    role: entry.role === 'user' ? 'user' : 'assistant',
    ts: Number(entry.ts) || 0,
  };
}

export function putGhostSummaryToPool(summaryObj, stCtx) {
  const pool = getGhostPool(stCtx, true);
  if (!pool) return null;
  const id = createGhostId();
  pool[id] = {
    text: String(summaryObj.text ?? ''),
    role: summaryObj.role === 'user' ? 'user' : 'assistant',
    ts: Number(summaryObj.ts) || Date.now(),
  };
  return id;
}

export function setGhostIdOnMessage(msg, ghostId) {
  if (!msg || typeof msg !== 'object' || !ghostId) return;
  if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
  if (!msg.extra[GHOST_EXT_KEY] || typeof msg.extra[GHOST_EXT_KEY] !== 'object') {
    msg.extra[GHOST_EXT_KEY] = {};
  }
  msg.extra[GHOST_EXT_KEY].ghostId = ghostId;

  const sw = Array.isArray(msg.swipe_info) ? msg.swipe_info[msg.swipe_id] : null;
  if (sw && typeof sw === 'object') {
    if (!sw.extra || typeof sw.extra !== 'object') sw.extra = {};
    if (!sw.extra[GHOST_EXT_KEY] || typeof sw.extra[GHOST_EXT_KEY] !== 'object') {
      sw.extra[GHOST_EXT_KEY] = {};
    }
    sw.extra[GHOST_EXT_KEY].ghostId = ghostId;
  }
}

export function clearGhostSummary(msg) {
  const cleanExtra = ex => {
    if (!ex?.[GHOST_EXT_KEY]) return;
    delete ex[GHOST_EXT_KEY].ghostId;
    if (Object.keys(ex[GHOST_EXT_KEY]).length === 0) {
      delete ex[GHOST_EXT_KEY];
    }
  };
  cleanExtra(msg?.extra);
  const sw = Array.isArray(msg?.swipe_info) ? msg.swipe_info[msg.swipe_id] : null;
  cleanExtra(sw?.extra);
}

/**
 * 在生成拦截器中将幽灵摘要临时插入 chat 副本（从后往前 splice，不改变前序索引）。
 */
export function injectGhostSummariesIntoChat(chat, stCtx) {
  if (!Array.isArray(chat)) return;
  for (let i = chat.length - 1; i >= 0; i--) {
    const ghost = getGhostSummary(chat[i], stCtx);
    if (!ghost) continue;
    const asUser = ghost.role === 'user';
    chat.splice(i + 1, 0, {
      name: asUser ? (stCtx?.name1 || 'User') : (stCtx?.name2 || 'Narrator'),
      is_user: asUser,
      is_system: false,
      send_date: new Date(ghost.ts || Date.now()).toISOString(),
      mes: ghost.text,
      extra: {
        [GHOST_EXT_KEY]: {
          isCompression: true,
          isGhostInjected: true,
          ghostId: ghost.id,
          ts: ghost.ts,
        },
      },
    });
  }
}

// ==================== 幽灵摘要卡片 UI ====================

export function renderGhostSummaryForMes(mesId, stCtx) {
  const $mes = $(`#chat > .mes[mesid="${mesId}"]`);
  const $existing = $(`#chat > .${CARD_CLASS}[data-mesid="${mesId}"]`);
  if (!$mes.length) {
    $existing.remove();
    return;
  }

  const msg = stCtx?.chat?.[mesId];
  const ghost = getGhostSummary(msg, stCtx);
  if (!ghost) {
    $existing.remove();
    return;
  }

  // 若已有卡片位置紧跟目标楼层且 ghostId 与文本均未变化，原地复用避免高度塌陷与滚动抖动
  if (
    $existing.length === 1 &&
    $mes[0].nextElementSibling === $existing[0] &&
    $existing.attr('data-ghost-id') === ghost.id &&
    ($existing.hasClass('is-editing') || $existing.find(`.${CSS_PREFIX}-ghost-content`).text() === ghost.text)
  ) {
    return;
  }

  $existing.remove();

  const P = CSS_PREFIX;
  const $card = $(`
    <div class="${CARD_CLASS}" data-mesid="${mesId}" data-ghost-id="${ghost.id}">
      <div class="${P}-ghost-main">
        <div class="${P}-ghost-actions">
          <button type="button" class="${P}-ghost-btn ${P}-ghost-toggle" title="展开/收起摘要">展开</button>
          <button type="button" class="${P}-ghost-btn ${P}-ghost-edit" title="编辑摘要（仅影响本世界线）">编辑</button>
          <button type="button" class="${P}-ghost-btn ${P}-ghost-del" title="移除本世界线的幽灵摘要">移除</button>
        </div>
        <i class="fa-solid fa-file-zipper ${P}-ghost-icon" title="压缩摘要" aria-hidden="true"></i>
        <div class="${P}-ghost-content"></div>
      </div>
      <div class="${P}-ghost-editor" hidden>
        <textarea class="${P}-ghost-textarea text_pole" rows="6"></textarea>
        <div class="${P}-ghost-editor-actions">
          <button type="button" class="${P}-ghost-btn ${P}-ghost-save">保存</button>
          <button type="button" class="${P}-ghost-btn ${P}-ghost-cancel">取消</button>
        </div>
      </div>
    </div>
  `);

  $card.find(`.${P}-ghost-content`).text(ghost.text);

  // 直接作为独立节点插在两层 .mes 之间，与拦截器 chat.splice(i + 1, 0, ...) 的注入位置 1:1 对应
  $mes.after($card);
}

export function renderAllGhostSummaries(stCtx) {
  try {
    syncGhostAnchors(stCtx);
    const validIds = new Set();
    $('#chat > .mes[mesid]').each(function () {
      const id = Number(this.getAttribute('mesid'));
      if (Number.isInteger(id)) {
        validIds.add(id);
        renderGhostSummaryForMes(id, stCtx);
      }
    });
    $(`#chat > .${CARD_CLASS}`).each(function () {
      const id = Number(this.getAttribute('data-mesid'));
      if (!validIds.has(id)) {
        $(this).remove();
      }
    });
  } catch {
    // 忽略渲染异常
  }
}

export function removeAllGhostSummaryCards() {
  try {
    $(`#chat .${CARD_CLASS}`).remove();
  } catch {
    // 忽略清理异常
  }
}

export function bindGhostCardHandlers(st, onMutated) {
  const P = CSS_PREFIX;
  const $doc = $(document);
  $doc.off(EVENT_NS);

  const setExpanded = ($card, expanded) => {
    $card.toggleClass('is-expanded', expanded);
    $card.find(`.${P}-ghost-toggle`).text(expanded ? '收起' : '展开');
  };

  $doc.on(`click${EVENT_NS}`, `.${P}-ghost-toggle`, function (e) {
    e.stopPropagation();
    const $card = $(this).closest(`.${CARD_CLASS}`);
    if ($card.hasClass('is-editing')) return;
    setExpanded($card, !$card.hasClass('is-expanded'));
  });

  $doc.on(`click${EVENT_NS}`, `.${P}-ghost-content`, function (e) {
    const $card = $(this).closest(`.${CARD_CLASS}`);
    if ($card.hasClass('is-expanded') || $card.hasClass('is-editing')) return;
    e.stopPropagation();
    setExpanded($card, true);
  });

  $doc.on(`click${EVENT_NS}`, `.${P}-ghost-edit`, function (e) {
    e.stopPropagation();
    const $card = $(this).closest(`.${CARD_CLASS}`);
    const mesId = Number($card.attr('data-mesid'));
    const stCtx = st.getContext();
    const ghost = getGhostSummary(stCtx.chat?.[mesId], stCtx);
    if (!ghost) return;
    setExpanded($card, false);
    $card.addClass('is-editing');
    $card.find(`.${P}-ghost-textarea`).val(ghost.text);
    $card.find(`.${P}-ghost-editor`).prop('hidden', false);
  });

  $doc.on(`click${EVENT_NS}`, `.${P}-ghost-cancel`, function (e) {
    e.stopPropagation();
    const $card = $(this).closest(`.${CARD_CLASS}`);
    $card.removeClass('is-editing');
    $card.find(`.${P}-ghost-editor`).prop('hidden', true);
  });

  $doc.on(`click${EVENT_NS}`, `.${P}-ghost-save`, async function (e) {
    e.stopPropagation();
    const $card = $(this).closest(`.${CARD_CLASS}`);
    const mesId = Number($card.attr('data-mesid'));
    const stCtx = st.getContext();
    const msg = stCtx.chat?.[mesId];
    if (!msg) return;

    const nextText = String($card.find(`.${P}-ghost-textarea`).val() ?? '').trim();
    if (!nextText) {
      clearGhostSummary(msg);
    } else {
      const oldGhost = getGhostSummary(msg, stCtx);
      // Copy-on-Write：写入新 ghostId，避免污染其他引用旧 ghostId 的兄弟世界线
      const newId = putGhostSummaryToPool(
        {
          text: nextText,
          role: oldGhost?.role || 'assistant',
          ts: Date.now(),
        },
        stCtx,
      );
      if (newId) setGhostIdOnMessage(msg, newId);
    }

    try {
      if (stCtx.saveChat) await stCtx.saveChat();
    } catch {
      // 忽略保存异常
    }
    syncGhostAnchors(stCtx);
    renderGhostSummaryForMes(mesId, stCtx);
    onMutated?.();
  });

  $doc.on(`click${EVENT_NS}`, `.${P}-ghost-del`, async function (e) {
    e.stopPropagation();
    const $card = $(this).closest(`.${CARD_CLASS}`);
    const mesId = Number($card.attr('data-mesid'));
    const stCtx = st.getContext();
    const msg = stCtx.chat?.[mesId];
    if (!msg) return;

    clearGhostSummary(msg);
    try {
      if (stCtx.saveChat) await stCtx.saveChat();
    } catch {
      // 忽略保存异常
    }
    syncGhostAnchors(stCtx);
    renderGhostSummaryForMes(mesId, stCtx);
    onMutated?.();
  });

  return () => {
    $(document).off(EVENT_NS);
    removeAllGhostSummaryCards();
    resetGhostAnchors();
  };
}
