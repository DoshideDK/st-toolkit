# ST Toolkit 重构与拆分计划

本计划面向全仓去重、公共层收口与超大文件拆分，严格保持现有功能、持久化格式、事件协议与对外导出 100% 一致，并按**收益与性价比从高到低**排序。

## 一、核心原则与边界

### 硬约束
- **行为零漂移**：不改动任何持久化键名、`chatMetadata` 结构、`extra` 字段、总线事件名与对外 `service` 签名。
- **测试导出兼容**：保留现有 `tests/*.test.mjs` 与 `tests/*.spec.mjs` 依赖的全部具名导出，必要时在原文件做桶式重导出。
- **遵循双运行时边界**：`tests/*.test.mjs` 运行在原生 Node 环境下，不经过 Vite 编译，所有被单测导入的纯逻辑文件不得静态依赖 `.vue` 或 `virtual:uno.css`。
- **遵守现有门禁**：所有 Vue 组件改动持续满足 [tests/vue-ui-modules.spec.mjs](../tests/vue-ui-modules.spec.mjs) 与 [vite.config.mjs](../vite.config.mjs) 的静态回归校验。

### 明确不重构边界
以下轻量原生 DOM 寄生模块保持现状，不强抽公共抽象、不迁入 Vue，避免引入不必要的兼容风险：
- [modules/quote-format/index.js](../modules/quote-format/index.js) 与 [modules/smart-auto-scroll/index.js](../modules/smart-auto-scroll/index.js) 的 `#chat` 滚动追踪与拦截机制
- [modules/ios-keep-alive/](../modules/ios-keep-alive/index.js) 与 [modules/tts/](../modules/tts/player.js) 的底层音频元素构造
- [modules/fast-chat-manager/index.js](../modules/fast-chat-manager/index.js) 的渐进式 DOM 渲染与 [modules/cache-usage-log/index.js](../modules/cache-usage-log/index.js) 的徽章注入
- [modules/snapshot-manager/SnapshotManagerWindow.vue](../modules/snapshot-manager/SnapshotManagerWindow.vue) 的既有暖金视觉皮肤样式

---

## 二、性价比排序总览

| 阶段 | 主题 | 性价比 | 改动范围 | 预估净减行数 | 风险等级 | 核心收益 |
| --- | --- | --- | --- | --- | --- | --- |
| **P1** | 聊天 HTTP 读写、上下文与 ST 桥接收口 | ★★★★★ | 8 文件 | 约 180~220 行 | 低 | 消除 7 处网络读写与首部元数据剥离重复，补齐 ST 适配层边界 |
| **P2** | Swipe 状态与分支原语统一收口 | ★★★★★ | 5 文件 | 约 120~150 行 | 低中 | 消除 3 处槽位同步漂移与 2 处幽灵摘要引用重复 |
| **P3** | 公共基础原语与生命周期快赢清理 | ★★★★☆ | 11 文件 | 约 150~180 行 | 极低 | 深层默认配置、通用异步队列、焦点检测与冗余清理全仓统一 |
| **P4** | 三大 1000+ 行核心逻辑文件去重拆分 | ★★★★☆ | 12 文件 | 约 600~780 行 | 中 | 净减代码主力，消除 5 套重复 Swipe 事务与双份队列动作，安全消掉 `message-queue/ui.js` 异步导入 |
| **P5** | 两大 1300+ 行 Vue 工作台按子视图拆分 | ★★★☆☆ | 10 文件 | 约 80~150 行 | 低 | 显著降低单文件阅读与局部改动负担，释放纯逻辑直跑 `node:test` 能力 |

> [!TIP]
> 推荐落地档位：
> - **精简档 P1~P3**：改动面小、风险最低，直接完成全部跨模块公共层收口。
> - **主力档 P1~P4**：性价比最高，一次性解决全仓几乎所有实质性逻辑重复，预计净减 1,000 行以上。
> - **全量档 P1~P5**：在主力档基础上顺手完成两个重型 Vue 工作台的模块化拆分。

