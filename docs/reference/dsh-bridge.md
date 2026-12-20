# DSH 费用桥 v1

SDK worker 在**目标宿主启动时**追加一次性 Cordis overlay。看板由项目后端代理访问，只接收返回的快照。SDK 和已运行的 Desktop 通常是两个进程，互相看不到 Cordis 服务。

```ts
import { createBridgeLaunch, inspectBridge } from '../plugins/dsh-bridge/index.ts'

const launch = await createBridgeLaunch()
// 将 launch.overlay (UTF-8 YAML) 写入本次运行的私有文件。
// 在 dsh --profile sdk 的应用参数前追加 --patch <该文件>，
// 并将 launch.env 合入该子进程环境。保留原有 worker overlay。
const result = await inspectBridge({ ...launch.connection, sessionId })
// result.cost?.amount / result.cost?.currency；result.balance?.amount / result.balance?.currency
// 另行显示 result.warnings
```

宿主环境键为 `ORCHESTRATOR_DSH_BRIDGE_PORT`、`ORCHESTRATOR_DSH_BRIDGE_TOKEN`。连接只留在后端内存中。插件也提供同宿主服务 `ctx.get('orchestratorBridgeV1').inspect({ sessionId })`。省略 sessionId 可单查能力与健康。

结果包含 `version: 1`、`observedAt`、`capabilities`、`health`、`cost`、`balance` 和 `warnings`。HTTP 客户端用 `include=balance` 请求余额，同宿主客户端传 `includeBalance: true`。旧客户端继续收到 `capabilities.balance === false` 和原有费用字段。

- `cost` 为 `null` 或 `{sessionId, amount, currency, source: 'dsh-cost-meter'}`。优先采用上游完整的冻结人民币金额，其次采用账本美元金额；无记录时 cost 为 null。
- `balance` 为 `null` 或 `{amount, currency, fetchedAt, source: 'dsh-cost-meter'}`。金额来自上游 `state.balance.totalBalance`，采集时间为 Unix 毫秒。费用插件返回成功状态、有效时间、有限数值和币种时显示余额，零余额和负数按原值显示。

插件优先调用公开的 `ctx.get('costMeter').getLocalState()`。只有旧版本缺少这个方法时才回退到 `getState()`，两种读取都设有超时。上游返回的账户信息只选取金额、币种、采集时间和来源。

账户可用余额通过 `quota` 事件发送 `{balance, currency, source, fetchedAt}`。会话花费通过 `usage` 事件发送 `{amount, currency, source}`。看板分别显示两项数据和采集时间。缺少同宿主费用服务时显示“未知”。

warnings 每项含 plugin、code、message；面板可直接显示 message。连接失败时 inspectBridge 抛出固定错误，可将此宿主显示为暂不可用；启动阶段可有界重试。
