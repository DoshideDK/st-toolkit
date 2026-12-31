# SillyTavern 原生扩展仓库指引

## 一、工作流与约束

1. **开发与分发双分支**：
   - `main` 分支存放业务源码、测试、文档与构建配置，`dist/` 与 `node_modules/` 不入库；推送 `main` 时由本地 Git 钩子 `.githooks/pre-push` 调用 `scripts/publish-dist.sh` 自动构建，并将 `dist/` 内容作为根目录以当前仓库作者身份 fast-forward 发布到 `dist` 分支，不再使用 GitHub Actions。
   - 用户在 SillyTavern「扩展 -> 安装扩展」中填写本仓库 Git URL 与 `dist` 分支即可零构建直装与一键 `git pull` 更新，因此 `dist` 分支必须保持 fast-forward 历史。
   - **分层技术栈**：全仓保持**纯 JS**，不引入 TypeScript。平台级设置与宿主入口统一走声明式契约 `settingsSchema`、`entries` 与 `shortcuts`；独立工作台、总设置面板与浮层采用 **Vue 3 + Reka UI + VueUse + TanStack Virtual + @lucide/vue + UnoCSS + Shadow DOM**，统一经 `shared/vue-host.js` 挂载隔离，不引入带全局皮肤的重型 UI 组件库；深度寄生酒馆原生节点与纯状态机保持轻量原生 ESM。
   - **单文件打包约定**：`vite.config.mjs` 启用了 `codeSplitting: false` 输出单文件 `dist/index.js`，仓库内部模块一律使用静态 `import`，不为本地组件手写无拆包收益的动态 `import()`；运行期动态 `import(/* @vite-ignore */ url)` 仅用于 `core/st-bridge.js` 加载 SillyTavern 宿主脚本。
2. **命名去耦合与术语口径**：
   - 扩展标识、展示名、设置存储键与 CSS 前缀**仅**定义在 `manifest.json` 和 `core/meta.js`，其余代码禁止硬编码仓库名或扩展名。
   - **全仓统一概念界定**（不迁就 ST 原生将 Branch / Checkpoint 混为独立文件的命名）：
     - **聊天文件**：单个 `.jsonl` 文件，统一指代 ST 原生的普通聊天、Branch 文件与 Checkpoint 文件。
     - **对话树**：单个聊天文件内部由 Swipe 与内嵌 `BRANCH_TAIL_KEY` 组成的整棵分叉树。
     - **分支 / 时间线**：对话树中从 `#0` 到某条末端、每层选定唯一一个 Swipe 构成的完整有序对话序列。
     - **楼层**：同一上游分支路径下的同位 Swipe 集合，对应 `floorKey` 与左右方向键可切换的范围，不跨越父分支。
     - **Swipe**：楼层内的单个具体消息节点，也是树和检索的最小原子单位。
3. **验证与交付**：
   - **Git 钩子自动门禁与发布**：仓库已配置 `core.hooksPath=.githooks`。执行 `git commit` 时，`.githooks/pre-commit` 自动对暂存的 `.js`/`.mjs` 跑 `node --check` 并并行执行 `pnpm test`，不通过直接拦截提交，纯文档改动自动跳过；执行 `git push origin main` 时，`.githooks/pre-push` 检测到构建输入变化后自动执行 `scripts/publish-dist.sh`，以最新提交短 SHA 编译并校验 `dist/index.js`，随后 fast-forward 推送到 `dist` 分支。单独重发产物可执行 `pnpm run publish:dist`。
   - **双测试运行时边界**：纯逻辑回归用例持久化到 `tests/*.test.mjs` 并直接由原生 `node:test` 运行，不经 Vite 编译，因此任何被单测导入的纯逻辑模块不得静态依赖 `.vue` 或 `virtual:uno.css`；Vue UI 与集成回归用例持久化到 `tests/*.spec.mjs`，走 Vitest + jsdom，统一由 `scripts/test.sh` 并行跑通。
   - **禁止冗余动作**：默认信任本地钩子已生效，禁止在交付前主动跑 `node --check`、`pnpm test`、`pnpm run build`，也禁止先读取或探测 `.githooks/`、`scripts/` 与 `core.hooksPath`，直接提交并推送，仅在钩子报错拦截或专门修改钩子时再定向排查；常规逻辑与样式改动直接基于源码判断，禁止翻查或解析 `dist/` 编译产物，仅在怀疑 Vite / UnoCSS 构建链本身产出异常时按需核对；纯视觉样式微调不强制补写新单测，仅在逻辑修复、状态契约变更或结构性缺陷根治时沉淀回归用例与门禁。
   - **自动提交与推送**：完成明确的功能需求或修复并准备交付用户验收时，直接 `git add`、`git commit` 并 `git push origin main`，由钩子自动完成检验、编译与双分支发布；纯文档类修改例外，仅本地提交，不自动推送。

