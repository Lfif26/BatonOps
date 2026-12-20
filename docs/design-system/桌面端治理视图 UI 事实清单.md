# 调度 Agent Orchestrator · 治理视图与验收/审批语义 Fact Sheet

> 事实来源：仅基于工作区现有代码（`desktop/*.js`、`src/*.ts`）只读核查（2026-12-04 19:01）。本文档仅陈述业务语义、字段、交互与硬约束，不含设计建议。

---

## 1. 项目里程碑（`desktop/milestones.js`, `src/milestones.ts`, `src/milestone-evidence.ts`）

- **数据字段**：
  - 摘要区：`counts.accepted / counts.total`、剩余数 `counts.remaining`、`currentId`（当前优先 `Mxx` + 标题）。
  - 详情弹窗：`path`（固定 `docs/开发计划.md`）、`updatedAt`；每个阶段卡片包含 `id`、`title`、`status`、`evidence`（计划表文本）、`acceptance`（若存在结构化 `docs/milestone-acceptance.json`）、`remaining`（下一步）、`tasks`（关联工单 `id` / `title` / `status`）。
- **状态枚举**：
  - 阶段正式状态仅 4 种：`已验收`、`进行中`、`待验收`、`待开始`（计划表中的别名或否定文本一律保守归为 `待开始`）。
  - 结构化证据结果 `acceptance.result`：
    - `verified`：已核对关联工单与目标分支提交
    - `tasks-not-done`：关联工单尚待验收
    - `commits-unreachable`：目标分支尚未包含登记的提交
    - `target-unavailable`：目标分支暂不可用
    - `git-unavailable`：暂无法核对 Git 提交
    - `invalid-record`：验收记录格式有误
- **用户操作**：
  - 摘要点击「查看里程碑」打开弹窗；展开「展开证据与下一步」或弹窗内点击已存在工单芯片触发 `selectTask(id)`。
  - **无写入 API**（只读 `snapshot.milestones`，后端由 `milestones.state` 提供）。
- **空 / 错误 / 陈旧处理**：
  - 无计划或无六列表格显示：`暂无里程碑计划。在 docs/开发计划.md 添加“## 里程碑进度”小节后显示。`
  - `currentId` 缺失或不在计划中：`当前优先未指定` / `· 计划中未找到`。
  - 关联工单不在任务库：`当前任务库未找到`。
  - 轮询刷新按 `signature()` 比较，不变时不重建 DOM，保留折叠/展开状态与键盘焦点。
- **硬约束**：
  - `docs/milestone-acceptance.json` 一旦存在但损坏或校验失败，禁止回退到 Markdown 中的 `已验收`，强制降级为 `待验收`。
  - 仅当关联工单全部 `done` 且目标分支 `merge-base --is-ancestor` 覆盖全部登记提交时才计为 `已验收`。
  - 里程碑状态与工单状态分开显示，三列工单表不参与里程碑计数。

---

## 2. 验收与集成（`desktop/assurance.js`, `src/assurance.ts`, `src/quality-auto.ts`, `src/repair-limits.ts`, `src/git-delivery.ts`）

- **数据字段**：
  - 来源工单选择器（仅过滤 `kind === 'worker'`）。
  - 两张角色卡（`review`「质量验收」、`git`「Git 集成」）：`enabled`、配置名 / 模型 / 思考等级。
  - 熔断区 `repairLimit`：`count / limit`、`revision`、`needsConfirmation`、`queued`、`passed`。
  - `history[]`：`roleId`、`decision`、`runId`、`revision`、`evidence[]`、`lastError`、`childTaskId`。
  - `repairs[]`：关联返工单列表。
  - 程序预检弹窗（`openPreflight`）：`source.revision`、`changed.count`、`gitCheck.status`（`clean`→通过、`issues`→发现问题、`error`→读取失败）、`tests.directed`、`verification.reuse`（同版实测）、`verification.manual`（人工登记）。
- **枚举**：
  - 角色结论 `decision`：`pass`「通过」、`changes`「需要返工」、`blocked`「受阻」、`pending`「等待结论」。
