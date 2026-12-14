# SillyTavern 原生扩展仓库指引

## 一、工作流与约束

1. **开发与分发双分支（`main` 源码 + `dist` 构建产物直装）**：
   - `main` 分支存放业务源码、测试与构建配置（`dist/` 与 `node_modules/` 不入库）；每次推送到 `main` 由 `.github/workflows/publish-dist.yml` 自动测试、构建并将 `dist/` 内容作为根目录发布到 `dist` 分支。
   - 用户在 SillyTavern「扩展 -> 安装扩展」中填写本仓库 Git URL 与 `dist` 分支即可零构建直装与 fast-forward 更新。
   - **分层技术栈**：全仓保持**纯 JS**（不引入 TypeScript）；ST 宿主补丁、状态机与纯逻辑保持原生 ESM，既有稳定运行的旧补丁模块不做无收益的存量重写；新增重型独立工作台或老界面大改版采用 **Vue 3 + Reka UI + VueUse + TanStack Virtual + @lucide/vue + UnoCSS + Shadow DOM**（统一经 `shared/vue-host.js` 挂载隔离，不引入带全局皮肤的重型 UI 组件库）。
2. **命名去耦合**：
   - 扩展标识、展示名、设置存储键与 CSS 前缀**仅**定义在 `manifest.json` 和 `core/meta.js`，其余代码禁止硬编码仓库名/扩展名。
3. **验证与交付**：
   - 修改后用 `node --check <file>` 校验所有改动到的纯 `.js` 语法，并执行 `pnpm test`（同时运行 `node:test` 单元测试与 `vitest` UI 测试）及 `pnpm run build` + `node --check dist/index.js` 确认构建产物无误。
   - **开发测试与持久化**：开发功能或修复时应编写并运行测试；纯逻辑回归用例持久化到 `tests/*.test.mjs`（Node 原生 `node:test`），Vue UI 回归用例持久化到 `tests/*.spec.mjs`（Vitest + jsdom），统一通过 `pnpm test` 全部通过。
   - **自动提交与推送**：完成一个明确的功能需求/修复并准备交付用户验收时，在语法校验、`pnpm test` 与 `pnpm run build` 全部通过后，可直接执行 `git commit` 并 `git push` 到 `main` 分支（触发 Actions 自动更新 `dist` 分支；纯文档类修改例外，不自动推送）。

---

## 二、目录与架构规范

```text
├── manifest.json        # ST 扩展清单（构建时写入 dist/ 并附加构建指纹）
├── package.json         # pnpm 依赖与开发/测试/构建脚本
├── vite.config.mjs      # Vite + Vue 3 + UnoCSS 打包与 Vitest 配置
├── uno.config.mjs       # UnoCSS 主题变量与快捷类配置（presetWind3 兼容 Shadow DOM）
├── .github/workflows/   # 推送 main 后自动测试、构建并发布至 dist 分支
├── index.js             # 极薄入口：初始化 shared、注册模块、挂载设置面板
├── styles/panel.css     # 总设置面板样式（ST Light DOM 设置折叠区）
├── core/                # 基础设施层（不含业务逻辑）
│   ├── meta.js          # 唯一扩展命名与前缀定义
│   ├── st-bridge.js     # SillyTavern 接口适配层（优先 getContext()，集中隔离内部模块）
│   ├── interceptor.js   # 统一 generate_interceptor 调度中心（支持模块热启停注册）
│   ├── bus.js           # 跨模块 EventTarget 事件总线
│   ├── registry.js      # 模块注册、热启停生命周期、服务发现 getService()
│   ├── settings.js      # 基于 extensionSettings 的分模块命名空间存储
│   ├── styles.js        # 按模块动态挂载/卸载 CSS
│   └── ui.js            # ST 扩展设置折叠面板渲染
├── shared/              # 跨模块共享状态与公共能力
│   ├── vue-host.js      # Shadow DOM + Vue 3 统一挂载器与 Portal/快捷键隔离
│   ├── shadow-base.css  # Shadow DOM 基础复位与 ST 主题变量桥接
│   ├── ui/              # 基于 Reka UI 的轻量无头交互原语（Dialog/Confirm/Switch/Select）
│   ├── qr-button.js     # 通用快捷回复栏入口按钮控制器
│   └── ...              # generation.js、keep-alive.js、swipe-branch.js、floating-capsule.js 等
├── modules/<id>/        # 自包含业务模块（纯逻辑 .js + Vue .vue 组件或按需 style.css）
└── tests/               # 回归测试（*.test.mjs 走 node:test，*.spec.mjs 走 vitest）
```

