# BatonOps 第三方组件与归属声明

本清单说明 Windows 便携版中的第三方材料，不为 BatonOps 自有代码指定许可证。

## 完整版和 Lite 均随包提供

[Marked 15.0.12](https://github.com/markedjs/marked/tree/v15.0.12) 是 Markdown 解析器。
版本和来源见 [ES 模块文件头](vendor/marked/marked.esm.js)。
著作权归 MarkedJS、Christopher Jeffrey 等原作者所有，采用 MIT 许可证。
随包保留[许可证原文](vendor/marked/LICENSE.md)，其中还包含 John Gruber 的 Markdown 声明及再分发条件，请一并保留。

## 仅完整版随包提供的桌面运行时

[Electron 45.4.1](https://github.com/electron/electron/releases/tag/v45.4.1)（win32-x64）采用 MIT 许可证。
原作者及许可条款见发行目录 `node_modules/electron/dist/LICENSE`；
Chromium 等组件另有条款，见该目录的 `LICENSES.chromium.html`。再分发运行时请保留这些随附文件。
Lite 不含该运行时，需单独准备。下列登记值对应 `electron.exe` 文件本身，不是下载压缩包的摘要：

- SHA-256：`a547b53fbee4dd4adca1a88e215270d06f7cb1e7d333ee402fb3dd677392a87a`

## 用户自行安装的外部工具

BatonOps 命令行使用 Node.js，仓库操作依赖 Git。按启用的执行适配器另行安装并配置 Codex 或 DSH。
这些独立的 CLI、SDK 和账号不随应用分发，使用时遵守各自的许可与服务条款。
这与 Electron 内嵌的 Node.js 运行时不同。

## 设计与工程参考

桌面工作台的交互设计及任务编排、代码审查、版本控制等工程流程仅参考已有工具的理念和公开实践，
未直接复制其源码。相关产品名称和标识归各自权利人所有，不代表其对 BatonOps 的认可或背书。