- **用户操作与 API**：
  - 打开面板 / 切换工单 / 「刷新记录」 → `assurance.state`（`{id}`）。
  - 「交给质量验收」 / 「质量通过后交给 Git 合并」 → `assurance.request`（`{id, expectedRevision, mode: 'quality' | 'integrate', requestId, repairOverride?}`）。
  - 角色记录处于 `review` / `changes_requested` / `failed` / `blocked` / `cancelled` 且非 `pass` 时，可选配置并点「重新运行这项验收」 → `assurance.retry`（`{id: child.id, expectedRevision, requestId, profileId?, repairOverride?}`）。
  - 「打开角色工单 · <id>」 / 「关联返工单 · <id>」 → `selectTask(id)`。
  - 「程序预检」 → `quality.preflight`（`{id}`）。
- **确认与守卫**：
  - 连续退回达到项目上限 `limit`（默认 3，范围 1–50）且未排队/未通过时，弹出内联确认框（「确认并继续本次复核」，可填放行说明），强制要求绑定当前 `revision` 并在请求中附带 `repairOverride` 才放行一次。
  - 无法读取当前版本时提示：`无法读取当前交付版本，请刷新后重试`；`busy` 锁防止并发提交；`refreshPanel` 按工单与模块修订签名避免无效重刷。
- **硬约束**：
  - `autoQualityReview`（运行策略开关）仅对**启用事件序号之后**进入 `review` 的**普通 `worker` 工单**生效；跳过 `shared-readonly`、已有显式验收计划/角色步骤、返工单与派生单，且**绝不自动授予 Git 合并**。
  - `repairLimit` 仅统计同一父 Run 下真实成功子执行完成的 `review` 退回次数；`git` 角色退回不计入。
  - `git-delivery.ts` 仅集成已复核的不可变 `head/tree`，通过 `HEAD.lock` + `refs/ao/delivery/pending` 回执提交 + `update-ref` CAS + `apply --index` 原子发布；共享只读执行禁止走角色验收/集成。

---

## 3. 项目总控（`desktop/supervisor.js`, `src/supervisor.ts`, `src/supervisor-control.ts`）

- **数据字段**：
  - `current`：`role`、`status`、`id` / `taskId` / `runId`、执行配置、`nativeSessionId`、`cwd`、`startedAt`、`updatedAt`、`handoffFrom`、`endedReason`、`source`、`managed`、`conflict`、`unverified`、`warning`。
  - `checkpoint`（交接快照）：采样时间 `capturedAt`、主仓分支/提交、活动执行列表（含省略计数）、事件游标 `cursor`、`policyRevision`。
  - `history[]`：最多 20 条交接记录。
  - `summary`：指标（任务、活动执行、待验收、待审批、已验收）；分组列表（未办、待你审批、待验收、已验收、错误来源、决策来源、可用 CLI 指令）。
- **状态枚举**：
  - `starting` 启动中、`running` 运行中、`review` 待验收、`blocked` 受阻、`failed` 失败、`stopping` 正在停止、`stopped` 已停止、`lost` 已失联、`done` 已完成、`cancelled` 已取消、`handoff` 已转交、`bound` 已绑定、`unknown` 未知。
- **用户操作与 API**：
  - 打开 / 「刷新并回读」 → `supervisor.state`。
  - 「核对交接快照」 → `supervisor.state({checkpoint: true})`。
  - 启动表单（选择可用执行配置 + 填写「本次请求」）：「启动项目总控」 / 「启动新会话并交接」 → `supervisor.start`。
  - 「停止总控」 → `supervisor.stop`；「恢复/接替总控」 → `supervisor.resume`。
  - 「打开原生会话」 / 历史「打开旧原生会话」 / 「打开旧执行记录」 / 「复制旧会话 ID」 → `openSupervisor(selector)`（内部调用 `supervisor.open`）。
  - 异常重试按钮：「重试原启动/停止/恢复请求」复用同一个 `requestId`。
