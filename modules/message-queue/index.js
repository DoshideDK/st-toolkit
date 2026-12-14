/**
 * 消息队列 (Message Queue)
 *
 * 1. AI 生成回复期间（含后台生成），仍可在输入框继续打字并按 Enter 或点击按钮加入待发队列。
 * 2. 按「聊天 + 会话树分支拓扑路径」隔离队列，支持同聊天切分支与跨角色卡/聊天真·后台静默续发。
 * 3. 原生生成（群聊/非 OpenAI/未启用后台生成）保留按钮与事件降级兜底，切聊天自动暂停。
 */

import { createMessageQueueModule } from './controller.js';
import { mountQueueUI, renderQueueBar } from './ui.js';

export default createMessageQueueModule({
  mountUI: mountQueueUI,
  renderBar: renderQueueBar,
});