---

## 二、目录与架构规范

```text
├── manifest.json        # ST 扩展清单，构建时写入 dist/ 并附加构建指纹
├── package.json         # pnpm 依赖与开发/测试/构建脚本
├── vite.config.mjs      # Vite + Vue 3 + UnoCSS 单文件打包与 Vitest 配置
├── uno.config.mjs       # UnoCSS 主题变量与快捷类配置，presetWind3 兼容 Shadow DOM
├── .githooks/           # Git 钩子：pre-commit 自动验语法与并行测试，pre-push 自动编译发 dist
├── scripts/             # 本地测试与 dist 分支 fast-forward 发布脚本
├── index.js             # 极薄入口：初始化 shared、注册模块、挂载设置面板
├── styles/panel.css     # 全局 Light DOM 宿主样式：总面板外壳微调与 #chat 毛玻璃静态层解耦
├── core/                # 基础设施层，不含业务逻辑
│   ├── meta.js          # 唯一扩展命名与前缀定义
│   ├── st-bridge.js     # ST 接口适配层：上下文、事件、忙碌检测、宿主脚本按需加载
│   ├── interceptor.js   # 统一 generate_interceptor 调度中心，支持热启停注册
│   ├── bus.js           # 跨模块 EventTarget 事件总线
│   ├── registry.js      # 模块注册、热启停生命周期、声明式入口/快捷键与服务发现
│   ├── settings.js      # 基于 extensionSettings 的命名空间存储，自动深层补齐嵌套默认值
│   ├── styles.js        # 按模块动态挂载/卸载 Light DOM CSS
│   └── ui.js            # 挂载 ST .inline-drawer 外壳并托管统一 Shadow DOM 设置面板
├── shared/              # 跨模块共享状态与公共能力
│   ├── chat-api.js      # 聊天列表与文件统一 HTTP 读写、首部剥离与 400 冲突重试
│   ├── swipe-branch.js  # Swipe 槽位同步、删除、分支快照、前缀隐藏与幽灵摘要原语
│   ├── vue-host.js      # Shadow DOM + Vue 3 挂载器、懒挂载弹窗控制器与 Portal/按键隔离
│   ├── shadow-base.css  # Shadow DOM 基础复位与 ST 主题变量桥接
│   ├── ui/              # 统一声明式设置引擎与无头交互原语
│   ├── entry-slots.js   # 声明式宿主入口槽位 wand/qr/options 与全局快捷键管理
│   ├── utils.js         # 跨模块纯工具：焦点判定、按键队列、并发池、下载、复制、楼层滚动等
│   ├── generation.js    # 生成状态追踪与跨模块生成辅助
│   ├── keep-alive.js    # 后台活动租约与完成提醒总线
│   └── floating-capsule.js # 双端悬浮胶囊与浮层容器
├── modules/<id>/        # 自包含业务模块：纯逻辑 .js、Vue 组件与按需 Light DOM style.css
└── tests/               # 回归测试：*.test.mjs 走 node:test，*.spec.mjs 走 vitest
```

### 模块开发约定

1. **标准模块契约**：
   - `modules/<id>/index.js` 默认导出必填 `id`、`name`、`enable(ctx)`；可选 `description`、`defaultSettings`、`service`、`settingsSchema`、`entries`、`shortcuts`、`disable(ctx)`。
   - `ctx` 注入 `{ id, st, bus, settings, saveSettings, service, getService, refreshSettings, syncEntries, loadStyle, unloadStyle, onCleanup }`。
   - `core/settings.js` 的 `getModuleSettings()` 已自动深层补齐嵌套普通对象默认项，模块无需重复手写配置补齐兜底。
