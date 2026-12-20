# 调度 Design System · 使用说明与交接清单

> 状态：**v1.0 框架已完成**（2026-12-04）。Token、规范文档、可运行的视觉样例页、合规检查脚本都已交付；剩余细节列在文末[待补清单](#待补清单)，可直接派给其他 AI 补齐。

## 1. 交付物一览

| 文件 | 作用 | 状态 |
|---|---|---|
| [`docs/design-system.md`](../design-system.md) | **唯一视觉与交互标准**：8 章正文 + 附录（IA、色彩、排版、间距、组件、图谱、动效、落地契约） | ✅ 完成 |
| [`desktop/tokens.css`](../../desktop/tokens.css) | 全部 `--ao-*` Token（Light / Dark / Domain / 动效 / 尺寸）。264 组对比度已校验 | ✅ 完成，**尚未接入** `index.html` |
| [`docs/design-system/reference/index.html`](reference/index.html) | 视觉样例页：壳层黄金屏、组件全态矩阵、三类图谱（可交互）、动效、Light / Dark 切换 | ✅ 完成 |
| `docs/design-system/reference/reference.css` | 第 5/6/7 章 CSS 的**可运行参考实现**，下游拆分成 `base / layout / components / graphs.css` 时直接复制 | ✅ 完成，Token 合规 0 违规 |
| `docs/design-system/reference/reference.js` | 图标注册表（≈70 个 16 网格图标）、图谱渲染与交互（缩放 / 平移 / 悬停联动 / 方向键遍历 / 迷你图）的参考实现 | ✅ 完成（样例数据为假数据） |
| [`docs/design-system/reference/onboarding.html`](reference/onboarding.html) · `onboarding-ref.css` · `onboarding-ref.js` | **`BatonOps · 调度` 新增视觉与交互参考页**：顶部多项目文件夹切换器（Popover + 同窗/新窗/安全移除/选择目录）+ 三步首次启动新手指引（Agent 只读探测 → 三角色编排链路 → 目录选择与非 Git 只读预检） | ✅ 完成，Token 合规 0 违规 |
| [`docs/design-system/reference/governance.html`](reference/governance.html) · `governance-ref.css` · `governance-ref.js` | **`BatonOps · 调度` M11 治理与监控视图参考页**：审批与提问收件箱（区分审批/提问/终态失效）+ Watchdog 只读巡检列表 + M01–M11 里程碑阶段条与验收台账 + 模型额度与成本预算治理卡 | ✅ 完成，Token 合规 0 违规 |
| [`scripts/check-design-tokens.mjs`](../../scripts/check-design-tokens.mjs) | 硬编码检查：十六进制色、颜色函数、命名色、裸 px、裸毫秒、裸 z-index、引用 Primitive | ✅ 完成 |
| `scripts/check-token-contrast.mjs` · `scripts/sync-design-tokens.mjs` | 对比度校验；把 `tokens.css` 同步进规范第 2.4 节 | ✅ 完成 |

## 2. 怎么用

### 2.1 查看样例

用浏览器直接打开 `docs/design-system/reference/index.html`（双击即可，无需服务）。

- 右上角切换 **浅色 / 深色**，以及 **减少动画**（模拟系统设置）。
- URL 参数：`?theme=dark`、`?motion=reduce`，方便截图对照。
- 图谱区：点击节点后用方向键遍历，`+` / `-` / `0` 缩放，`Ctrl + 滚轮` 缩放，拖拽空白处平移。

### 2.2 派单给开发 Agent（推荐流程）

1. 在工单提示词里**整段粘贴** `design-system.md` 第 8.1 节的「十条硬性执行清单」。
2. 写明本单负责的文件（参照 8.2 的迁移阶段表 M0–M7），并要求先读规范的对应章节和样例页的对应区块。
3. 要求交付时附上：`node scripts/check-design-tokens.mjs` 的结果、相关 `*.test.mjs` 的结果、Light / Dark 各一张 1280×800 截图（8.4 自检清单）。
4. 涉及审批决定语义、`main.cjs` / `preload.cjs` / `bridge.mjs` 或项目服务接口的改动，走**标准模式**。

### 2.3 第一张工单应该是 M0（接入）

```text
目标：接入 Design System 基础层，界面外观保持不变。
1. 新建 desktop/app.css，按 design-system.md 8.2 的 @layer 顺序 @import 旧 CSS（ao.legacy 层）和 tokens.css。
2. index.html 把 5 个 <link> 换成单一的 app.css。
3. 新建 desktop/base.css（只放焦点环、根字体、关键帧，从 reference.css 的 base 段复制）和 desktop/status-map.js（第 5.2 节的状态映射）。
验收：npm test 全部通过；改动前后截图一致；node scripts/check-design-tokens.mjs 0 违规。
```

### 2.4 常用命令

```powershell
node scripts/check-design-tokens.mjs                  # 默认扫描新分层样式 + 样例页
node scripts/check-design-tokens.mjs desktop/views    # 只扫描某个目录
node scripts/check-token-contrast.mjs                 # Token 对比度（264 组）
node scripts/sync-design-tokens.mjs --check           # 规范 2.4 节与 tokens.css 是否一致
npm test                                              # 现有测试（挂钩清单见规范 8.3）
```

### 2.5 修改 Token

只改 `desktop/tokens.css`，Light 和 Dark 两套值同时改，然后：

1. `node scripts/check-token-contrast.mjs`：264 组对比度，必须 0 失败；
2. `node scripts/sync-design-tokens.mjs`：把 `tokens.css` 的 4 个 `#region` 区段重新嵌入 `design-system.md` 第 2.4 节（`--check` 只检查不写入）；
3. 打开样例页，Light / Dark 各截一张图对照。

## 3. 已知取舍

- 样例页的图谱坐标是**手写的示例布局**。真实实现应按第 6 章规则自动布局：A 按依赖深度分层；B 按固定三层；C 按泳道 + 模块网格。
- 样例页没有声明 CSP `<meta>`：`file://` 下 `'self'` 的匹配行为因浏览器而异。代码本身遵守 CSP（无内联样式、无内联脚本、无外部资源），接入桌面端时由 `index.html` 现有 CSP 约束。
- `tokens.css` 用了 `color-mix()`、`@starting-style`、`@container`、`popover`，这些依赖 Electron 45（Chromium 140）。

## 待补清单

按优先级排序，每项都可以独立派单。

| # | 内容 | 依据 / 验收 | 建议模式 |
|---|---|---|---|
| T1 | ~~对比度检查与规范同步脚本~~ **已完成**：`scripts/check-token-contrast.mjs`、`scripts/sync-design-tokens.mjs` | — | — |
| T3 | 样例页补齐**治理视图页面模板**（5.8.7 节表格中的 9 个视图：里程碑阶段条、验收与集成、总控、Watchdog 列表、工作树预检 Dialog、配置卡、额度卡、文档三栏、外部 AI 咨询） | 每个视图一个区块，复用已有组件，`check-design-tokens` 0 违规 | 快速 |
| T4 | 样例页补齐：命令面板（Ctrl+K）、Tooltip / 菜单（`popover`）、Run 历史对照、差异验收 Focus Dialog（左侧文件树 + 底部验收栏）、行内二次确认 | 对照 5.5 / 5.6 / 5.8.4 | 快速 |
| T5 | 图谱补齐：A 图的「列表视图」备选（6.9 要求每张图都要有）、缩放 ≤50% 时隐藏元信息行、`C` 键只看关键路径、悬停连线 Tooltip；节点 >150 / >300 时的降级策略（6.10） | 键盘可完成全部遍历；读屏可读出列表视图 | 快速 |
| T6 | `desktop/icons.js` 正式版：从 `reference.js` 的 `ICONS` 抽出，补齐 9.1 节清单，逐个在 16 / 20 网格下检查描边对齐 | 无 `innerHTML`；所有图标 `aria-hidden` | 快速 |
| T7 | `forced-colors: active`（Windows 高对比度）适配，规范 2.5 末段的规则写进 `base.css` 并在样例页验证 | 高对比度主题下状态、选中、焦点都可辨认 | 快速 |
| T8 | `main.cjs` 最小窗口改为 `1024×640`（规范 1.4） | 涉及桌面主进程 | **标准** |
| T9 | 按规范 8.2 的 M1–M7 逐步迁移真实界面（壳层与路由 → 组件 → 工作台 → 审批收件箱 → 图谱 → 治理视图 → 清理 legacy） | 每阶段走 8.4 自检清单；M4（审批）必须走标准模式 | 见 8.2 表 |
| T10 | 图谱 C 的真实数据契约：依赖 M10「独立业务架构数据模型」，字段至少包括模块 id / 名称 / 类别 / 泳道 / 源码路径 / 依赖（类型：调用、数据、事件）/ 关联工单状态计数 / 缺失证据标记 | 缺失字段在图上显示「未知」 | **标准** |
