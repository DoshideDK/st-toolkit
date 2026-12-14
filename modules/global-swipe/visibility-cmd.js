/**
 * 当前 Swipe 分支楼层批量显隐，以及原生 /hide 与 /unhide `all` 子命令扩展。
 */

import { LOG, waitIfBgPrepping } from './branch-tx.js';

async function setCurrentBranchHiddenState(modCtx, hidden, { nameFilter = '' } = {}) {
  if (!modCtx) return 0;
  if (!(await waitIfBgPrepping(modCtx))) return 0;

  const { st } = modCtx;
  const stCtx = st.getContext();
  const chat = stCtx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return 0;

  const targetHidden = Boolean(hidden);
  const normalizedName = String(nameFilter ?? '').trim();
  let changedCount = 0;

  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg || msg.extra?.isSmallSys) continue;
    if (Boolean(msg.is_system) === targetHidden) continue;
    if (normalizedName && msg.name !== normalizedName) continue;

    msg.is_system = targetHidden;
    const $mes = $(`#chat > .mes[mesid="${i}"]`);
    if ($mes.length) {
      $mes.attr('is_system', String(targetHidden));
    }
    changedCount++;
  }

  if (changedCount > 0) {
    st.refreshSwipeUI(stCtx);
    try {
      await stCtx.saveChat();
    } catch (err) {
      console.warn(LOG, `${targetHidden ? '批量隐藏' : '批量取消隐藏'}后保存聊天失败:`, err);
    }
  }

  return changedCount;
}

export function hideCurrentBranchMessages(modCtx, { nameFilter = '' } = {}) {
  return setCurrentBranchHiddenState(modCtx, true, { nameFilter });
}

export function unhideCurrentBranchMessages(modCtx, { nameFilter = '' } = {}) {
  return setCurrentBranchHiddenState(modCtx, false, { nameFilter });
}

function patchBranchVisibilityCommand(modCtx, { commandName, enumDescription, argDescriptionSuffix, runAll, onAfterChange }) {
  const stCtx = modCtx?.st?.getContext?.();
  const cmd = stCtx?.SlashCommandParser?.commands?.[commandName];
  if (!cmd || typeof cmd.callback !== 'function') {
    return () => {};
  }

  const origCallback = cmd.callback;
  const firstArg = Array.isArray(cmd.unnamedArgumentList) ? cmd.unnamedArgumentList[0] : null;
  const origTypeList = firstArg && Array.isArray(firstArg.typeList) ? [...firstArg.typeList] : null;
  const origEnumProvider = firstArg ? firstArg.enumProvider : null;
  const origDescription = firstArg ? firstArg.description : null;

  const EnumValueCtor = stCtx?.SlashCommandEnumValue;
  const subcommandType = stCtx?.ARGUMENT_TYPE?.SUBCOMMAND || 'subcommand';

  if (firstArg) {
    if (Array.isArray(firstArg.typeList) && !firstArg.typeList.includes(subcommandType)) {
      firstArg.typeList = [...firstArg.typeList, subcommandType];
    }
    firstArg.enumProvider = (executor, scope) => {
      const baseList = typeof origEnumProvider === 'function' ? origEnumProvider(executor, scope) || [] : [];
      const hasAll = baseList.some(item => (typeof item === 'string' ? item : item?.value) === 'all');
      if (hasAll) return baseList;
      const allItem =
        typeof EnumValueCtor === 'function'
          ? new EnumValueCtor('all', enumDescription, 'enum', '◊')
          : { value: 'all', description: enumDescription, type: 'enum', typeIcon: '◊' };
      return [allItem, ...baseList];
    };
    if (typeof origDescription === 'string' && !origDescription.includes('all')) {
      firstArg.description = `${origDescription} ${argDescriptionSuffix}`;
    }
  }

  const wrappedCallback = async (args, value) => {
    if (String(value ?? '').trim().toLowerCase() === 'all') {
      const nameFilter = String(args?.name ?? '').trim();
      const changed = await runAll(modCtx, { nameFilter });
      if (changed > 0) {
        onAfterChange?.();
      }
      return '';
    }
    return origCallback(args, value);
  };

  cmd.callback = wrappedCallback;

  return () => {
    if (cmd.callback === wrappedCallback) {
      cmd.callback = origCallback;
    }
    if (firstArg) {
      if (origTypeList !== null) {
        firstArg.typeList = origTypeList;
      }
      firstArg.enumProvider = origEnumProvider;
      if (origDescription !== null) {
        firstArg.description = origDescription;
      }
    }
  };
}

/**
 * 为原生 /hide 与 /unhide 斜杠命令对称扩展 `all` 子命令：
 * 仅操作当前可见 Swipe 分支中的楼层，不影响其他 Swipe 分支或其他聊天记录。
 */
export function enhanceHideUnhideSlashCommands(modCtx, { onAfterChange } = {}) {
  const restoreHide = patchBranchVisibilityCommand(modCtx, {
    commandName: 'hide',
    enumDescription: '隐藏当前 Swipe 分支的所有楼层',
    argDescriptionSuffix: '(or "all" to hide all messages in current swipe branch)',
    runAll: hideCurrentBranchMessages,
    onAfterChange,
  });
  const restoreUnhide = patchBranchVisibilityCommand(modCtx, {
    commandName: 'unhide',
    enumDescription: '取消隐藏当前 Swipe 分支的所有楼层',
    argDescriptionSuffix: '(or "all" to unhide all messages in current swipe branch)',
    runAll: unhideCurrentBranchMessages,
    onAfterChange,
  });
  return () => {
    restoreUnhide();
    restoreHide();
  };
}