2. **声明式设置与宿主入口**：
   - **设置表单**：统一声明 `settingsSchema`，支持静态字段数组或函数 `ctx => items | { items, onExpand?, cleanup? }`，由 `StkSettingsPanel.vue` + `StkSettingsField.vue` 在 Shadow DOM 中渲染，支持 `switch`、`select`、`segmented`、`text`、`password`、`textarea`、`number`、`numberPair`、`actions`、`section`、`divider`、`meta`、`hint`、`grid`、`box` 与点路径读写；禁止在模块中手写设置 HTML、表单 CSS 或原生 `<select>`。
   - **宿主按钮与快捷键**：魔棒菜单 `wand`、快捷回复栏 `qr`、左下角选项菜单 `options` 入口统一通过 `entries` 声明，全局快捷键通过 `shortcuts` 声明；支持 `when: settings => boolean` 条件显隐，随设置变更与热启停自动同步和清理。
   - 设置面板内只放配置项、只读摘要与数据维护动作，功能入口统一通过 `entries` 收口到宿主槽位。
3. **可逆与热开关**：
   - 所有事件监听、DOM 节点、定时器、Observer 优先通过 `ctx.onCleanup(fn)` 注册，`registry.js` 在停用时自动逆序回收，无额外逻辑时不必再写冗余 `disable()`；独立 Light DOM CSS 通过 `ctx.loadStyle(new URL('./style.css', import.meta.url).href)` 加载，禁用时自动卸载。
4. **跨模块解耦与公共层复用**：
   - 模块间**禁止**直接 `import` 彼此内部源码，统一通过 `ctx.bus` 与 `ctx.getService(targetId)` 协作；目标未启用时 `getService` 返回 `null`，调用方自行降级。
   - **聊天文件与列表读写**：统一复用 `shared/chat-api.js` 的 `splitChatHeader`、`fetchCharacterChatList`、`fetchChatFile`、`saveChatFile`、`mutateChatFileWithRetry`、`ensureChatFolder`，禁止在模块内手写 `/api/chats/*`、`/api/characters/chats` 或重复剥离首部元数据。
   - **Swipe 与分支原语**：槽位同步 `syncCurrentToSwipe` / `syncSwipeToMessage`、槽位删除 `spliceSwipeSlot`、前缀隐藏态 `restorePrefixHidden` 以及幽灵摘要 ID 读写 `GHOST_EXT_KEY` / `getGhostId` / `writeGhostIdOnMessage` 统一复用 `shared/swipe-branch.js`。
   - **通用工具原语**：可编辑元素与焦点判定 `isEditableElement` / `isInputElementFocused`、按键串行队列 `createKeyedQueue`、有界并发池 `runConcurrencyPool`、jQuery 捕获前置 `promoteJQueryEventHandlers`、文件下载 `downloadTextFile`、剪贴板复制 `copyTextToClipboard` 与楼层滚动 `scrollChatToMessage` 统一复用 `shared/utils.js`。
   - **后台保活与悬浮胶囊**：后台活动租约统一走 `shared/keep-alive.js` 的 `acquireKeepAlive` / `releaseKeepAlive`，禁止保活消费端硬编码业务事件；双端悬浮胶囊复用 `shared/floating-capsule.js` 的 `createFloatingCapsule` / `capsuleSettingsSchema`，在 `renderPanel({ panelEl, close })` 中挂载 Shadow DOM Vue 3 组件。
5. **SillyTavern 接口隔离**：
   - 优先使用 `ctx.st.getContext()`、`ctx.st.on()`、`ctx.st.onMany()`、`ctx.st.getActiveChatContext()`、`ctx.st.getCurrentChatId()` 与 `ctx.st.isNativeBusy()`；需要导入 ST 内部模块时统一收口到 `core/st-bridge.js`，以 `new URL('./...', window.location.href).href` 解析并带 `/* @vite-ignore */` 注释，禁止模块绕过桥接层直接动态导入宿主脚本。
   - 动态干预 ST 原生行为时优先走捕获阶段事件拦截或单节点属性包装并在卸载时无痕还原，**禁止**通过临时改写 `power_user` 字段来间接控制行为，以免触发 `saveSettingsDebounced()` 污染用户的 `settings.json`。
6. **数据持久化默认放服务端**：
   - 所有配置项、预设与业务记录默认持久化到 **SillyTavern 服务端**：全局数据存入 `ctx.settings` 并通过 `ctx.saveSettings()` 写入 `settings.json`；聊天级数据存入 `chatMetadata` 或消息 `extra` 并通过 `saveChat()` 写入对应 `.jsonl`。
   - **禁止**将配置或业务数据仅存在浏览器 `localStorage` / `sessionStorage`；浏览器本地存储仅允许用于可随时重建的客户端加速缓存，或纯本机屏幕相关的浮窗坐标与尺寸状态。