### 模块开发约定

1. **标准模块契约**（`modules/<id>/index.js` 默认导出）：
   - 必填：`id`、`name`、`enable(ctx)`；可选：`description`、`defaultSettings`、`service`、`renderSettings(container, ctx)`、`disable(ctx)`。
   - `ctx` 注入：`{ id, st, bus, settings, saveSettings, getService, loadStyle, unloadStyle, onCleanup }`。
2. **可逆与热开关**：
   - 所有事件监听、DOM 节点、定时器、Observer 必须通过 `ctx.onCleanup(fn)` 或 `disable()` 彻底清理；独立 CSS 通过 `ctx.loadStyle(new URL('./style.css', import.meta.url).href)` 加载，禁用时自动卸载。
3. **跨模块解耦**：
   - 模块间**禁止**直接 `import` 彼此内部源码，统一通过 `ctx.bus`（事件）和 `ctx.getService(targetId)`（能力调用，目标未启用时返回 `null`，调用方自行降级）协作。
   - 需要后台保活或完成提醒的模块，统一通过 `shared/keep-alive.js`（`acquireKeepAlive` / `releaseKeepAlive`）声明活动租约，禁止在保活消费端硬编码业务模块事件。
   - 需要双端悬浮胶囊与轻量浮层面板的模块，优先复用 `shared/floating-capsule.js`（`createFloatingCapsule` / `renderCapsuleSettings`）。
4. **统一设置面板 UI**：
   - 模块 `renderSettings` 必须复用 `styles/panel.css` 中的 `${CSS_PREFIX}-*` 表单原语（胶囊开关、下拉框、次级按钮、提示等），禁止各模块自写一套设置表单样式。
   - 设置面板内只放配置项与只读摘要，不放独立的功能启动按钮（入口统一收口到 QR 栏或扩展菜单）。
5. **SillyTavern 接口隔离**：
   - 优先使用 `ctx.st.getContext()` 与 `ctx.st.on()`；需要导入 ST 内部模块时统一收口到 `core/st-bridge.js`（用 `new URL('./...', window.location.href).href` 解析，且所有运行期动态 `import(url)` 必须带 `/* @vite-ignore */` 注释避免 Vite 误解析）。
   - 不在页面下方随意注入多余按钮，模块配置统一收口在 `renderSettings` 折叠区。
   - 动态干预 ST 原生行为（如自动滚动、快捷键、触摸滑动）时，优先走捕获阶段事件拦截或单节点属性包装（且卸载时无痕还原），**禁止**通过临时改写 `power_user` 字段来间接控制行为，以免触发 `saveSettingsDebounced()` 污染用户的 `settings.json`。
6. **数据持久化默认放服务端**：
   - 所有配置项、预设与业务记录默认持久化到 **SillyTavern 服务端**：全局级数据存入 `ctx.settings` 并通过 `ctx.saveSettings()`（`saveSettingsDebounced()`）写入服务端 `settings.json`；聊天级数据存入 `chatMetadata` 或消息 `extra` 并通过 `saveChat()` 写入对应 `.jsonl`。
   - **禁止**将配置或业务数据仅存在浏览器 `localStorage` / `sessionStorage`；浏览器本地存储仅允许用于可随时重建的客户端加速缓存，或纯本机屏幕相关的 UI 几何状态（如浮窗坐标/尺寸）。
