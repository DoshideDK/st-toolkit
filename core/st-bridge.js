/**
 * SillyTavern 接口统一适配层。
 * 优先走官方稳定接口 SillyTavern.getContext()；
 * 仅在 getContext() 未暴露时，通过本文件集中动态 import ST 内部模块，
 * 以便上游变更时只需修改这一处。
 */

import { hasActiveModal } from '../shared/overlay-guard.js';

export function getContext() {
  return SillyTavern.getContext();
}

/**
 * 订阅 SillyTavern eventSource 事件（支持直接传 eventTypes 键名或真实事件名），返回解绑函数。
 */
export function on(eventName, handler) {
  if (!eventName || typeof handler !== 'function') {
    return () => {};
  }
  const ctx = getContext();
  const ev = ctx?.eventTypes || ctx?.event_types || {};
  const resolved = Object.hasOwn(ev, eventName) ? ev[eventName] : eventName;
  const { eventSource } = ctx;
  eventSource.on(resolved, handler);
  return () => {
    try {
      if (typeof eventSource.removeListener === 'function') {
        eventSource.removeListener(resolved, handler);
      } else if (typeof eventSource.off === 'function') {
        eventSource.off(resolved, handler);
      }
    } catch (_) {
      // 忽略解绑异常
    }
  };
}

/**
 * 批量订阅多个 SillyTavern eventSource 事件（支持直接传 eventTypes 键名或真实事件名），返回统一解绑函数。
 */
export function onMany(eventKeys, handler) {
  if (!Array.isArray(eventKeys) || typeof handler !== 'function') {
    return () => {};
  }
  const ctx = getContext();
  const ev = ctx?.eventTypes || ctx?.event_types || {};
  const offs = [];
  for (const key of eventKeys) {
    if (!key) continue;
    const evName = Object.hasOwn(ev, key) ? ev[key] : key;
    if (evName) offs.push(on(evName, handler));
  }
  return () => {
    for (const off of offs) off();
  };
}

let nativeModulesPromise = null;
let cachedNativeModules = null;
let chatBackupsModulePromise = null;

export function getCachedNativeModules() {
  return cachedNativeModules;
}

/**
 * 按需加载并缓存 SillyTavern 原生聊天备份浏览器模块。
 */
export function loadChatBackupsModule() {
  if (!chatBackupsModulePromise) {
    chatBackupsModulePromise = (async () => {
      const url = new URL('./scripts/chat-backups.js', window.location.href).href;
      return await import(/* @vite-ignore */ url);
    })().catch(err => {
      chatBackupsModulePromise = null;
      throw err;
    });
  }
  return chatBackupsModulePromise;
}

/**
 * 按需加载并缓存 SillyTavern 原生内部模块（基于主页面 URL 解析，不受扩展安装深度影响）。
 */
