# 在 Windows 打开 DSH 会话

在工单中选择一次执行，点击 **打开会话/记录**。弹窗上方显示原始 DSH session ID，正文只摘出已落盘的用户和助手文字。

| 入口 | 用户操作与结果 |
| --- | --- |
| 在 DSH 原生 Web 续聊 | 适用于已释放的成功、失败或失联执行。点击后，单独的 Chrome 或 Edge 窗口直接显示该次对话，聊天与工具记录由随桌面版安装的官方 DSH Web 提供。后续消息使用原 ID，写回原文件。窗口已打开时可从任务栏切回。结束回合后关闭窗口即可释放会话。 |
| 生成桌面导入 ZIP 并打开目录 | 每次生成一份只含所选会话可见文字的 ZIP。打开 DSH Desktop，在“新建会话”右边点击导入箭头，选择该 ZIP 和目标工作区。若箭头尚未启用，可由用户在“插件 → 更多 → 实验性插件”启用“DeepSeek 会话导入”。导入后的标题含原 ID，桌面为它分配新 ID。重复导入也会生成新 ID。 |
| 已取消或仍在运行的执行 | 可查看和导出文字。取消执行的导入副本标题注明“已取消”。原工单仍为取消状态，同一 ID 的任何在途执行都应阻止原生接管。 |

原生 Web 保留 DSH 日志中的历史、工具事件和工作目录。Web 使用独立的浏览器配置，DSH 的凭据服务沿用该执行配置所指定的登录文件。历史引用的外部附件取决于相应的附件存储。桌面导入使用官方 DeepSeek 导入器支持的 v3 格式，保留提问、答复文字及时间。工具记录可在原生 Web 查看。官方 Web 的“下载 Session 日志”使用另一种 ZIP 格式。

## UI 和 CLI

后端将从本地存储取得的 run 传入以下接口。传入的 active 需要覆盖共享同一 sessionId 的其他在途 run。

```ts
import { getSessionAccess, performSessionAction } from './plugins/dsh/native.ts'

const { mode, description, transcript, actions } = await getSessionAccess(run, projectRoot)
const result = await performSessionAction(run, actions[0].id, projectRoot)
```

只有存在可用动作时才调用第二个函数。桌面复制入口的 action 为 `desktop-import`，返回 `{kind:'folder',path}`，UI 打开此目录。原会话入口为 `native-web`，专用窗口启动后返回 `{kind:'launched'}`。会话缺失、头部身份不符、越出项目范围或不支持的日志格式会返回无动作的访问说明。可以针对旧执行直接生成桌面导入文件：

```powershell
.\ao.cmd history <RunID> --action desktop-import
```

CLI 返回生成目录，选择其中唯一的 `deepseek_data-session-….zip` 文件即可。已释放的执行也可用 `.\ao.cmd history <RunID> --action native-web` 打开原生 Web。界面和 CLI 都不需要传递或显示本地 Web 的登录 URL。

## 存储与独占

Desktop 注册 `dsh://open` 聚焦主窗口；Web 使用自己的本机回环地址和登录会话。

SDK 默认使用 `%LOCALAPPDATA%\AgentOrchestrator\dsh-sdk`。目标文件位于 `sessions\<DSH 编码的绝对工作目录>\<sessionId>\session.v4.jsonl.zstd`。读取时按 cwd 和完整 ID 计算路径，再核对日志头；无需列举用户的会话集合。执行配置指定工作树内子目录时，这里的 cwd 是该次 Run 的实际执行目录；Git 工作树根单独保存，用于交付和归属核对。每次 Web 启动创建一个临时 DSH_HOME，只把所选 ID 的目录联接到原位置。官方持久化层使用原目录内的写锁，看板适配器与 Web 宿主还共用由运行 home 和 session ID 派生的 Windows 命名管道。宿主先取得这把锁，再通过官方 `agents.resume` 接管同一 ID，并把它附到本实例的工作区。端口仅绑定 `127.0.0.1`。

对于新运行，保留默认隔离目录，或用单独的 profile.home 指向专用 home，可以限制独立 worker 和桌面的互相影响。若显式选择桌面实际使用的 home，SDK 和桌面可使用同一份持久化文件，但这会共享会话库和该 home 的其他配置；桌面侧栏还依据工作区登记、会话归属和归档筛选显示会话。选择共享路径本身不保证当前桌面窗口立即出现该执行。专用 Web 和显式桌面导入分别满足原 ID 续聊和常驻侧栏可见两种需要。现有运行遵循创建时保存的 profile。

## 本地测试说明

在项目根目录运行常规合成日志测试（不依赖本机真实历史会话）：

```powershell
node --disable-warning=ExperimentalWarning --test plugins/dsh/native.test.ts
```

如需运行可选的本机浏览器导入与续聊验收，可按实际安装位置显式设置 `DSH_NATIVE_ACCEPT=1`、`DSH_NATIVE_PLAYWRIGHT` 与 `DSH_NATIVE_CHROME` 环境变量；测试不输出消息正文、凭据或登录 URL。