7. **聊天区注入 UI 与拦截器实践**：
   - **UI 与行为 1:1 对齐**：注入聊天流的虚拟元素（如幽灵摘要），DOM 位置、显隐与删除语义必须与实际发给模型的注入行为严格一致（独立插在两层 `.mes` 之间而非嵌在楼层内部，避免隐藏楼层时视觉与注入脱节）。
   - **防御自定义 CSS 主题**：向 `#chat` 注入独立直接子节点时，必须显式约束 `width` / `max-width`、`min-width: 0`、`flex-shrink: 0`、`overflow: hidden`（单行省略文本用 `flex: 1 1 0%`），防止主题把 `#chat` 设为居中 `flex-column` 时被长文本撑宽并左右裁切；使用 `float` 操作栏与块级正文混排时，浮动按钮容器须加 `position: relative; z-index: 2;` 防止被块盒截获点击。
   - **热开关收口**：生成拦截器统一通过 `core/interceptor.js` 注册并在 `onCleanup` 注销；模块注册的斜杠命令须在 `onCleanup` 清理 `SlashCommandParser.commands[name]`，避免热开关重复注册告警。
8. **Vue 3 + Shadow DOM 独立工作台规范**：
   - **同步注样式与零 FOUC**：必须经 `shared/vue-host.js`（`mountShadowApp`）挂载；Shadow CSS 由 `vite.config.mjs` 内联进 `dist/index.js` 并借空闲预热的 `adoptedStyleSheets` 在 Vue 挂载前同步应用，禁止在 ShadowRoot 内插 `<link rel="stylesheet">` 造成首帧无样式闪烁，禁止在 `:host` 写 `all: initial` 切断 `--SmartTheme*` 继承；独立视觉色板通过 `hostVars` 统一覆盖 `--stk-*` 以同步主窗与子弹窗；首次打开直接传 `open: true` 单次挂载，禁止先 `open: false` 再立刻翻 `true` 引发双重渲染。
   - **Reka UI 与宿主隔离红线**：所有 Portal 必须注入 `PORTAL_TARGET_KEY` 落在 ShadowRoot 内；`DialogRoot` / `DropdownMenuRoot` 必须设 `:modal="false"`，禁止默认 `modal=true` 触发 `aria-hidden` 全页遍历与 `body-scroll-lock` 导致大聊天重排卡顿；弹窗用 `v-if="open"` 配合 `:open="true"` 跳过 `Presence` 异步延迟；浮窗与弹窗需阻断 `mousedown` / `touchstart` 与编辑态按键冒泡，防止 retarget 到宿主触发 ST 全局快捷键或收起顶栏抽屉。
   - **UnoCSS 透明度红线**：Shadow DOM 固定使用 `presetWind3`（避开 Shadow DOM 忽略 `@property` 的 `presetWind4` 缺陷）；严禁对 CSS 变量主题色写 `/alpha` 修饰符（如 `bg-accent/20`、`border-danger/35`，`presetWind3` 会静默丢弃透明度生成 100% 实色），一律使用 `shared/shadow-base.css` 中由 `color-mix` 预混合的语义变量（`accent-subtle` / `accent-soft` / `accent-strong` / `accent-border` / `danger-soft` 等），由单测与构建双门禁兜底。
   - **虚拟列表与拖拽约束**：`@tanstack/vue-virtual` 动态测高严禁写内联 `:ref="el => virtualizer.measureElement(el)"`（Vue 重渲染会反复重绑 `ResizeObserver` 导致主线程卡死），须用自定义指令仅在节点挂载或数据键变化时测量，并禁止在列表 `computed` 中对未渲染行预先执行重正则/HTML 拼接；`SortableJS` 配合 Vue keyed `v-for` 时须在 `onEnd` 先还原被拖节点 DOM 顺序再改写响应式数组。
   - **回归测试底线**：凡涉及 Shadow DOM 挂载、虚拟列表、弹窗生命周期或样式门禁的改动，须在 `tests/*.spec.mjs` 补齐对应 Vitest 回归测试并随 `pnpm test` 持久化运行。

---

## 三、上游源码参考

**严禁盲猜 SillyTavern 接口或写防御性探测代码**（如 `typeof window.xxx === 'function'`）。涉及 ST 内部函数、事件触发时机、DOM 结构或 API 签名时，直接本地 `rg` / `read` 查阅：

- **SillyTavern 源码**：`/app/SillyTavern`（前端核心在 `public/scripts/`，上下文导出在 `public/scripts/st-context.js`，扩展机制在 `public/scripts/extensions.js`）。
