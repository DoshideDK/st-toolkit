/**
 * 100% 复用 SillyTavern 原生管线组装 Chat Completion Prompt（dryRun = false）。
 * 调用前仅临时弹出末尾 AI 占位楼层，保留完整用户消息在 ctx.chat 中，
 * 确保 {{lastUserMessage}}、所有宏、正则深度、世界书、扩展拦截器与原生完全一致。
 */

function flushWIInjections(ctx, native) {
  const depthPrefix = native.inject_ids.CUSTOM_WI_DEPTH;
  const outletPrefix = native.inject_ids.CUSTOM_WI_OUTLET('');
  for (const key of Object.keys(ctx.extensionPrompts || {})) {
    if (key.startsWith(depthPrefix) || key.startsWith(outletPrefix)) {
      delete ctx.extensionPrompts[key];
    }
  }
}

/**
 * 跨聊天真·后台模式下，纯内存计算作者注释并写入 extensionPrompts，
 * 不读写 DOM（#extension_floating_prompt / #extension_floating_counter）。
 * 返回本次是否触发了作者注释（供 addPersonaDescriptionExtensionPrompt 的 TOP_AN/BOTTOM_AN 逻辑复用）。
 */
function applyCrossChatFloatingPrompt(ctx, native) {
  const noteSettings = ctx.extensionSettings?.note || {};
  const metaKeys = native.anMetadataKeys;
  const meta = ctx.chatMetadata || {};

  const rawPrompt = meta[metaKeys.prompt] ?? noteSettings.default ?? '';
  const interval = Number(meta[metaKeys.interval] ?? noteSettings.defaultInterval ?? 1);
  const position = meta[metaKeys.position] ?? noteSettings.defaultPosition ?? native.extension_prompt_types.IN_CHAT;
  const depth = Number(meta[metaKeys.depth] ?? noteSettings.defaultDepth ?? 4);
  const role = meta[metaKeys.role] ?? noteSettings.defaultRole ?? 0;

  let lastMessageNumber = Array.isArray(ctx.chat) && ctx.chat.length ? ctx.chat.filter(m => m.is_user).length : 0;
  if (interval === 1) {
    lastMessageNumber = 1;
  }

  if (lastMessageNumber <= 0 || interval <= 0) {
    ctx.setExtensionPrompt(native.NOTE_MODULE_NAME, '', native.extension_prompt_types.NONE, 999);
    return false;
  }

  const messagesTillInsertion =
    lastMessageNumber >= interval ? lastMessageNumber % interval : interval - lastMessageNumber;
  const shouldAddPrompt = messagesTillInsertion === 0;
  let prompt = shouldAddPrompt ? String(rawPrompt) : '';

  if (shouldAddPrompt && Array.isArray(noteSettings.chara) && ctx.characterId !== undefined) {
    const ch = ctx.characters?.[ctx.characterId];
    const avatarBase = String(ch?.avatar || '').replace(/\.[^/.]+$/, '');
    const charaNote = avatarBase ? noteSettings.chara.find(e => e?.name === avatarBase) : null;
    if (charaNote && charaNote.useChara) {
      // chara_note_position: 0 = replace, 1 = before, 2 = after
      if (charaNote.position === 1) {
        prompt = `${charaNote.prompt}\n${prompt}`;
      } else if (charaNote.position === 2) {
        prompt = `${prompt}\n${charaNote.prompt}`;
      } else {
        prompt = String(charaNote.prompt ?? '');
      }
    }
  }

  ctx.setExtensionPrompt(
    native.NOTE_MODULE_NAME,
    String(prompt),
    position,
    depth,
    Boolean(noteSettings.allowWIScan),
    role,
  );
  return shouldAddPrompt;
}

