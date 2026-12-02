/**
 * 跨模块共享的 Swipe 分支树结构与后台任务追踪工具。
 * 供 global-swipe 与 background-generate 共同使用，避免模块间直接相互 import。
 */

import { CSS_PREFIX } from '../core/meta.js';

/** 存于 msg.swipe_info[swipeId] 上，保存该 swipe 对应的后续楼层数组 */
export const BRANCH_TAIL_KEY = `${CSS_PREFIX}_branch_tail`;

/** 存于 msg.swipe_info[swipeId] 上，标记正在执行的后台生成任务 ID（落盘完成后清除） */
export const TASK_TRACK_KEY = `${CSS_PREFIX}_bg_task_id`;

/**
 * 判断某条消息的任意 swipe_info 槽位上是否挂有指定任务 ID。
 */
export function hasTaskOnMessage(msg, taskId) {
  if (!msg || !taskId || !Array.isArray(msg.swipe_info)) return false;
  for (let i = 0; i < msg.swipe_info.length; i++) {
    if (msg.swipe_info[i]?.[TASK_TRACK_KEY] === taskId) {
      return true;
    }
  }
  return false;
}

/**
 * 递归搜索隐藏分支数组中的目标任务槽位，并返回从顶层开始的分支切换路径。
 */
function findPathInBranchArray(messages, matcher, baseMesId, prefixSteps) {
  if (!Array.isArray(messages)) return null;
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (!msg || !Array.isArray(msg.swipe_info)) continue;
    const absMesId = baseMesId + idx;

    for (let s = 0; s < msg.swipe_info.length; s++) {
      const info = msg.swipe_info[s];
      if (!info) continue;
      if (matchSwipeInfo(info, matcher)) {
        return {
          msg,
          swipeIndex: s,
          isLive: false,
          mesId: -1,
          absMesId,
          steps: [...prefixSteps, { mesId: absMesId, swipeIndex: s }],
        };
      }
      const tail = info[BRANCH_TAIL_KEY];
      if (Array.isArray(tail) && tail.length > 0) {
        const nested = findPathInBranchArray(
          tail,
          matcher,
          absMesId + 1,
          [...prefixSteps, { mesId: absMesId, swipeIndex: s }],
        );
        if (nested) return nested;
      }
    }
  }
  return null;
}

function matchSwipeInfo(info, { taskId, startedIso, finishedIso }) {
  if (!info) return false;
  if (taskId && info[TASK_TRACK_KEY] === taskId) {
    return true;
  }
  if (!taskId && startedIso && info.gen_started === startedIso) {
    if (!finishedIso || !info.gen_finished || info.gen_finished === finishedIso) {
      return true;
    }
  }
  return false;
}

/**
 * 在整棵聊天消息树（含当前可见 chat[] 与所有隐藏分支）中查找目标任务对应的完整分支切换路径。
 * 优先按 taskId（进行中任务）匹配；若已落盘清除，则回退按 startedIso（gen_started）+ finishedIso 匹配。
 *
 * @param {Array<object>} chatArray 顶层可见消息数组
 * @param {{ taskId?: string, startedIso?: string, finishedIso?: string }} matcher
 * @returns {{
 *   msg: object,
 *   swipeIndex: number,
 *   isLive: boolean,
 *   mesId: number,
 *   absMesId: number,
 *   steps: Array<{ mesId: number, swipeIndex: number }>,
 * } | null}
 */
export function findTaskPath(chatArray, { taskId = '', startedIso = '', finishedIso = '' } = {}) {
  if (!Array.isArray(chatArray)) return null;

  const trySearch = matcher => {
    // 1. 优先搜索当前可见层
    for (let idx = 0; idx < chatArray.length; idx++) {
      const msg = chatArray[idx];
      if (!msg || !Array.isArray(msg.swipe_info)) continue;
      for (let s = 0; s < msg.swipe_info.length; s++) {
        if (matchSwipeInfo(msg.swipe_info[s], matcher)) {
          return {
            msg,
            swipeIndex: s,
            isLive: true,
            mesId: idx,
            absMesId: idx,
            steps: [{ mesId: idx, swipeIndex: s }],
          };
        }
      }
    }

    // 2. 递归搜索隐藏在 swipe_info[s][BRANCH_TAIL_KEY] 中的所有分支
    for (let idx = 0; idx < chatArray.length; idx++) {
      const msg = chatArray[idx];
      if (!msg || !Array.isArray(msg.swipe_info)) continue;
      for (let s = 0; s < msg.swipe_info.length; s++) {
        const tail = msg.swipe_info[s]?.[BRANCH_TAIL_KEY];
        if (Array.isArray(tail) && tail.length > 0) {
          const hit = findPathInBranchArray(tail, matcher, idx + 1, [{ mesId: idx, swipeIndex: s }]);
          if (hit) return hit;
        }
      }
    }

    return null;
  };

  if (taskId) {
    const byId = trySearch({ taskId });
    if (byId) return byId;
  }
  if (startedIso) {
    const byTime = trySearch({ startedIso, finishedIso });
    if (byTime) return byTime;
  }
  return null;
}

/**
 * 在整棵聊天消息树（含当前可见 chat[] 与所有隐藏分支）中按 taskId 精准定位目标消息与 swipe 槽位。
 * @param {Array<object>} chatArray 顶层可见消息数组
 * @param {string} taskId 后台任务 ID
 * @returns {{ msg: object, swipeIndex: number, isLive: boolean, mesId: number } | null}
 */
export function findMessageByTaskId(chatArray, taskId) {
  if (!taskId) return null;
  return findTaskPath(chatArray, { taskId });
}

/**
 * 从目标消息的指定 swipe_info 上清除后台任务追踪标记。
 */
export function clearTaskTrack(msg, swipeIndex, taskId) {
  const info = msg?.swipe_info?.[swipeIndex];
  if (info && (!taskId || info[TASK_TRACK_KEY] === taskId)) {
    delete info[TASK_TRACK_KEY];
  }
}