7. **聊天区注入 UI 与拦截器实践**：
   - **UI 与行为 1:1 对齐**：注入聊天流的虚拟元素，其 DOM 位置、显隐与删除语义必须与实际发给模型的注入行为严格一致，独立插在两层 `.mes` 之间而非嵌在楼层内部。
   - **防御自定义 CSS 主题**：向 `#chat` 注入独立直接子节点时，必须显式约束 `width` / `max-width`、`min-width: 0`、`flex-shrink: 0`、`overflow: hidden`，单行省略文本用 `flex: 1 1 0%`；使用 `float` 操作栏与块级正文混排时，浮动按钮容器须加 `position: relative; z-index: 2;` 防止被块盒截获点击。
   - **热开关收口**：生成拦截器统一通过 `core/interceptor.js` 注册并在 `onCleanup` 注销；模块注册的斜杠命令须在 `onCleanup` 清理 `SlashCommandParser.commands[name]`，避免热开关重复注册告警。
8. **Vue 3 + Shadow DOM 工作台与浮层指导**：
   - **挂载与隔离**：独立工作台与浮层统一经 `shared/vue-host.js` 挂入 Shadow DOM；按需打开的弹窗与独立工作台优先使用 `createLazyShadowController`，直接挂载场景使用 `mountShadowApp`。Portal 统一落入 `PORTAL_TARGET_KEY`，嵌套在滚动抽屉内的组件启用 `bodyPortal: true` 防止弹层被裁切；浮窗与弹窗阻断向 ST 宿主的指针与编辑态按键冒泡，独立色板通过 `hostVars` 覆盖 `--stk-*` 变量同步主窗与子弹窗。
   - **模块化边界**：大型工作台与复杂模块按职责拆分纯逻辑 `.js`、窗口交互 composable 与子视图/子弹窗 `.vue`，让状态机与数据编排脱离 Vue 运行时并可直接接受 `node:test` 单测，同时避免单文件膨胀。
   - **样式与交互选型**：Shadow DOM 样式使用 UnoCSS `presetWind3` 配合 `shared/shadow-base.css` 语义色变量，下拉统一使用基于非阻塞 `PopoverRoot` 的 `StkSelect`，交互原语优先复用 `shared/ui/`，长列表用 `@tanstack/vue-virtual`，拖拽排序用 `SortableJS`。
   - **滚动层毛玻璃解耦与浮层层级秩序**：SillyTavern 原生将 `backdrop-filter` 直接挂在 `overflow-y: scroll` 的 `#chat` 上，配合 `html` 的 3D 透视根层会在 macOS 触控板惯性滚动时引发 Backdrop RenderSurface 回读闪烁；统一由 `styles/panel.css` 将毛玻璃下沉至 `#sheld::before` 静态非滚动伪元素并剥离 `#chat` 与 `#send_form` 自身的 `backdrop-filter`，无需在组件内部禁用 `opacity`。常驻非模态浮层禁止使用 `popover` 进入 Top Layer，统一按文档流 `z-index` 严格分层：悬浮胶囊面板 `9991` < 独立工作台 `10020` < 模态弹窗 `10040` < ST 原生弹窗 `29999`，杜绝非模态面板穿透工作台与模态遮罩。
   - **门禁固化**：零 FOUC 同步注样式、非阻塞弹层、禁用原生 `<select>` 与阻塞性 `SelectRoot`、虚拟列表测高防重绑、UnoCSS 变量透明度约束、宿主 `#chat` 毛玻璃静态层解耦及浮层 `z-index` 层级约束均由 `tests/vue-ui-modules.spec.mjs` 与 `vite.config.mjs` 自动化门禁固化。

---

## 三、上游源码参考

**严禁盲猜 SillyTavern 接口或写防御性探测代码**。涉及 ST 内部函数、事件触发时机、DOM 结构或 API 签名时，直接本地 `rg` / `read` 查阅：

- **SillyTavern 源码**：`~/dev/SillyTavern`，前端核心在 `public/scripts/`，上下文导出在 `public/scripts/st-context.js`，扩展机制在 `public/scripts/extensions.js`，服务端扩展路由在 `src/endpoints/extensions.js`。