- **守卫与硬约束**：
  - 写操作必须携带 `expectedSessionId`、`expectedTaskId`、`expectedRunId`、`expectedBindingRevision`、`expectedControlRevision` 和幂等 `requestId`；返回 `busy`（`未执行：同一总控请求仍在处理，可重试原请求`）或 `stale` / `applied === false`（`未执行：<操作>目标已变化，请核对最新总控状态`）。
  - **打开、刷新和回读只调用 `supervisor.state`，绝不触发模型调用、不启动轮询**。
  - `project.bind` 绑定的外部原生会话（`managed === false`）可打开，但不可由调度停止。
  - 不继承旧会话隐藏模型上下文，新总控仅基于有界项目摘要与检查点工作。

---

## 4. 总控唤醒（`desktop/supervisor-wake.js`, `src/supervisor-wake.ts`）

- **数据字段**：
  - 只读状态：`状态`（开启/关闭）、`事件游标`（`cursor`）、`待合并事件`（`pendingCount`）、`定时器`（等待提交/空闲）、`设置版本`（`revision`）。
  - `lastBatch`：`status`（`claimed` 已取得批次 / `done` 已发送 / `failed` 发送失败 / `skipped` 已跳过）、`eventCount`、`at`、`reason`、`error`。
  - 可编辑字段：`enabled`（默认关闭）、`delayMs`（10–10000，默认 750）、`maxWaitMs`（10–60000，默认 3000 且须 `>= delayMs`）、`maxEvents`（1–100，默认 20）、`minIntervalMs`（0–300000，默认 15000）。
- **用户操作与 API**：
  - 「保存总控唤醒」 → `supervisor.wake.save`（带 `expectedRevision`）。
  - 「刷新」 → `supervisor.wake.state`。
- **硬约束**：
  - 仅观察开启后新写入的关键白名单事件（`task.review`、`task.accepted`、`run.failed`（排除 `QUOTA`/`RATE_LIMIT`）、`integration.blocked`、`role.review.finished`（排除 `pass`）、`role.review.blocked`、`assurance.repair`、`workflow.failed`、`workflow.step.failed`、`handoff.failed`）；配额、限流、审批与普通补充不触发唤醒。
  - **受管总控必须处于 `review`（待验收）且最近执行 `succeeded` 才允许唤醒**。
  - 开启或关闭切换时游标推进至当前末尾，不补跑历史事件；`expectedRevision` 冲突报 `总控唤醒设置已被修改，请刷新`。

---

## 5. Watchdog 诊断（`desktop/watchdog.js`, `src/watchdog.ts`）

- **数据字段**：
  - 顶部汇总计数：`活跃`、`等待人`、`长静默`、`阻塞`、`已退出`、`需关注`。
  - 本地观察器状态 `monitor`：已启用/已关闭、定时器运行中/停止、活动 Run 数、检查间隔、`lastError`。
  - `recentAttention[]`：最多展示 8 条最近本地提醒（`seq`、`at`、`taskId`、`runId`、`noProgressMs`、`thresholdMs`）。
  - 每条诊断 `entry`：`category`、`executionState`、工单/执行状态、配置/适配器、`lastProgressAt`、`lastEventAt`、`noProgressMs`、`runAgeMs`、`timeoutMs`、`thresholdMs` + `thresholdSource`、活性固定显示 `未知（模型与进程均未确认）`、核心句柄（是否有执行句柄）、`diagnostic.summary`、`pendingRequests[]`。
- **枚举**：
  - `category`：`waiting_user` 人工等待、`long_silence` 长静默、`blocked` 阻塞、`active` 活跃、`terminal` 已退出。
  - `executionState`：`waiting_human` 人工等待、`exited` 已退出、`active` 执行中、`blocked` 受阻待处理。
  - `thresholdSource`：`default` 默认 10 分钟、`profile-half` 执行时限的一半、`profile-half-capped` 执行时限一半，10 分钟封顶。
- **用户操作与 API**：
  - 「刷新诊断」 → `watchdog.state`。
  - 每条目只读定位按钮（`mutates: false`）：「定位工单」「定位执行记录」「查看待审批请求 / 查看待回答请求」。
- **硬约束**：
  - 纯只读诊断（`capabilities: {readOnly:true, autoWake:false, autoKill:false, autoRetry:false, infersDeathFromSilence:false}`）。
  - 静默仅表示观察窗口内无新执行记录，绝不推断进程或模型死亡；`waiting_user` 与 `terminal` 严格分开展示。

---

