# 待定讨论规划

这里放尚未确定的约定、需求与问题，不自动构成开发授权。结论确认后原位整理到 [README](README.md)、[CODEMAP](CODEMAP.md) 或 [PLAN](PLAN.md)，不另建决策档案。

## D1：所有 AI 从哪里读到规则？

- 已知：现有规则在 [.agents/AGENTS.md](../../.agents/AGENTS.md)，本次新增四份文档在 `docs/agent/`。不能假定所有 AI 都自动加载 `.agents/AGENTS.md` 或此目录。
- 建议：先通过统一提示词明确阅读顺序；若需要自动发现，再讨论根目录 `AGENTS.md` 作为短入口，仅链接既有规则与本目录，避免复制两套规则。
- 待确认：Gemini 当前实际读取哪个入口？是否需要兼容其已有设置？四份常驻文档的划分与 docs 最小化约定是否清楚？
- 本轮处理：不修改 `.agents/AGENTS.md`，不创建模型专属指令文件；等待互读结果。

## D2：原有任务如何接回？

- 已知：此前主要由 Gemini 开发，本轮代码抽查不能还原需求优先级与历史取舍。
- 需要补充：当前正在解决的问题、用户已经确认但未完成的任务、对后续修改有约束的决策，以及哪些功能已实际验证。
- 建议：由 Gemini 提供一份简短核对汇报，区分代码证据、用户确认和个人建议；用户确认后将有效任务合入 PLAN。不要求恢复所有开发过程。

## D3：桌面打包如何避免删除本地音乐？

- 代码证据：`package.json` 的 `build:desktop` 会删除 `public/pm`；`src-tauri/tauri.conf.json` 的 `beforeBuildCommand` 会调用该脚本。现有 agent 规则明确禁止执行它。
- 待讨论方案：在独立临时目录准备桌面资源，或在打包阶段排除展示音乐；应保留用户源文件，并单独核对离线资源和构建环境变量传递。
- 当前状态：已确认存在脚本风险，尚未决定修复方案或排期。本轮未运行、修改任何打包流程。

## D4：代码现状中需要澄清的小差异

这些是抽查发现的待核实项，不是已确认的故障清单，也不自动进入 PLAN。

| 观察 | 代码证据 | 待核对问题 |
| --- | --- | --- |
| 工程格式注释写 v2，实际只收 v3 | `ProjectSerializer` 顶部注释、`VERSION_PREFIX`、`deserialize` | 仅需改注释，还是仍有旧工程兼容需求？ |
| 列数边界有差异 | `CompartmentPanel._buildSidebar` 为 1–64；`ProjectSerializer.deserialize` 允许至 512 | 是有意保留较大工程导入，还是需要统一边界？ |
| 播放与导出对启用状态的处理不同 | `AppStore.getActiveCompartments`、`PlaybackController` 与 `Mp3Exporter.exportAll` | 导出全部分区是否为用户已确认的设计？先保留现状，不自行改成过滤 |

后续只有获得用户需求或实际复现证据，才决定是否推进。不要为了补齐文档主动扩展为全面代码审计。