export function loadNativeModules() {
  if (!nativeModulesPromise) {
    nativeModulesPromise = (async () => {
      const base = window.location.href;
      const resolveUrl = rel => new URL(rel, base).href;

      const [
        scriptMod,
        openaiMod,
        regexMod,
        reasoningMod,
        wiMod,
        anMod,
        extMod,
        constMod,
        powerMod,
        bookmarksMod,
        groupChatsMod,
      ] = await Promise.all([
        import(/* @vite-ignore */ resolveUrl('./script.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/openai.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/extensions/regex/engine.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/reasoning.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/world-info.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/authors-note.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/extensions.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/constants.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/power-user.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/bookmarks.js')),
        import(/* @vite-ignore */ resolveUrl('./scripts/group-chats.js')),
      ]);

      const nativeModules = {
        // script.js
        sendMessageAsUser: scriptMod.sendMessageAsUser,
        cleanUpMessage: scriptMod.cleanUpMessage,
        getStoppingStrings: scriptMod.getStoppingStrings,
        getBiasStrings: scriptMod.getBiasStrings,
        baseChatReplace: scriptMod.baseChatReplace,
        parseMesExamples: scriptMod.parseMesExamples,
        getMaxPromptTokens: scriptMod.getMaxPromptTokens,
        getExtensionPromptRoleByName: scriptMod.getExtensionPromptRoleByName,
        extension_prompt_types: scriptMod.extension_prompt_types,
        redisplayChat: scriptMod.redisplayChat,
        setCharacterId: scriptMod.setCharacterId,
        setCharacterName: scriptMod.setCharacterName,
        setActiveCharacter: scriptMod.setActiveCharacter,
        setActiveGroup: scriptMod.setActiveGroup,
        updateChatMetadata: scriptMod.updateChatMetadata,
        createOrEditCharacter: scriptMod.createOrEditCharacter,
        // openai.js
        setOpenAIMessages: openaiMod.setOpenAIMessages,
        setOpenAIMessageExamples: openaiMod.setOpenAIMessageExamples,
        prepareOpenAIMessages: openaiMod.prepareOpenAIMessages,
        sendOpenAIRequest: openaiMod.sendOpenAIRequest,
        // regex
        getRegexedString: regexMod.getRegexedString,
        regex_placement: regexMod.regex_placement,
        // reasoning
        PromptReasoning: reasoningMod.PromptReasoning,
        extractReasoningFromData: reasoningMod.extractReasoningFromData,
        extractReasoningSignatureFromData: reasoningMod.extractReasoningSignatureFromData,
        parseReasoningFromString: reasoningMod.parseReasoningFromString,
        // world-info
        getWorldInfoPrompt: wiMod.getWorldInfoPrompt,
        wi_anchor_position: wiMod.wi_anchor_position,
        getWorldInfoIncludeNames: () => wiMod.world_info_include_names,
        getSelectedWorldInfo: () => (Array.isArray(wiMod.selected_world_info) ? [...wiMod.selected_world_info] : []),
        // authors-note
        setFloatingPrompt: anMod.setFloatingPrompt,
        anMetadataKeys: anMod.metadata_keys,
        NOTE_MODULE_NAME: anMod.NOTE_MODULE_NAME,
        getShouldWIAddPrompt: () => anMod.shouldWIAddPrompt,
        // extensions
        runGenerationInterceptors: extMod.runGenerationInterceptors,
        // constants & power-user & bookmarks & group-chats
        inject_ids: constMod.inject_ids,
        persona_description_positions: powerMod.persona_description_positions,
        branchChat: bookmarksMod.branchChat,
        saveGroupBookmarkChat: groupChatsMod.saveGroupBookmarkChat,
      };
      cachedNativeModules = nativeModules;
      return nativeModules;
    })().catch(err => {
      nativeModulesPromise = null;
      cachedNativeModules = null;
      throw err;
    });
  }
  return nativeModulesPromise;
}

// ==================== 常用聊天与状态辅助 ====================

export function normalizeFileName(fileName) {
  return String(fileName ?? '').replace(/\.jsonl$/i, '');
}

export function getCurrentChatId(ctx = getContext()) {
  try {
    return typeof ctx?.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx?.chatId ?? null;
  } catch {
    return null;
  }
}

export function getCurrentChatFileName(ctx = getContext()) {
  if (ctx.groupId) return '';
  if (ctx.characterId === undefined || ctx.characterId === null) return '';
  const ch = ctx.characters?.[ctx.characterId];
  if (!ch) return '';
  return normalizeFileName(getCurrentChatId(ctx) ?? ch.chat ?? '');
}

/**
 * 解析当前所处的单角色卡或群组聊天上下文，未打开有效角色/群组时返回 null。
 */
