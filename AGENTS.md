# SillyTavern 原生扩展仓库指引

## 一、工作流与约束

1. **零构建原生 ESM**：
   - 纯原生 JavaScript (ES Modules) + 原生 CSS，直接在浏览器运行。
   - **禁止**引入 TypeScript、Vue、Webpack、Tailwind、npm 依赖或任何构建打包步骤。
   - 通过 SillyTavern「扩展 -> 安装扩展」以 Git URL 安装与更新。
2. **命名去耦合**：
   - 扩展标识、展示名、设置存储键与 CSS 前缀**仅**定义在 `manifest.json` 和 `core/meta.js`，其余代码禁止硬编码仓库名/扩展名。
3. **验证与交付**：
   - 修改后用 `node --check <file>` 校验所有改动到的 `.js` 语法。
   - **自动提交与推送**：完成一个明确的功能需求/修复并准备交付用户验收时，在所有改动到的 `.js` 通过 `node --check` 校验后，可直接执行 `git commit` 并 `git push` 到 `main` 分支（仅限代码改动；纯文档类修改例外，不自动推送）。

---

## 二、目录与架构规范

```text
├── manifest.json        # ST 扩展清单
├── index.js             # 极薄入口：初始化 shared、注册模块、挂载设置面板
├── styles/panel.css     # 总设置面板样式
├── core/                # 基础设施层（不含业务逻辑）
│   ├── meta.js          # 唯一扩展命名与前缀定义
│   ├── st-bridge.js     # SillyTavern 接口适配层（优先 getContext()，集中隔离内部模块）
│   ├── bus.js           # 跨模块 EventTarget 事件总线
│   ├── registry.js      # 模块注册、热启停生命周期、服务发现 getService()
│   ├── settings.js      # 基于 extensionSettings 的分模块命名空间存储
│   ├── styles.js        # 按模块动态挂载/卸载 CSS
│   └── ui.js            # ST 扩展设置折叠面板渲染
├── shared/              # 跨模块共享状态与公共能力（generation.js、keep-alive.js、swipe-branch.js、floating-capsule.js 等）
└── modules/<id>/        # 自包含业务模块（按职责拆文件 + 独立 style.css）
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
   - 优先使用 `ctx.st.getContext()` 与 `ctx.st.on()`；需要导入 ST 内部模块时统一收口到 `core/st-bridge.js`（用 `new URL('./...', window.location.href).href` 解析，避免相对路径层级问题）。
   - 不在页面下方随意注入多余按钮，模块配置统一收口在 `renderSettings` 折叠区。
   - 动态干预 ST 原生行为（如自动滚动、快捷键、触摸滑动）时，优先走捕获阶段事件拦截或单节点属性包装（且卸载时无痕还原），**禁止**通过临时改写 `power_user` 字段来间接控制行为，以免触发 `saveSettingsDebounced()` 污染用户的 `settings.json`。

---

## 三、上游源码参考

**严禁盲猜 SillyTavern 接口或写防御性探测代码**（如 `typeof window.xxx === 'function'`）。涉及 ST 内部函数、事件触发时机、DOM 结构或 API 签名时，直接本地 `rg` / `read` 查阅：

- **SillyTavern 源码**：`/app/SillyTavern`（前端核心在 `public/scripts/`，上下文导出在 `public/scripts/st-context.js`，扩展机制在 `public/scripts/extensions.js`）。
