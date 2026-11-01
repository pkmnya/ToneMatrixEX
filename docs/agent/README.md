# Agent 功能总览与文档约定

状态：协作初稿，等待用户与 Gemini 核对。初稿依据：2026-11-01 的本地代码抽查，未运行应用或验证音频效果。

## 项目定位

ToneMatrixEX 是受 ToneMatrix 启发的网格步进音乐工具，用于快速记录旋律、制作 Motif，并导出音频供后续创作使用。定位依据根目录 [README](../../README.md)，不将其扩展为完整 DAW 视为既定目标。

技术主体是 TypeScript + Vite + Tone.js，界面使用 DOM 与 Canvas；MP3 编码使用 lamejs，评论使用 Waline；另有 Tauri 桌面壳与 GitHub Actions 构建配置。具体版本以依赖文件为准。

## 四份常驻文档

| 文档 | 唯一职责 | 何时更新 |
| --- | --- | --- |
| [README.md](README.md)（本文件） | 功能总览、协作与 docs 约定 | 功能边界或协作规则变化时 |
| [CODEMAP.md](CODEMAP.md) | 按问题快速定位代码入口与关键调用关系 | 文件职责、入口或主要关系变化时 |
| [PLAN.md](PLAN.md) | 已确认工作的当前状态、下一步与验收条件 | 任务状态或确认范围变化时 |
| [DISCUSSIONS.md](DISCUSSIONS.md) | 尚未决定的方案、疑问与待核实信息 | 得到新证据或作出决定时 |

建议阅读顺序：现有 [.agents/AGENTS.md](../../.agents/AGENTS.md) → 本文件 → PLAN → 按需查 CODEMAP / DISCUSSIONS。

## docs 约定

以下是本次初稿采用的最小约定，待双方核对后继续原位完善：

- `docs/agent/` 是多 AI 共用的当前上下文，不是某一个 AI 的操作日志。使用中文说明，保留准确的代码符号与命令。
- 默认只维护这四份文档。其他 `docs/` 内容如有明确用途再讨论添加，不预建版本、会话、模型专属或归档目录。
- 不按版本、日期、每轮对话创建报告、交接副本、总结或快照；不用文档复述 Git diff、提交历史和完整聊天。历史通过 Git 查询，不自动提交。
- 原位更新当前结论；一个事实有一个主要归属，其他文档链接引用。只更新受本次工作影响的内容，不要求每次操作都改四份文档。
- 代码已有实现、运行验证结果、用户确认的计划、AI 建议必须分清。看到代码不代表已验证；建议未经确认不进入已确认开发队列。
- PLAN 只留对当前交接有用的完成结果、有效约束和待办；过时条目直接整理，不累计永久流水账。讨论结案后，把必要结论合入对应文档，删除冗余推演。
- 代码与文档冲突时，功能现状以可核实代码和运行结果为依据并修正文档；需求意图不能由代码反推，回到用户确认。协作规则冲突应明确指出，不静默覆盖。
- 跳转使用仓库相对路径与准确符号，避免维护易过时的行号。不写猜测的完成比例、测试通过记录或历史决策。

## 已有功能（代码可见，未做本轮运行验收）

| 能力 | 当前边界 | 主要入口 |
| --- | --- | --- |
| 网格与分区编辑 | 增加、删除、复制、清空分区；独立列数、BPM、音域、音量与面板宽度 | `AppStore`、`CompartmentPanel`、`GridRenderer` |
| 音域 | pentatonic 16 行、diatonic 24 行、chromatic 32 行；后者实际为低部半音阶与高部自然音组合，不能仅按名字理解 | `types.ts`、`ScaleBuilder.getScaleNotes` |
| 接力播放 | 启用分区按顺序接力，同一时刻一个分区；十六分音符步进，各分区独立 BPM | `PlaybackController` |
| 音色与效果 | 四种波形、钢琴、八音盒；none / sustain / pingpong / chorus / phaser / tremolo | `AudioFactory`、`AudioEngine` |
| 工程编码 | `TMX_v3` 字符串读写、十六进制网格编码；当前解码仅接受 v3 | `ProjectSerializer`、`BitmapCodec` |
| MP3 导出与工程恢复 | 离线渲染、编码并嵌入工程状态；可选文件或拖入带工程状态的 MP3 恢复。不是从任意 MP3 识别音符 | `Mp3Exporter`、`App` |
| 辅助界面 | 中英切换、频谱、作品展示与试听、Waline 评论 | `i18n.ts`、`SpectrumVisualizer`、`App` |
| 安装与恢复 | PWA 安装入口、网络优先缓存；切后台保存会话工程，回前台可能重载恢复，有文件操作豁免标志 | `main.ts`、`public/sw.js`、`App` |
| 发布配置 | GitHub Pages 与 Tauri 桌面构建配置已存在；不代表已验证各平台可用或完整离线可用 | `vite.config.ts`、`src-tauri/`、`.github/workflows/` |

## 执行约束

沿用现有 [.agents/AGENTS.md](../../.agents/AGENTS.md)：修改代码后必须运行 `npm run build`；禁止自动 `git commit`；禁止运行 `npm run build:desktop`，该脚本会删除 `public/pm` 用户音乐目录。

Tauri 配置的 `beforeBuildCommand` 也指向该危险脚本，不能以 `tauri build` 绕过禁令。桌面打包的安全替代方案尚待讨论。本次仅增加文档，不修改脚本或规则文件。

协作时先查看工作区差异，保留其他 AI / 用户正在进行的修改；汇报实际修改、验证结果和剩余问题即可。不要为了记录行为额外生成日志文件。新 agent 不必通读全仓库，按 CODEMAP 定位当前任务相关代码。