## 6. 工作树清单与安全清理（`desktop/worktrees.js`, `src/worktree-inventory.ts`, `src/worktree-cleanup.ts`）

- **数据字段**：
  - 顶部汇总：总数、主仓、工单、外部、锁定、缺失、有未提交、需复核。
  - 三组列表：`main` 主仓、`own` 工单工作树（`.ao/worktrees/A-*`）、`external` 外部/未归类。
  - 每项卡片：路径、项目内/外、HEAD（前 12 位）、分支 / 分离 HEAD、关联工单、关联 Run、未提交状态（`clean` 干净 / `dirty` 有未提交改动 / `unknown` 未扫描）、Git 标记（已锁定 / 目录缺失 / 可清理 / 裸仓库）、改动条目数、复核原因、`note` / `error`。
- **用户操作与 API**：
  - `renderer.js` 打开时调用 `worktree.inventory`（`{}`）。面板本身**无删除、清理或 prune 按钮**。
- **空 / 错误处理**：
  - `inventory.ok === false` 时显示 `读取失败：<error>` 与 `没有读取到可核对的工作树。`；分组为空显示 `没有登记的工作树。`。
- **硬约束**：
  - 当前桌面端与 `core.ts` 仅暴露只读 `worktree.inventory`：外部项绝不执行 `git status` 或读取目录内容，不删除、不 `prune`。
  - 后端 `src/worktree-cleanup.ts` 已实现 `planWorktreeCleanup`（只读预检）和 `executeWorktreeCleanup`（需显式 `id + fingerprint` 确认且二次持锁核验），但尚未接入 `core.ts` RPC；其硬约束为：主仓、外部项、`locked`/`prunable`/`dirty`/未跟踪/隐藏索引、`manual`/`frozen`/`reviewRequired`、活跃或可恢复 Run、非终态工单及未合并且未归档交付一律受保护禁止清理。

---

## 7. 角色与执行配置（`desktop/profiles.js`, `src/profile-settings.ts`, `src/isolation-policy.ts`, `src/global-presets.ts`）

- **数据字段**：
  - 执行配置：`id`、`name`、`adapter`、`model`、`effort`、`permissionMode`、`approvalsReviewer`、`isolation`、`timeoutMs`、`maxConcurrency`（1–8）、`roleId`、`workdir`（相对子目录）、`revision`。
  - 本机共享预设：`presets[]`、`presetRevision`、`presetError`。
  - 角色提示词：`roles[]`（`id`、`title`、`prompt`、`revision`、`source`）。
  - 路由规则：`defaultProfileId`、`rules[]`（`id`、`name`、`roleId`、`keywords` 最多 10 个、`profileId`、`enabled`、`priority`）。
  - 修订记录：`history[]`（最多展示 20 条）。
- **用户操作与 API**：
  - 加载：`profiles.state`；新建 / 复制 / 编辑保存：`profile.save`（新建与复制传 `expectedRevision: 0`）。
  - 「保存为共享预设」：`presets.save`；「选用为本地配置」：`profile.adoptGlobal`。
  - 「编辑提示词」保存：`role.save`；「编辑规则」保存：`routing.save`。
  - 纯前端「推荐预览」：按标题/说明关键词优先于角色，未命中落回默认配置。
- **硬约束**：
  - 权限仅允许 `workspace-write`（允许工作区内修改）与 `read-only`（只读），且实际执行受项目权限上限 `project.permissionMode` 钳制。
  - `approvalsReviewer === 'auto_review'`（「Codex 帮我批准（消耗少量 GPT 额度）」）**仅允许 `adapter === 'codex'` 且 `permissionMode !== 'read-only'`**，否则强制锁定回 `'user'`（「调度审批」）。
  - `isolation`：`inherit`（沿用项目策略）、`worktree`（独立 Git 工作树）、`shared-readonly`（共享只读项目根——仅对普通 `worker`、配置 `read-only`、适配器声明 `read-only`、无角色步骤、非派生/继承且项目根绝对干净时生效，否则自动降级为 `worktree`）。
  - `workdir` 仅接受工作树内存在的相对子目录，拒绝绝对/越界路径及 `.git`/`.ao`。
  - 共享预设仅导出可移植字段，严禁导出密钥、账户、`bin`/`home`、绝对路径。