export function getActiveChatContext(ctx = getContext()) {
  if (!ctx) return null;
  if (ctx.groupId) {
    const group = Array.isArray(ctx.groups)
      ? ctx.groups.find(g => String(g.id) === String(ctx.groupId))
      : null;
    if (!group) return null;
    const currentChat = group.chat_id || '';
    return {
      key: `group:${group.id}`,
      isGroup: true,
      groupId: group.id,
      group,
      characterId: null,
      character: null,
      avatarUrl: '',
      avatarImg: group.avatar_url || '',
      charName: group.name || '',
      displayName: group.name || '',
      currentChat,
      currentFile: normalizeFileName(currentChat),
    };
  }

  const chid = ctx.characterId;
  if (chid === undefined || chid === null) return null;
  const ch = Array.isArray(ctx.characters) ? ctx.characters[chid] : null;
  if (!ch) return null;
  const avatarUrl = ch.avatar ? String(ch.avatar) : '';
  return {
    key: `char:${avatarUrl}`,
    isGroup: false,
    groupId: null,
    group: null,
    characterId: Number(chid),
    character: ch,
    avatarUrl,
    avatarImg: avatarUrl && typeof ctx.getThumbnailUrl === 'function' ? ctx.getThumbnailUrl('avatar', avatarUrl) : '',
    charName: ch.name || '',
    displayName: ch.name || '',
    currentChat: ch.chat || '',
    currentFile: getCurrentChatFileName(ctx),
  };
}

export function makeChatKey(avatarUrl, fileName) {
  return `char:${avatarUrl || ''}:${normalizeFileName(fileName)}`;
}

export function computeCurrentChatKey() {
  const ctx = getContext();
  if (ctx.groupId) return '';
  if (ctx.characterId === undefined || ctx.characterId === null) return '';
  const ch = ctx.characters?.[ctx.characterId];
  if (!ch) return '';
  return makeChatKey(ch.avatar, getCurrentChatFileName(ctx));
}

export function isSingleCharChatReady() {
  const ctx = getContext();
  if (ctx.groupId) return false;
  if (ctx.characterId === undefined || ctx.characterId === null) return false;
  if (!ctx.characters?.[ctx.characterId]) return false;
  if (ctx.mainApi !== 'openai') return false;
  if (ctx.onlineStatus === 'no_connection') return false;
  return true;
}

export function isNativeBusy() {
  if (document.body.dataset.generating === 'true' || document.body.dataset.swiping === 'true') {
    return true;
  }
  const mesStop = document.getElementById('mes_stop');
  if (mesStop && window.getComputedStyle(mesStop).display !== 'none') {
    return true;
  }
  return false;
}

export function isPopupOpen() {
  return Boolean(getContext().Popup?.util?.isPopupOpen?.()) || hasActiveModal();
}

export function shouldSendOnEnter() {
  const ctx = getContext();
  if (typeof ctx.shouldSendOnEnter === 'function') {
    return Boolean(ctx.shouldSendOnEnter());
  }
  const mode = ctx.powerUserSettings?.send_on_enter;
  if (mode === 0 || mode === 'disabled') return false;
  if (mode === 2 || mode === 'enabled') return true;
  const isMob = typeof ctx.isMobile === 'function' ? ctx.isMobile() : false;
  return !isMob;
}

export function hasPendingFileAttachment() {
  const fileInput = document.getElementById('file_form_input');
  return Boolean(fileInput && fileInput.files && fileInput.files.length > 0);
}

export function ensureMessageSwipesInitialized(msg) {
  if (!Array.isArray(msg.swipes) || msg.swipes.length === 0) {
    msg.swipes = [msg.mes ?? ''];
    msg.swipe_id = 0;
  }
  if (typeof msg.swipe_id !== 'number' || msg.swipe_id < 0 || msg.swipe_id >= msg.swipes.length) {
    msg.swipe_id = 0;
  }
  if (!Array.isArray(msg.swipe_info)) {
    msg.swipe_info = [];
  }
  while (msg.swipe_info.length < msg.swipes.length) {
    msg.swipe_info.push({
      send_date: msg.send_date,
      gen_started: msg.gen_started,
      gen_finished: msg.gen_finished,
      extra: structuredClone(msg.extra || {}),
    });
  }
}

export function refreshMessage(mesId) {
  const ctx = getContext();
  const msg = ctx.chat?.[mesId];
  if (!msg) return;
  ctx.updateMessageBlock(mesId, msg, { rerenderMessage: true });
}