function addPersonaDescriptionExtensionPrompt(ctx, native, { personaOverride = null, shouldAddAN = null } = {}) {
  const INJECT_TAG = 'PERSONA_DESCRIPTION';
  const powerUser = ctx.powerUserSettings;
  const posEnum = native.persona_description_positions;
  ctx.setExtensionPrompt(INJECT_TAG, '', native.extension_prompt_types.IN_PROMPT, 0);

  const personaDesc = personaOverride ? personaOverride.description : powerUser?.persona_description;
  const personaPos = personaOverride ? personaOverride.position : powerUser?.persona_description_position;
  const personaDepth = personaOverride ? personaOverride.depth : powerUser?.persona_description_depth;
  const personaRole = personaOverride ? personaOverride.role : powerUser?.persona_description_role;

  if (!personaDesc || personaPos === posEnum.NONE) {
    return;
  }

  const allowAN = typeof shouldAddAN === 'boolean' ? shouldAddAN : native.getShouldWIAddPrompt();
  const promptPositions = [posEnum.BOTTOM_AN, posEnum.TOP_AN];
  if (promptPositions.includes(personaPos) && allowAN) {
    const originalAN = ctx.extensionPrompts?.[native.NOTE_MODULE_NAME]?.value ?? '';
    const anWithDesc =
      personaPos === posEnum.TOP_AN ? `${personaDesc}\n${originalAN}` : `${originalAN}\n${personaDesc}`;
    const metaKeys = native.anMetadataKeys;
    const noteSettings = ctx.extensionSettings?.note || {};
    ctx.setExtensionPrompt(
      native.NOTE_MODULE_NAME,
      anWithDesc,
      ctx.chatMetadata[metaKeys.position] ?? noteSettings.defaultPosition ?? native.extension_prompt_types.IN_CHAT,
      ctx.chatMetadata[metaKeys.depth] ?? noteSettings.defaultDepth ?? 4,
      noteSettings.allowWIScan,
      ctx.chatMetadata[metaKeys.role] ?? noteSettings.defaultRole ?? 0,
    );
  }

  if (personaPos === posEnum.AT_DEPTH) {
    ctx.setExtensionPrompt(
      INJECT_TAG,
      personaDesc,
      native.extension_prompt_types.IN_CHAT,
      personaDepth,
      true,
      personaRole,
    );
  }
}