---

## 8. 运行与额度策略 / 费用预算 / 插件（`desktop/runtime-controls.js`, `desktop/cost-budget.js`, `src/runtime-policy.ts`, `src/cost-budget.ts`, `desktop/renderer.js`）

- **运行与额度策略**（`policy.save`，携带 `expectedRevision`）：
  - 开关：`autoDispatch`、`autoRetry`、`autoMerge`、`autoQualityReview`（注明仅处理启用后的新交付，不授予 Git 合并）、`monitorQuota`。
  - 数值：`lowQuotaPercent`（0–100）、`quotaIntervalMs`（1–86400s）、`drainTimeoutMs`（1–2147483s）、`maxRepairRounds`（1–50）。
  - 选择：`isolation`（`worktree` / `shared-readonly`）；各插件 `harnessLimits`（1–8）。
- **额度受限弹窗**（`quota.claim` 认领后触发）：
  - 显示原因（`RATE_LIMIT` 请求频率受限 / `QUOTA` 可用额度受限）、余量/已用百分比、重置时间。
  - 操作：「换配置接力」、「暂停等待额度恢复」（调 `task.pause` 携带 `expectedRevision` & `expectedRunId`，`stale` 时原地报错 `暂停未执行。工单已变化，请刷新后从工单详情操作。` 且不关闭弹窗）、「稍后处理」。
- **费用预算**（`cost.budget.state` / `cost.budget.save`）：
  - 表单：单工单金额上限 `taskLimit`、项目自然日金额上限 `dailyLimit`、币种 `currency`（3–8 位大写代码，启用任一限额时必填）、自然日时区 `timezone`（IANA 时区，启用 `dailyLimit` 时必填）。
  - 展示：当前工单/自然日累计与剩余、覆盖率（总执行 / 已有费用证据 / 未报告 / 无法计量 / 在途无法计量）、`coverageFrom`、未解决证据 `issues[]`（7 种错误码）、累计来源 `accounts[]`、强制边界声明（「费用治理只阻止后续派发，在途执行可能继续产生费用」）。
  - 损坏态：`report.corrupt` 显示 `费用台账损坏 · 原件已保存，派发暂停`。
  - 操作：「保存费用预算」「关闭全部限额」（保留累计台账）「刷新」。
- **插件与费用**（`desktop/renderer.js:plugins()`）：
  - 展示 `bridge`（费用桥健康 `bridgeHealth`、桥接会话费用、账户余额）、各配置 `usage` / `quota`（实际费用、余额、输入/输出/缓存/推理 Token、窗口已用%/剩余/重置时间）、全局诊断 `warnings`、各插件卡片（状态、费用/额度能力、`diagnostics`、切换按钮「启用/关闭 <插件>」→ `plugins.set`）以及「重新检测插件」→ `plugins.refresh`。

---

## 9. 项目文档 & 外部 AI 咨询（`desktop/documents.js`, `desktop/advisor.js`, `src/documents.ts`, `src/document-jobs.ts`, `src/advisor.ts`）

- **项目文档**：
  - 字段：文件树（Git 跟踪及未跟踪的 `.md/.markdown/.mdown/.mkd`，排除 `.git`/`.ao`/`node_modules`）、正文预览（单文件上限 512 KB，超限显示截断提示）、徽标（`Git 已跟踪`/`未纳入 Git`、更新时间、提交 SHA、文件大小、截断提示）、差异（`working` 工作树未提交变化 / `commit` 最近一次提交 / `untracked` 尚未纳入 Git / `none`）、提交历史（最多 8 条）、关联任务、文档风格（`markdown` 常规 / `microsoft` / `google` / `custom` 自定义模板）。
  - 操作与 API：「刷新」/ 点击文件 → `docs.list`、`docs.read`；「保存风格」 → `docs.settings`（带 `expectedRevision`，`custom` 时模板必填）；「手动更新文档」 → `docs.request`（带 `requestId`）；点击关联任务 → `selectTask`。
  - 硬约束：仅访问项目内真实相对路径 Markdown；默认触发模式为 `milestone`（工单验收且主仓树有变更时入队）。
