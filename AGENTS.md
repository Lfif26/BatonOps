# BatonOps 开发与贡献约定

## 1. 项目结构与代码入口

- `src/`：核心调度服务、审批、状态机、发布编排与 Git 规则。
- `desktop/`：Electron 桌面看板与视图，经由项目服务调用与 CLI 共用的操作。
- `plugins/`：各外部 Harness（如 Codex、DSH 等）的会话、权限与用量适配层。
- `scripts/`：设计令牌检查、便携包构建与开源合规检查脚本。
- `docs/`：[文档导航](docs/README.md)、[快速开始](docs/quickstart.md) 与 [设计系统](docs/design-system.md)。

## 2. 开发环境与测试命令

- 运行环境：Node.js `>= 22.18.0`、Git。
- 全量测试：`npm test`。
- 单文件定向测试：`node --disable-warning=ExperimentalWarning --test --test-concurrency=1 <测试文件>`。
- 设计与合规检查：`node scripts/check-design-tokens.mjs`、`node scripts/check-token-contrast.mjs`、`node scripts/check-oss-readiness.mjs --strict-all --root . --json`。

## 3. 修改范围与兼容性要求

- 每次改动聚焦单一清晰子域，避免把多个相互独立的服务或不变量混入同一变更。
- 涉及状态机、权限校验、旧库迁移或持久化格式时，须保持向后兼容与 fail-closed 语义，补齐对应失败反例测试。
- 严禁随意改动既有内部协议标识、IPC 通道名、CSS 状态类名或受管工具标识（如 `baton_status`、`baton_create_draft`）。

## 4. 权限、数据安全与 Git 操作原则

- 只读流程不得写盘、不得修改 Git 对象库或状态数据库；受限执行环境不得静默提权。
- 严禁向代码、测试或文档中提交个人路径、真实凭据、访问令牌、私钥或真实历史会话标识。
- 所有涉及目标分支写入的发布路径须绑定目标 HEAD 与交付树并保持崩溃可恢复。

## 5. 提交前验证要求

- 运行能证明改动生效的最小定向测试，跨模块改动须补齐边界集成测试。
- 提交前确认 `git diff --check` 无告警，相关测试与合规检查全部通过。