export function refreshSwipeUI(ctx = getContext(), mesId = undefined, { fast = false } = {}) {
  const hiddenByBody =
    typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('hideAllSwipeButtons'));
  if (!fast || hiddenByBody) {
    if (hiddenByBody) {
      try {
        ctx.swipe?.show?.();
      } catch (_) {
        // 忽略
      }
    }
    try {
      ctx.swipe?.refresh?.(true);
    } catch (_) {
      // 忽略
    }
  }
  try {
    if (hiddenByBody) {
      $(document.body).removeClass('hideAllSwipeButtons');
    }
    const targetId = typeof mesId === 'number' ? mesId : (Array.isArray(ctx.chat) ? ctx.chat.length - 1 : -1);
    if (targetId >= 0 && ctx.chat?.[targetId]) {
      const msg = ctx.chat[targetId];
      if (!msg.is_user && !msg.is_system) {
        ensureMessageSwipesInitialized(msg);
        const $mes = $(`#chat .mes[mesid="${targetId}"]`);
        if ($mes.length) {
          const total = msg.swipes.length;
          const cur = msg.swipe_id;
          $mes.attr('swipeid', String(cur));
          $mes.toggleClass('swipes_visible', total > 1);
          $mes.toggleClass('last_swipe', cur >= total - 1);
          $mes.find('.swipes-counter').text(`${cur + 1}/${total}`).prop('hidden', false);
        }
      }
    }
  } catch (_) {
    // 忽略
  }
}

/**
 * 切换到指定角色卡并同步更新 ST 的 active_character / active_group，
 * 确保启用「打开时选中上一个对话」时刷新页面能恢复到该角色。
 */
export async function selectCharacterById(id, options = {}, { loadNative = loadNativeModules } = {}) {
  const ctx = getContext();
  if (typeof ctx?.selectCharacterById !== 'function') return false;
  await ctx.selectCharacterById(id, options);
  const afterCtx = getContext();
  const ch = afterCtx?.characters?.[id];
  if (!ch || afterCtx.groupId || String(afterCtx.characterId) !== String(id)) {
    return false;
  }
  try {
    const native =
      loadNative === loadNativeModules && cachedNativeModules ? cachedNativeModules : await loadNative();
    if (typeof native?.setActiveCharacter === 'function') {
      native.setActiveCharacter(ch.avatar ?? id);
      native.setActiveGroup?.(null);
      afterCtx.saveSettingsDebounced?.();
    }
  } catch (_) {
    // 忽略宿主内部模块加载失败
  }
  return true;
}

async function openChatFileFast(targetId, targetFile, { waitForCharacterSync = false } = {}) {
  const ctx = getContext();
  if (typeof ctx?.openCharacterChat !== 'function') return false;

  const openPromise = Promise.resolve()
    .then(() => ctx.openCharacterChat(targetFile))
    .catch(err => {
      console.warn('[st-bridge] openCharacterChat 异常:', err);
    });

  if (waitForCharacterSync) {
    await openPromise;
    return getCurrentChatFileName(getContext()) === targetFile;
  }

  const loadedEvent = ctx?.eventTypes?.CHAT_LOADED || ctx?.event_types?.CHAT_LOADED;
  if (!loadedEvent || !ctx?.eventSource?.on) {
    await openPromise;
    return getCurrentChatFileName(getContext()) === targetFile;
  }

  let offLoaded = () => {};
  const loadedPromise = new Promise(resolve => {
    offLoaded = on(loadedEvent, () => {
      const cur = getContext();
      if (!cur?.groupId && String(cur?.characterId) === String(targetId) && getCurrentChatFileName(cur) === targetFile) {
        resolve();
      }
    });
  });

  try {
    await Promise.race([openPromise, loadedPromise]);
  } finally {
    offLoaded();
  }
  return getCurrentChatFileName(getContext()) === targetFile;
}

function isCharacterFormMatching(id, avatar, targetFile) {
  const cur = getContext();
  if (!cur || cur.groupId || String(cur.characterId) !== String(id) || getCurrentChatFileName(cur) !== targetFile) {
    return false;
  }
  if (typeof $ === 'function') {
    if ($('#form_create').attr('actiontype') !== 'editcharacter') return false;
    const formAvatar = String($('#avatar_url_pole').val() ?? '');
    if (avatar && (!formAvatar || formAvatar !== String(avatar))) return false;
  }
  return true;
}