export async function buildNativePrompt(ctx, native, genType, textareaText, options = {}) {
  const { crossChat = false, personaOverride = null } = options;
  const ch = ctx.characters[ctx.characterId];
  await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, genType, {}, false);
  await ctx.eventSource.emit(ctx.eventTypes.GENERATION_AFTER_COMMANDS, genType, {}, false);

  const { promptBias } = native.getBiasStrings(textareaText, genType);
  const {
    description,
    personality,
    persona: livePersona,
    scenario,
    mesExamples,
    system,
    jailbreak,
    charDepthPrompt,
    creatorNotes,
  } = ctx.getCharacterCardFields();
  const persona = personaOverride
    ? native.baseChatReplace(String(personaOverride.description ?? '').trim())
    : livePersona;

  // 角色卡深度提示词 (DEPTH_PROMPT)
  const depthPromptText = charDepthPrompt || '';
  const depthPromptDepth = ch?.data?.extensions?.depth_prompt?.depth ?? 4;
  const depthPromptRole = native.getExtensionPromptRoleByName(ch?.data?.extensions?.depth_prompt?.role ?? 'system');
  ctx.setExtensionPrompt(
    native.inject_ids.DEPTH_PROMPT,
    depthPromptText,
    native.extension_prompt_types.IN_CHAT,
    depthPromptDepth,
    ctx.extensionSettings?.note?.allowWIScan,
    depthPromptRole,
  );

  if (ctx.chat.length) {
    ctx.chat[0].mes = ctx.substituteParams(ctx.chat[0].mes);
  }

  const canUseTools = Boolean(ctx.ToolManager?.isToolCallingSupported?.());
  let coreChat = ctx.chat.filter(
    x => !x.is_system || (canUseTools && Array.isArray(x.extra?.tool_invocations)),
  );

  coreChat = coreChat.map((chatItem, index) => {
    const regexType = chatItem.is_user ? native.regex_placement.USER_INPUT : native.regex_placement.AI_OUTPUT;
    const depth = coreChat.length - index - 1;
    let regexedMessage = native.getRegexedString(chatItem.mes, regexType, {
      isPrompt: true,
      depth,
    });

    const titles = [];
    if (chatItem?.extra?.append_title && chatItem?.extra?.title) {
      titles.push(chatItem.extra.title);
    }
    if (Array.isArray(chatItem?.extra?.media)) {
      for (const mediaItem of chatItem.extra.media) {
        if (mediaItem?.title && mediaItem?.append_title) {
          titles.push(mediaItem.title);
        }
      }
    }
    if (titles.length > 0) {
      regexedMessage = `${regexedMessage}\n\n${titles.join('\n\n')}`;
    }

    return {
      ...chatItem,
      mes: regexedMessage,
      index,
    };
  });

  // 历史思考过程回灌（PromptReasoning）
  const promptReasoning = new native.PromptReasoning();
  for (let i = coreChat.length - 1; i >= 0; i--) {
    const depth = coreChat.length - i - 1;
    coreChat[i] = {
      ...coreChat[i],
      mes: promptReasoning.addToMessage(
        coreChat[i].mes,
        native.getRegexedString(String(coreChat[i].extra?.reasoning ?? ''), native.regex_placement.REASONING, {
          isPrompt: true,
          depth,
        }),
        false,
        coreChat[i].extra?.reasoning_duration,
      ),
    };
    if (promptReasoning.isLimitReached()) {
      break;
    }
  }

  const thisMaxContext = native.getMaxPromptTokens();
  const aborted = await native.runGenerationInterceptors(coreChat, thisMaxContext, genType);
  if (aborted) {
    throw new Error('生成被扩展拦截器取消');
  }

  // 对话示例 + 作者注释 + 世界书扫描
  const mesExamplesArray = native.parseMesExamples(mesExamples, false);
  let shouldAddAN = null;
  if (crossChat) {
    shouldAddAN = applyCrossChatFloatingPrompt(ctx, native);
  } else {
    native.setFloatingPrompt();
  }

  const includeNames = native.getWorldInfoIncludeNames();
  const chatForWI = coreChat.map(x => (includeNames ? `${x.name}: ${x.mes}` : x.mes)).reverse();
  const validTriggers = ['normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet'];
  const globalScanData = {
    personaDescription: persona,
    characterDescription: description,
    characterPersonality: personality,
    characterDepthPrompt: charDepthPrompt,
    scenario,
    creatorNotes,
    trigger: validTriggers.includes(genType) ? genType : 'normal',
  };
  const { worldInfoBefore, worldInfoAfter, worldInfoExamples, worldInfoDepth, outletEntries } =
    await native.getWorldInfoPrompt(chatForWI, thisMaxContext, false, globalScanData);

  for (const example of worldInfoExamples || []) {
    if (!example?.content?.length) continue;
    const formattedExample = native.baseChatReplace(example.content);
    const cleanedExample = native.parseMesExamples(formattedExample, false);
    if (example.position === native.wi_anchor_position.before) {
      mesExamplesArray.unshift(...cleanedExample);
    } else {
      mesExamplesArray.push(...cleanedExample);
    }
  }

  flushWIInjections(ctx, native);
  if (Array.isArray(worldInfoDepth)) {
    worldInfoDepth.forEach(entry => {
      const joinedEntries = entry.entries.join('\n');
      ctx.setExtensionPrompt(
        native.inject_ids.CUSTOM_WI_DEPTH_ROLE(entry.depth, entry.role),
        joinedEntries,
        native.extension_prompt_types.IN_CHAT,
        entry.depth,
        false,
        entry.role,
      );
    });
  }
  if (outletEntries && typeof outletEntries === 'object') {
    Object.entries(outletEntries).forEach(([key, value]) => {
      ctx.setExtensionPrompt(
        native.inject_ids.CUSTOM_WI_OUTLET(key),
        value.join('\n'),
        native.extension_prompt_types.NONE,
        0,
      );
    });
  }

  addPersonaDescriptionExtensionPrompt(ctx, native, { personaOverride, shouldAddAN });

  const oaiMessages = native.setOpenAIMessages(coreChat);
  const oaiMessageExamples = native.setOpenAIMessageExamples(mesExamplesArray);

  const [prompt] = await native.prepareOpenAIMessages(
    {
      name2: ctx.name2,
      charDescription: description,
      charPersonality: personality,
      scenario,
      worldInfoBefore,
      worldInfoAfter,
      extensionPrompts: ctx.extensionPrompts,
      bias: promptBias,
      type: genType,
      quietPrompt: '',
      quietImage: null,
      cyclePrompt: '',
      systemPromptOverride: system,
      jailbreakPromptOverride: jailbreak,
      messages: oaiMessages,
      messageExamples: oaiMessageExamples,
    },
    false,
  );

  const generateData = { prompt };
  await ctx.eventSource.emit(ctx.eventTypes.GENERATE_AFTER_DATA, generateData, false);
  return generateData.prompt;
}