---

## 三、阶段详细设计与拆分方案

### P1：聊天文件 HTTP 读写、当前上下文与 ST 桥接收口

#### 现状问题与精确位置
1. **聊天文件读写与首部元数据剥离重复 7 处**：
   - [modules/background-generate/persist.js](../modules/background-generate/persist.js#L238-L316)：`/api/chats/get` + `/api/chats/save` + `400` 冲突重试 1 次
   - [modules/background-generate/runner.js](../modules/background-generate/runner.js#L692-L735) 与 [runner.js](../modules/background-generate/runner.js#L785-L870)：两套独立 `/api/chats/get` + `/api/chats/save`
   - [modules/branch-explorer/chat-loader.js](../modules/branch-explorer/chat-loader.js#L50-L131)：自写 `stripChatHeader`、`/api/characters/chats`、`/api/chats/get` 与 `/api/chats/group/get`
   - [modules/branch-explorer/mutations.js](../modules/branch-explorer/mutations.js#L558-L609) 与 [mutations.js](../modules/branch-explorer/mutations.js#L737-L775)：再次手写 `fetchRawHistoryChat`、`saveRawHistoryChat`、`ensureRes` 建目录与 `/api/chats/save`
   - [modules/fast-chat-manager/api.js](../modules/fast-chat-manager/api.js#L7-L26)：重复封装 `/api/characters/chats`
2. **当前角色/群组上下文解析重复 4 处**：
   - [modules/branch-explorer/chat-loader.js](../modules/branch-explorer/chat-loader.js#L13-L45)
   - [modules/fast-chat-manager/index.js](../modules/fast-chat-manager/index.js#L66-L101)
   - [modules/snapshot-manager/worldbook.js](../modules/snapshot-manager/worldbook.js#L215-L227)
   - [modules/message-queue/index.js](../modules/message-queue/index.js#L251-L279)
3. **桥接层缺口与死代码**：
   - [modules/fast-chat-manager/index.js](../modules/fast-chat-manager/index.js#L425-L438) 绕过 [core/st-bridge.js](../core/st-bridge.js) 直接 `import(/* @vite-ignore */ './scripts/chat-backups.js')`
   - [core/st-bridge.js](../core/st-bridge.js#L60-L75) 的 `loadTtsModule` 零引用，属历史残留死代码
   - [modules/fast-chat-manager/index.js](../modules/fast-chat-manager/index.js#L580-L585) 与 [modules/message-queue/index.js](../modules/message-queue/index.js#L140-L153) 重复检测原生忙碌态

#### 目标结构与接口契约
- **扩展 [core/st-bridge.js](../core/st-bridge.js)**：
  - 删除无用导出 `loadTtsModule`。
  - 新增 `loadChatBackupsModule()`，按需缓存并返回 `./scripts/chat-backups.js` 的 `addChatBackupsBrowser`。
  - 新增 `getActiveChatContext(ctx = getContext())`，返回统一结构 `{ key, isGroup, groupId, group, characterId, avatarUrl, avatarImg, charName, currentFile }`，未选中角色或群组时返回 `null`。
  - 新增 `getCurrentChatId(ctx = getContext())`，统一处理 `ctx.getCurrentChatId?.() ?? ctx.chatId ?? ''`。
- **新建 `shared/chat-api.js`**：
  - `splitChatHeader(rawArray)` -> `{ header, messages }`：统一识别首元素非消息头对象并剥离。
  - `fetchCharacterChatList(avatarUrl, { stCtx, signal } = {})` -> `Array<object>`：封装 `/api/characters/chats`。
  - `fetchChatFile(target, { stCtx, signal, cache } = {})` -> `{ header, messages, raw }`：自动按 `isGroup` 分发 `/api/chats/group/get` 或 `/api/chats/get`。
  - `saveChatFile(target, { header, messages, force = true, stCtx, cache } = {})` -> `Response`：自动按 `isGroup` 分发 `/api/chats/group/save` 或 `/api/chats/save`。
  - `mutateChatFileWithRetry(target, mutator, { maxAttempts = 2, force = false, stCtx } = {})`：封装拉取、内存回调修改、保存并在 `400` 冲突时自动重试的事务循环。
  - `ensureChatFolder({ charName, avatarUrl }, { stCtx } = {})`：封装跨角色目录初始化请求。

#### 关键不变量
- 后台静默落盘继续传 `force: false` 与 `cache: 'no-cache'`，仅在首次保存返回 HTTP 400 时重试一次。
- 历史聊天修改与独立新聊天继续传 `force: true`。
- `fast-chat-manager/index.js` 的忙碌判定保持同时检查 `ctx.streamingProcessor || st.isNativeBusy()`。

#### 验证与补测
- 在 `tests/core-infra.test.mjs` 或新增 `tests/chat-api.test.mjs` 覆盖 `splitChatHeader`、单角色与群聊路由、`400` 冲突重试、`getActiveChatContext`。
- 回归跑通 [tests/background-generate.test.mjs](../tests/background-generate.test.mjs)、[tests/branch-explorer.test.mjs](../tests/branch-explorer.test.mjs)、[tests/cross-chat-queue.test.mjs](../tests/cross-chat-queue.test.mjs)。

---

### P2：Swipe 槽位操作与分支原语统一收口到 [shared/swipe-branch.js](../shared/swipe-branch.js)

#### 现状问题与精确位置
1. **槽位同步三份实现且存在细微漂移**：
   - [modules/global-swipe/actions.js](../modules/global-swipe/actions.js#L215-L248)：`syncCurrentToSwipe` 与 `syncSwipeToMessage`，其中 `msg.send_date = info?.send_date` 无回退。
   - [modules/branch-explorer/mutations.js](../modules/branch-explorer/mutations.js#L181-L193)：`syncSwipeToMessageLocal`，`send_date` 回退为 `info?.send_date ?? msg.send_date`。
   - [modules/background-generate/persist.js](../modules/background-generate/persist.js#L29-L36)：`fallbackSwitchVisibleSwipe` 内联手写第三份。
2. **Swipe 槽位删除与索引修正重复 4 次**：
   - [modules/branch-explorer/mutations.js](../modules/branch-explorer/mutations.js#L437-L444)、[L479-L486](../modules/branch-explorer/mutations.js#L479-L486)、[L499-L506](../modules/branch-explorer/mutations.js#L499-L506)
   - [modules/global-swipe/actions.js](../modules/global-swipe/actions.js#L1444-L1451)
3. **前缀隐藏态恢复重复 2 处**：
   - [modules/global-swipe/actions.js](../modules/global-swipe/actions.js#L111-L135) 的 `restorePrefixHidden` 带 DOM 属性同步
   - [modules/branch-explorer/mutations.js](../modules/branch-explorer/mutations.js#L198-L215) 的 `applyPrefixHiddenToChat` 纯内存版本
4. **幽灵摘要 ID 读写与键名常量重复 2 处**：
   - [shared/swipe-branch.js](../shared/swipe-branch.js#L24) + [L86-L117](../shared/swipe-branch.js#L86-L117)
   - [modules/context-compress/ghost.js](../modules/context-compress/ghost.js#L12) + [L131-L190](../modules/context-compress/ghost.js#L131-L190)

#### 目标契约与收口方式
在 [shared/swipe-branch.js](../shared/swipe-branch.js) 新增并导出以下单一真相源函数：
- `GHOST_EXT_KEY`、`getGhostId(msg)`、`writeGhostIdOnMessage(msg, ghostId)`：由 [modules/context-compress/ghost.js](../modules/context-compress/ghost.js) 直接复用，原 `setGhostIdOnMessage` 与 `clearGhostSummary` 改为薄封装保留原导出名。
- `syncCurrentToSwipe(stCtx, msg)`：统一当前消息写回 `swipes[curId]` 与 `swipe_info[curId]`。
- `syncSwipeToMessage(msg, targetSwipeId, { preserveSendDate = false, preserveGenTimes = false } = {})`：显式区分原生空值覆盖与历史回退语义，不悄悄改变任何调用方现有行为。
- `spliceSwipeSlot(msg, removeIdx)`：移除 `swipes[removeIdx]` 与 `swipe_info[removeIdx]`，并自动修正并夹取 `msg.swipe_id`。
- `restorePrefixHidden(chat, mesId, targetInfo, { hadCurrentHidden = false, onToggle = null } = {})`：纯内存按「缺省即全可见」恢复 `is_system`，调用方传入 `onToggle(idx, wantHidden)` 即可按需同步 DOM 属性。

#### 验证与补测
- 在 [tests/swipe-branch.test.mjs](../tests/swipe-branch.test.mjs) 补充 `syncCurrentToSwipe`、`syncSwipeToMessage`、`spliceSwipeSlot`、`restorePrefixHidden`、`writeGhostIdOnMessage` 的单测。
- 回归跑通 [tests/global-swipe-branch.test.mjs](../tests/global-swipe-branch.test.mjs)、[tests/context-compress.test.mjs](../tests/context-compress.test.mjs)、[tests/branch-explorer.test.mjs](../tests/branch-explorer.test.mjs)。

---

### P3：公共基础原语升级与零风险局部清理

#### 改动清单
1. **深层默认设置合并**：
   - 升级 [core/settings.js](../core/settings.js#L20-L33) 的 `getModuleSettings`，对普通对象递归补齐缺失默认子键，数组与基础类型仍保持原有覆盖语义。
   - 删除 [modules/context-compress/index.js](../modules/context-compress/index.js#L66-L78) 的 `ensureSettings` 手工补齐逻辑。
2. **扩充 [shared/utils.js](../shared/utils.js) 高复用纯工具**：
   - `isEditableElement(node)` 与 `isInputFocused({ allowIds = [], includeVideo = false } = {})`：统一 [shared/vue-host.js](../shared/vue-host.js#L87-L92)、[modules/background-generate/intercept.js](../modules/background-generate/intercept.js#L86-L92)、[modules/global-swipe/index.js](../modules/global-swipe/index.js#L71-L80) 三处焦点判断。
   - `createKeyedQueue()`：统一 [modules/background-generate/state.js](../modules/background-generate/state.js#L84-L96) 的 `enqueueWrite` 与 [modules/snapshot-manager/worldbook.js](../modules/snapshot-manager/worldbook.js#L12-L21) 的 `enqueueWorldbook`，顺带补齐后者 `finally` 删除空闲 key 的内存清理。
   - `runConcurrencyPool(items, worker, { concurrency = 6, signal } = {})`：统一 [modules/fast-chat-manager/api.js](../modules/fast-chat-manager/api.js#L28-L52) 与 [modules/branch-explorer/chat-loader.js](../modules/branch-explorer/chat-loader.js#L275-L322) 的并发池。
   - `promoteJQueryEventHandlers(target, eventType, namespace)`：收口 [modules/global-swipe/index.js](../modules/global-swipe/index.js#L50-L69)、[modules/background-generate/intercept.js](../modules/background-generate/intercept.js#L300-L316) 与 [modules/fast-chat-manager/index.js](../modules/fast-chat-manager/index.js#L606-L611) 三处 `$._data` 操作。
   - `downloadTextFile(filename, content, mime)` 与 `copyTextToClipboard(text)`：统一 [modules/cache-usage-log/index.js](../modules/cache-usage-log/index.js#L337-L345)、[SnapshotManagerWindow.vue](../modules/snapshot-manager/SnapshotManagerWindow.vue#L84-L98)、[BranchExplorerModal.vue](../modules/branch-explorer/BranchExplorerModal.vue#L519-L537) 与 [modules/global-swipe/ui.js](../modules/global-swipe/ui.js#L884-L890) 的重复实现。
3. **生命周期与模块内小处去重**：
   - 删除 [modules/tts/index.js](../modules/tts/index.js#L275-L279)、[modules/branch-explorer/index.js](../modules/branch-explorer/index.js#L106-L109)、[modules/global-swipe/index.js](../modules/global-swipe/index.js#L774-L777) 与各自 `onCleanup` 完全重复的 `disable()` 代码。
   - [modules/tts/settings-ui.js](../modules/tts/settings-ui.js#L139-L142) 复用 [modules/tts/index.js](../modules/tts/index.js#L25-L28) 的 `QUEUE_MODES`。
   - [modules/context-compress/compress.js](../modules/context-compress/compress.js#L172-L178) 与 [ghost.js](../modules/context-compress/ghost.js#L22-L28) 改用 `st.getCurrentChatId()`；[modules/context-compress/settings-ui.js](../modules/context-compress/settings-ui.js#L61-L110) 合并 4 个同构下拉选项生成器为 `buildSelectOptions`。
   - [modules/fast-chat-manager/index.js](../modules/fast-chat-manager/index.js#L670-L674) 改用 `st.onMany`。

#### 验证与补测
- 在 [tests/core-infra.test.mjs](../tests/core-infra.test.mjs) 补充 `getModuleSettings` 深层默认值合并、`createKeyedQueue`、`runConcurrencyPool`、`isEditableElement` 单测。

---

### P4：三大核心业务逻辑大文件去重与模块化拆分

本阶段是全仓净减代码量最大的部分，拆分为三个相互独立的子步骤，逐个提交验证。

#### P4-A：[modules/global-swipe/actions.js](../modules/global-swipe/actions.js) 1539 行拆分

##### 重复根因
- `switchHistoricalSwipe`、`revealBranchPath`、`saveEditedMessageAsNewSwipe`、`cloneUserMessageAsNewSwipeAndSend`、`duplicateMessageAsNewSwipe` 五个函数重复同一套 7 步事务模板：防重入与忙碌检查、捕获滚动锚点、收起后续分支与前缀快照、切换或写入新槽位、重绘后续 DOM 与恢复视口、派发 `gs:branch:changed` 与 `MESSAGE_SWIPED`、`saveChat`。
- `cloneUserMessageAsNewSwipeAndSend` 与 `duplicateMessageAsNewSwipe` 几乎全同，差异仅在于克隆前是否清除隐藏态、是否标 `tainted` 以及结束后是否调用 `triggerAutoSendAfterUserSwipe`。

##### 目标文件拆分

```text
modules/global-swipe/
├── index.js           # 模块入口、事件绑定与服务注册
├── ui.js              # 保持现有 DOM 控件与 Swipe Picker 增强
├── branch-tx.js       # 判定规则、分支收起/恢复事务原语、switch/restore/reveal
├── swipe-ops.js       # 编辑保存为新 Swipe、克隆/重试、删除消息与删除 Swipe
├── visibility-cmd.js  # /hide all 与 /unhide all 批量显隐及命令增强
└── actions.js         # 兼容桶文件，重导出原全部具名 API
```

##### 核心抽离原语
- `stashBranchOnCurrentSwipe(stCtx, msg, mesId, prevSwipeId)`：统一收起 `chat.splice(mesId + 1)`、保存隐藏态与幽灵摘要快照，返回 `{ branchChanged, hadCurrentHidden, hadCurrentGhosts }`。
- `restoreBranchFromSwipe(stCtx, msg, mesId, targetInfo, { hadCurrentHidden, hadCurrentGhosts })`：统一恢复前缀隐藏态、幽灵摘要与 `BRANCH_TAIL_KEY` 后续楼层。
- `commitSwipeMutation(modCtx, { mesId, redrawStartMesId = mesId, scrollAnchor, branchChanged, refreshLastNative = false, onAfterSwitch, onAfterBranchChange, saveLogLabel })`：统一执行尾段 DOM 重绘、视口锚点恢复、回调、`gs:branch:changed`、受 `internalSwipeEmitDepth` 保护的 `MESSAGE_SWIPED` 派发与 `saveChat`。
- `cloneMessageAsNewSwipe(modCtx, mesId, { unhideSelf, markTainted, autoSend, logLabel, onAfterSwitch, onAfterBranchChange })`：合并用户重试克隆与通用复制为新 Swipe。

##### 兼容与验证
- [modules/global-swipe/actions.js](../modules/global-swipe/actions.js) 继续重导出全部原有函数与常量，[tests/global-swipe-branch.test.mjs](../tests/global-swipe-branch.test.mjs) 与 [tests/global-swipe-auto-send.test.mjs](../tests/global-swipe-auto-send.test.mjs) 零修改全通过。

---

#### P4-B：[modules/background-generate/runner.js](../modules/background-generate/runner.js) 1143 行拆分

##### 重复根因
- `startBackgroundTask`、`launchCrossChatSendAfterTask`、`launchBackgroundSendAfterTask` 三处重复构造 20+ 字段的 `task` 对象并执行 `tasks.set`、`acquireKeepAlive`、`notifyState`、`bus.emit('bg:task:start')`。
- 离屏用户消息构建在 [runner.js](../modules/background-generate/runner.js#L812-L838) 和 [runner.js](../modules/background-generate/runner.js#L1036-L1056) 两处完全重复。
- `native.cleanUpMessage` 与思考过程正则清洗在流式展示、正常结束、异常中止三处重复。

##### 目标文件拆分

```text
modules/background-generate/
├── task-helpers.js    # createAndRegisterTask / buildOfflineUserMessage / cleanTaskOutput / taskSummary
├── cross-chat.js      # withCrossChatMemoryContext / rollbackCrossChatMessages / launchCrossChatSendAfterTask
├── runner.js          # 当前聊天与隐藏分支任务启动、流式执行循环，重导出 withCrossChatMemoryContext
└── 其余文件保持不变
```

##### 关键不变量
- 维持 `runner.js` 导出 `withCrossChatMemoryContext`，确保 [tests/cross-chat-queue.test.mjs](../tests/cross-chat-queue.test.mjs#L4) 零改动通过。
- `cross-chat.js` 复用 P1 的 `mutateChatFileWithRetry` 与 `fetchChatFile` / `saveChatFile`。

---

#### P4-C：[modules/message-queue/index.js](../modules/message-queue/index.js) 1061 行拆分并安全移除 `ui.js` 动态导入

##### 重复根因与 `node:test` 约束说明
- `handleBarAction` 里的 `toggle-pause`、`clear`、`remove` 与 `service` 里的 `togglePauseBySlot`、`clearSlotByKey`、`removeItemBySlot` 是双份实现。
- 空队列 4 字段重置重复 5 处；`dispatchAnchoredQueue` 与 `tryDispatchNext` 的成功消费推进逻辑重复。
- [modules/message-queue/ui.js](../modules/message-queue/ui.js#L34-L45) 之所以使用 `Promise.all([import('../../shared/vue-host.js'), import('./QueueBar.vue')])`，是因为 [tests/cross-chat-queue.test.mjs](../tests/cross-chat-queue.test.mjs#L7) 在原生 Node 环境下直接导入了 `modules/message-queue/index.js`。**不能在未解耦依赖前直接改为静态导入**，否则 `pnpm run test:unit` 会因原生 Node 无法解析 `.vue` 与 `virtual:uno.css` 立即报错。

##### 目标文件拆分

```text
modules/message-queue/
├── store.js           # queuesBySlot、slot key 计算、resetEmptySlot、统一 CRUD 与快照
├── dispatcher.js      # captureCurrentChatTarget、锚定后台续发、原生降级派发与重试
├── controller.js      # 纯 JS 队列模块工厂 createMessageQueueModule({ mountUI, renderBar })
├── ui.js              # 改为同步静态导入 vue-host.js 与 QueueBar.vue，删掉 barMountToken 竞态状态
├── QueueBar.vue       # 保持不变
└── index.js           # 极薄组装层，把 ui.js 注入 createMessageQueueModule 并默认导出
```

##### 解耦效果
- 生产构建通过 `index.js` -> `ui.js` 走同步静态导入，彻底删掉无意义的异步挂载与 `barMountToken` 竞态补丁。
- [tests/cross-chat-queue.test.mjs](../tests/cross-chat-queue.test.mjs) 改为直接导入纯 JS 的 `createMessageQueueModule` 并注入空 UI 桩，继续在原生 `node --test` 中高速运行，[tests/integration-smoke.spec.mjs](../tests/integration-smoke.spec.mjs) 与 [tests/vue-ui-modules.spec.mjs](../tests/vue-ui-modules.spec.mjs) 继续覆盖完整真实 `index.js` + `ui.js` + `QueueBar.vue` 集成路径。

---

### P5：两大 Vue 工作台按子视图拆分与懒挂载控制器收口

本阶段以提升可读性、局部修改效率和纯逻辑可测性为主，代码总量变化不大，可按需决定是否紧接执行。

#### 1. 统一懒挂载弹窗控制器
- 在 [shared/vue-host.js](../shared/vue-host.js) 新增 `createLazyShadowController(Component, options)`，统一托管 `open / close / toggle / updateProps / destroy / isOpen` 生命周期。
- [modules/branch-explorer/ui.js](../modules/branch-explorer/ui.js) 与 [modules/snapshot-manager/ui.js](../modules/snapshot-manager/ui.js) 缩减为 25~40 行薄配置封装。

#### 2. [modules/snapshot-manager/SnapshotManagerWindow.vue](../modules/snapshot-manager/SnapshotManagerWindow.vue) 1346 行拆分

```text
modules/snapshot-manager/
├── useFloatingWindow.js     # 窗口坐标/缩放拖拽、clampRect、视口联动与 localStorage 持久化
├── snapshot-ops.js          # 纯逻辑：三类徽章生成、导入解析/合并/覆盖、统一应用与保存管线
├── SnapshotEditorDialog.vue # 三类快照保存/更新统一弹窗表单
├── SnapshotList.vue         # 保持不变
└── SnapshotManagerWindow.vue # 顶栏、Tab 壳、复制/删除/导入弹窗接入，压至约 450 行
```

- 拆分后 `snapshot-ops.js` 脱离 Vue SFC，可在 [tests/fast-chat-manager-and-snapshot.test.mjs](../tests/fast-chat-manager-and-snapshot.test.mjs) 直接补充导入合并、徽章拼装与保存结构的 `node:test` 单测。

#### 3. [modules/branch-explorer/BranchExplorerModal.vue](../modules/branch-explorer/BranchExplorerModal.vue) 1513 行拆分

```text
modules/branch-explorer/
├── entry-meta.js            # 统一主线/同层 Swipe/隐藏分支配色与标签 resolveEntryLocation
├── BranchEntryCard.vue      # 复用 entry-meta.js
├── BranchTreeSegment.vue    # 保持不变
├── BranchPreviewPane.vue    # 右侧预览栏、面包屑、同层 Swipe 对比条、匹配上下跳与底部动作栏
├── BranchMutationDialog.vue # 删除节点 / 独立为新聊天二次确认弹窗
└── BranchExplorerModal.vue  # 搜索筛选顶栏、虚拟列表/分支树左栏与状态编排，压至约 550 行
```

#### 4. [modules/background-generate/BackgroundPanel.vue](../modules/background-generate/BackgroundPanel.vue) 轻量精简
- 抽离队列、进行中、历史记录三段重复的折叠标题按钮与「展开其余 N 条」按钮。

---

## 四、重构后公共层与模块依赖全景

```mermaid
flowchart TD
  CoreBridge["core/st-bridge.js - ST 上下文、事件、内部模块加载"]
  CoreSettings["core/settings.js - 分模块深层默认配置"]
  SharedChat["shared/chat-api.js - 聊天文件读写、头拆分、400 重试"]
  SharedSwipe["shared/swipe-branch.js - 分支树、槽位同步、前缀状态、幽灵引用"]
  SharedUtils["shared/utils.js - 焦点检测、串行队列、并发池、下载与复制"]
  SharedVue["shared/vue-host.js - Shadow DOM 挂载与懒挂载控制器"]

  ModBG["modules/background-generate - runner + cross-chat + task-helpers"]
  ModGS["modules/global-swipe - branch-tx + swipe-ops + visibility-cmd"]
  ModMQ["modules/message-queue - store + dispatcher + controller + 静态 ui"]
  ModBE["modules/branch-explorer - Modal + PreviewPane + MutationDialog"]
  ModSM["modules/snapshot-manager - Window + EditorDialog + snapshot-ops"]
  ModCC["modules/context-compress - 复用 ghost 引用与深层默认配置"]
  ModFCM["modules/fast-chat-manager - 复用 chat-api、并发池与 st-bridge"]

  SharedChat --> CoreBridge
  ModBG --> SharedChat
  ModBG --> SharedSwipe
  ModBG --> SharedUtils
  ModGS --> SharedSwipe
  ModGS --> SharedUtils
  ModMQ --> CoreBridge
  ModMQ --> SharedSwipe
  ModBE --> SharedChat
  ModBE --> SharedSwipe
  ModBE --> SharedVue
  ModSM --> CoreBridge
  ModSM --> SharedUtils
  ModSM --> SharedVue
  ModCC --> CoreSettings
  ModCC --> SharedSwipe
  ModFCM --> CoreBridge
  ModFCM --> SharedChat
  ModFCM --> SharedUtils
```

---

## 五、分批提交与验收门禁

每个子阶段独立落地、独立验证、独立原子提交，杜绝大杂烩改动：

1. **Commit 1 · P1**：新增 `shared/chat-api.js`，升级 [core/st-bridge.js](../core/st-bridge.js)，迁移 5 个业务文件网络读写与上下文解析并补齐单测。
2. **Commit 2 · P2**：扩充 [shared/swipe-branch.js](../shared/swipe-branch.js)，收敛 `global-swipe`、`branch-explorer`、`background-generate`、`context-compress` 的槽位与前缀逻辑并补齐单测。
3. **Commit 3 · P3**：升级 [core/settings.js](../core/settings.js) 深层默认值与 [shared/utils.js](../shared/utils.js) 公共原语，清理全仓冗余 `disable` 与局部重复。
4. **Commit 4 · P4-A**：拆分并去重 `modules/global-swipe/actions.js`。
5. **Commit 5 · P4-B**：拆分并去重 `modules/background-generate/runner.js`。
6. **Commit 6 · P4-C**：拆分并去重 `modules/message-queue/index.js`，同步改 `modules/message-queue/ui.js` 为静态导入。
7. **Commit 7 · P5 可选**：统一懒挂载控制器并拆分 `SnapshotManagerWindow.vue`、`BranchExplorerModal.vue` 与 `BackgroundPanel.vue`。

### 每提交必过门禁
```bash
node --check <本批改动的全部 .js 文件>
pnpm test
pnpm run build
node --check dist/index.js
```

> [!IMPORTANT]
> 验收红线：除 P4-C 对 `tests/cross-chat-queue.test.mjs` 的导入入口调整外，其余既有测试文件原则上**不改旧断言**，只允许新增覆盖新公共层的回归用例，用既有全量测试集直接证明行为 100% 等价。
