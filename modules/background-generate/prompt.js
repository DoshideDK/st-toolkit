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

function addPersonaDescriptionExtensionPrompt(ctx, native) {
  const INJECT_TAG = 'PERSONA_DESCRIPTION';
  const powerUser = ctx.powerUserSettings;
  const posEnum = native.persona_description_positions;
  ctx.setExtensionPrompt(INJECT_TAG, '', native.extension_prompt_types.IN_PROMPT, 0);

  if (!powerUser?.persona_description || powerUser.persona_description_position === posEnum.NONE) {
    return;
  }

  const promptPositions = [posEnum.BOTTOM_AN, posEnum.TOP_AN];
  if (promptPositions.includes(powerUser.persona_description_position) && native.getShouldWIAddPrompt()) {
    const originalAN = ctx.extensionPrompts?.[native.NOTE_MODULE_NAME]?.value ?? '';
    const anWithDesc =
      powerUser.persona_description_position === posEnum.TOP_AN
        ? `${powerUser.persona_description}\n${originalAN}`
        : `${originalAN}\n${powerUser.persona_description}`;
    const metaKeys = native.anMetadataKeys;
    ctx.setExtensionPrompt(
      native.NOTE_MODULE_NAME,
      anWithDesc,
      ctx.chatMetadata[metaKeys.position],
      ctx.chatMetadata[metaKeys.depth],
      ctx.extensionSettings?.note?.allowWIScan,
      ctx.chatMetadata[metaKeys.role],
    );
  }

  if (powerUser.persona_description_position === posEnum.AT_DEPTH) {
    ctx.setExtensionPrompt(
      INJECT_TAG,
      powerUser.persona_description,
      native.extension_prompt_types.IN_CHAT,
      powerUser.persona_description_depth,
      true,
      powerUser.persona_description_role,
    );
  }
}

export async function buildNativePrompt(ctx, native, genType, textareaText) {
  const ch = ctx.characters[ctx.characterId];
  await ctx.eventSource.emit(ctx.eventTypes.GENERATION_STARTED, genType, {}, false);
  await ctx.eventSource.emit(ctx.eventTypes.GENERATION_AFTER_COMMANDS, genType, {}, false);

  const { promptBias } = native.getBiasStrings(textareaText, genType);
  const {
    description,
    personality,
    persona,
    scenario,
    mesExamples,
    system,
    jailbreak,
    charDepthPrompt,
    creatorNotes,
  } = ctx.getCharacterCardFields();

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
  native.setFloatingPrompt();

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

  addPersonaDescriptionExtensionPrompt(ctx, native);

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