async function syncCharacterCardSelectedChat(id, avatar, targetFile, { loadNative = loadNativeModules } = {}) {
  try {
    if (!isCharacterFormMatching(id, avatar, targetFile)) {
      return;
    }
    const native =
      loadNative === loadNativeModules && cachedNativeModules ? cachedNativeModules : await loadNative();
    if (!isCharacterFormMatching(id, avatar, targetFile)) {
      return;
    }
    if (typeof $ === 'function') {
      $('#selected_chat_pole').val(targetFile);
    }
    if (typeof native?.createOrEditCharacter === 'function' && typeof CustomEvent === 'function') {
      await native.createOrEditCharacter(new CustomEvent('newChat'));
    }
  } catch (_) {
    // 忽略角色卡默认聊天同步异常
  }
}

/**
 * 一步直达指定角色卡的指定聊天文件：
 * - 跨角色切到非默认聊天时先同步目标 ch.chat，避免 ST 先加载并渲染旧默认聊天再切目标文件；
 * - 同角色切聊天时在 CHAT_LOADED 立即返回，不再等待尾随的 createOrEditCharacter 网络请求阻塞界面定位。
 */
export async function selectCharacterChat(
  id,
  fileName = '',
  { switchMenu = false, waitForCharacterSync = false, loadNative = loadNativeModules } = {},
) {
  const ctx = getContext();
  if (!ctx) return false;
  const normalizedTarget = normalizeFileName(fileName);
  const isSameChar = !ctx.groupId && String(ctx.characterId) === String(id);

  if (isSameChar) {
    if (!normalizedTarget || getCurrentChatFileName(ctx) === normalizedTarget) {
      return true;
    }
    return await openChatFileFast(id, normalizedTarget, { waitForCharacterSync });
  }

  const ch = ctx.characters?.[id];
  if (!ch) return false;

  const hadPrevChat = Object.hasOwn(ch, 'chat');
  const prevChat = ch.chat;
  const prevNormChat = normalizeFileName(prevChat);
  // ST shallow 角色对象已包含真实 chat 字段，仅当目标不同于默认聊天时才需预写并在切卡后回写角色卡
  const preAppliedTarget = Boolean(normalizedTarget && prevNormChat !== normalizedTarget);
  if (preAppliedTarget) {
    ch.chat = normalizedTarget;
  }

  const selected = await selectCharacterById(id, { switchMenu }, { loadNative });
  const afterCtx = getContext();
  if (!selected || afterCtx?.groupId || String(afterCtx?.characterId) !== String(id)) {
    if (preAppliedTarget) {
      const rollbackTarget = afterCtx?.characters?.[id] || ch;
      if (hadPrevChat) rollbackTarget.chat = prevChat;
      else delete rollbackTarget.chat;
    }
    return false;
  }

  if (normalizedTarget && getCurrentChatFileName(afterCtx) !== normalizedTarget) {
    return await openChatFileFast(id, normalizedTarget, { waitForCharacterSync });
  }

  if (preAppliedTarget) {
    const syncTask = syncCharacterCardSelectedChat(id, ch.avatar, normalizedTarget, { loadNative });
    if (waitForCharacterSync) {
      await syncTask;
    } else {
      void syncTask;
    }
  }

  return true;
}

export const st = {
  getContext,
  on,
  onMany,
  loadNativeModules,
  getCachedNativeModules,
  loadChatBackupsModule,
  selectCharacterById,
  selectCharacterChat,
  normalizeFileName,
  getCurrentChatId,
  getCurrentChatFileName,
  getActiveChatContext,
  makeChatKey,
  computeCurrentChatKey,
  isSingleCharChatReady,
  isNativeBusy,
  isPopupOpen,
  shouldSendOnEnter,
  hasPendingFileAttachment,
  ensureMessageSwipesInitialized,
  refreshMessage,
  refreshSwipeUI,
};
