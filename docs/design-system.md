# 调度 · Agent Orchestrator Design System

> **版本** v1.0.0（M11 核心冻结版）· **生效日期** 2026-11-28 · **适用** `desktop/` 渲染进程全部界面
> **配套文件** [`desktop/tokens.css`](../desktop/tokens.css)（Token 唯一可执行来源）· [`docs/design-system/reference/`](design-system/reference/index.html)（组件与三类图谱视觉样例）· [`docs/design-system/README.md`](design-system/README.md)（使用说明与待补清单）

本规范是多模型并行重构前端时**唯一**的视觉与交互标准。文中“必须 / 禁止”是硬约束，评审时直接据此判定；“应”是默认做法，偏离时需在工单里写明原因；“可”是允许的选项。

| 冻结范围（v1 · M11） | 延后范围（v1.1） |
|---|---|
| Token 全集、壳层布局、核心组件、状态体系、键盘操作、三类图谱视觉语言 | 全量次级页面翻新、完整动效编排、自定义主题、可停靠多面板 |

---

## 目录

1. [设计原则与桌面空间布局](#1-设计原则与桌面空间布局)
2. [色彩系统](#2-色彩系统)
3. [字体层级与排版规范](#3-字体层级与排版规范)
4. [间距、圆角、阴影与层级](#4-间距圆角阴影与层级)
5. [核心组件规范](#5-核心组件规范)
6. [流程图与架构图视觉语言](#6-流程图与架构图视觉语言)
7. [动效与交互反馈规范](#7-动效与交互反馈规范)
8. [下游开发 Agent 落地契约与禁令](#8-下游开发-agent-落地契约与禁令)
9. [附录：图标、文案词表、旧挂钩清单](#9-附录)

---

## 1. 设计原则与桌面空间布局

### 1.1 七条设计原则（全部可量化验收）

| # | 原则 | 落地规则（验收口径） |
|---|---|---|
| P1 | **先看要你处理的事** | 第一视觉层只放三类信息：**待审批、待验收、失败/受阻**。每个面板最多 1 个 Primary 按钮；彩色实心填充只用于主操作和状态点。 |
| P2 | **高密度也要扫得清** | 正文 13px/20px，列表行 32px，双行任务卡 56px。1280×800 窗口下，任务队列首屏至少 **10 张**卡片，检查器首屏可见头部、操作条、流程条和至少 3 条时间线。 |
| P3 | **颜色不单独传达信息** | 每个状态同时用三种方式表达：**色调 + 图标/形状 + 中文标签**。去色截图仍要能分辨全部状态。 |
| P4 | **事实用等宽** | SHA、分支、路径、工单 ID、命令、耗时、计数、费用一律用 `--ao-font-mono` 或 `tabular-nums`；中文叙述用 `--ao-font-sans`。 |
| P5 | **层级可预期** | Page / Drawer / Dialog / Toast / Banner 的职责见 1.6，固定不变。同时最多开 **1 个抽屉 + 1 个弹窗**，禁止弹窗套弹窗。 |
| P6 | **实时但安静** | 1.5s 快照刷新**不触发任何动效**；只有真实状态变化和用户操作有 ≤200ms 过渡（第 7 章）。 |
| P7 | **未知要标明** | 缺数据时显示「未知」和原因（如「Harness 未上报额度」），禁止用 `0`、`0%`、空白或进度条满格冒充。 |

### 1.2 桌面壳层结构

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ Topbar 44px  [◧ 调度 ▾ 项目切换器] ·· [● 已连接][总控: 运行中 ↗] ··· [⌘K][🔔 审批 3][⧉][◐] │  z 100
├──────────────────────────────────────────────────────────────────────────────────────┤
│ Banner Stack（0–2 条 × 36px，可折叠为 "+N 条"）  ⚠ 收尾排空中 4/7 …… [取消收尾]           │  z 110
├────────┬─────────────────────────────────────────────────────────────┬───────────────┤
│Sidebar │ Main Workspace（路由视图）                                    │ Context Rail  │
│224 / 52│ ┌ Queue 336 (280–480) ┐┃┌ Inspector ≥520 ───────────────────┐ │ 340（≥1600）  │
│        │ │ 搜索/筛选            │┃│ 任务头部                            │ │ 时间线 / 依赖  │
│ 工作台  │ │ ▸ 父任务             │┃│ 交付操作条（sticky）                 │ │ 邻域迷你图     │
│ 图谱 ▸ │ │   └ 子任务           │┃│ 角色流程条                          │ │               │
│ 交付 ▸ │ │ …                   │┃│ Tabs: 概览│时间线│差异│运行│证据      │ │               │
│ 运行 ▸ │ │                     │┃│                                    │ │               │
│ 知识 ▸ │ └─────────────────────┘┃└────────────────────────────────────┘ │               │
│ ── ─── │            ↑ Splitter 1px（命中区 8px，可拖拽、双击复位）            │               │
│ 配置    │                                                             │               │
├────────┴─────────────────────────────────────────────────────────────┴───────────────┤
│ Statusbar 24px  同步于 1.2s 前 · main@a1b2c3d · 活动 Worker 3/6 · 收尾: 关 · v0.1.2      │
└──────────────────────────────────────────────────────────────────────────────────────┘
  Drawer：从右侧滑入，宽 400/520/720/960，覆盖 Main + Context，不覆盖 Topbar
  Dialog：居中，宽 420/560/800/Focus(min(1280, 100vw−64))；Toast：右下角，距边 16px，宽 360
```

### 1.3 区域职责与尺寸

| 区域 | 尺寸 Token | 职责（只做这些） | 禁止 |
|---|---|---|---|
| **Topbar** | `--ao-topbar-h` 44px | 产品标识与项目切换器、连接态、总控状态与跳转、命令面板入口、**审批收件箱**（计数徽标）、新窗口、主题切换 | 放页面级操作按钮；超过 7 个可点元素 |
| **Banner Stack** | `--ao-banner-h` 36px/条 | 全局持续状态：断线、收尾排空（Drain）进度、全局错误、配置过期 | 放一次性操作结果（用 Toast） |
| **Sidebar** | `--ao-sidebar-w` 224 / `--ao-sidebar-w-collapsed` 52 | 视图导航（5 组 + 配置）、每项可带计数徽标 | 放筛选条件、业务表单 |
| **Main Workspace** | 剩余空间 | 当前路由视图：工作台、图谱、里程碑等 | 自建全局滚动条以外的第二套页面滚动 |
| **Queue Panel** | `--ao-queue-w` 336（280–480） | 搜索、筛选、分组、父子层级、新建任务 | 展示任务详情长文本 |
| **Inspector** | 最小 `--ao-inspector-w-min` 520 | 选中任务 / Worker 的全部详情与交付操作 | 展示与选中对象无关的全局信息 |
| **Context Rail** | `--ao-context-w` 340，≥1600 才出现 | 选中任务的时间线或依赖邻域迷你图（用户二选一） | 必需信息（窗口窄时它会被隐藏） |
| **Statusbar** | `--ao-statusbar-h` 24 | 快照新鲜度、主分支 HEAD、活动 Worker 数、版本 | 交互控件（最多 2 个文字链接） |
| **Drawer** | `--ao-drawer-w-*` | 不离开当前上下文的次级任务：审批收件箱、新建/编辑任务、干预与接力、图谱节点详情 | 不可逆操作的最终确认 |
| **Dialog** | `--ao-dialog-w-*` | 需要全部注意力或不可逆：差异审阅与验收（Focus 尺寸）、合入确认、清理确认、过期冲突处理 | 长表单（> 8 个字段用 Drawer） |
| **Toast** | `--ao-toast-w` 360 | 操作结果反馈，单行为主，最多叠 3 条 | 需要用户决策的内容 |
| **Command Palette** | 宽 640，`--ao-radius-xl` | `Ctrl+K`：跳转视图、搜索工单、执行常用命令 | — |

### 1.4 窗口断点

> [!IMPORTANT]
> `main.cjs` 目前是 `minWidth: 820, minHeight: 580`。应在独立工单中改为 **`minWidth: 1024, minHeight: 640`**。这一改动涉及桌面主进程，需按标准模式送审。改动落地前，<1024 的布局按下表最后一行降级。

| 断点 | 判定 | Sidebar | Queue / Inspector | Context Rail | Drawer |
|---|---|---|---|---|---|
| **Wide** | ≥1600 | 展开 224 | 336 / 弹性 | 显示 340 | 覆盖式，宽度上限 `lg` |
| **Standard** | 1280–1599 | 展开 224，可折叠 | 320 / 弹性 | 隐藏，内容并入 Inspector 的 Tab | 覆盖式 |
| **Compact** | 1024–1279 | 默认折叠 52（悬停不展开，点 `[` 或汉堡按钮展开为覆盖层） | 280 / 弹性（≥520） | 隐藏 | 宽度不超过 `100vw − 52px` |
| **Fallback** | <1024 | 折叠 52 | Queue 变为覆盖抽屉（`Alt+1` 呼出），Inspector 占满 | 隐藏 | 全宽 |

断点用 `@media (min-width: …)` 写在 `layout.css`。**禁止**在组件 CSS 里写断点，组件只能用容器查询（`@container`）适应所在面板的宽度。

### 1.5 信息架构：收拢原 12 个平铺入口

```mermaid
flowchart LR
  Shell["调度 壳层"] --> TB["Topbar 全局"]
  Shell --> NAV["Sidebar 导航"]
  TB --> TB1["项目切换器"]
  TB --> TB2["连接态 / 总控状态 ↗"]
  TB --> TB3["审批收件箱 Drawer"]
  TB --> TB4["命令面板 Ctrl+K"]
  TB --> TB5["新窗口 / 主题"]
  NAV --> W["工作台"]
  NAV --> G["图谱"]
  NAV --> D["交付"]
  NAV --> O["运行"]
  NAV --> K["知识"]
  NAV --> S["配置"]
  W --> W1["任务队列 + 检查器"]
  G --> G1["A 任务依赖"]
  G --> G2["B 调度编排"]
  G --> G3["C 业务架构"]
  D --> D1["里程碑"]
  D --> D2["验收与集成"]
  D --> D3["工作树"]
  O --> O1["项目总控（总控 / 唤醒）"]
  O --> O2["Watchdog 诊断"]
  O --> O3["运行与额度（额度 / 费用 / 插件）"]
  K --> K1["项目文档"]
  K --> K2["外部 AI 咨询"]
  S --> S1["角色与执行配置"]
  S --> S2["项目设置"]
```

**入口迁移对照表**（现有 `id` 必须原样保留在新位置的触发元素上，事件绑定代码不用改，见 8.3）：

| 现有入口 `id` | 原位置 | 新位置 | 承载层 | 快捷键 |
|---|---|---|---|---|
| — | — | 工作台（默认路由） | Page | `Ctrl+1` |
| `dependencies` | 队列头按钮 | 图谱 › A 任务依赖；工作台内另有“依赖邻域”Context Rail | Page | `Ctrl+2` 后 `1` |
| `architecture` | 视图按钮栏 | 图谱 › B 调度编排（拆出 C 业务架构为新页） | Page | `Ctrl+2` 后 `2` / `3` |
| `milestones` | 视图按钮栏 | 交付 › 里程碑；顶部摘要 `#milestone-summary` 并入页头阶段条 | Page | `Ctrl+3` |
| `assurance` | 视图按钮栏 | 交付 › 验收与集成 | Page | — |
| `worktrees` | 视图按钮栏 | 交付 › 工作树 | Page；清理确认用 Dialog | — |
| `supervisor-panel` | 视图按钮栏 | 运行 › 项目总控 › Tab「总控」 | Page | `Ctrl+4` |
| `supervisor-wake` | 视图按钮栏 | 运行 › 项目总控 › Tab「唤醒」 | Page Tab | — |
| `watchdog` | 视图按钮栏 | 运行 › Watchdog 诊断 | Page | — |
| `runtime-policy` | 视图按钮栏 | 运行 › 运行与额度 › Tab「额度策略」 | Page Tab | — |
| `cost-budget` | 视图按钮栏 | 运行 › 运行与额度 › Tab「费用预算」 | Page Tab | — |
| `plugins` | 项目栏按钮 | 运行 › 运行与额度 › Tab「插件」 | Page Tab | — |
| `documents` | 视图按钮栏 | 知识 › 项目文档 | Page | `Ctrl+5` |
| `advisor` | 视图按钮栏 | 知识 › 外部 AI 咨询 | Page；问答编辑用 Drawer | — |
| `profiles` | 视图按钮栏 | 配置 › 角色与执行配置 | Page | `Ctrl+,` |
| `settings` | 项目栏按钮 | 配置 › 项目设置 | Page | — |
| `bind` / `open-supervisor` / `supervisor` | 项目栏 | Topbar 总控状态芯片（点击展开菜单：打开原生会话 ↗ / 绑定 / 接手） | Popover 菜单 | — |
| `approvals` | Topbar | Topbar 审批收件箱按钮 → 右侧 Drawer `md` | Drawer | `Ctrl+Shift+A` |
| `new-window` | Topbar | Topbar 图标按钮 | — | `Ctrl+Shift+N` |
| `create` | 队列头 | 队列头 Primary（唯一）→ Drawer `md` | Drawer | `N`（列表聚焦时） |
| `review-only` | 队列头 | 队列筛选条的「待验收」切换芯片（保留 `aria-pressed`） | — | `R` |
| `drain` / `problem` | 主区横幅 | Banner Stack | Banner | — |
| `metrics` | 主区指标条 | 工作台顶部 32px 指标条（可折叠） | — | — |
| `notice` | 右下 | Toast 容器 | Toast | — |

**路由**：用 hash 路由 `#/<group>/<view>?<params>`，例如 `#/workbench?task=T-3f2a`、`#/graphs/dag?focus=T-3f2a`、`#/ops/quota?tab=budget`。路由状态只在窗口内有效；“新窗口”打开当前路由。图谱节点、时间线链接和工单 ID 一律跳路由，**禁止**直接操作别的视图的 DOM。

### 1.6 承载层选择

```mermaid
flowchart TD
  Q0{"需要长时间停留、需要大面积空间？"} -->|是| P["Page 路由视图"]
  Q0 -->|否| Q1{"不可逆操作，或需要全部注意力？"}
  Q1 -->|是| DLG["Dialog 模态（差异验收用 Focus 尺寸）"]
  Q1 -->|否| Q2{"要保留当前上下文做次级任务？"}
  Q2 -->|是| DRW["Drawer 右侧抽屉"]
  Q2 -->|否| Q3{"系统级持续状态？"}
  Q3 -->|是| BNR["Banner（Topbar 下方）"]
  Q3 -->|否| TST["Toast（操作结果，自动消失）"]
```

**叠放规则**：Drawer 上面只能再开 Dialog；Dialog 里需要二次确认时，用**行内确认**（按钮变成“确认取消？ [确认] [返回]”，3 秒后复原），不再开第二个 Dialog。`Esc` 只关闭最上面一层。关闭后焦点必须回到打开它的元素上。

### 1.7 工作台详细布局

**任务队列（Queue Panel）**，从上到下：

1. 面板头 40px：`任务` + 计数（mono）· 右侧 `[依赖邻域]` 图标按钮 · `[＋ 新建任务]` Primary `sm`
2. 搜索行 36px：输入框带 `/` 快捷键提示；支持 `#T-` 前缀查 ID、`@codex` 查 Harness、`is:review` 查状态
3. 筛选芯片行 32px（可横向滚动）：`待验收`（`#review-only`）· `待审批` · `运行中` · `受阻/失败` · `快速模式` · 分组方式 `[状态 ▾]`（状态 / 里程碑 / 无）· 排序 `[优先级 ▾]`
4. 列表：按分组折叠头（28px，粘性）+ 任务卡（5.3）。子任务缩进 16px，最多 3 级，更深的用面包屑表示

**检查器（Inspector）**，从上到下：

1. 任务头部（5.8.1），约 88px
2. 交付操作条（5.8.2），sticky，44px
3. 角色流程条（5.8.3），40px
4. Tab：`概览` · `时间线` · `差异` · `运行历史` · `交接与证据`。Tab 高 36px，选中项有 2px Accent 下划线
5. Tab 内容区独立滚动

**工作台指标条**（原 `#metrics`）：高 32px，单行横排，`项目阶段 · 活动 Worker · 待审批 · 待验收 · 受阻`，数字用 `tabular-nums`。点击任一指标就应用对应的筛选。

### 1.8 全局键盘操作

| 范围 | 键 | 行为 |
|---|---|---|
| 全局 | `Ctrl+K` | 命令面板 |
| 全局 | `Ctrl+1…5`、`Ctrl+,` | 切换导航组（工作台 / 图谱 / 交付 / 运行 / 知识 / 配置） |
| 全局 | `Ctrl+Shift+A` | 打开审批收件箱 |
| 全局 | `[` | 折叠 / 展开 Sidebar |
| 全局 | `Esc` | 关闭最上层（Tooltip → 菜单 → Dialog → Drawer） |
| 全局 | `?` | 快捷键速查 Dialog |
| 队列 | `/` | 聚焦搜索 |
| 队列 | `J` / `K` 或 `↓` / `↑` | 移动选中项（roving tabindex，选中立即刷新检查器） |
| 队列 | `←` / `→` | 折叠 / 展开父任务 |
| 队列 | `N` | 新建任务 |
| 队列 | `R` | 切换“只看待验收” |
| 检查器 | `Alt+1…5` | 切换 Tab |
| 检查器 | `D` | 打开差异审阅（仅待验收时可用） |
| 图谱 | 见 6.8 | 方向键遍历、`+`/`-` 缩放、`0` 适应画布、`F` 定位选中 |

快捷键在输入框、文本域、`contenteditable` 内**不生效**（除了 `Esc` 和 `Ctrl+K`）。所有快捷键都要在 Tooltip 里用 `<kbd>` 标出。

---

## 2. 色彩系统

### 2.1 三层模型

```mermaid
flowchart LR
  P["Primitive --ao-p-*（原始色板，组件禁止引用）"] --> S["Semantic --ao-bg-* / --ao-text-* / --ao-border-* / --ao-accent-* / --ao-tone-*"]
  S --> D["Domain --ao-status-* / --ao-wd-* / --ao-quota-* / --ao-diff-* / --ao-edge-*"]
  D --> C["组件 .ao-*"]
  S --> C
```

- **Primitive**：带色阶的原始色。只有 `tokens.css` 内部引用。
- **Semantic**：按用途命名。Light 和 Dark 各定义一份，切换主题只换这一层。其中 **Tone 套件**为 10 个色调各提供 4 个值：`fg` 文字、`bg` 填充、`border` 描边、`solid` 色点 / 色条 / 进度。
- **Domain**：业务状态别名，只引用 Tone。它挂在 `:root, [data-theme]` 上，所以给局部子树设置 `data-theme` 也能正确重算。

### 2.2 Surface 层级

| 层 | Token | Light | Dark | 用于 |
|---|---|---|---|---|
| Surface 0 | `--ao-bg-canvas` | `#f3f5f5` | `#0c0e10` | 应用底色、Sidebar 底（Light 下 Sidebar 同色） |
| Surface 1 | `--ao-bg-surface-1` | `#ffffff` | `#131618` | 面板、卡片、Topbar（Light） |
| Surface 2 | `--ao-bg-surface-2` | `#fafbfb` | `#191d20` | 分组头、面板内嵌区、表头、只读字段 |
| Surface 3 | `--ao-bg-surface-3` | `#ffffff` + `--ao-shadow-*` | `#1f2427` + 高光描边 | Drawer、Dialog、菜单、Popover |
| Sunken | `--ao-bg-sunken` | `#f0f2f3` | `#0e1113` | 代码块、日志、图谱画布外框 |

**规则**：嵌套最多两层 Surface（如面板 1 → 分组头 2）。卡片里禁止再放带边框的卡片，改用 `--ao-border-hairline` 分隔线。Light 主题靠描边和阴影区分层级，Dark 主题靠亮度递增（每升一层亮度 +3% 左右）加 1px 高光描边。

### 2.3 状态色映射总表

> 每个状态都用**色调 + 图标 + 标签**三种方式表达。图标名见 9.1。“形”指色点或边框的形态：实心、空心、虚线、脉冲。

**任务状态 `task.status`**

| 值 | 中文标签 | Domain 前缀 | 色调 | 图标 | 形 |
|---|---|---|---|---|---|
| `queued` | 待派单 | `--ao-status-queued-*` | neutral | `circle-dashed` | 空心点 |
| `waiting` | 等待依赖 | `--ao-status-waiting-*` | indigo | `link` | 空心点 |
| `running` | 运行中 | `--ao-status-running-*` | blue | `play` | 实心点 + 脉冲 |
| `external` | 原生会话跟进中 | `--ao-status-external-*` | cyan | `external` | 实心点 |
| （run `waiting_user` / `waiting_input`） | 待审批 / 等待回答 | `--ao-status-approval-*` | amber | `hand` | 实心点 + 呼吸 |
| `review` | 待验收 | `--ao-status-review-*` | violet | `eye-check` | 实心点 |
| `done` | 已完成 | `--ao-status-done-*` | green | `check` | 实心点 |
| `failed` | 失败 | `--ao-status-failed-*` | red | `x-circle` | 实心点 |
| `blocked` | 受阻 | `--ao-status-blocked-*` | orange | `ban` | 实心点 |
| `blocked` + run `quota_blocked` | 额度受限 | `--ao-status-quota-*` | orange | `gauge` | 实心点 |
| `changes_requested` | 需返工 | `--ao-status-rework-*` | orange | `rotate-ccw` | 空心点 |
| `paused` | 已暂停 | `--ao-status-paused-*` | neutral | `pause` | 实心点 |
| `cancelled` | 已取消 | `--ao-status-cancelled-*` | 无底色、muted 文字 | `slash` | 空心点 |
| `superseded` | 已取代 | `--ao-status-cancelled-*` | 同上 | `arrow-right` | 空心点 |

**运行状态 `run.status`**：`starting` 启动中、`stopping` 正在停止 → running 色调 + `spinner`；`succeeded` / `completed` → done；`failed` → failed；`lost` 已失联 → `--ao-status-lost-*`（透明底 + 红色**虚线**边框 + `plug-off`）；`stopped` / `interrupted` / `cancelled` → cancelled；`paused` → paused；`quota_blocked` → quota。

**Watchdog 微观状态**（第 5.8.6 节组件 `ao-wd-chip`）

| 微观态 | 标签 | Domain 前缀 | 图标 | 形 |
|---|---|---|---|---|
| 检出中 | 检出中 | `--ao-wd-checkout-*` | `git-branch` | 实底 + `spinner` |
| 思考中 | 思考中 | `--ao-wd-thinking-*` | `sparkle` | 实底 + 三点慢闪（1.6s） |
| 调用工具 | 调用工具 | `--ao-wd-tool-*` | `terminal` | 实底，工具名用 mono 跟在标签后 |
| 待审批 | 待审批 | `--ao-wd-approval-*` | `hand` | 实底 + 呼吸点 |
| 静默观察 | 静默观察 · 4m | `--ao-wd-silent-*` | `eye` | 透明底 + **虚线**中性边框 |
| 失联可恢复 | 失联 · 可恢复 | `--ao-wd-lost-*` | `plug-off` | 透明底 + 红色**虚线**边框 + 行内「恢复」按钮 |
| 额度受限 | 额度受限 · 18m 后重置 | `--ao-wd-quota-*` | `gauge` | 实底 + 倒计时（mono） |

**交付模式**：刻意**不用色相**，用黑白结构色，避免和任何状态色混淆。

| 模式 | 标签 | 样式 | 图标 |
|---|---|---|---|
| Fast | 快速 | `--ao-mode-fast-bg` 实心深色（Dark 主题为浅色）+ 反白文字 | `bolt` |
| Standard | 标准 | 透明底 + `--ao-mode-standard-border` 描边 | `shield-check` |

**额度 / 预算四态**：`safe`（< 70%）`--ao-quota-safe` 绿 · `warn`（70%–<90%）`--ao-quota-warn` 琥珀 · `exhausted`（≥ 90%，或 Harness 报告受限）`--ao-quota-exhausted` 红 · `unknown` 用 `--ao-hatch-a/b` 45° 斜纹，标签写「未知 · 原因」。

**Diff**：增行 `--ao-diff-add-*`、删行 `--ao-diff-del-*`、Hunk 头 `--ao-diff-hunk-*`、词级高亮 `*-word-bg`。

### 2.4 Token 源码（与 `desktop/tokens.css` 逐字一致）

> [!NOTE]
> 下面的代码块由脚本从 `desktop/tokens.css` 原样嵌入，可直接复制。改 Token 时只改 `tokens.css`，然后重新同步本节。

**Primitive 原始色板**

<!-- tokens:primitives -->
```css
:root {
  /* Neutral · 带极轻青调的冷灰（与品牌青同温） */
  --ao-p-neutral-0: #ffffff;
  --ao-p-neutral-25: #fafbfb;
  --ao-p-neutral-50: #f3f5f5;
  --ao-p-neutral-100: #eceff0;
  --ao-p-neutral-150: #e3e7e8;
  --ao-p-neutral-200: #d4d9db;
  --ao-p-neutral-300: #b8bfc2;
  --ao-p-neutral-400: #8f989c;
  --ao-p-neutral-500: #6c767a;
  --ao-p-neutral-600: #545d61;
  --ao-p-neutral-700: #40484c;
  --ao-p-neutral-800: #2b3134;
  --ao-p-neutral-850: #1f2427;
  --ao-p-neutral-900: #191d20;
  --ao-p-neutral-925: #131618;
  --ao-p-neutral-950: #0c0e10;

  /* Teal · 品牌「调度青」（延续现有 #116451） */
  --ao-p-teal-50: #edfaf6;
  --ao-p-teal-100: #d3f1e8;
  --ao-p-teal-200: #a8e2d2;
  --ao-p-teal-300: #6fcbb6;
  --ao-p-teal-400: #3db8a0;
  --ao-p-teal-500: #1f9a84;
  --ao-p-teal-600: #157d6b;
  --ao-p-teal-700: #0f6b5a;
  --ao-p-teal-800: #0c5549;
  --ao-p-teal-900: #0b463d;
  --ao-p-teal-950: #052a24;

  --ao-p-blue-50: #eff6ff;
  --ao-p-blue-200: #bfdbfe;
  --ao-p-blue-300: #93c5fd;
  --ao-p-blue-400: #60a5fa;
  --ao-p-blue-500: #3b82f6;
  --ao-p-blue-600: #2563eb;
  --ao-p-blue-700: #1d4ed8;

  --ao-p-indigo-50: #eef2ff;
  --ao-p-indigo-200: #c7d2fe;
  --ao-p-indigo-300: #a5b4fc;
  --ao-p-indigo-400: #818cf8;
  --ao-p-indigo-500: #6366f1;
  --ao-p-indigo-700: #4338ca;

  --ao-p-cyan-50: #ecfeff;
  --ao-p-cyan-200: #a5f3fc;
  --ao-p-cyan-300: #67e8f9;
  --ao-p-cyan-400: #22d3ee;
  --ao-p-cyan-600: #0891b2;
  --ao-p-cyan-700: #0e7490;
  --ao-p-cyan-800: #155e75;

  --ao-p-violet-50: #f5f3ff;
  --ao-p-violet-200: #ddd6fe;
  --ao-p-violet-300: #c4b5fd;
  --ao-p-violet-400: #a78bfa;
  --ao-p-violet-500: #8b5cf6;
  --ao-p-violet-700: #6d28d9;

  --ao-p-amber-50: #fffbeb;
  --ao-p-amber-200: #fde68a;
  --ao-p-amber-300: #fcd34d;
  --ao-p-amber-400: #fbbf24;
  --ao-p-amber-500: #f59e0b;
  --ao-p-amber-600: #d97706;
  --ao-p-amber-800: #92400e;

  --ao-p-orange-50: #fff7ed;
  --ao-p-orange-200: #fed7aa;
  --ao-p-orange-300: #fdba74;
  --ao-p-orange-400: #fb923c;
  --ao-p-orange-500: #f97316;
  --ao-p-orange-600: #ea580c;
  --ao-p-orange-800: #9a3412;

  --ao-p-red-50: #fef2f2;
  --ao-p-red-200: #fecaca;
  --ao-p-red-300: #fca5a5;
  --ao-p-red-400: #f87171;
  --ao-p-red-500: #ef4444;
  --ao-p-red-600: #dc2626;
  --ao-p-red-700: #b91c1c;

  --ao-p-green-50: #f0fdf4;
  --ao-p-green-200: #bbf7d0;
  --ao-p-green-300: #86efac;
  --ao-p-green-400: #4ade80;
  --ao-p-green-500: #22c55e;
  --ao-p-green-600: #16a34a;
  --ao-p-green-700: #15803d;
}
```
<!-- /tokens:primitives -->

**Semantic · Light（`:root` 默认）**

<!-- tokens:semantic-light -->
```css
:root,
[data-theme="light"] {
  color-scheme: light;

  /* Surface 层级：0 画布 → 1 面板 → 2 内嵌/分组头 → 3 浮层 */
  --ao-bg-canvas: var(--ao-p-neutral-50);
  --ao-bg-surface-1: var(--ao-p-neutral-0);
  --ao-bg-surface-2: var(--ao-p-neutral-25);
  --ao-bg-surface-3: var(--ao-p-neutral-0);
  --ao-bg-sunken: #f0f2f3;
  --ao-bg-hover: rgba(16, 24, 28, 0.045);
  --ao-bg-active: rgba(16, 24, 28, 0.08);
  --ao-bg-selected: var(--ao-p-teal-50);
  --ao-bg-selected-hover: var(--ao-p-teal-100);
  --ao-bg-toast: var(--ao-p-neutral-850);
  --ao-bg-tooltip: var(--ao-p-neutral-850);
  --ao-bg-backdrop: rgba(12, 18, 20, 0.36);
  --ao-bg-topbar: var(--ao-p-neutral-0);
  --ao-bg-sidebar: var(--ao-p-neutral-50);

  /* Border */
  --ao-border-hairline: var(--ao-p-neutral-150);
  --ao-border-default: var(--ao-p-neutral-200);
  --ao-border-strong: var(--ao-p-neutral-300);
  --ao-border-input: #7c8589;   /* ≥3:1 非文本对比 */
  --ao-border-input-hover: #5f686c;

  /* Text */
  --ao-text-primary: var(--ao-p-neutral-900);
  --ao-text-secondary: #454d51;
  --ao-text-muted: #616a6f;
  --ao-text-disabled: #a0a8ab;
  --ao-text-placeholder: #7a8488;
  --ao-text-on-solid: #ffffff;
  --ao-text-on-toast: #eef1f2;
  --ao-text-link: var(--ao-p-teal-700);

  /* Accent · 调度青 */
  --ao-accent-fg: var(--ao-p-teal-700);
  --ao-accent-solid: var(--ao-p-teal-700);
  --ao-accent-solid-hover: var(--ao-p-teal-800);
  --ao-accent-solid-active: var(--ao-p-teal-900);
  --ao-accent-subtle: var(--ao-p-teal-50);
  --ao-accent-subtle-hover: var(--ao-p-teal-100);
  --ao-accent-border: var(--ao-p-teal-500);
  --ao-focus-ring: var(--ao-p-teal-600);
  --ao-focus-halo: rgba(21, 125, 107, 0.18);
  --ao-danger-solid: var(--ao-p-red-600);
  --ao-danger-solid-hover: var(--ao-p-red-700);

  /* Tone 套件：fg 文字 / bg 填充 / border 描边 / solid 色点·色条·进度 */
  --ao-tone-neutral-fg: #4a5357;  --ao-tone-neutral-bg: var(--ao-p-neutral-100); --ao-tone-neutral-border: var(--ao-p-neutral-200); --ao-tone-neutral-solid: #7b8589;
  --ao-tone-accent-fg: #0c5e4f;   --ao-tone-accent-bg: var(--ao-p-teal-50);      --ao-tone-accent-border: var(--ao-p-teal-200);    --ao-tone-accent-solid: var(--ao-p-teal-600);
  --ao-tone-blue-fg: var(--ao-p-blue-700);    --ao-tone-blue-bg: var(--ao-p-blue-50);    --ao-tone-blue-border: var(--ao-p-blue-200);    --ao-tone-blue-solid: var(--ao-p-blue-600);
  --ao-tone-indigo-fg: var(--ao-p-indigo-700); --ao-tone-indigo-bg: var(--ao-p-indigo-50); --ao-tone-indigo-border: var(--ao-p-indigo-200); --ao-tone-indigo-solid: var(--ao-p-indigo-500);
  --ao-tone-cyan-fg: var(--ao-p-cyan-800);    --ao-tone-cyan-bg: var(--ao-p-cyan-50);    --ao-tone-cyan-border: var(--ao-p-cyan-200);    --ao-tone-cyan-solid: var(--ao-p-cyan-600);
  --ao-tone-violet-fg: var(--ao-p-violet-700); --ao-tone-violet-bg: var(--ao-p-violet-50); --ao-tone-violet-border: var(--ao-p-violet-200); --ao-tone-violet-solid: var(--ao-p-violet-500);
  --ao-tone-amber-fg: var(--ao-p-amber-800);  --ao-tone-amber-bg: var(--ao-p-amber-50);  --ao-tone-amber-border: var(--ao-p-amber-200);  --ao-tone-amber-solid: #c46a04;
  --ao-tone-orange-fg: var(--ao-p-orange-800); --ao-tone-orange-bg: var(--ao-p-orange-50); --ao-tone-orange-border: var(--ao-p-orange-200); --ao-tone-orange-solid: var(--ao-p-orange-600);
  --ao-tone-red-fg: var(--ao-p-red-700);      --ao-tone-red-bg: var(--ao-p-red-50);      --ao-tone-red-border: var(--ao-p-red-200);      --ao-tone-red-solid: var(--ao-p-red-600);
  --ao-tone-green-fg: var(--ao-p-green-700);  --ao-tone-green-bg: var(--ao-p-green-50);  --ao-tone-green-border: var(--ao-p-green-200);  --ao-tone-green-solid: var(--ao-p-green-600);

  /* 交付模式：去色相的「结构色」，避免与任何状态色撞色 */
  --ao-mode-fast-bg: var(--ao-p-neutral-800);
  --ao-mode-fast-fg: #ffffff;
  --ao-mode-fast-border: var(--ao-p-neutral-800);
  --ao-mode-standard-bg: transparent;
  --ao-mode-standard-fg: var(--ao-p-neutral-700);
  --ao-mode-standard-border: #7c8589;

  /* Diff */
  --ao-diff-bg: var(--ao-p-neutral-0);
  --ao-diff-gutter-bg: var(--ao-p-neutral-25);
  --ao-diff-gutter-fg: #646e72;
  --ao-diff-add-bg: #e9f7ee;
  --ao-diff-add-word-bg: #bfe8cc;
  --ao-diff-add-gutter-bg: #d5f0de;
  --ao-diff-add-fg: #116430;
  --ao-diff-del-bg: #fdeeee;
  --ao-diff-del-word-bg: #f7c9c9;
  --ao-diff-del-gutter-bg: #fadcdc;
  --ao-diff-del-fg: var(--ao-p-red-700);
  --ao-diff-hunk-bg: #eef2fb;
  --ao-diff-hunk-fg: #3a4f9e;
  --ao-diff-file-head-bg: var(--ao-p-neutral-50);

  /* 额度未知态斜纹 */
  --ao-hatch-a: var(--ao-p-neutral-150);
  --ao-hatch-b: var(--ao-p-neutral-0);

  /* Graph 画布 */
  --ao-graph-canvas: #f6f8f8;
  --ao-graph-grid-dot: #d3d9db;
  --ao-graph-node-bg: var(--ao-p-neutral-0);
  --ao-graph-node-border: var(--ao-p-neutral-200);
  --ao-graph-edge: #858f93;
  --ao-graph-edge-muted: #c9d0d2;
  --ao-graph-lane-bg: rgba(16, 24, 28, 0.025);
  --ao-graph-lane-border: var(--ao-p-neutral-200);
  --ao-graph-bus-bg: var(--ao-p-neutral-800);
  --ao-graph-bus-fg: #e8eced;

  /* 业务架构图 C 的类别色（模块类型，非状态） */
  --ao-cat-1: #4560cc;  --ao-cat-1-bg: #edf0fc;
  --ao-cat-2: #0f7562;  --ao-cat-2-bg: #e7f5f1;
  --ao-cat-3: #7646d6;  --ao-cat-3-bg: #f3eefc;
  --ao-cat-4: #9e5807;  --ao-cat-4-bg: #fbf2e4;
  --ao-cat-5: #c03767;  --ao-cat-5-bg: #fbecf1;
  --ao-cat-6: #0c728c;  --ao-cat-6-bg: #e6f5f9;
  --ao-cat-7: #56700f;  --ao-cat-7-bg: #f0f5e4;
  --ao-cat-8: #5d6b72;  --ao-cat-8-bg: #eef1f2;

  /* Elevation：Light 用轻阴影 */
  --ao-shadow-1: 0 1px 2px rgba(16, 24, 28, 0.06);
  --ao-shadow-2: 0 1px 3px rgba(16, 24, 28, 0.06), 0 4px 12px rgba(16, 24, 28, 0.08);
  --ao-shadow-3: -1px 0 0 rgba(16, 24, 28, 0.04), -12px 0 32px rgba(16, 24, 28, 0.10);
  --ao-shadow-4: 0 2px 6px rgba(16, 24, 28, 0.08), 0 16px 48px rgba(16, 24, 28, 0.18);
  --ao-highlight-top: inset 0 0 0 0 transparent;
}
```
<!-- /tokens:semantic-light -->

**Semantic · Dark（`[data-theme="dark"]`）**

<!-- tokens:semantic-dark -->
```css
[data-theme="dark"] {
  color-scheme: dark;

  --ao-bg-canvas: var(--ao-p-neutral-950);
  --ao-bg-surface-1: var(--ao-p-neutral-925);
  --ao-bg-surface-2: var(--ao-p-neutral-900);
  --ao-bg-surface-3: var(--ao-p-neutral-850);
  --ao-bg-sunken: #0e1113;
  --ao-bg-hover: rgba(255, 255, 255, 0.045);
  --ao-bg-active: rgba(255, 255, 255, 0.08);
  --ao-bg-selected: rgba(61, 184, 160, 0.13);
  --ao-bg-selected-hover: rgba(61, 184, 160, 0.19);
  --ao-bg-toast: var(--ao-p-neutral-800);
  --ao-bg-tooltip: var(--ao-p-neutral-800);
  --ao-bg-backdrop: rgba(0, 0, 0, 0.56);
  --ao-bg-topbar: var(--ao-p-neutral-950);
  --ao-bg-sidebar: var(--ao-p-neutral-950);

  --ao-border-hairline: rgba(255, 255, 255, 0.07);
  --ao-border-default: rgba(255, 255, 255, 0.11);
  --ao-border-strong: rgba(255, 255, 255, 0.20);
  --ao-border-input: #6d777c;
  --ao-border-input-hover: #86919e;

  --ao-text-primary: #e6eaeb;
  --ao-text-secondary: #b3bbbe;
  --ao-text-muted: #8c969a;
  --ao-text-disabled: #586165;
  --ao-text-placeholder: #737d82;
  --ao-text-on-solid: #ffffff;
  --ao-text-on-toast: #e6eaeb;
  --ao-text-link: var(--ao-p-teal-300);

  --ao-accent-fg: var(--ao-p-teal-300);
  --ao-accent-solid: #137360;
  --ao-accent-solid-hover: #0f6656;
  --ao-accent-solid-active: #0c584a;
  --ao-accent-subtle: rgba(61, 184, 160, 0.13);
  --ao-accent-subtle-hover: rgba(61, 184, 160, 0.19);
  --ao-accent-border: var(--ao-p-teal-400);
  --ao-focus-ring: var(--ao-p-teal-400);
  --ao-focus-halo: rgba(61, 184, 160, 0.24);
  --ao-danger-solid: #c42f2f;
  --ao-danger-solid-hover: #ad2727;

  --ao-tone-neutral-fg: #b3bbbe;  --ao-tone-neutral-bg: rgba(180, 188, 191, 0.10); --ao-tone-neutral-border: rgba(180, 188, 191, 0.22); --ao-tone-neutral-solid: #7f8a8e;
  --ao-tone-accent-fg: var(--ao-p-teal-300);  --ao-tone-accent-bg: rgba(61, 184, 160, 0.13);  --ao-tone-accent-border: rgba(61, 184, 160, 0.34);  --ao-tone-accent-solid: var(--ao-p-teal-400);
  --ao-tone-blue-fg: var(--ao-p-blue-300);    --ao-tone-blue-bg: rgba(96, 165, 250, 0.13);   --ao-tone-blue-border: rgba(96, 165, 250, 0.34);   --ao-tone-blue-solid: var(--ao-p-blue-500);
  --ao-tone-indigo-fg: var(--ao-p-indigo-300); --ao-tone-indigo-bg: rgba(129, 140, 248, 0.14); --ao-tone-indigo-border: rgba(129, 140, 248, 0.34); --ao-tone-indigo-solid: var(--ao-p-indigo-400);
  --ao-tone-cyan-fg: var(--ao-p-cyan-300);    --ao-tone-cyan-bg: rgba(34, 211, 238, 0.11);   --ao-tone-cyan-border: rgba(34, 211, 238, 0.30);   --ao-tone-cyan-solid: var(--ao-p-cyan-400);
  --ao-tone-violet-fg: var(--ao-p-violet-300); --ao-tone-violet-bg: rgba(167, 139, 250, 0.14); --ao-tone-violet-border: rgba(167, 139, 250, 0.34); --ao-tone-violet-solid: var(--ao-p-violet-400);
  --ao-tone-amber-fg: var(--ao-p-amber-300);  --ao-tone-amber-bg: rgba(251, 191, 36, 0.12);  --ao-tone-amber-border: rgba(251, 191, 36, 0.32);  --ao-tone-amber-solid: var(--ao-p-amber-400);
  --ao-tone-orange-fg: var(--ao-p-orange-300); --ao-tone-orange-bg: rgba(251, 146, 60, 0.13); --ao-tone-orange-border: rgba(251, 146, 60, 0.34); --ao-tone-orange-solid: var(--ao-p-orange-400);
  --ao-tone-red-fg: var(--ao-p-red-300);      --ao-tone-red-bg: rgba(248, 113, 113, 0.13);   --ao-tone-red-border: rgba(248, 113, 113, 0.34);   --ao-tone-red-solid: var(--ao-p-red-400);
  --ao-tone-green-fg: var(--ao-p-green-300);  --ao-tone-green-bg: rgba(74, 222, 128, 0.11);  --ao-tone-green-border: rgba(74, 222, 128, 0.30);  --ao-tone-green-solid: var(--ao-p-green-500);

  --ao-mode-fast-bg: #e6eaeb;
  --ao-mode-fast-fg: var(--ao-p-neutral-925);
  --ao-mode-fast-border: #e6eaeb;
  --ao-mode-standard-bg: transparent;
  --ao-mode-standard-fg: #c3cacd;
  --ao-mode-standard-border: #6a757a;

  --ao-diff-bg: #101315;
  --ao-diff-gutter-bg: #14181a;
  --ao-diff-gutter-fg: #7f898d;
  --ao-diff-add-bg: rgba(46, 160, 67, 0.14);
  --ao-diff-add-word-bg: rgba(46, 160, 67, 0.38);
  --ao-diff-add-gutter-bg: rgba(46, 160, 67, 0.22);
  --ao-diff-add-fg: var(--ao-p-green-300);
  --ao-diff-del-bg: rgba(248, 81, 73, 0.14);
  --ao-diff-del-word-bg: rgba(248, 81, 73, 0.38);
  --ao-diff-del-gutter-bg: rgba(248, 81, 73, 0.22);
  --ao-diff-del-fg: var(--ao-p-red-300);
  --ao-diff-hunk-bg: rgba(96, 165, 250, 0.10);
  --ao-diff-hunk-fg: var(--ao-p-blue-300);
  --ao-diff-file-head-bg: var(--ao-p-neutral-900);

  --ao-hatch-a: rgba(255, 255, 255, 0.09);
  --ao-hatch-b: rgba(255, 255, 255, 0.02);

  --ao-graph-canvas: #0f1214;
  --ao-graph-grid-dot: #262c30;
  --ao-graph-node-bg: var(--ao-p-neutral-900);
  --ao-graph-node-border: rgba(255, 255, 255, 0.12);
  --ao-graph-edge: #5d686d;
  --ao-graph-edge-muted: #353d41;
  --ao-graph-lane-bg: rgba(255, 255, 255, 0.025);
  --ao-graph-lane-border: rgba(255, 255, 255, 0.09);
  --ao-graph-bus-bg: #252b2f;
  --ao-graph-bus-fg: #dfe4e6;

  --ao-cat-1: #93a6f5;  --ao-cat-1-bg: rgba(147, 166, 245, 0.14);
  --ao-cat-2: #5fd0b6;  --ao-cat-2-bg: rgba(95, 208, 182, 0.13);
  --ao-cat-3: #bfa2f7;  --ao-cat-3-bg: rgba(191, 162, 247, 0.14);
  --ao-cat-4: #eab36a;  --ao-cat-4-bg: rgba(234, 179, 106, 0.13);
  --ao-cat-5: #f190b2;  --ao-cat-5-bg: rgba(241, 144, 178, 0.13);
  --ao-cat-6: #6fd0e8;  --ao-cat-6-bg: rgba(111, 208, 232, 0.12);
  --ao-cat-7: #b5d36a;  --ao-cat-7-bg: rgba(181, 211, 106, 0.12);
  --ao-cat-8: #a6b2b8;  --ao-cat-8-bg: rgba(166, 178, 184, 0.12);

  /* Elevation：Dark 以 1px 微弱高光描边 + 低扩散阴影替代重阴影 */
  --ao-shadow-1: 0 0 0 1px rgba(255, 255, 255, 0.04);
  --ao-shadow-2: 0 0 0 1px rgba(255, 255, 255, 0.07), 0 8px 24px rgba(0, 0, 0, 0.40);
  --ao-shadow-3: -1px 0 0 rgba(255, 255, 255, 0.08), -16px 0 40px rgba(0, 0, 0, 0.45);
  --ao-shadow-4: 0 0 0 1px rgba(255, 255, 255, 0.08), 0 24px 64px rgba(0, 0, 0, 0.55);
  --ao-highlight-top: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
```
<!-- /tokens:semantic-dark -->

**Domain 状态别名（两套主题共用）**

<!-- tokens:domain -->
```css
/* Domain 别名只引用 Tone，主题切换零重复；挂在 [data-theme] 上保证局部主题子树正确重算 */
:root,
[data-theme] {
  /* ---- 任务状态（task.status） ---- */
  --ao-status-queued-fg: var(--ao-tone-neutral-fg);   --ao-status-queued-bg: var(--ao-tone-neutral-bg);   --ao-status-queued-border: var(--ao-tone-neutral-border);   --ao-status-queued-solid: var(--ao-tone-neutral-solid);
  --ao-status-waiting-fg: var(--ao-tone-indigo-fg);   --ao-status-waiting-bg: var(--ao-tone-indigo-bg);   --ao-status-waiting-border: var(--ao-tone-indigo-border);   --ao-status-waiting-solid: var(--ao-tone-indigo-solid);
  --ao-status-running-fg: var(--ao-tone-blue-fg);     --ao-status-running-bg: var(--ao-tone-blue-bg);     --ao-status-running-border: var(--ao-tone-blue-border);     --ao-status-running-solid: var(--ao-tone-blue-solid);
  --ao-status-external-fg: var(--ao-tone-cyan-fg);    --ao-status-external-bg: var(--ao-tone-cyan-bg);    --ao-status-external-border: var(--ao-tone-cyan-border);    --ao-status-external-solid: var(--ao-tone-cyan-solid);
  --ao-status-approval-fg: var(--ao-tone-amber-fg);   --ao-status-approval-bg: var(--ao-tone-amber-bg);   --ao-status-approval-border: var(--ao-tone-amber-border);   --ao-status-approval-solid: var(--ao-tone-amber-solid);
  --ao-status-review-fg: var(--ao-tone-violet-fg);    --ao-status-review-bg: var(--ao-tone-violet-bg);    --ao-status-review-border: var(--ao-tone-violet-border);    --ao-status-review-solid: var(--ao-tone-violet-solid);
  --ao-status-done-fg: var(--ao-tone-green-fg);       --ao-status-done-bg: var(--ao-tone-green-bg);       --ao-status-done-border: var(--ao-tone-green-border);       --ao-status-done-solid: var(--ao-tone-green-solid);
  --ao-status-failed-fg: var(--ao-tone-red-fg);       --ao-status-failed-bg: var(--ao-tone-red-bg);       --ao-status-failed-border: var(--ao-tone-red-border);       --ao-status-failed-solid: var(--ao-tone-red-solid);
  --ao-status-blocked-fg: var(--ao-tone-orange-fg);   --ao-status-blocked-bg: var(--ao-tone-orange-bg);   --ao-status-blocked-border: var(--ao-tone-orange-border);   --ao-status-blocked-solid: var(--ao-tone-orange-solid);
  --ao-status-quota-fg: var(--ao-tone-orange-fg);     --ao-status-quota-bg: var(--ao-tone-orange-bg);     --ao-status-quota-border: var(--ao-tone-orange-border);     --ao-status-quota-solid: var(--ao-tone-orange-solid);
  --ao-status-rework-fg: var(--ao-tone-orange-fg);    --ao-status-rework-bg: var(--ao-tone-orange-bg);    --ao-status-rework-border: var(--ao-tone-orange-border);    --ao-status-rework-solid: var(--ao-tone-orange-solid);
  --ao-status-paused-fg: var(--ao-tone-neutral-fg);   --ao-status-paused-bg: var(--ao-tone-neutral-bg);   --ao-status-paused-border: var(--ao-tone-neutral-border);   --ao-status-paused-solid: var(--ao-tone-neutral-solid);
  --ao-status-cancelled-fg: var(--ao-text-muted);     --ao-status-cancelled-bg: transparent;              --ao-status-cancelled-border: var(--ao-border-default);     --ao-status-cancelled-solid: var(--ao-border-strong);
  --ao-status-lost-fg: var(--ao-tone-red-fg);         --ao-status-lost-bg: transparent;                   --ao-status-lost-border: var(--ao-tone-red-border);         --ao-status-lost-solid: var(--ao-tone-red-solid);

  /* ---- Watchdog 微观状态 ---- */
  --ao-wd-checkout-fg: var(--ao-tone-indigo-fg);  --ao-wd-checkout-bg: var(--ao-tone-indigo-bg);  --ao-wd-checkout-solid: var(--ao-tone-indigo-solid);
  --ao-wd-thinking-fg: var(--ao-tone-blue-fg);    --ao-wd-thinking-bg: var(--ao-tone-blue-bg);    --ao-wd-thinking-solid: var(--ao-tone-blue-solid);
  --ao-wd-tool-fg: var(--ao-tone-cyan-fg);        --ao-wd-tool-bg: var(--ao-tone-cyan-bg);        --ao-wd-tool-solid: var(--ao-tone-cyan-solid);
  --ao-wd-approval-fg: var(--ao-tone-amber-fg);   --ao-wd-approval-bg: var(--ao-tone-amber-bg);   --ao-wd-approval-solid: var(--ao-tone-amber-solid);
  --ao-wd-silent-fg: var(--ao-tone-neutral-fg);   --ao-wd-silent-bg: transparent;                 --ao-wd-silent-solid: var(--ao-tone-neutral-solid);
  --ao-wd-lost-fg: var(--ao-tone-red-fg);         --ao-wd-lost-bg: transparent;                   --ao-wd-lost-solid: var(--ao-tone-red-solid);
  --ao-wd-quota-fg: var(--ao-tone-orange-fg);     --ao-wd-quota-bg: var(--ao-tone-orange-bg);     --ao-wd-quota-solid: var(--ao-tone-orange-solid);

  /* ---- 审批结果（approval result） ---- */
  --ao-approval-pending: var(--ao-tone-amber-solid);
  --ao-approval-answered: var(--ao-tone-green-solid);
  --ao-approval-denied: var(--ao-tone-red-solid);
  --ao-approval-changed: var(--ao-tone-amber-solid);
  --ao-approval-expired: var(--ao-tone-neutral-solid);
  --ao-approval-handled: var(--ao-tone-neutral-solid);
  --ao-approval-failed: var(--ao-tone-red-solid);

  /* ---- 额度 / 预算四态 ---- */
  --ao-quota-safe: var(--ao-tone-green-solid);
  --ao-quota-warn: var(--ao-tone-amber-solid);
  --ao-quota-exhausted: var(--ao-tone-red-solid);
  --ao-quota-unknown: var(--ao-tone-neutral-solid);
  --ao-quota-track: var(--ao-tone-neutral-bg);
  --ao-quota-budget-line: var(--ao-text-primary);

  /* ---- 语义反馈（Banner / Toast / Field） ---- */
  --ao-info-fg: var(--ao-tone-blue-fg);       --ao-info-bg: var(--ao-tone-blue-bg);       --ao-info-border: var(--ao-tone-blue-border);       --ao-info-solid: var(--ao-tone-blue-solid);
  --ao-success-fg: var(--ao-tone-green-fg);   --ao-success-bg: var(--ao-tone-green-bg);   --ao-success-border: var(--ao-tone-green-border);   --ao-success-solid: var(--ao-tone-green-solid);
  --ao-warning-fg: var(--ao-tone-amber-fg);   --ao-warning-bg: var(--ao-tone-amber-bg);   --ao-warning-border: var(--ao-tone-amber-border);   --ao-warning-solid: var(--ao-tone-amber-solid);
  --ao-danger-fg: var(--ao-tone-red-fg);      --ao-danger-bg: var(--ao-tone-red-bg);      --ao-danger-border: var(--ao-tone-red-border);
  --ao-stale-fg: var(--ao-tone-amber-fg);     --ao-stale-bg: var(--ao-tone-amber-bg);     --ao-stale-border: var(--ao-tone-amber-solid);

  /* ---- 图谱连线状态 ---- */
  --ao-edge-default: var(--ao-graph-edge);
  --ao-edge-satisfied: var(--ao-graph-edge-muted);
  --ao-edge-pending: var(--ao-tone-indigo-solid);
  --ao-edge-active: var(--ao-tone-blue-solid);
  --ao-edge-blocked: var(--ao-tone-red-solid);
  --ao-edge-critical: var(--ao-accent-solid);
  --ao-edge-highlight: var(--ao-accent-border);
}
```
<!-- /tokens:domain -->

### 2.5 对比度验收

已脚本校验 **264 组前景 / 背景组合，全部通过**（半透明色先按所在 Surface 合成再计算）：

- 正文类（`text-primary/secondary/muted`、`link`、`accent-fg`）在全部 6 种背景上 ≥ **4.5:1**
- 10 个 Tone 的 `fg` 在自身 `bg`、Surface 1、Surface 3 上 ≥ **4.5:1**；`solid` 在 Surface 1 和画布上 ≥ **3:1**（WCAG 1.4.11 非文本对比）
- 输入框边框、焦点环、Standard 模式描边、图谱连线 ≥ **3:1**
- `text-on-solid` 在 Accent / Danger 按钮的 default / hover / active 三态 ≥ **4.5:1**
- Diff 增删行底上的正文 ≥ **7:1**，词级高亮上 ≥ **4.5:1**
- 类别色 `--ao-cat-N` 在自身底色上 ≥ 4.5:1

例外：`--ao-edge-satisfied`（已满足的依赖连线）和 `--ao-text-disabled` 故意低对比，因为它们表示“无需关注”，含义由节点状态和 `disabled` 语义另外传达。

**Windows 高对比度主题（`forced-colors: active`）**：在 `base.css` 里统一处理——状态点改成 `CanvasText` 边框，选中态用 `Highlight`，焦点环用 `outline: 2px solid Highlight`，图谱连线用 `stroke: CanvasText`。**禁止**用背景色作为唯一的选中提示。

---

## 3. 字体层级与排版规范

### 3.1 字体栈

```css
--ao-font-sans: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei",
                "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif;
--ao-font-mono: "Cascadia Mono", "Cascadia Code", Consolas, "JetBrains Mono",
                "Microsoft YaHei UI", monospace;
```

**为什么这样排**

1. **拉丁字体排在中文字体前面**：英文、数字由 Segoe UI 渲染（字形和间距更好），汉字自动回退到 **Microsoft YaHei UI**。YaHei UI 的行距比 Microsoft YaHei 更紧凑，适合界面控件。
2. **Segoe UI Variable Text**（Windows 11）支持连续字重和光学尺寸；Windows 10 会回退到 Segoe UI，字重阶梯一致。
3. **等宽字体首选 Cascadia Mono**（Windows Terminal 和 Win11 自带，不带连字），Consolas 兜底（所有 Windows 都有）。等宽字体栈里加入 YaHei UI，保证路径和日志里的中文不会掉到宋体。
4. **禁止**用 `@font-face` 加载远程字体（CSP 已经禁止）。也不打包字体文件，系统字体足够，而且和原生会话窗口观感一致。

**字重注意**：Microsoft YaHei UI 只有 Light / Regular / Bold 三档。`500` 在中文上看不出变化，`600` 会匹配到 Bold。因此：
- 强调中文一律用 `--ao-fw-semibold`（600）；`--ao-fw-medium`（500）只用于按钮和控件（英文 Segoe 能体现差异，中文保持常规，正好不显得重）。
- **禁止**用 `font-weight: 700+` 和 `<b>` 加粗整段中文。

### 3.2 八级排版阶梯

| 级别 | Token（字号 / 行高） | 字重 | 字距 | 字体 | 典型用途 |
|---|---|---|---|---|---|
| **Display** | `--ao-fs-display` 24 / 32 | 600 | `-0.01em`（仅数字/拉丁） | sans + `tabular-nums` | 里程碑总进度数字、空态主标题。每页最多 1 处 |
| **Page Title** | `--ao-fs-page` 18 / 26 | 600 | 0 | sans | 路由视图标题（“里程碑”“Watchdog 诊断”） |
| **Section** | `--ao-fs-section` 15 / 22 | 600 | 0 | sans | 页内分区标题、Drawer / Dialog 标题 |
| **Card Title** | `--ao-fs-card` 13 / 20 | 600 | 0 | sans | 任务卡标题、图谱节点标题、表单分组标题 |
| **Body** | `--ao-fs-body` 13 / 20 | 400 | 0 | sans | 正文、时间线描述、Markdown 预览正文（预览可用 14/22） |
| **UI Control** | `--ao-fs-control` 13 / 20 | 500 | 0 | sans | 按钮、输入框、Tab、导航项、菜单项 |
| **Meta** | `--ao-fs-meta` 12 / 18 | 400 | 0 | sans | 次要信息、字段标签、徽章文字、时间戳 |
| **Code / SHA** | `--ao-fs-code` 12 / 18 | 400 | 0 | **mono** | SHA、分支、路径、ID、命令、Diff、日志 |

补充级 **Micro**（`--ao-fs-micro` 11 / 14，字重 600）：**只允许**纯数字或纯拉丁字符，用于计数徽标、缩放百分比、图谱角标。**汉字最小 12px**：Windows ClearType 下，YaHei 低于 12px 会糊。

**Eyebrow 小标题**（Meta + `--ao-fw-semibold` + `--ao-text-muted`）：中文不加字距；全大写英文（如 `HEAD`、`SHA`）加 `--ao-ls-eyebrow`。中文段落**禁止**负字距（现有 `h1` 的 `-0.04em` 要去掉）。

### 3.3 中文与等宽混排

```css
/* base.css */
:root { font: var(--ao-fw-regular) var(--ao-fs-body)/var(--ao-lh-body) var(--ao-font-sans);
        -webkit-font-smoothing: auto; text-rendering: optimizeLegibility; }
code, kbd, samp, .ao-mono {
  font-family: var(--ao-font-mono);
  font-size: 0.923em;                 /* 13px 正文里约为 12px，和汉字 x-height 视觉对齐 */
  font-variant-ligatures: none;       /* 禁止 => != 等连字，避免读错命令 */
  line-height: inherit;               /* 不撑高行盒，保证基线不跳 */
}
```

- 行内代码用 `0.923em`（相对字号），块级代码和 Diff 用 `--ao-fs-code` 12 / 18 固定值。
- 中英文之间**不手动加空格**，由文案负责；数字和单位之间加一个半角空格（`3 个任务`、`45 秒`）。
- 中文行高 ≥ 1.5（20/13 = 1.54）。块级代码行高 18/12 = 1.5，保证 Diff 行号对齐。

### 3.4 `tabular-nums` 使用规则

**必须**加 `font-variant-numeric: tabular-nums` 的场景：
1. 所有计数（队列计数、徽标、指标条、图谱统计）
2. 耗时与倒计时：`03:12`、`1h 02m`、`18m 后重置`
3. 百分比与进度：`72%`
4. 费用：`$1.42 / $20.00`
5. 时间戳（时间线左侧 `19:31:05`）
6. 表格中的数值列（右对齐）

**禁止**：在中文正文里的单个数字上加（会导致字距不自然）。

**数字格式**：千分位用 `,`；百分比取整，<1% 显示 `<1%`；耗时 <60s 显示 `42s`，<1h 显示 `12m 05s`，≥1h 显示 `1h 02m`；费用保留 2 位小数，币种跟随数据源；**未知**统一显示 `—`，鼠标悬停 Tooltip 说明原因。

### 3.5 截断与换行

| 内容 | 规则 |
|---|---|
| 任务标题（卡片） | 最多 2 行，`-webkit-line-clamp: 2`，完整标题放 `title` |
| 任务标题（检查器头部） | 不截断，`overflow-wrap: anywhere` |
| 路径 | **中间截断**（JS 工具 `truncateMiddle(path, maxChars)` 保留首段和文件名），完整路径放 `title`，并配一个可复制按钮 |
| SHA | 默认显示 7 位，复制完整 40 位；同屏有冲突时自动扩到 10 位 |
| 分支名 | 单行省略号，前缀 `ao/` 显示为 muted |
| 日志 / 命令 | `white-space: pre-wrap; overflow-wrap: anywhere` |

### 3.6 排版工具类（只允许这 9 个）

`.ao-text-display` `.ao-text-page` `.ao-text-section` `.ao-text-card` `.ao-text-body` `.ao-text-control` `.ao-text-meta` `.ao-text-code` `.ao-num`（= `tabular-nums`）

---

## 4. 间距、圆角、阴影与层级

### 4.1 间距标尺（4px 基准）

| Token | 值 | 典型用途 |
|---|---|---|
| `--ao-space-0-5` | 2px | 徽章内图标与文字、角标偏移 |
| `--ao-space-1` | 4px | 图标与文字间距（sm）、芯片之间 |
| `--ao-space-1-5` | 6px | 按钮内图标与文字（md）、状态点与标签 |
| `--ao-space-2` | 8px | 控件之间、卡片内行距、表单标签与控件 |
| `--ao-space-2-5` | 10px | 任务卡垂直内边距 |
| `--ao-space-3` | 12px | 面板水平内边距（Compact）、卡片水平内边距、按钮水平内边距（md） |
| `--ao-space-4` | 16px | 面板水平内边距（Standard+）、Drawer / Dialog 内边距、分区间距 |
| `--ao-space-5` | 20px | 表单分组之间 |
| `--ao-space-6` | 24px | 页面内边距、页面区块之间 |
| `--ao-space-8` | 32px | 空态上下留白 |
| `--ao-space-10/12` | 40 / 48px | 仅用于空态和引导页 |

### 4.2 紧凑桌面密度

| 元素 | 高度 | 内边距 |
|---|---|---|
| 按钮 / 输入框 / Select（默认） | `--ao-control-h-md` 28 | 水平 `--ao-space-3` 12 |
| 小按钮（工具栏、卡片内） | `--ao-control-h-sm` 24 | 水平 `--ao-space-2` 8 |
| 超小（徽章内操作、表格行内） | `--ao-control-h-xs` 20 | 水平 `--ao-space-1-5` 6 |
| 大（Dialog 主操作、空态 CTA） | `--ao-control-h-lg` 32 | 水平 `--ao-space-4` 16 |
| 表格行 / 菜单项 / 导航项 | `--ao-row-h` 32 | 水平 `--ao-space-3` |
| 紧凑行（时间线、审批批量列表） | `--ao-row-h-compact` 28 | — |
| 面板头 | `--ao-panel-head-h` 40 | 水平 `--ao-space-4` |
| 任务卡（双行） | 56（自然高度） | `--ao-space-2-5` × `--ao-space-3` |

**原则**：同一行内的控件高度必须相等；行内混排时以最高的控件为准，其他控件用 `align-items: center`。可点区域不小于 24×24（WCAG 2.5.8）。

### 4.3 圆角阶梯

| Token | 值 | 用于 |
|---|---|---|
| `--ao-radius-xs` | 2px | Diff 词级高亮、`<kbd>` |
| `--ao-radius-sm` | 4px | 按钮、输入框、状态标签、模式徽章、Harness 标签、Tooltip |
| `--ao-radius-md` | 6px | 任务卡选中底、面板、Banner、图谱节点、空态框 |
| `--ao-radius-lg` | 8px | Dialog、Drawer 内卡片、菜单、Toast、Popover |
| `--ao-radius-xl` | 12px | 只用于命令面板 |
| `--ao-radius-full` | 999px | 计数徽标、状态点、Toggle 轨道和滑块、进度条 |

**规则**：状态标签用 4px **方角标签**，不用胶囊形，这样显得更“工程”。胶囊形只留给计数徽标，让“数量”和“状态”在形状上就能区分。Drawer 贴边一侧圆角为 0。

### 4.4 阴影与描边

| Token | Light | Dark | 用于 |
|---|---|---|---|
| `--ao-shadow-1` | `0 1px 2px` 6% | 1px 白色 4% 描边 | 卡片悬停、图谱节点 |
| `--ao-shadow-2` | 双层 6% + 8% | 1px 白 7% 描边 + 黑 40% 扩散 | 菜单、Popover、Tooltip、Toast |
| `--ao-shadow-3` | 左向 10% | 左侧 1px 白 8% 高光 + 黑 45% | Drawer |
| `--ao-shadow-4` | 双层 8% + 18% | 1px 白 8% + 黑 55% | Dialog、命令面板 |
| `--ao-highlight-top` | 无 | `inset 0 1px 0` 白 5% | Dark 下 Surface 3 顶边高光 |

**策略**：静态面板**不用阴影**，只用 `--ao-border-default` 描边。只有浮起的东西（悬停卡片、浮层）才有阴影。Dark 主题里阴影基本看不见，因此靠“亮度更高的 Surface + 1px 高光描边”体现浮起。

### 4.5 Z-Index 分层

| 层 | Token | 值 | 说明 |
|---|---|---|---|
| 基础 | `--ao-z-base` | 0 | — |
| 提升 | `--ao-z-raised` | 1 | 选中卡片的描边盖住相邻分隔线 |
| 粘性 | `--ao-z-sticky` | 10 | 面板头、分组头、操作条 |
| 分隔条 | `--ao-z-splitter` | 20 | 可拖拽 Splitter |
| 图谱浮层 | `--ao-z-graph-ui` | 30 | 缩放工具栏、迷你图、图例 |
| Topbar | `--ao-z-topbar` | 100 | — |
| Banner | `--ao-z-banner` | 110 | — |
| Sidebar 覆盖 | `--ao-z-sidebar-overlay` | 200 | Compact 下展开的 Sidebar |
| 抽屉遮罩 / 抽屉 | `--ao-z-drawer-backdrop` / `--ao-z-drawer` | 300 / 310 | 仅非 Top Layer 实现时使用 |
| 下拉菜单 | `--ao-z-dropdown` | 400 | — |
| Tooltip | `--ao-z-tooltip` | 500 | — |
| Toast | `--ao-z-toast` | 600 | — |

> [!IMPORTANT]
> Dialog 和 Drawer **必须**用 `<dialog>.showModal()` 实现（进入浏览器 Top Layer，自带焦点隔离、`::backdrop` 和 `Esc` 关闭）。菜单和 Tooltip **应**用 `popover` 属性（Electron 45 / Chromium 140 支持）。走 Top Layer 时 z-index 不起作用，这些 Token 只用于非 Top Layer 的兜底。**禁止**写裸数字 z-index。

---

## 5. 核心组件规范

### 5.0 通用约定

**命名**：BEM 加 `ao-` 前缀，即 `.ao-block`、`.ao-block__element`、`.ao-block--modifier`。组件内部私有变量用 `--_name`，只在组件自身作用域内定义，值必须来自 Token。

**状态表达优先级**（从高到低，能用前一种就不用后一种）：

1. 原生属性：`disabled`、`checked`、`open`、`hidden`、`required`
2. ARIA：`aria-pressed`、`aria-selected`、`aria-current`、`aria-expanded`、`aria-busy="true"`（Loading）、`aria-invalid="true"`（Error）、`aria-disabled="true"`（可聚焦的禁用，用于 Stale）
3. `data-*`：`data-status="running"`、`data-tone="amber"`、`data-mode="fast"`、`data-state="stale"`、`data-size="sm"`
4. 修饰类：只表达**结构变体**（`--primary`、`--icon`），不表达运行时状态

**JS 只改属性，不改样式**：`el.dataset.status = task.status`，禁止 `el.style.color = …`。唯一例外是图谱节点坐标和进度条百分比：用 `el.style.setProperty('--_x', …)` 这类**自定义属性**传值。CSP `style-src 'self'` 允许 CSSOM 赋值，但禁止拼接 `style="…"` 字符串。

**通用交互态定义**

| 状态 | 视觉 | 实现 |
|---|---|---|
| Default | 见各组件 | — |
| Hover | 背景叠一层 `--ao-bg-hover`，或换成 `*-hover` Token | `:hover:not(:disabled, [aria-disabled="true"])` |
| Active | `--ao-bg-active`；实心按钮用 `*-active` | `:active` |
| Focus | 2px `--ao-focus-ring` 外环，偏移 2px | **只用** `:focus-visible`，见下 |
| Disabled | 文字 `--ao-text-disabled`，边框 `--ao-border-hairline`，`cursor: not-allowed`，不透明度不变 | `:disabled` |
| Loading | 文字保留占位，前面加 spinner；宽度不变；不响应点击 | `aria-busy="true"` |
| Error | 边框 `--ao-danger-solid`，下方显示 Field Error | `aria-invalid="true"` + `aria-describedby` |
| Stale 过期 | 琥珀**虚线**左边框或描边 + `clock` 图标 + 「数据已过期 · 12s」；变更类操作改为 `aria-disabled` 并说明原因 | `data-state="stale"` |

```css
/* base.css · 全局焦点环（组件禁止自定义 outline 样式，只能调整 offset） */
:focus { outline: none; }
:focus-visible {
  outline: var(--ao-focus-w) solid var(--ao-focus-ring);
  outline-offset: var(--ao-focus-offset);
  border-radius: inherit;
}
```

**Stale 的触发条件**（由 `renderer` 统一判定，组件只负责呈现）：
- 连接断开超过 5s，在 `<html>` 上设置 `data-connection="offline"`，所有变更类按钮自动进入 Stale；
- 表单打开时记下的 `revision` 落后于最新快照，表单内出现过期冲突横幅（5.5.4）；
- 某视图数据超过 10s 没有刷新，视图头部显示 Stale 标记。

---

### 5.1 按钮 Button

**结构**

```html
<button type="button" class="ao-btn ao-btn--primary" data-size="md">
  <svg class="ao-icon" aria-hidden="true">…</svg>
  <span class="ao-btn__label">派发</span>
  <kbd class="ao-btn__kbd">Ctrl ↵</kbd>          <!-- 可选 -->
</button>

<!-- Icon Button：必须带 aria-label，并有同文案的 Tooltip -->
<button type="button" class="ao-btn ao-btn--ghost ao-btn--icon" aria-label="新窗口" data-tooltip="新窗口 (Ctrl+Shift+N)">
  <svg class="ao-icon" aria-hidden="true">…</svg>
</button>

<!-- Split Action：主动作 + 下拉更多 -->
<div class="ao-split" role="group" aria-label="合入操作">
  <button type="button" class="ao-btn ao-btn--primary ao-split__main">一键合入</button>
  <button type="button" class="ao-btn ao-btn--primary ao-split__menu" aria-haspopup="menu"
          aria-expanded="false" aria-label="更多合入方式" popovertarget="merge-menu">
    <svg class="ao-icon" aria-hidden="true">…chevron-down…</svg>
  </button>
</div>
```

**变体与 Token 映射**

| 变体 | 背景 | 文字 | 边框 | Hover 背景 | Active 背景 | 用途 |
|---|---|---|---|---|---|---|
| `--primary` | `--ao-accent-solid` | `--ao-text-on-solid` | 同背景 | `--ao-accent-solid-hover` | `--ao-accent-solid-active` | 每面板唯一主操作 |
| `--secondary`（默认） | `--ao-bg-surface-1` | `--ao-text-primary` | `--ao-border-strong` | `--ao-bg-surface-1` 叠 `--ao-bg-hover`，边框 `--ao-border-input` | 叠 `--ao-bg-active` | 普通操作 |
| `--ghost` | `transparent` | `--ao-text-secondary` | `transparent` | `--ao-bg-hover`，文字 `--ao-text-primary` | `--ao-bg-active` | 工具栏、卡片内、Icon Button |
| `--danger` | `--ao-bg-surface-1` | `--ao-danger-fg` | `--ao-danger-border` | `--ao-danger-bg` | `--ao-danger-bg` + `--ao-bg-active` | 取消任务、清理、停止总控 |
| `--danger-solid` | `--ao-danger-solid` | `--ao-text-on-solid` | 同背景 | `--ao-danger-solid-hover` | — | **只用于** Dialog 中不可逆操作的最终确认 |
| `--icon` | 继承变体 | — | — | — | — | 方形，宽 = 高；图标 16 |

**尺寸**：`data-size="xs|sm|md|lg"`，高度依次为 20 / 24 / 28 / 32，水平内边距依次为 6 / 8 / 12 / 16，图标统一 16（xs 用 12）。

**状态细则**

- **Loading**：`aria-busy="true"` 时，标签前的图标换成 `spinner`（`--ao-anim-spin`，`--ao-dur-spin` 800ms 线性），按钮宽度锁定为进入 Loading 前的宽度（JS 记录 `offsetWidth` 并写入 `--_w`），并忽略点击。Loading 超过 10s 时，按钮旁出现「仍在处理…」Meta 文字。
- **Disabled**：必须同时说明原因。原因写在相邻的 Meta 文字或 Tooltip 里（如「依赖未完成」），不能只置灰。
- **Error**：上次操作失败时设置 `data-state="error"`，前置图标换成 `alert-circle`，边框 `--ao-danger-solid`，失败原因写进 Tooltip 和时间线；下一次点击即清除。`.ao-btn[data-state="error"] { --_bd: var(--ao-danger-solid); }`
- **Stale**：`aria-disabled="true" data-state="stale"`，按钮保持可聚焦，图标换成 `clock`，Tooltip 写「等待最新快照（已过期 12s）」。
- **Split Action**：两半之间用 1px `--ao-text-on-solid` 20% 透明度的分隔线；下拉菜单用 `popover`，菜单项 32px。

```css
.ao-btn {
  --_h: var(--ao-control-h-md); --_px: var(--ao-space-3);
  --_bg: var(--ao-bg-surface-1); --_fg: var(--ao-text-primary); --_bd: var(--ao-border-strong);
  --_bg-hover: color-mix(in srgb, var(--ao-text-primary) 4.5%, var(--_bg)); --_bg-active: color-mix(in srgb, var(--ao-text-primary) 8%, var(--_bg));
  display: inline-flex; align-items: center; justify-content: center; gap: var(--ao-space-1-5);
  block-size: var(--_h); min-inline-size: var(--_w, auto); padding-inline: var(--_px);
  font: var(--ao-fw-medium) var(--ao-fs-control)/var(--ao-lh-control) var(--ao-font-sans);
  color: var(--_fg); background: var(--_bg);
  border: var(--ao-border-w) solid var(--_bd); border-radius: var(--ao-radius-sm);
  white-space: nowrap; cursor: pointer; user-select: none;
  transition: background-color var(--ao-dur-instant) var(--ao-ease-standard),
              border-color var(--ao-dur-instant) var(--ao-ease-standard),
              color var(--ao-dur-instant) var(--ao-ease-standard);
}
.ao-btn:hover:not(:disabled, [aria-disabled="true"], [aria-busy="true"]) { background: var(--_bg-hover); }
.ao-btn:active:not(:disabled, [aria-disabled="true"], [aria-busy="true"]) { background: var(--_bg-active); }
.ao-btn--primary { --_bg: var(--ao-accent-solid); --_fg: var(--ao-text-on-solid); --_bd: var(--ao-accent-solid);
                   --_bg-hover: var(--ao-accent-solid-hover); --_bg-active: var(--ao-accent-solid-active); }
.ao-btn--ghost   { --_bg: transparent; --_fg: var(--ao-text-secondary); --_bd: transparent;
                   --_bg-hover: var(--ao-bg-hover); --_bg-active: var(--ao-bg-active); }
.ao-btn--danger  { --_fg: var(--ao-danger-fg); --_bd: var(--ao-danger-border); --_bg-hover: var(--ao-danger-bg); --_bg-active: var(--ao-danger-bg); }
.ao-btn--danger-solid { --_bg: var(--ao-danger-solid); --_fg: var(--ao-text-on-solid); --_bd: var(--ao-danger-solid); --_bg-hover: var(--ao-danger-solid-hover); --_bg-active: var(--ao-danger-solid-hover); }
.ao-btn--icon    { --_px: 0; inline-size: var(--_h); }
.ao-btn[data-size="xs"] { --_h: var(--ao-control-h-xs); --_px: var(--ao-space-1-5); font-size: var(--ao-fs-meta); }
.ao-btn[data-size="sm"] { --_h: var(--ao-control-h-sm); --_px: var(--ao-space-2); }
.ao-btn[data-size="lg"] { --_h: var(--ao-control-h-lg); --_px: var(--ao-space-4); }
.ao-btn:disabled { color: var(--ao-text-disabled); background: var(--ao-bg-surface-2); border-color: var(--ao-border-hairline); cursor: not-allowed; }
.ao-btn[aria-busy="true"] { cursor: progress; }
.ao-btn[data-state="stale"] { border-style: dashed; border-color: var(--ao-stale-border); color: var(--ao-text-muted); cursor: not-allowed; }
.ao-split { display: inline-flex; }
.ao-split__main { border-start-end-radius: 0; border-end-end-radius: 0; }
.ao-split__menu { --_px: var(--ao-space-1-5); border-start-start-radius: 0; border-end-start-radius: 0;
                  border-inline-start-color: color-mix(in srgb, var(--ao-text-on-solid) 20%, transparent); }
```

---

### 5.2 状态徽章与微标签

```html
<!-- Status Pill：状态点 + 标签。data-status 取 2.3 表中的值 -->
<span class="ao-status" data-status="running"><span class="ao-status__dot" aria-hidden="true"></span>运行中</span>

<!-- Mode Badge -->
<span class="ao-mode" data-mode="fast"><svg class="ao-icon" aria-hidden="true">…bolt…</svg>快速</span>
<span class="ao-mode" data-mode="standard"><svg class="ao-icon" aria-hidden="true">…shield-check…</svg>标准</span>

<!-- Model / Harness Tag：等宽 -->
<span class="ao-tag" title="执行配置：codex-62 / gpt-6.2 · high">codex·gpt-6.2</span>

<!-- Count Badge -->
<span class="ao-count" data-tone="amber" aria-label="3 条待审批">3</span>
```

| 组件 | 高 | 内边距 | 圆角 | 字体 | 色值 |
|---|---|---|---|---|---|
| `ao-status` | 20 | `0 6px`（`--ao-space-1-5`） | `--ao-radius-sm` | Meta 12 / 600 | `--ao-status-{s}-fg` / `-bg` / `-border`；点用 `-solid` |
| `ao-status__dot` | 6×6 | — | full | — | 实心 / 空心（`box-shadow: inset 0 0 0 1.5px`）/ 脉冲见第 7 章 |
| `ao-mode` | 20 | `0 6px` | `--ao-radius-sm` | Meta 12 / 600，图标 12 | `--ao-mode-{m}-*` |
| `ao-tag` | 20 | `0 6px` | `--ao-radius-sm` | Code 12 / 400 | `--ao-tone-neutral-bg` / `--ao-text-secondary`，无边框 |
| `ao-count` | 16，最小宽 16 | `0 5px` | full | Micro 11 / 600 + `tabular-nums` | 默认 `--ao-tone-neutral-*`；`data-tone` 可选 `amber`（审批）、`red`（失败）、`accent` |

**规则**
- `ao-status` 必须带中文标签。只显示圆点（不带标签）的情况只允许出现在图谱迷你图和密集表格的第一列，而且要有 `aria-label`。
- 计数超过 99 显示 `99+`；计数为 0 时**整个移除**徽标，不显示 0。
- `running` 的点有脉冲，`approval` 的点有呼吸（第 7 章）。同一视口内脉冲和呼吸的点合计**最多 12 个**；超出部分由 JS 给元素加 `data-quiet` 停掉动画（按 DOM 顺序取前 12 个）。

```css
.ao-status { --_fg: var(--ao-status-queued-fg); --_bg: var(--ao-status-queued-bg); --_bd: var(--ao-status-queued-border); --_dot: var(--ao-status-queued-solid);
  display: inline-flex; align-items: center; gap: var(--ao-space-1-5); block-size: var(--ao-control-h-xs); padding-inline: var(--ao-space-1-5);
  font: var(--ao-fw-semibold) var(--ao-fs-meta)/var(--ao-lh-meta) var(--ao-font-sans); white-space: nowrap;
  color: var(--_fg); background: var(--_bg); border: var(--ao-border-w) solid var(--_bd); border-radius: var(--ao-radius-sm); }
.ao-status__dot { inline-size: var(--ao-dot-size); block-size: var(--ao-dot-size); border-radius: var(--ao-radius-full); background: var(--_dot); flex: none; }
.ao-status[data-status="waiting"]  { --_fg: var(--ao-status-waiting-fg);  --_bg: var(--ao-status-waiting-bg);  --_bd: var(--ao-status-waiting-border);  --_dot: var(--ao-status-waiting-solid); }
.ao-status[data-status="running"]  { --_fg: var(--ao-status-running-fg);  --_bg: var(--ao-status-running-bg);  --_bd: var(--ao-status-running-border);  --_dot: var(--ao-status-running-solid); }
.ao-status[data-status="external"] { --_fg: var(--ao-status-external-fg); --_bg: var(--ao-status-external-bg); --_bd: var(--ao-status-external-border); --_dot: var(--ao-status-external-solid); }
.ao-status[data-status="approval"] { --_fg: var(--ao-status-approval-fg); --_bg: var(--ao-status-approval-bg); --_bd: var(--ao-status-approval-border); --_dot: var(--ao-status-approval-solid); }
.ao-status[data-status="review"]   { --_fg: var(--ao-status-review-fg);   --_bg: var(--ao-status-review-bg);   --_bd: var(--ao-status-review-border);   --_dot: var(--ao-status-review-solid); }
.ao-status[data-status="done"]     { --_fg: var(--ao-status-done-fg);     --_bg: var(--ao-status-done-bg);     --_bd: var(--ao-status-done-border);     --_dot: var(--ao-status-done-solid); }
.ao-status[data-status="failed"]   { --_fg: var(--ao-status-failed-fg);   --_bg: var(--ao-status-failed-bg);   --_bd: var(--ao-status-failed-border);   --_dot: var(--ao-status-failed-solid); }
.ao-status[data-status="blocked"]  { --_fg: var(--ao-status-blocked-fg);  --_bg: var(--ao-status-blocked-bg);  --_bd: var(--ao-status-blocked-border);  --_dot: var(--ao-status-blocked-solid); }
.ao-status[data-status="quota"]    { --_fg: var(--ao-status-quota-fg);    --_bg: var(--ao-status-quota-bg);    --_bd: var(--ao-status-quota-border);    --_dot: var(--ao-status-quota-solid); }
.ao-status[data-status="rework"]   { --_fg: var(--ao-status-rework-fg);   --_bg: var(--ao-status-rework-bg);   --_bd: var(--ao-status-rework-border);   --_dot: var(--ao-status-rework-solid); }
.ao-status[data-status="paused"]   { --_fg: var(--ao-status-paused-fg);   --_bg: var(--ao-status-paused-bg);   --_bd: var(--ao-status-paused-border);   --_dot: var(--ao-status-paused-solid); }
.ao-status[data-status="cancelled"]{ --_fg: var(--ao-status-cancelled-fg);--_bg: var(--ao-status-cancelled-bg);--_bd: var(--ao-status-cancelled-border);--_dot: var(--ao-status-cancelled-solid); }
.ao-status[data-status="lost"]     { --_fg: var(--ao-status-lost-fg);     --_bg: var(--ao-status-lost-bg);     --_bd: var(--ao-status-lost-border);     --_dot: var(--ao-status-lost-solid); border-style: dashed; }
.ao-status:is([data-status="queued"], [data-status="waiting"], [data-status="rework"], [data-status="cancelled"]) .ao-status__dot {
  background: transparent; box-shadow: inset 0 0 0 var(--ao-icon-stroke) var(--_dot); }
.ao-status[data-status="running"]  .ao-status__dot:not([data-quiet]) { animation: var(--ao-anim-pulse) var(--ao-dur-pulse) var(--ao-ease-standard) infinite; }
.ao-status[data-status="approval"] .ao-status__dot:not([data-quiet]) { animation: var(--ao-anim-breathe) var(--ao-dur-breathe) ease-in-out infinite; }
```

> 映射函数 `statusKey(task, latestRun)` 必须集中在一个 JS 模块（建议 `desktop/status-map.js`）里：`waiting_user` / `waiting_input` → `approval`，`blocked` + `quota_blocked` → `quota`，`changes_requested` → `rework`，`superseded` → `cancelled`，`starting` / `stopping` → `running`，`succeeded` / `completed` → `done`，`stopped` / `interrupted` → `cancelled`。中文标签沿用 `renderer.js` 里现有的 `labels` 词表（见 9.2）。

---

### 5.3 任务列表卡片 Task Card

**结构**

```html
<!-- 保留旧类 .card 和 aria-pressed，测试依赖它们（见 8.3） -->
<button type="button" class="card ao-task" aria-pressed="true" data-status="approval"
        data-mode="fast" data-depth="1" data-task-id="T-3f2a91">
  <span class="ao-task__stripe" aria-hidden="true"></span>
  <span class="ao-task__row">
    <span class="ao-task__twisty" aria-hidden="true"></span>              <!-- 父任务折叠箭头，无子任务时为空位 -->
    <span class="ao-task__title card-name">接入异步 Git 检出与取消</span>
    <span class="ao-task__attention" aria-label="1 条待审批"></span>     <!-- 待审批呼吸点 -->
  </span>
  <span class="ao-task__meta">
    <span class="ao-status" data-status="approval"><span class="ao-status__dot"></span>待审批</span>
    <span class="ao-mode" data-mode="fast">…快速</span>
    <span class="ao-tag">codex·gpt-6.2</span>
    <span class="ao-task__id ao-mono">T-3f2a91</span>
    <span class="ao-task__time ao-num">12m</span>
  </span>
</button>
```

**解剖与尺寸**

| 部位 | 规格 |
|---|---|
| 容器 | 宽 100%，内边距 `--ao-space-2-5` × `--ao-space-3`，底部 1px `--ao-border-hairline` 分隔，无圆角（贴满列表） |
| 左侧状态条 `__stripe` | 宽 `--ao-stripe-w` 3px，颜色 `--ao-status-{s}-solid`，仅 `approval`、`review`、`failed`、`blocked`、`quota`、`running` 显示，其余透明（让需要处理的卡片一眼可见） |
| 父子缩进 | `data-depth` 0–3：左内边距加 `depth × --ao-space-4`；子任务前用 1px `--ao-border-default` 竖线连到父级（`::before`） |
| 标题行 | Card Title 13 / 600，最多 2 行；右侧依次是待审批点、优先级图标（`P0` 用 `--ao-danger-fg` 的 `arrow-up-2`，`P1` 用 `arrow-up`，`P2` 及以下不显示） |
| 元信息行 | 高 20，间距 `--ao-space-1-5`，单行放不下时**从右往左依次隐藏**：耗时 → ID → Harness 标签；状态和模式永远保留 |
| 待审批呼吸点 `__attention` | 8×8，`--ao-status-approval-solid`，外加 2px `--ao-bg-surface-1` 描边，呼吸动画见第 7 章 |

**交互态**

| 态 | 视觉 |
|---|---|
| Default | `--ao-bg-surface-1` |
| Hover | `--ao-bg-hover` |
| Selected `aria-pressed="true"` | `--ao-bg-selected` 背景 + 左侧 3px `--ao-accent-solid`（覆盖状态条）+ 标题色 `--ao-text-primary` |
| Selected + Hover | `--ao-bg-selected-hover` |
| Focus | 全局焦点环，`outline-offset: -2px`（内嵌，不被相邻卡片遮挡） |
| Stale | 元信息行末尾加 `clock` 图标 + 「过期」Meta，标题色 `--ao-text-secondary` |
| Cancelled / Superseded | 标题 `--ao-text-muted`，不加删除线（删除线会降低中文可读性） |
| Loading（首屏） | 骨架卡片，见 5.7 |

**无障碍**：列表容器 `role="listbox"` 或保持现有 `aria-label="任务列表"` 的结构。卡片用 roving tabindex：选中项 `tabindex="0"`，其余 `-1`。可访问名称格式为「标题，状态，模式，ID」。

---

### 5.4 指标概览条与额度进度条

**指标条 Metric Strip**

```html
<div id="metrics" class="ao-metrics" aria-label="项目概览">
  <button type="button" class="ao-metric" data-filter="active">
    <span class="ao-metric__label">活动 Worker</span><strong class="ao-metric__value ao-num">3</strong>
  </button>
  <button type="button" class="ao-metric" data-filter="approval" data-tone="amber">
    <span class="ao-metric__label">待审批</span><strong class="ao-metric__value ao-num">2</strong>
  </button>
</div>
```

- 高 32，单行横排，每项之间 1px `--ao-border-hairline` 竖线；标签 Meta muted，数值 Section 15 / 600 + `tabular-nums`。
- `data-tone` 只在数值 > 0 时生效，只给数值上色（`--ao-tone-*-fg`），不给背景上色。
- 数值变化时**不做**滚动数字动画。

**额度进度条 Quota Bar**

```html
<div class="ao-quota" data-level="warn" aria-label="Codex 5 小时额度">
  <div class="ao-quota__head">
    <span class="ao-quota__name">Codex · 5h 窗口</span>
    <span class="ao-quota__value ao-num">78%</span>
  </div>
  <div class="ao-quota__track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="78"
       aria-valuetext="已用 78%，预警">
    <span class="ao-quota__fill"></span>
    <span class="ao-quota__budget" aria-hidden="true"></span>       <!-- 费用预算警戒线（可选） -->
  </div>
  <div class="ao-quota__foot ao-text-meta"><span>预警</span><span class="ao-num">2h 14m 后重置</span></div>
</div>
```

填充宽度由 JS 通过 `el.style.setProperty('--_pct', '78%')` 写入自定义属性，CSS 用 `inline-size: var(--_pct)` 读取；禁止把 `style="…"` 拼进 HTML 字符串。

| `data-level` | 判定 | 填充色 | 标签 | 图标 |
|---|---|---|---|---|
| `safe` | < 70% | `--ao-quota-safe` | 正常 | — |
| `warn` | 70% – <90% | `--ao-quota-warn` | 预警 | `alert-triangle` |
| `exhausted` | ≥ 90% 或 Harness 报告受限 | `--ao-quota-exhausted` | 耗尽 / 受限 | `gauge` |
| `unknown` | 没有数据或数据源不可用 | 整条斜纹 `repeating-linear-gradient(-45deg, var(--ao-hatch-a) 0 4px, var(--ao-hatch-b) 4px 8px)`，数值显示 `—` | 未知 · {原因} | `help-circle` |

- 轨道高 6px（列表内可用 4px），`--ao-radius-full`，底色 `--ao-quota-track`。
- 预算警戒线：2px 宽、比轨道高 4px 的竖线，颜色 `--ao-quota-budget-line`，位置 `left: var(--_budget)`，悬停时显示「预算 $20.00」。
- 重置倒计时用 mono + `tabular-nums`，每分钟更新一次（不是每秒）。
- 百分比为 100% 时填充条右端为直角，否则右端圆角。

---

### 5.5 抽屉、模态框与表单控件

#### 5.5.1 Drawer

```html
<dialog class="ao-drawer" data-size="md" aria-labelledby="drawer-title">
  <header class="ao-drawer__head">
    <h2 id="drawer-title" class="ao-text-section">待你审批 <span class="ao-count" data-tone="amber">3</span></h2>
    <button type="button" class="ao-btn ao-btn--ghost ao-btn--icon" data-dismiss aria-label="关闭">…x…</button>
  </header>
  <div class="ao-drawer__body">…</div>
  <footer class="ao-drawer__foot">…次要操作靠左 · 主操作靠右…</footer>
</dialog>
```

- 用 `showModal()` 打开，贴右边，高 = `100vh − topbar`（`inset-block-start: var(--ao-topbar-h)`），宽取 `--ao-drawer-w-{sm|md|lg|xl}`，并且不超过 `100vw − 52px`。
- 头 48px，下方 1px hairline；底部 52px，上方 1px hairline，`sticky`；正文内边距 `--ao-space-4`。
- 背景 `--ao-bg-surface-3` + `--ao-shadow-3` + 左边 1px `--ao-border-default`。`::backdrop` 用 `--ao-bg-backdrop`，但 Topbar 区域不遮（backdrop 设置 `inset-block-start: var(--ao-topbar-h)`）。
- 进入：`translateX(var(--ao-motion-offset-drawer))` + `opacity 0` → 原位，耗时 `--ao-dur-slow`，缓动 `--ao-ease-out`；退出耗时 `--ao-dur-base`，缓动 `--ao-ease-in`（第 7 章，用 `@starting-style` 实现）。
- 正文有未保存的修改时，关闭前先在底部显示行内确认「放弃修改？[放弃] [继续编辑]」。

#### 5.5.2 Dialog

- 尺寸：`sm` 420（确认）· `md` 560（表单，默认）· `lg` 800（预检列表、冲突处理）· `focus`（差异审阅与验收，最大 1280，高 `calc(100vh − 64px)`）。
- 结构和 Drawer 一样（头 / 正文 / 底）。头部标题用 Section 15，底部按钮右对齐，顺序是 `[取消]` `[主操作]`；危险操作的主按钮用 `--danger-solid`。
- 圆角 `--ao-radius-lg`，`--ao-shadow-4`，进入时 `scale(0.98) + opacity 0` → 1，耗时 `--ao-dur-base`。
- **不可逆确认**的文案格式：标题写「清理 4 个工作树？」，正文用**列表**写清影响范围，确认按钮写动词加对象（「清理 4 个」），不写「确定」。

#### 5.5.3 表单控件

| 控件 | 结构与类 | 尺寸 | 关键 Token |
|---|---|---|---|
| Field 容器 | `.ao-field > label.ao-field__label + 控件 + .ao-field__hint / .ao-field__error` | 标签与控件间距 `--ao-space-1-5`；字段之间 `--ao-space-4` | 标签 Meta 12 / 600 `--ao-text-secondary`；必填用 `*`（`--ao-danger-fg`） |
| Input / Textarea | `.ao-input` | 高 28；Textarea 最小 72，`field-sizing: content`，最大 240 | 背景 `--ao-bg-surface-1`，边框 `--ao-border-input`，Hover `--ao-border-input-hover`，Focus 边框 `--ao-accent-border` + 焦点环，占位符 `--ao-text-placeholder` |
| Select | 原生 `<select class="ao-select">`，右侧 `chevron-down` 用 `background-image` 不可行（CSP 禁止 data: URL），改为外包一层 `.ao-select-wrap` 放一个 SVG | 同 Input | 同 Input |
| Toggle | `<button role="switch" aria-checked="true" class="ao-toggle">` | 轨道 28×16，滑块 12，`--ao-radius-full` | 开：`--ao-accent-solid`；关：`--ao-border-strong`；滑块 `--ao-text-on-solid` |
| Segmented | `<div role="radiogroup" class="ao-seg">` 内放 `<button role="radio" aria-checked>` | 高 28，内边距 2，选中块用 `--ao-bg-surface-1` + `--ao-shadow-1` | 轨道 `--ao-bg-surface-2` + 1px `--ao-border-default` |
| Checkbox / Radio | 原生，`accent-color: var(--ao-accent-solid)`，尺寸 16 | — | — |
| Field Error | `<p class="ao-field__error" id="…" role="alert">`，前面加 `alert-circle` 图标 | Meta 12 | `--ao-danger-fg`；控件加 `aria-invalid="true"`，边框 `--ao-danger-solid` |

**交付模式 Segmented 示例**（项目默认 / 逐单覆盖）：

```html
<div class="ao-seg" role="radiogroup" aria-label="交付模式">
  <button type="button" role="radio" aria-checked="false" class="ao-seg__item" data-mode="fast">…bolt… 快速</button>
  <button type="button" role="radio" aria-checked="true"  class="ao-seg__item" data-mode="standard">…shield-check… 标准</button>
  <button type="button" role="radio" aria-checked="false" class="ao-seg__item" data-mode="inherit">跟随项目</button>
</div>
```

#### 5.5.4 过期冲突横幅 Stale Conflict Banner

表单打开后，服务端数据被别的窗口或 Agent 改过时，横幅出现在表单正文**顶部**（不挡字段）：

```html
<div class="ao-banner" data-tone="stale" role="alert">
  <svg class="ao-icon" aria-hidden="true">…clock…</svg>
  <div class="ao-banner__text"><strong>这张工单已在别处更新</strong>
    <span class="ao-text-meta">你打开时是 rev <code>17</code>，现在是 <code>19</code>（12s 前，项目总控）</span></div>
  <div class="ao-banner__actions">
    <button class="ao-btn" data-size="sm">查看变更</button>
    <button class="ao-btn ao-btn--primary" data-size="sm">载入最新并保留我的输入</button>
  </div>
</div>
```

- 样式：`--ao-stale-bg` 背景 + 左侧 3px `--ao-stale-border` 实线 + `--ao-radius-md`。
- 横幅出现后，提交按钮进入 Stale（`aria-disabled`），直到用户选择一个处理方式。**禁止**静默覆盖服务端数据。

---

### 5.6 代码差异块与结构化时间线

#### 5.6.1 Diff Viewer

```html
<section class="ao-diff" aria-label="差异：src/git.ts">
  <header class="ao-diff__file">
    <button class="ao-btn ao-btn--ghost ao-btn--icon" data-size="sm" aria-expanded="true" aria-label="折叠文件">…</button>
    <span class="ao-diff__path ao-mono">src/<strong>git.ts</strong></span>
    <span class="ao-diff__stat ao-num"><span class="ao-diff__add">+42</span> <span class="ao-diff__del">−7</span></span>
    <button class="ao-btn ao-btn--ghost" data-size="sm">复制路径</button>
  </header>
  <table class="ao-diff__table">
    <tr class="ao-diff__hunk"><td colspan="3">@@ -120,7 +120,12 @@ async function checkout()</td></tr>
    <tr data-kind="ctx"><td class="ao-diff__ln">120</td><td class="ao-diff__ln">120</td><td class="ao-diff__code">  const tree = …</td></tr>
    <tr data-kind="del"><td class="ao-diff__ln">121</td><td class="ao-diff__ln"></td><td class="ao-diff__code">- await <mark>git.checkout</mark>(ref)</td></tr>
    <tr data-kind="add"><td class="ao-diff__ln"></td><td class="ao-diff__ln">121</td><td class="ao-diff__code">+ await <mark>checkoutAsync</mark>(ref, signal)</td></tr>
  </table>
</section>
```

| 部位 | 规格 |
|---|---|
| 文件头 | 高 36，`--ao-diff-file-head-bg`，`position: sticky; top: 0`（在 Diff 滚动容器内），路径中间截断，文件名加粗 |
| 行号列 | 宽 `5ch` × 2，`--ao-diff-gutter-bg` / `--ao-diff-gutter-fg`，右对齐，`user-select: none` |
| 代码行 | Code 12 / 18，`white-space: pre`，横向滚动（不自动换行，可切换“自动换行”） |
| 增行 / 删行 | 行背景 `--ao-diff-add-bg` / `--ao-diff-del-bg`；行号格 `*-gutter-bg`；`+` / `−` 符号用 `*-fg`；词级 `<mark>` 用 `*-word-bg` + `--ao-radius-xs` |
| Hunk 头 | `--ao-diff-hunk-bg` / `--ao-diff-hunk-fg`，高 24，可点击展开上下文 |
| 大文件 | 超过 400 行变更时默认折叠，显示「展开 1,284 行变更」按钮；二进制文件显示「二进制文件，未展示内容」 |

**规则**：Diff 区域**禁止任何动效**（包括滚动高亮和展开动画）。颜色之外，增删行必须保留 `+` / `−` 前缀（去色可读）。验收 Dialog（Focus 尺寸）的布局：左侧 240 文件树 + 右侧 Diff + 底部 sticky 验收栏（版本 SHA、复核摘要输入框、`[登记复核通过]` `[通过验收]`）。

#### 5.6.2 结构化时间线 Timeline

```html
<ol class="timeline ao-timeline" aria-label="任务时间线">
  <li class="ao-tl" data-kind="approval" data-severity="attention">
    <span class="ao-tl__node" aria-hidden="true">…hand…</span>
    <time class="ao-tl__time ao-num" datetime="2026-11-28T19:31:05+08:00">19:31:05</time>
    <div class="ao-tl__body">
      <p class="ao-tl__title">Worker 请求执行 <code>git push</code></p>
      <p class="ao-tl__meta ao-text-meta">codex·gpt-6.2 · Run #3</p>
      <div class="ao-tl__actions">…允许 / 拒绝…</div>
    </div>
  </li>
</ol>
```

**事件分类**（每类都有固定的节点图标和色调；高频噪音由数据层过滤，不进时间线）：

| `data-kind` | 含义 | 节点 | 色调 | 默认显示 |
|---|---|---|---|---|
| `milestone` | 关键里程碑：派发、验收通过、合入、角色通过 | 实心圆 + `flag` | accent | 是 |
| `approval` | 审批请求与结果 | `hand` | amber（待处理）/ green（已允许）/ red（已拒绝） | 是，待处理的置顶高亮 |
| `diagnostic` | Watchdog 诊断告警 | `activity` | orange | 是 |
| `quota` | 额度告警、受限、重置 | `gauge` | orange / green（已恢复） | 是 |
| `delivery` | 交付摘要（Worker 结束时的总结） | `file-text` | neutral，正文可展开 | 是，折叠成 3 行 |
| `role` | 代码审查、Git 集成、文档角色的结论 | `users` | 按结论：通过 green / 返工 orange / 受阻 red | 是 |
| `intervention` | 用户补充指令、接力 | `message` | blue | 是 |
| `system` | 状态切换、普通进度 | 4px 空心点 | neutral | **否**（需要勾选「显示全部」） |

- 节点轨道：左侧 1px `--ao-border-default` 竖线，节点 16×16 居中，时间列宽 `8ch`（mono）。
- 筛选栏：Segmented 选择 `重点`（默认）/ `全部`，外加按类别多选的芯片。
- 同一分钟内的连续同类事件**合并**成一条（例如「额度告警 ×3」），点击展开。
- 新事件加到顶部（倒序）时，**不滚动**用户当前的视口；如果用户已经往下滚过，就在顶部显示「↑ 4 条新事件」悬浮按钮。
- 旧挂钩：保留 `ol.timeline` 和 `.team-row`（测试依赖）。

---

### 5.7 空态、骨架屏与通知体系

**空态 Empty State**

| 场景 | 图标（20 网格） | 标题（Card Title） | 说明（Meta） | 操作 |
|---|---|---|---|---|
| 无任务 | `list` | 还没有任务 | 新建一个任务，或让项目总控帮你拆解需求 | `[＋ 新建任务]` |
| 筛选无结果 | `filter` | 没有符合筛选的任务 | 当前：只看待验收 | `[清除筛选]` |
| 未连接 | `plug-off` | 未连接本地调度服务 | 正在重试（第 3 次）· `npm start` | `[立即重试]` |
| 未选中 | `cursor` | 选择左侧任务查看详情 | 快捷键 `J` / `K` 切换 | — |
| 数据未知 | `help-circle` | 暂无数据 | 写明原因，例如「Harness 未上报用量」 | 可选 |

样式：居中，上下 `--ao-space-8`，图标 `--ao-text-muted`，最大宽 360。**禁止**插画和大段营销文案。

**骨架屏 Skeleton**：只用于**首次加载**（没有任何缓存快照时）。块用 `--ao-bg-surface-2`，圆角 `--ao-radius-sm`，扫光用 `--ao-anim-shimmer`（1400ms）。后续 1.5s 的刷新**禁止**再出现骨架屏，必须保留旧数据直到新数据到达。任务卡骨架：标题条 60% 宽 × 12px，元信息条 3 段 × 10px。

**Banner 横幅**（全局，在 Banner Stack 里）

| `data-tone` | 用途 | 图标 | 关闭方式 |
|---|---|---|---|
| `danger` | 服务断开、全局错误（原 `#problem`） | `alert-octagon` | 不可手动关闭，恢复后自动消失 |
| `warning` | 收尾排空（原 `#drain`）、额度临界、配置过期 | `alert-triangle` / `hourglass` | 可折叠，不可关闭 |
| `info` | 新版本、只读模式提示 | `info` | 可关闭 |
| `stale` | 局部过期冲突（只在表单和面板里） | `clock` | 处理后消失 |

结构：图标 16 + 文字（一行，超长截断，完整内容放 Tooltip）+ 右侧操作（≤ 2 个 `sm` 按钮）。高 36，背景 `--ao-{tone}-bg`，下边框 1px `--ao-{tone}-border`。收尾排空横幅的文字中嵌一个 120px 宽的 4px 进度条（「收尾中 · 4/7 个 Worker 已退出」）。多于 2 条时，最后一条变成「+N 条系统提示」，点击展开。

**Toast**

```html
<div id="notice" class="ao-toast-region" role="status" aria-live="polite">
  <div class="ao-toast" data-tone="success">
    <svg class="ao-icon">…check…</svg><span class="ao-toast__text">已派发 T-3f2a91</span>
    <button class="ao-btn ao-btn--ghost" data-size="sm">查看</button>
  </div>
</div>
```

- 位置：右下角，距边 `--ao-space-4`，并位于 Statusbar 之上；宽 `--ao-toast-w`；最多叠 3 条，新的在下面。
- 背景 `--ao-bg-toast`，文字 `--ao-text-on-toast`，左侧 16px 图标用 `--ao-tone-*-solid`。
- 时长：成功 4s；带操作的 8s；错误**不自动消失**（并且同时写入时间线）。鼠标悬停或聚焦时暂停计时。
- 失败用 `role="alert"`，其他用 `role="status"`。

---

### 5.8 检查器与治理视图的复合模式

#### 5.8.1 任务头部 Inspector Header

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ 接入异步 Git 检出与取消                                    [⋯]               │  Page Title 18/600
│ ● 运行中  ⚡快速  codex·gpt-6.2   T-3f2a91 ⧉   ⎇ ao/T-3f2a91 ⧉   基线 a1b2c3d ⧉ │  Meta 行 24
│ 父任务：M10 交付提速 ›   原生会话 ↗   工作树 .ao/worktrees/T-3f2a91 ⧉           │  Meta 行 20
└──────────────────────────────────────────────────────────────────────────────┘
```

- 所有 ID / 分支 / SHA / 路径都用 mono，悬停时出现复制按钮（`⧉`），复制后 Toast「已复制」。
- 「原生会话 ↗」用 Ghost 按钮加 `external` 图标，表示会打开外部会话窗口。

#### 5.8.2 交付操作条 Delivery Action Bar

固定在头部下方（sticky，44px，底部 1px hairline）。**左边只放 1 个 Primary**，其余按使用频率排开，放不下的进 `⋯` 菜单。危险操作永远在菜单里，不直接露在条上。

| 任务状态 | Primary | Secondary（直接可见） | `⋯` 菜单 |
|---|---|---|---|
| 待派单 | 派发 | 编辑 | 取消任务（danger） |
| 等待依赖 | — | 查看依赖（跳图谱 A） | 编辑、取消任务 |
| 运行中 | 补充指令 | 暂停 · 打开原生会话 ↗ | 取消任务 |
| 待审批 | 处理审批（打开收件箱并定位） | 打开原生会话 ↗ | 暂停、取消任务 |
| 额度受限 | 换配置接力 | 查看额度 | 取消任务 |
| 待验收 · 快速模式 | **一键合入**（Split：▾ 先看差异 / 转标准送审） | 查看差异 `D` | 打回返工 |
| 待验收 · 标准模式 | 查看差异并验收 `D` | 送质量 / Git 角色 | 打回返工 |
| 失败 / 受阻 | 重新派发 | 查看诊断 · 换配置接力 | 取消任务 |
| 已完成 | — | 查看合入提交 | — |

> 具体有哪些动作，以 `renderer.js` 和项目服务实际提供的为准。本表规定的是**位置与层级**，不规定新增功能。快速模式「一键合入」必须走 Dialog 确认（`sm`），列出目标分支、提交 SHA、自动核验结果三项。

#### 5.8.3 角色流程进度条 Role Pipeline

```html
<ol class="ao-pipeline" aria-label="交付流程">
  <li class="ao-pipeline__step" data-state="passed">开发</li>
  <li class="ao-pipeline__step" data-state="active" aria-current="step">代码审查</li>
  <li class="ao-pipeline__step" data-state="pending">Git 集成</li>
  <li class="ao-pipeline__step" data-state="skipped">文档更新</li>
</ol>
```

| `data-state` | 节点（16） | 连接线 | 标签 |
|---|---|---|---|
| `pending` | 空心圆 `--ao-border-strong` | 1px `--ao-border-default` | `--ao-text-muted` |
| `active` | 蓝色环 + `spinner` | — | `--ao-text-primary` 600 |
| `passed` | `--ao-status-done-solid` 实心 + 白色 `check` | 2px `--ao-status-done-solid` | `--ao-text-secondary` |
| `rework` | `--ao-status-rework-solid` + `rotate-ccw` | — | 加返工次数，例如「返工 2/3」 |
| `blocked` / `failed` | orange / red + 对应图标 | — | 原因放 Tooltip |
| `skipped` | 虚线空心圆 | 虚线 | muted，快速模式显示「快速模式 · 自动核验」+ `bolt` |
| `fused` | 红色 `octagon` | — | 「已熔断」：返工熔断触发 |

每步可点击，点击后跳到时间线里对应角色的结论。

#### 5.8.4 Attempt / Run 历史切换

- 检查器 `运行历史` Tab 顶部是 Run 切换器：`Segmented`（≤ 4 个 Run）或 `select.run-select`（> 4 个，保留旧类名）。每项显示 `#3 · codex · 12m · ●失败`。
- 「对照」开关：打开后左右分栏，同时显示两次 Run 的配置差异（模型、权限、耗时、结论），不同的字段用 `--ao-warning-bg` 标出。

#### 5.8.5 审批收件箱 Approval Inbox（Drawer `md`）

```
┌ 待你审批 (3) ─────────────────────────────── [×] ┐
│ [☐ 全选可批量]  筛选: 全部 ▾          安全批量 ⓘ │
├──────────────────────────────────────────────────┤
│ ▌☐ git push origin ao/T-3f2a91          2m 前   │  左侧 3px 琥珀色条
│ ▌  T-3f2a91 · codex·gpt-6.2 · 工作区可写         │
│ ▌  [允许] [拒绝] [打开原生会话 ↗]               │
│ ▌  ── 不可批量：涉及远端写入 ──                   │  批量边界提示（.approval-boundary）
├──────────────────────────────────────────────────┤
│ 底部：已选 2 条 · [批量允许 2 条]                 │
└──────────────────────────────────────────────────┘
```

- 每条：左侧 3px `--ao-status-approval-solid`，背景 `--ao-status-approval-bg`；命令和路径用 mono。
- **安全批量**：只有服务端标记为可批量的条目才显示勾选框；不可批量的条目显示原因（`.approval-boundary`）。批量确认按钮写出具体数量。
- 处理结果在原位置替换成结果条（`.approval-result[data-result]`：answered 绿 / changed 琥珀 / expired · handled 中性 / failed 红），2s 后折叠（尊重 reduced-motion：直接折叠）。
- 涉及审批**决定语义**的改动属于严谨链（见 8.1 第 10 条）。

#### 5.8.6 Watchdog 微观状态芯片

```html
<span class="ao-wd-chip" data-wd="tool"><svg class="ao-icon">…terminal…</svg>调用工具 <code>rg</code><time class="ao-num">· 14s</time></span>
```

高 20，结构和 `ao-status` 相同，只是用图标代替状态点。`silent` 和 `lost` 用虚线边框。`lost` 末尾跟一个 `xs` 按钮「恢复」。Watchdog 页面按 Worker 列出：芯片 + 最后一次联系时间 + 当前进展摘要 + 阈值来源（`default` / `profile-half` 显示为 Meta）。

#### 5.8.7 治理视图页面模板

所有治理页统一使用**页面模板**：页头（Page Title + 一行说明 + 右侧 ≤ 2 个操作）→ 可选 Tab → 正文最大宽 `--ao-content-max` 1200，左对齐。

| 视图 | 页面主体 | 关键组件 |
|---|---|---|
| **里程碑** | 顶部阶段总览条（横向分段，每段代表一个里程碑，宽度等分，颜色按状态）+ 下方清单表（编号 / 名称 / 状态 / 验收依据摘要 / 关联工单 / 合入提交 SHA）；点击行，右侧 Drawer `lg` 显示验收依据全文 | `ao-status`、mono SHA、旧类 `.milestone-stage` / `.milestone-task` |
| **验收与集成** | 项目默认交付模式 Segmented；逐单覆盖列表（任务 + 覆盖模式 + 原因）；质量 / Git 角色配置卡（`.assurance-roles` 网格 `minmax(260px, 1fr)`）；返工熔断状态（`fused` 时显示红色 Banner） | `ao-seg`、`ao-mode`、`ao-toggle` |
| **项目总控** Tab 总控 / 唤醒 | 当前绑定卡（外部绑定 / 受管总控、原生会话 ↗、接手 / 停止 / 恢复）；过期操作提示用 Stale 横幅；唤醒 Tab：防抖窗口、触发事件列表、最近唤醒记录 | `ao-banner[data-tone=stale]`、`ao-btn--danger` |
| **Watchdog 诊断** | 每个 Worker 一行（32px）：芯片 / 任务 / Harness / 最后联系 / 阈值；行展开后显示诊断时间线 | `ao-wd-chip`、`ao-timeline` |
| **工作树** | 表格：路径 / 分支 / 关联任务 / 状态（活跃、可恢复、过期、已冻结、有改动、未知）/ 最后修改；顶部「安全清理」→ 只读预检 Dialog `lg`（列出候选和**排除原因**）→ 确认清理 | 冻结树显示 `lock` 图标，永远不进候选 |
| **角色与执行配置** | 配置卡网格：名称、Harness 标签、模型、权限上限（`只读` neutral / `工作区可写` amber 标签）、`auto_review`（「帮我批准」用 `shield-check` + accent 标签）、Git 隔离策略；顶部「导入全局预设」 | `ao-tag`、`ao-status` |
| **运行与额度** Tab 额度 / 费用 / 插件 | 每个 Harness 一张卡：多个 `ao-quota`（5h / 周窗口）+ 重置倒计时；费用 Tab：预算进度 + 警戒线 + 按 Harness 拆分的表；未知态统一用斜纹 | `ao-quota` |
| **项目文档** | 三栏：左侧 240 目录树（`.doc-file`）· 中间 Markdown 预览（`.doc-preview`，Body 14/22，最大宽 760）· 右侧 320 最近 Git 差异与关联工单 | `ao-diff`（紧凑版） |
| **外部 AI 咨询** | 问答工单列表 + 详情；「复制上下文包」是 Primary，复制后在按钮内显示「已复制 · 12 KB」2s | 旧挂钩 `[data-advisor-*]` |

---

## 6. 流程图与架构图视觉语言

### 6.1 三类图谱的区分

| 维度 | **A · 任务依赖 DAG** | **B · 调度角色编排** | **C · 业务软件架构** |
|---|---|---|---|
| 回答的问题 | 什么在卡着什么？关键路径在哪？ | 调度系统自身哪些角色在跑、负载如何？ | 被开发的软件由哪些模块组成？工单落在哪？ |
| 版式 | 从左到右分层（按依赖深度分列） | 从上到下三层 + 底部固定**核心总线** | **泳道**（表现 / 应用 / 领域 / 基础设施）内自由网格 |
| 节点标识 | **左侧 3px 状态色条** + 状态点 | **顶部 4px 角色头条**（启用 = accent，停用 = 虚线） | **左侧 24×24 类别色块**（模块类型），底部工单分布条 |
| 节点形状 | 圆角 6 矩形 232×64 | 圆角 6 矩形 208×84；SQLite 用柱面图标 | 圆角 6 矩形 192×60，可折叠为 32 高胶囊 |
| 连线 | **水平贝塞尔**，颜色表示依赖是否满足 | **正交折线**（转角圆角 6），表示消息流向 | **正交折线**，线型表示关系：调用实线 / 数据长虚线 / 事件点线 |
| 箭头 | 实心三角 6×6 | 空心三角 7×7 | 开口 V 形 7×7 |
| 颜色来源 | 任务状态（Domain 状态色） | 运行状态（只用 neutral / accent / blue / orange / red） | 模块类别（`--ao-cat-1…8`），状态只出现在工单条上 |
| 画布底纹 | 16px 点阵 | 16px 点阵 + 层标签 | 无点阵，泳道底色交替 |

### 6.2 通用渲染架构

```html
<div class="ao-graph" data-graph="dag" role="group" aria-label="任务依赖图，12 个任务，3 层" tabindex="-1">
  <div class="ao-graph__viewport">                          <!-- overflow: hidden；接收拖拽平移和缩放 -->
    <div class="ao-graph__stage">                           <!-- transform: translate(var(--_tx), var(--_ty)) scale(var(--_k)) -->
      <svg class="ao-graph__edges" aria-hidden="true">…<path class="ao-edge" data-state="active" data-from="T-1" data-to="T-2"/>…</svg>
      <div class="ao-graph__nodes">…<button class="ao-node dep-node" data-task-id="T-2">…</button>…</div>
    </div>
  </div>
  <div class="ao-graph__toolbar">…</div>
  <div class="ao-graph__legend">…</div>
  <div class="ao-graph__minimap" aria-hidden="true">…</div>
</div>
```

- **节点用 HTML `<button>`，连线用 SVG**。延续现有 `dependencies.js` 的做法：节点天然可聚焦、能被读屏，文字渲染也清晰。节点数超过 300 时，连线层可以换成 `<canvas>`，节点仍然用 HTML。
- 坐标由 JS 计算后写入每个节点的 `--_x` / `--_y` 自定义属性；CSS 用 `transform: translate(var(--_x), var(--_y))` 定位。节点坐标**吸附到 8px 网格**。
- SVG 连线加 `vector-effect: non-scaling-stroke`，缩放时线宽不变。
- 旧挂钩：A 的节点保留 `.dep-node[data-task-id]`，连线保留 `.dep-edge[data-from][data-to]`；B 的节点保留 `.arch-node`、`[data-arch-control]`。

### 6.3 图谱 A · 任务依赖 DAG

```
 第 0 层                    第 1 层                     第 2 层
┌▌───────────────────┐    ┌▌───────────────────┐     ┌▌───────────────────┐
│▌ 异步 Git 检出   ●  │━━━▶│▌ 快速模式合入    ●  │┄┄┄▶│▌ 发布候选复验    ○  │
│▌ T-2815 ⚡ codex 2✋│    │▌ T-6abb ⚡ ds     │     │▌ T-9d48 🛡        │
└▌───────────────────┘    └▌───────────────────┘     └▌───────────────────┘
   ━━ 关键路径 2.5px accent  ┄┄ 等待中 indigo 虚线  ── 已满足 muted   ━ 红 = 阻塞
```

**节点解剖（232 × 64，内边距 8 × 10）**

| 部位 | 规格 |
|---|---|
| 状态色条 | 左侧 3px，`--ao-status-{s}-solid`，贴满高度，左侧圆角跟随节点 |
| 标题 | Card Title 13 / 600，**单行**省略（DAG 节点最多 1 行，完整标题在 Tooltip 和详情里） |
| 状态点 | 右上角 8×8，样式与 `ao-status__dot` 相同（含脉冲和呼吸） |
| 元信息行 | Meta 12：`T-2815`（mono）· 模式图标（`bolt` / `shield-check`，12）· Harness 简称 |
| 角标 | 右下角：待审批数（`ao-count[data-tone=amber]`）、子任务数 `⊞3`；没有就不显示 |
| 汇合标记 | 入度 ≥ 2 的节点，左边框中间放一个 6px 菱形（`--ao-tone-indigo-solid`），对应旧类 `.dep-join` |
| 环 | 存在依赖环时：节点边框变 `--ao-danger-border` 虚线，所在层头加「⚠ 环」，对应旧 `data-cycle=true` |

**布局**：列宽 232，列间距 `--ao-graph-dag-col-gap` 72，行间距 12。每列顶部有 28px 层标题（「第 1 层 · 4 个」，粘在视口顶部）。同层按 状态优先级（失败 > 审批 > 运行 > 待验收 > 等待 > 待派单 > 完成）→ 优先级 → ID 排序，使需要关注的节点在上方。

**连线**：起点为上游节点右边中点，终点为下游节点左边中点。三次贝塞尔曲线 `M x1 y1 C (x1+d) y1, (x2−d) y2, x2 y2`，其中 `d = max(40, (x2−x1)/2)`。跨多层的连线从节点之间的通道里穿过（布局时留出空位），不穿过节点。

### 6.4 图谱 B · 调度角色编排

```
 入口层     ┌▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀┐      ┌▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀┐
            │ 项目总控   ● 运行  │─────▶│ 路由        ○ 空闲 │
            │ codex·gpt-6.2      │      │ 规则 v3            │
            │ ▮▮▯▯ 并发 2/4      │      │ ▯▯▯▯ 0/1           │
            └────────────────────┘      └─────────┬──────────┘
 执行层            ┌──────────────────────────────┘
            ┌▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀┐  ┌▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀┐   ╎ Watchdog ╎（侧挂，点线连接所有执行节点）
            │ Worker 池  ● 3 运行│  │ 文档 Agent ┄ 停用  │
            └────────────────────┘  └┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┘
 保障层     ┌ 代码审查 ┐  ┌ Git 集成 ┐
 ═══════════════════════════════════════════════════════════════════════
 核心总线    [⬢ Core 调度服务]   [⛁ SQLite 状态库]   [⎇ Git 仓库]      （深色总线，固定，不可关闭）
```

**节点（208 × 84）**：顶部 4px 角色头条（启用 `--ao-accent-solid`；运行中 `--ao-tone-blue-solid`；故障 `--ao-tone-red-solid`；额度受限 `--ao-tone-orange-solid`；停用时头条为虚线 `--ao-border-strong`，整个节点背景 `--ao-bg-surface-2`，文字 muted）。

| 行 | 内容 |
|---|---|
| 1 | 角色图标 16 + 名称（Card Title）+ 右侧 `ao-toggle`（`sm`，即启用开关；固定服务不显示开关，改为 `lock` 图标） |
| 2 | 绑定的执行配置：`ao-tag`（mono），没有绑定时显示「未绑定」（muted，带虚线下划线，可点击去绑定） |
| 3 | **负载段条**：并发上限 N 格，每格 8×4、间距 2；已占用的格子用 `--ao-tone-blue-solid`，空闲格用 `--ao-border-default`；右侧写 `2/4`（mono）。N > 8 时改成连续进度条 |

**核心总线**：高 44，横跨整个画布，背景 `--ao-graph-bus-bg`，文字 `--ao-graph-bus-fg`。三个服务各自是一块 `ao-bus__svc`（图标 + 名称 + 健康点），角色到总线的连接用竖直正交线落到总线顶边。

**连线**：正交折线，转角半径 6，线宽 1.5，`--ao-edge-default`；有消息正在流动时用 `--ao-edge-active` + 流动虚线（7.3）。Watchdog 到执行节点的观察关系用 1px 点线 `2 3`，`--ao-edge-satisfied`。

### 6.5 图谱 C · 业务软件架构

```
┌ 表现层 ─────────────────────────────────────────────────────────────┐
│ ┌■──────────────────┐   ┌■──────────────────┐                      │
│ │■ 桌面看板 UI       │──▶│■ CLI               │                      │
│ │  ▇▇▇▇▇▇▅▅▃  6 单   │   │  ▇▇▅  2 单          │                      │
│ └───────────────────┘   └───────────────────┘                      │
├ 应用层 ─────────────────────────────────────────────────────────────┤
│ ┌■──────────────────┐ ⋯⋯⋯▶ ┌■──────────────────┐                   │
│ │■ 交付服务          │       │■ 审批服务  ⚠ 未知  │                   │
└─────────────────────────────────────────────────────────────────────┘
  ■ = 类别色块（--ao-cat-N）  底部条 = 工单分布（运行 / 待验收 / 完成 / 失败按比例）
```

**节点（192 × 60）**：左侧 24×24 类别色块（`--ao-cat-N-bg` 填充，内放 16 图标，图标色 `--ao-cat-N`），标题 Card Title 单行，下方一行显示源码路径（mono Meta，中间截断）。**底部 4px 工单分布条**：按状态比例分段（running / review / done / failed 的 solid 色），右侧写工单数「6 单」。没有关联工单时，分布条位置显示 hairline，写「0 单」。

**未知证据**：模块缺少源码路径、依赖或验收证据时，节点右上角显示 `help-circle` +「未知」（`--ao-tone-neutral-fg`），节点边框改为虚线。这对应 M11 验收标准「缺失证据显式标未知」。

**泳道**：每层是一条全宽泳道，内边距 16，层与层之间 1px `--ao-graph-lane-border`，左上角显示层名（Meta 600），奇数层用 `--ao-graph-lane-bg` 底色。

**双向跳转**：点击节点 → 右侧 Drawer 显示模块详情和关联工单列表 → 「在工作台中筛选」跳转到 `#/workbench?module=<id>`。反过来，任务检查器的「所属模块」芯片跳转到 `#/graphs/biz?focus=<module>`，并高亮该模块。

### 6.6 连线状态（三图共用 `data-state`）

| `data-state` | 线宽 | 颜色 | 线型 | 箭头 | 用于 |
|---|---|---|---|---|---|
| `default` | 1.5 | `--ao-edge-default` | 实线 | 同色 | 一般关系 |
| `satisfied` | 1.5 | `--ao-edge-satisfied` | 实线 | 同色 | A：上游已完成 |
| `pending` | 1.5 | `--ao-edge-pending` | 虚线 `4 3` | 同色 | A：上游未完成，下游在等待 |
| `active` | 2 | `--ao-edge-active` | 虚线 `6 6` + 流动动画 | 同色 | A：上游运行中；B：有消息流动 |
| `blocked` | 2 | `--ao-edge-blocked` | 实线 | 同色，并在线中点放 12px `ban` 图标 | 上游失败或受阻 |
| `critical` | 2.5 | `--ao-edge-critical` | 实线 | 同色 | A：关键路径（最长未完成链） |
| `highlight`（叠加） | +1 | `--ao-edge-highlight` | 保持原线型 | — | 悬停或选中节点的直接相连边 |
| `dim`（叠加） | 保持 | 保持 | 保持 | — | 非相关元素，`opacity: var(--ao-graph-dim-opacity)` |

```css
.ao-edge { fill: none; stroke: var(--_c, var(--ao-edge-default)); stroke-width: var(--ao-graph-edge-w);
           vector-effect: non-scaling-stroke; transition: opacity var(--ao-dur-fast) var(--ao-ease-standard); }
.ao-edge[data-state="satisfied"] { --_c: var(--ao-edge-satisfied); }
.ao-edge[data-state="pending"]   { --_c: var(--ao-edge-pending); stroke-dasharray: 4 3; }
.ao-edge[data-state="active"]    { --_c: var(--ao-edge-active); stroke-width: 2px; stroke-dasharray: 6 6;
                                   animation: var(--ao-anim-flow) var(--ao-dur-flow) linear infinite; }
.ao-edge[data-state="blocked"]   { --_c: var(--ao-edge-blocked); stroke-width: 2px; }
.ao-edge[data-state="critical"]  { --_c: var(--ao-edge-critical); stroke-width: var(--ao-graph-edge-w-strong); }
.ao-edge[data-highlight]         { --_c: var(--ao-edge-highlight); }
.ao-graph[data-hovering] :is(.ao-edge, .ao-node):not([data-related]) { opacity: var(--ao-graph-dim-opacity); }
```

箭头用 `<marker>`，每种状态一个（`#ao-arrow-default`、`#ao-arrow-active` …），`fill` 引用对应 Token（SVG 的 `fill="var(--…)"` 在 Chromium 中可用；也可以在 CSS 里用 `marker path { fill: … }` 统一设置）。

### 6.7 悬浮联动、选中与焦点

| 动作 | 效果 |
|---|---|
| 悬停节点 | 画布设置 `data-hovering`；该节点及其**全部祖先和后代**（A）或直接邻居（B / C）加 `data-related`，其余元素淡化到 0.28；相关连线叠加 `highlight` |
| 选中节点（点击 / `Enter`） | 节点：1px `--ao-accent-border` 描边 + `--ao-bg-selected` 背景 + 外圈 `0 0 0 3px var(--ao-focus-halo)`；同时更新路由 `?focus=`；A 图在右侧 Drawer 或工作台中定位该任务 |
| 键盘焦点 | 全局焦点环（2px，偏移 2px）。焦点环和选中可以同时存在 |
| 双击节点 | 跳转到该任务的工作台详情（A）/ 配置（B）/ 模块详情（C） |
| 悬停连线 | 线宽 +1，Tooltip 显示「T-2815 → T-6abb · 等待上游完成」 |

**悬停淡化的延迟**：鼠标进入节点 80ms（`--ao-dur-instant`）后才生效，避免鼠标划过时整张图闪烁；离开时立即恢复。

### 6.8 键盘遍历

| 键 | A · DAG | B / C |
|---|---|---|
| `Tab` | 进入画布时聚焦“当前选中节点”，没有选中就聚焦第一个节点；再按 `Tab` 离开画布到工具栏（画布内部用 roving tabindex） | 同左 |
| `→` / `←` | 移到第一个下游 / 上游节点（多个时按纵坐标取最近的） | 移到右 / 左侧最近的节点 |
| `↑` / `↓` | 同层上一个 / 下一个 | 上 / 下方最近的节点（B 跨层，C 跨泳道） |
| `Enter` / `Space` | 选中并打开详情 | 同左 |
| `Esc` | 取消高亮；再按一次让焦点回到工具栏 | 同左 |
| `+` / `-` / `0` | 放大 / 缩小 / 适应画布 | 同左 |
| `F` | 平移让选中节点居中 | 同左 |
| `C` | 切换只看关键路径 | — |

焦点移到视口外的节点时，画布自动平移，让节点进入视口并留出 48px 边距；平移耗时 `--ao-dur-base`，reduced-motion 下直接跳过去。

### 6.9 工具栏、迷你图、图例

- **工具栏**（右上角，距边 12）：一组 Segmented 风格的 `sm` Icon Button：`缩小` · `百分比`（Micro mono，点击回到 100%）· `放大` · `适应` · ┃ · `迷你图` 开关 · `图例` 开关 · `列表视图` 开关。背景 `--ao-bg-surface-3`、`--ao-shadow-2`、`--ao-radius-lg`。
- **缩放**：档位 25 / 50 / 67 / 80 / 100 / 125 / 150 / 200%；`Ctrl + 滚轮` 以光标为中心缩放；`Space + 拖拽` 或鼠标中键拖拽平移；缩放到 ≤ 50% 时节点只显示状态色条和标题（隐藏元信息行），≤ 25% 时只剩色块。
- **迷你图**（右下角，168 × 104）：节点画成 2px 高的状态色块，当前视口用 1px `--ao-accent-border` 框表示，可拖动这个框来平移。节点少于 15 个时默认隐藏。
- **图例**（左下角，可折叠）：只列当前图里实际出现过的状态和线型。
- **列表视图**（无障碍备选）：把图谱转成可排序的表格（节点 / 状态 / 上游 / 下游），读屏用户和窄窗口都能用。**每张图都必须提供。**

### 6.10 性能

| 节点数 | 策略 |
|---|---|
| ≤ 150 | 完整效果 |
| 151–300 | 关闭悬停淡化过渡（直接切换），流动动画只保留关键路径上的 |
| > 300 | 连线改用 canvas 绘制，关闭所有流动动画，迷你图强制开启 |

快照刷新时只更新变化了的节点属性（`data-status` 等），**禁止**整图重绘或重新布局。只有依赖结构本身变了才重新布局，而且重新布局时保持视口中心不变。

---

## 7. 动效与交互反馈规范

### 7.1 Token

| Token | 值 | 语义 |
|---|---|---|
| `--ao-dur-instant` | 80ms | 颜色和背景的即时反馈（Hover、Press） |
| `--ao-dur-fast` | 140ms | 小元素出现 / 消失：Tooltip、菜单、芯片切换、淡化 |
| `--ao-dur-base` | 200ms | 中等元素：Dialog 进入、Tab 内容切换、状态色过渡、抽屉退出 |
| `--ao-dur-slow` | 280ms | 大面积位移：Drawer 进入、Sidebar 展开 / 折叠 |
| `--ao-dur-breathe` | 1600ms | 待审批呼吸点一个周期 |
| `--ao-dur-pulse` | 2000ms | 运行中脉冲一个周期 |
| `--ao-dur-flow` | 1200ms | 连线流动一个周期 |
| `--ao-ease-out` | `cubic-bezier(0.16, 1, 0.3, 1)` | **进入**：快速到位、平缓收尾 |
| `--ao-ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` | 原地状态变化（颜色、尺寸） |
| `--ao-ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | **退出**：开始慢、结束快，离开时不拖泥带水 |

**退出比进入快**：退出耗时取进入耗时的下一档（例如 slow → base）。**只做 `transform` 和 `opacity` 动画**，加上颜色类属性（`background-color`、`border-color`、`color`、`stroke`）；**禁止**对 `width`、`height`、`top`、`left`、`margin` 做动画（Sidebar 展开例外：改用 `grid-template-columns` 过渡，并且只在用户点击时发生）。

### 7.2 用动效的场景

| 场景 | 属性 | 时长 / 缓动 | 说明 |
|---|---|---|---|
| 按钮、卡片、行的 Hover / Press | 背景色、边框色 | instant / standard | — |
| Tooltip 出现 | opacity + translateY(4px → 0) | fast / out | 延迟 400ms 显示，离开时无延迟 |
| 菜单 / Popover | opacity + translateY(−4px → 0) | fast / out，退出 instant | — |
| Drawer 进入 / 退出 | translateX(24px → 0) + opacity | slow / out；退出 base / in | backdrop 只做 opacity |
| Dialog 进入 / 退出 | scale(0.98 → 1) + opacity | base / out；退出 fast / in | — |
| Tab 内容切换 | opacity 0 → 1 | fast / standard | 不做位移 |
| 状态切换（真实变化） | 状态标签的背景色、文字色 | base / standard | 只有 `data-status` 的值真的变了才会触发（DOM 节点复用时浏览器自然过渡） |
| 运行中脉冲 | 状态点外圈 `box-shadow` 扩散 + opacity | 2000ms 循环 | 见 7.4 |
| 待审批呼吸 | 点的 opacity 1 ↔ 0.45 + 外圈 | 1600ms 循环 | Topbar 审批按钮的计数徽标同步呼吸 |
| 连线流动 | `stroke-dashoffset` | 1200ms 线性循环 | 只用于 `active` 状态的连线 |
| Toast 进入 | translateY(8px → 0) + opacity | base / out | 退出 fast / in |
| 复制成功 | 图标从 `copy` 换成 `check`，1.5s 后换回 | 无过渡 | 纯状态切换 |
| Splitter 拖拽 | 无动画 | — | 实时跟手 |

### 7.3 严禁动效的场景

1. **1.5s 快照刷新**导致的任何 DOM 更新：数字、列表顺序、时间线追加、额度百分比，**一律无过渡**。
2. **高频列表**：任务队列重新排序和插入**不做** FLIP 动画，新卡片也不做淡入。
3. **Diff 和日志**：滚动、展开、高亮都不做动画；也不做平滑滚动（`scroll-behavior: auto`）。
4. **数字变化**：禁止数字滚动或递增动画。
5. **骨架屏扫光以外的加载动画**：禁止进度条“假进度”动画；不确定时长的等待只用 `spinner`。
6. **布局属性**动画（见 7.1）。
7. **同时进行的循环动画超过 12 个**（见 5.2）。
8. 窗口失焦或 `document.hidden` 时，所有循环动画暂停：在 `<html>` 上设置 `data-idle`，CSS 里 `[data-idle] * { animation-play-state: paused !important; }`。

### 7.4 关键帧（放在 `base.css`）

```css
@keyframes ao-pulse {             /* 运行中：外圈扩散 */
  0%   { box-shadow: 0 0 0 0 color-mix(in srgb, var(--_dot) 55%, transparent); }
  70%  { box-shadow: 0 0 0 var(--ao-space-1-5) transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}
@keyframes ao-breathe {           /* 待审批：明暗呼吸 */
  0%, 100% { opacity: 1; }
  50%      { opacity: 0.45; }
}
@keyframes ao-flow    { to { stroke-dashoffset: -12; } }   /* 与 dasharray 6 6 的周期一致 */
@keyframes ao-spin    { to { transform: rotate(360deg); } }
@keyframes ao-shimmer { from { background-position: 150% 0; } to { background-position: -50% 0; } }

/* Drawer / Dialog 进入与退出：@starting-style + allow-discrete，不用 JS 计时 */
.ao-drawer {
  transition: transform var(--ao-dur-base) var(--ao-ease-in), opacity var(--ao-dur-base) var(--ao-ease-in),
              overlay var(--ao-dur-base) allow-discrete, display var(--ao-dur-base) allow-discrete;
  transform: translateX(var(--ao-motion-offset-drawer)); opacity: 0;
}
.ao-drawer[open] {
  transform: none; opacity: 1;
  transition-duration: var(--ao-dur-slow); transition-timing-function: var(--ao-ease-out);
  @starting-style { transform: translateX(var(--ao-motion-offset-drawer)); opacity: 0; }
}
```

### 7.5 `prefers-reduced-motion` 降级

`tokens.css` 已经在媒体查询里统一降级，组件**不需要**再写自己的 reduced-motion 分支：

| Token | 常规 | Reduced |
|---|---|---|
| `--ao-dur-fast/base/slow` | 140 / 200 / 280ms | 全部 80ms（只保留淡入淡出，让用户感知到变化） |
| `--ao-motion-offset-*` | 4 / 8 / 24px | 0（不做位移） |
| `--ao-anim-pulse/breathe/flow/spin/shimmer` | 关键帧名 | `none`（循环动画全部停止） |

降级后的**替代表达**：运行中改为显示实心点加 `play` 图标；待审批改为实心点，计数徽标加粗显示；`spinner` 改为静态的 `hourglass` 图标；流动连线改为静态虚线。降级后信息量不能减少。

> [!TIP]
> 可运行的动效样例在 [视觉样例页](design-system/reference/index.html#motion) 第 7 节（右上角可切换「减少动画」对照）。MotionHarness 逐帧参考工程 `docs/design-system/motion/` 尚未制作，见 [交接清单](design-system/README.md#待补清单)。

---

## 8. 下游开发 Agent 落地契约与禁令

### 8.1 十条硬性执行清单（可整段贴进开发模型提示词）

```text
【调度 Design System 执行契约 v1.0 —— 违反任一条，验收不通过】
1. 唯一来源：视觉与交互只遵循 docs/design-system.md 和 desktop/tokens.css。规范没写到的，先在工单里提出，不得自行发明新的颜色、字号、间距、圆角、阴影、动效。
2. 禁止硬编码：除 tokens.css 外，任何 CSS / JS 中禁止出现十六进制色、rgb()/hsl()、命名色（white/black 等）、裸 px 数值（只允许 0、100%、auto、fr、em 系数和 calc(var(--ao-…))）、裸 z-index 数字、裸毫秒时长。提交前运行 node scripts/check-design-tokens.mjs，必须 0 违规。
3. 只引用 Semantic / Domain 层（--ao-*），禁止引用 Primitive 层（--ao-p-*）。需要新的语义 Token 时，在 tokens.css 同时补齐 Light 和 Dark 两套值，通过对比度脚本后同步更新规范第 2 章。
4. 状态靠属性驱动：JS 只设置原生属性、ARIA、data-*（data-status / data-mode / data-state / data-tone / data-size），禁止用 JS 写 style 颜色、尺寸或拼接 style 字符串。坐标和百分比只能通过 el.style.setProperty('--_x', …) 传入自定义属性。状态到 data-status 的映射只能调用 desktop/status-map.js。
5. 保护测试挂钩：不得删除或改名 8.3 清单中的 id、类名和 data-* 属性；新样式通过追加 ao-* 类实现（例如 class="card ao-task"）。要移除旧挂钩，必须在同一张工单里同时修改 JS 和对应的 *.test.mjs，并在交付说明里列出。
6. 文件与层序：样式只能写进对应层的文件 —— tokens.css → base.css → layout.css → components.css → graphs.css → views/<视图>.css，通过 desktop/app.css 用 @layer 声明顺序引入；只能修改自己工单负责的文件，跨层修改需要在工单里说明。禁止在 views/*.css 中重新定义 components.css 已有的组件外观。
7. 承载层不越界：Page / Drawer / Dialog / Toast / Banner 的选择遵守 1.6 的判定流程；同时最多 1 个 Drawer + 1 个 Dialog；禁止弹窗套弹窗；关闭后焦点必须回到触发元素。
8. 无障碍底线：所有可交互元素可用键盘操作，并且只用全局 :focus-visible 焦点环；Icon Button 必须有 aria-label；状态必须同时有 色调 + 图标/形状 + 中文标签；汉字最小 12px；Light 和 Dark 两套主题都要自查对比度。
9. 动效纪律：只用 --ao-dur-* / --ao-ease-* / --ao-anim-*；快照刷新、列表重排、Diff、数字变化零动效；只对 transform / opacity / 颜色类属性做动画；循环动画同屏最多 12 个；不写自己的 reduced-motion 分支（Token 已统一降级）。
10. 交付自检与分流：提交前完成 8.4 自检清单，并附 Light / Dark 各一张 1280×800 截图；纯样式和常规组件可以走快速模式；凡是涉及审批决定语义、桌面 IPC 契约（main.cjs / preload.cjs / bridge.mjs）或项目服务接口的改动，必须走标准模式（严谨链）。
```

### 8.2 CSS 文件组织与层序

```
desktop/
├─ app.css            ← 唯一由 index.html 引入的样式入口
├─ tokens.css         ← 只放 Custom Properties（本规范第 2/3/4/7 章）
├─ base.css           ← reset、根字体、:focus-visible、关键帧、forced-colors、滚动条
├─ layout.css         ← 壳层：Topbar / Sidebar / Workspace / Splitter / Statusbar / Banner Stack；断点只写在这里
├─ components.css     ← 第 5 章全部 .ao-* 组件
├─ graphs.css         ← 第 6 章 .ao-graph / .ao-node / .ao-edge / 工具栏 / 迷你图
├─ views/
│  ├─ workbench.css   milestones.css   assurance.css   supervisor.css   watchdog.css
│  ├─ worktrees.css   profiles.css     runtime.css     documents.css    advisor.css
│  └─ graph-dag.css   graph-roles.css  graph-biz.css
└─ (legacy) board.css dependencies.css architecture.css documents.css milestones.css
```

```css
/* desktop/app.css —— 层序决定优先级，后声明的层优先；旧样式放最底层，新样式自然覆盖 */
@layer ao.legacy, ao.tokens, ao.base, ao.layout, ao.components, ao.graphs, ao.views, ao.utilities;

@import url("board.css")        layer(ao.legacy);
@import url("dependencies.css") layer(ao.legacy);
@import url("architecture.css") layer(ao.legacy);
@import url("documents.css")    layer(ao.legacy);
@import url("milestones.css")   layer(ao.legacy);
@import url("tokens.css")       layer(ao.tokens);
@import url("base.css")         layer(ao.base);
@import url("layout.css")       layer(ao.layout);
@import url("components.css")   layer(ao.components);
@import url("graphs.css")       layer(ao.graphs);
@import url("views/workbench.css") layer(ao.views);
/* …其余 views 按需追加 */
```

> [!WARNING]
> **不带 layer 的样式优先级高于所有 layer。** 所以迁移的第一步（M0）必须把 `index.html` 里的 5 个 `<link>` 换成单一的 `app.css`，让旧 CSS 进入 `ao.legacy` 层。否则新组件样式会被旧的 `button{…}` 等全局规则覆盖。M0 完成后要跑一遍全量 `npm test` 并做截图对照，界面应当**与改动前一致**（层序不改变旧规则之间的相对顺序）。CSP `style-src 'self'` 允许同源 `@import`。

**迁移阶段**（每阶段一张或多张工单，按文件划分负责人，避免冲突）

| 阶段 | 内容 | 负责文件 | 模式 |
|---|---|---|---|
| M0 | 接入 `app.css` 和 `tokens.css`，旧 CSS 入 legacy 层；`base.css` 只放焦点环和根字体；新增 `status-map.js` | `index.html`、`app.css`、`base.css`、`status-map.js` | 快速 |
| M1 | 壳层：Topbar / Sidebar / Banner / Statusbar / 路由，12 个入口迁到 Sidebar（保留原 id） | `layout.css`、`index.html`、`renderer.js` 的导航部分 | 标准（改动面大） |
| M2 | 组件库：Button / 徽章 / 表单 / Drawer / Dialog / Toast / Banner / 空态 / 骨架 | `components.css`、`icons.js` | 快速 |
| M3 | 工作台：任务卡、检查器、操作条、流程条、时间线、Diff 验收 Dialog | `views/workbench.css`、`renderer.js` | 标准（含审批与验收语义） |
| M4 | 审批收件箱 Drawer | `approval-batch.js`、`intervention.js` | **标准（审批决定语义）** |
| M5 | 图谱 A / B / C | `graphs.css`、`views/graph-*.css`、`dependencies.js`、`architecture.js`、新增 `business-graph.js` | 快速（A / B）/ 标准（C 涉及新数据契约） |
| M6 | 治理视图逐个迁移 | `views/*.css` 和对应模块 | 快速 |
| M7 | 清理 legacy 层，旧挂钩随测试一起迁移 | legacy CSS、`*.test.mjs` | 标准 |

### 8.3 必须保留的测试与行为挂钩

**元素 `id`**（`renderer.js` 通过 `$('id')` 绑定，迁移位置时必须原样带上）：
`connection` `approvals` `new-window` `project-name` `project-path` `supervisor` `open-supervisor` `bind` `settings` `plugins` `milestone-summary` `recent-acceptance` `milestones` `assurance` `supervisor-panel` `supervisor-wake` `watchdog` `architecture` `documents` `profiles` `runtime-policy` `cost-budget` `advisor` `worktrees` `metrics` `problem` `drain` `drain-status` `cancel-drain` `count` `dependencies` `review-only` `create` `task-list` `detail` `dialog` `form` `dialog-title` `fields` `form-error` `dialog-actions` `notice`

**类名与属性**（`desktop/*.test.mjs` 直接查询）：
`.card` `.timeline` `.team` `.team-row` `.inbox-entry` `.intervention` `.intervention-status` `.run-select` `.dep-node[data-task-id]` `.dep-edge[data-from][data-to]` `.arch-node` `.arch-badge` `.arch-detail` `[data-arch-control]` `[data-arch-event]` `.doc-file` `.doc-preview` `.doc-related-open` `[data-doc-action]` `[data-doc-style]` `[data-doc-template]` `[data-path]` `[data-dir]` `.milestones-open` `.milestones-dialog-close` `.milestone-stage` `.milestone-task` `[data-advisor-prompt]` `[data-advisor-answer]` `aria-pressed`（`#review-only`、`.card`）`dialog[open]`

### 8.4 组件验收自检清单（每张工单交付时逐项勾选）

- [ ] `node scripts/check-design-tokens.mjs` 结果为 0 违规
- [ ] 相关 `*.test.mjs` 全部通过，交付说明里写出实际命令和结果
- [ ] Light / Dark 两套主题下 1280×800 截图各一张；另附 1024×640 下的截图
- [ ] 只用键盘就能完成本视图的主流程；焦点顺序和视觉顺序一致；`Esc` 行为正确
- [ ] 所有状态都有 色调 + 图标/形状 + 中文标签；去色截图仍能分辨
- [ ] Hover / Active / Focus / Disabled / Loading / Error / Stale 七态都已实现，或在交付说明里写明“不适用”的理由
- [ ] 空态、首屏加载骨架、未知数据三种情况都有呈现
- [ ] 1.5s 快照刷新时界面无闪烁、无动画、无滚动位置跳动（录 5 秒屏或用 Performance 面板确认）
- [ ] 开启系统“减少动画”后，没有任何循环动画，信息不丢失
- [ ] 中文最小 12px；SHA / 路径 / ID 使用 mono；计数、耗时、费用使用 `tabular-nums`
- [ ] 没有修改不属于本工单的文件；没有删除 8.3 中的任何挂钩

### 8.5 Do / Don't 速查

| ✅ Do | ❌ Don't |
|---|---|
| `color: var(--ao-status-running-fg)` | `color: #1d4ed8` 或 `color: var(--ao-p-blue-700)` |
| `el.dataset.status = statusKey(task, run)` | `el.className = 'badge ' + (task.status === 'running' ? 'green' : '')` |
| `padding: var(--ao-space-2) var(--ao-space-3)` | `padding: 7px 11px` |
| 待验收用 violet 标签 + `eye-check` 图标 + 「待验收」 | 只靠一个紫色圆点表示 |
| 新增 `.ao-task`，同时保留 `.card` | 删掉 `.card` 导致 `renderer.test.mjs` 失败 |
| 不可逆操作走 Dialog，按钮写「清理 4 个」 | 按钮写「确定」 |
| 数据缺失显示「未知 · Harness 未上报」 | 显示 `0%` 或空白 |
| 快照刷新时保留 DOM 节点，只更新属性 | 每 1.5s 用 `innerHTML` 重建整个列表 |
| 菜单用 `popover`，弹窗用 `showModal()` | 用 `position: fixed; z-index: 9999` 自造浮层 |
| 一个面板一个 Primary | 操作条上 3 个绿色按钮并排 |

---

## 9. 附录

### 9.1 图标规范与清单

**网格**：16×16（默认）和 20×20（导航、空态）两套。16 网格的绘制区为 1.25–14.75，保留 1.25 安全边距。

| 属性 | 规定 |
|---|---|
| 描边 | `stroke-width: 1.5`，`vector-effect: non-scaling-stroke`（缩放后屏幕上仍是 1.5px） |
| 端点 / 拐角 | `stroke-linecap: round`、`stroke-linejoin: round` |
| 圆角 | 矩形 `rx = 1.5`；圆的直径取偶数 |
| 填充 | `fill: none`；只有状态点和 `bolt` 允许实心 |
| 颜色 | `stroke: currentColor`，颜色由父元素文字色决定 |
| 无障碍 | 装饰性图标加 `aria-hidden="true"`；单独使用的图标由按钮的 `aria-label` 提供名称 |

**交付方式**：在 `desktop/icons.js` 里维护图标注册表（`name → path d 字符串数组`），提供 `icon(name, { size = 16 })` 方法，用 `document.createElementNS` 生成 `<svg class="ao-icon">`。不使用外部 sprite（`file://` 下 `<use href="sprite.svg#…">` 受同源限制），也不用 `innerHTML` 注入 SVG 字符串。

**v1 必备图标（48 个）**：
`play` `pause` `stop` `x` `x-circle` `check` `check-circle` `circle-dashed` `link` `external` `hand` `eye` `eye-check` `ban` `gauge` `rotate-ccw` `slash` `arrow-right` `arrow-up` `arrow-up-2` `spinner` `hourglass` `clock` `bolt` `shield-check` `git-branch` `git-merge` `git-commit` `sparkle` `terminal` `plug-off` `activity` `flag` `file-text` `users` `message` `alert-triangle` `alert-octagon` `alert-circle` `info` `help-circle` `copy` `chevron-down` `chevron-right` `plus` `search` `filter` `lock` `layers`（侧栏：工作台 `layout`、图谱 `share-2`、交付 `package`、运行 `cpu`、知识 `book`、配置 `settings` 另计）

### 9.2 状态文案词表（沿用 `renderer.js` 现有 `labels`）

| 键 | 文案 | 键 | 文案 |
|---|---|---|---|
| `queued` | 待派单 | `waiting` | 等待依赖 |
| `running` | 运行中 | `external` | 原生会话跟进中 |
| `review` | 待验收 | `done` | 已完成 |
| `failed` | 失败 | `blocked` | 受阻 |
| `quota_blocked` | 额度受限 | `cancelled` | 已取消 |
| `starting` | 启动中 | `stopping` | 正在停止 |
| `waiting_input` | 等待回答 | `waiting_user` | 等待用户（卡片上统一显示为「待审批」） |
| `succeeded` | 成功 | `completed` | 已完成 |
| `lost` | 已失联 | `paused` | 已暂停 |
| `changes_requested` | 需返工 | `superseded` | 已取代 |

**按钮文案**：动词开头、写清对象，不超过 6 个汉字（「派发」「补充指令」「换配置接力」「查看差异并验收」「一键合入」「清理 4 个」）。**禁止**用「确定」「OK」「提交」作为不可逆操作的按钮文案。

### 9.3 Token 维护流程

1. 修改 `desktop/tokens.css`（Light 和 Dark 两套值要同时改）。
2. 运行对比度脚本，确认 0 失败（覆盖范围见 2.5）。
3. 用同步脚本把 `tokens.css` 的 4 个区段重新嵌入本文 2.4 节。
4. 在 `docs/design-system/reference/` 样例页里，Light 和 Dark 各截一张图做对照。
5. 版本号规则：新增 Token 升 minor；修改已有值或删除 Token 升 major，并通知所有正在进行的 UI 工单。
