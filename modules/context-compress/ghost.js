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
  if (!$mes.length) return;
  $mes.find(`.${CARD_CLASS}`).remove();

  const msg = stCtx?.chat?.[mesId];
  const ghost = getGhostSummary(msg, stCtx);
  if (!ghost) return;

  const P = CSS_PREFIX;
  const $card = $(`
    <div class="${CARD_CLASS}" data-mesid="${mesId}">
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

  const $block = $mes.find('.mes_block').first();
  if ($block.length) $block.append($card);
  else $mes.append($card);
}

export function renderAllGhostSummaries(stCtx) {
  try {
    $('#chat > .mes[mesid]').each(function () {
      const id = Number(this.getAttribute('mesid'));
      if (Number.isInteger(id)) renderGhostSummaryForMes(id, stCtx);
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
    renderGhostSummaryForMes(mesId, stCtx);
    onMutated?.();
  });

  return () => {
    $(document).off(EVENT_NS);
    removeAllGhostSummaryCards();
  };
}
