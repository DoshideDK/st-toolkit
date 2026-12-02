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
 * 递归搜索隐藏分支数组中的目标任务槽位。
 */
function findInBranchArray(messages, taskId) {
  if (!Array.isArray(messages)) return null;
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (!msg || !Array.isArray(msg.swipe_info)) continue;

    for (let s = 0; s < msg.swipe_info.length; s++) {
      const info = msg.swipe_info[s];
      if (!info) continue;
      if (info[TASK_TRACK_KEY] === taskId) {
        return { msg, swipeIndex: s, isLive: false, mesId: -1 };
      }
      const tail = info[BRANCH_TAIL_KEY];
      if (Array.isArray(tail) && tail.length > 0) {
        const nested = findInBranchArray(tail, taskId);
        if (nested) return nested;
      }
    }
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
  if (!Array.isArray(chatArray) || !taskId) return null;

  // 1. 优先搜索当前可见层
  for (let idx = 0; idx < chatArray.length; idx++) {
    const msg = chatArray[idx];
    if (!msg || !Array.isArray(msg.swipe_info)) continue;
    for (let s = 0; s < msg.swipe_info.length; s++) {
      if (msg.swipe_info[s]?.[TASK_TRACK_KEY] === taskId) {
        return { msg, swipeIndex: s, isLive: true, mesId: idx };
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
        const hit = findInBranchArray(tail, taskId);
        if (hit) return hit;
      }
    }
  }

  return null;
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