- **外部 AI 咨询**：
  - 字段：撰写区（`question` ≤8000 字、`target` ≤80 字可选、`files` ≤12 个项目相对路径）；待回填列表 `pending`（含只读完整 `prompt` 及粘贴答复框 ≤60000 字）；历史外部参考（`history` 摘要与 `selected` 完整多版答复 `answers[]`）。状态：`pending`「待回填」、`answered`「已回填」，统一打标「外部参考」。
  - 操作与 API：加载 / 「刷新记录」 / 「查看完整答复」 → `advisor.state`；「创建待回填咨询」 → `advisor.create`（输入签名防重 `requestId`）；「保存为外部参考」 → `advisor.answer`（带 `expectedRevision`、幂等 `requestId`、内容 SHA-256 去重）；「复制全部问题与材料」「复制所选文字」。
  - 硬约束：**纯手动中转**（`invokesModel` / `uploadsFiles` / `readsFileContents` / `acceptsWork` / `mergesGit` 全为 `false`）；路径校验拒绝越界、符号链接、`.git`/`.ao` 及凭据/密钥文件；粘回的答复仅作外部参考，**不能替代验收结论或 Git 合并授权**。

---

## 10. 验收 / 审批语义（`desktop/renderer.js`, `desktop/approval-batch.js`, `desktop/intervention.js`, `src/core.ts`, `src/delivery-policy.ts`）

### A. 工单验收流（`task.review` → `task.verify` / `task.accept`）

1. **版本绑定流程**：
   - 在 `review` 状态点击「查看差异并验收」先调用 `task.review({id})` 取得 `{revision, diff, runId, taskRevision}`（无关联工作树抛错；`shared-readonly` 先核对基线未变）。
   - 弹窗锁定 `revision`、`expectedRunId: review.runId`、`expectedRevision: review.taskRevision ?? task.revision`：
     - 「登记复核通过」 → `task.verify({..., passed:true, summary})`：后端再次执行 `reviewRun(s.root, r)`，若差异 `revision` 已变化则拒绝（`交付差异已变化，请重新复核`）；通过后写 `review.recorded` 事件；若项目策略 `autoMerge === true` 且无 `acceptancePlan`，自动继续调用 `task.accept`。
     - 「通过验收」 → `task.accept({..., summary})`：后端 `checkTaskTarget` 核对 `expectedRevision` 与 `expectedRunId`，任一不匹配返回 `{outcome:'stale', stale:true, reason:'工单或执行已变化，请刷新后重试'}`。
2. **基线变化与证据失效拦截**：
   - `shared-readonly`：若分支切换、HEAD 移动或工作区出现任何暂存/未暂存/未跟踪文件，拒绝验收；禁止存在 `acceptancePlan`、`forkOrigin` 或工作流步骤。
   - 普通交付：若存在 `workflow.quality` 或 `assurance.plan`（角色验收计划），必须满足 `runId`、`revision` 与工作树最新复核完全一致，且 `assertRoleReviews` 验证所需角色（`quality` 仅 `review`，`integrate` 需 `review` + `git`）的最新子 Run `decision === 'pass'`，且 `git` 角色的 `targetHead` 与当前目标分支 `HEAD` 一致；任一漂移立即阻断。
   - 集成失败记入 `integration.blocked` 事件，若有 `plan` 且含冲突关键字则自动创建返工草稿。
3. **快速模式（`fast`）与自动升级规则**（`src/delivery-policy.ts`, `src/core.ts:1049-1067`）：
   - 三档 `deliveryMode`：`fast`（允许跳过独立 LLM 审查与 Git Agent）、`standard`（默认，必须 `llmCodeReview`，风险触发 Git Agent）、`strict`（要求关键里程碑确认/审计）。
   - **派发时升级**：`fast` 若命中 `shared-readonly`、只读配置（`read-only`）或非普通 `worker` 工单，自动升级为 `standard`（`source: 'escalated'`）；已有角色步骤、处于返工中或缺乏有效旧策略快照的既有流程锁定不低于 `standard`（`locked_existing_flow`）。
   - **快速交付门控（`evaluateFastModeGate`）**：仅当同时满足——独立可写普通 `worker`、变更 ≤ 8 文件且 ≤ 250 行且全部在允许范围（`systemScope` / 项目 `allowedPaths`）内、**未命中任何受保护路径**（如权限/凭据/Git 规则/审批核心/IPC 等 `hardPathRules` 或项目 `protectedPaths`）、所有必需检查命令具备**同版同环境同 `acceptanceHash` 的机器实测通过回执**（`task.verify` 人工登记永不作为机器实测复用）、程序化 Git 路由无阻塞与无风险触发时，`allowFast` 才为 `true`。命中 `protected_path` 直接升级为 **`strict`**，其他任一条件失败至少升级为 **`standard`**。

### B. 审批收件箱与批量审批（`desktop/approval-batch.js`, `desktop/intervention.js`）

- **请求聚合与失效判定**：按 `events` 顺序聚合 `approval`/`user_input`/`request.expired` 等事件，并与活跃 Run 的 `run.pendingRequests` 对账（快照优先）。Run 非活跃或 `expired === true` 标为 `Worker 离线 · 审批已失效` / `已失效 · <状态>`；`live === false` 或 `answerable === false` 标为 `Worker 离线`；仅存在于历史事件而不在 `pendingRequests` 中标为 `历史请求 · 当前状态未确认`；核心断连标为 `离线 · 等待核心重新连接`。
- **可批处理边界**：
  - 仅**工具审批请求**（`req.approval === true` 或选项含 `rejected`/`decline`/`allowed-once`/`accept`）且具备明确拒绝选项（`rejected`/`decline`）且无 `state` 警告的项可勾选进入「手动批量拒绝」。
  - **禁止批量放行**：`batchAllowState()` 硬编码返回 `{available: false}`；对 `read-only` Run，单项「允许一次」同样禁用。
  - **勾选锁定指纹（`capture`）**：固定 `runId`、`requestId`、`value` 与请求指纹（`question/choices/tool/command/path/reason/cwd/preview`）。新到达请求不会自动加入选中集。
- **批量执行与 6 种结果状态（`executeRejections`）**：每条执行前重新拉取 `snapshot` 核对 `sameRequest`，单项发送 `run.answer`：
  - `answered`：已拒绝
  - `handled`：已由其他窗口处理或已失效
  - `changed`：编号对应的命令、路径或选项已变化，未答复
  - `expired`：已过期 / 失效
  - `unavailable`：当前不可答复
  - `failed`：失败（**仅 `failed` 项保留勾选**以便重试，其余自动取消勾选）。

### C. 执行记录 / 尝试（`desktop/renderer.js`, `src/store.ts`, `src/core.ts`）

- **Run 字段（`snapshot.runs[]`）**：`id`、`taskId`、`attemptId`、`status`（`starting`/`running`/`waiting_user`/`waiting_input`/`stopping`/`succeeded`/`completed`/`failed`/`cancelled`/`quota_blocked`/`lost`/`stopped`/`interrupted`/`paused`）、`live`（内存是否有活句柄）、`activity`（`{message, at}`）、`profile`（配置快照）、`reportedModel`（会话事件上报模型）、`sessionId`、`candidateSessionId`/`inheritedSessionId`/`formalSessionId`、`resumedFrom`、`cwd`、`workdir`、`branch`、`base`、`target`、`isolation`、`isolationSource`、`isolationReason`、`isolationBase`、`deliveryPolicy`（冻结策略快照）、`commitHash`、`result`、`error`、`startedAt`、`updatedAt`、`nativeTeamTasks`、`pendingRequests`。费用信息聚合在 `task.cost`（按币种汇总、来源、未报告/无法计量次数、单工单上限）与 `cost.budget.state` 中。
- **`.run-select` 选择逻辑**（`desktop/renderer.js:141-149`）：`taskRuns(task.id)` 按 `startedAt` 降序排列；默认选中 `selectedRun || task.followRunId`，未匹配则选 `runs[0]`；当 `runs.length > 1` 时渲染 `<select class="run-select">`，选项文本为 `clock(r.startedAt) + ' · ' + label(r.status) + ' · ' + r.id`，切换后更新 `selectedRun` 并重绘；切换工单时 `selectedRun` 重置为 `undefined`。