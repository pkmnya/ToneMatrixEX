# 代码快捷跳转总览

本表是任务入口索引，不复制源码；功能范围见 [README](README.md)，当前工作见 [PLAN](PLAN.md)。符号用于编辑器搜索。

## 按问题定位

| 要处理的问题 | 文件与关键符号 | 联动注意 |
| --- | --- | --- |
| 启动、后台恢复、Service Worker 注册 | [src/main.ts](../../src/main.ts)：`bootstrap`；[serviceWorker.ts](../../src/core/serviceWorker.ts)：`registerServiceWorker`；[SessionRecovery.ts](../../src/core/SessionRecovery.ts)：`restore`、`save`、`acceptCurrentProject` | 生产网页版才注册；已错过 load 时仍注册。tmx_session 原子保存工程及草稿；恢复失败保护存储 |
| 原生文件选择 / 取消 | [src/ui/FilePickerGuard.ts](../../src/ui/FilePickerGuard.ts)：`begin`、`end`；`App.isNativeDialogOpen` | change / cancel / focus / 下一次交互结束选择保护；App 在文件读取及加载期间另行保护 |
| 页面布局、工程输入、MP3 导入、展示区、评论、弹窗 | [src/ui/App.ts](../../src/ui/App.ts)：`loadProject`、`_buildLayout`、`_showConfirmModal`、`_showSunoAndStreamModal`、`_showToast`、`_initShowcase`、`_initWalineObserver`、`_bindGlobalEvents`、`_subscribeStore` | 各入口统一走异步 loadProject，先准备独立面板 / 音频，成功后交换；确认框与 Suno/动森工作室使用原生 `<dialog closedby="any">` + Safari 外部点击回退，弹窗内联状态反馈不叠后台 Toast；全局 `Space` 切换播放/停止 |
| 展示索引与评论 DOM 边界 | [src/ui/ContentSafety.ts](../../src/ui/ContentSafety.ts)：`parseShowcaseIndex`、`showcaseAudioUrl`、`enhanceProjectCodes` | 文件名不是 HTML 或预编码 URL；两段文件名逐段编码，评论只替换文本节点，确认框设 value |
| 工具栏、播放与导出按钮 | [src/ui/Toolbar.ts](../../src/ui/Toolbar.ts)：`Toolbar._build`、`_exportController` | 导出按钮传 AbortSignal，显示进度 / 取消，销毁时取消；Toast 通过 `app:toast` 路由到统一无障碍通知区 |
| 分区参数与面板交互 | [src/ui/CompartmentPanel.ts](../../src/ui/CompartmentPanel.ts)：`_buildSidebar`、`_replaceAudio`、`_setKbRec`、`_fillHarmonicPad`、`_subscribeStore`、`_setupRenderer` | 音色 / 效果准备成功后才提交 Store；支持 `-12..+12` 调号、`-2..+2` 八度、32 行 `fullChromatic`、键盘步进录入（跨分区互斥 / `Esc` 退出 / 琥珀游标）与和弦铺底 |
| 分区增删复制、网格状态、事件 | [src/core/AppStore.ts](../../src/core/AppStore.ts)：`appStore`、`updateConfig`、`removeCompartment`、`loadProject`、`subscribe` | 维度改变按原坐标保留左上区域；删除索引 0 分区时自动清除新首格 `isParallel`；新增 / 复制追加末尾 |
| 数据类型、事件与音域行数 | [src/core/types.ts](../../src/core/types.ts)：`CompartmentConfig`、`CompartmentState`、`AppEvent`、`NOTE_RANGE_ROWS` | 配置变动需同步考虑序列化、UI、实时音频、流编译与导出 |
| 网格数据访问、位图编码 | [src/core/GridModel.ts](../../src/core/GridModel.ts)：`GridModel`、`MutableGridModel`；[src/codec/BitmapCodec.ts](../../src/codec/BitmapCodec.ts)：`BitmapCodec` | `GridModel` 的有效 `set` / `toggle` 返回新实例；`MutableGridModel` 提供就地修改辅助，当前 AppStore 也直接修改布尔数组。`grid[col][row]` 为列优先，第 0 行是最高音 |
| 音高与音域排列 | [src/core/ScaleBuilder.ts](../../src/core/ScaleBuilder.ts)：`getScaleNotes`、`rowToMidi`、`rowToFrequency`、`rowToNoteName` | 支持 `transpose`、 `octaveOffset`、`fullChromatic`（32 连续半音高音窗口）与单格 `sharp`（带 512 项缓存）；网格标签、试听、播放、流编译与导出共用 |
| 接力时序、变速、分区切换 | [src/core/PlaybackController.ts](../../src/core/PlaybackController.ts)：`start`、`stop`、`_tickSequential`、`_tickTimeline`、`_switchTo`、`_session` | 支持顺序接力与 `isParallel` 多 BPM 并行组屏障同步；音频回调推进并按音频时间设置 BPM，Draw 只更新画面 |
| 实时音频初始化与资源释放 | [src/audio/AudioEngine.ts](../../src/audio/AudioEngine.ts)：`init`、`recoverAfterBackground`、`createPool`、`replacePool`、`disposePool`、`playColumn`、`setVolume` | replacePool 准备失败保留旧池，取消 / 超时不复活；恢复探测 resume 及实时钟，跳过 OfflineAudioContext。停止的 release / FX 尾音语义保留 |
| 音色、采样、效果与尾音 | [src/audio/AudioFactory.ts](../../src/audio/AudioFactory.ts)：`buildAudioChain`、`calculateTailSeconds` | 第三个参数可显式传 BaseContext；支持 8 音色（含 `noise`/`drum`）与 9 效果（含 `punch`/`drop`/`rise`）。采样位于 public/samples |
| 工程字符串格式与资源预算 | [src/codec/ProjectSerializer.ts](../../src/codec/ProjectSerializer.ts)：`serialize`、`deserialize`；[src/core/ProjectLimits.ts](../../src/core/ProjectLimits.ts)：`PROJECT_LIMITS` | 规范输出 `TMX_v5`（含 `isParallel`、`transpose`、`octaveOffset`、`fullChromatic`、稀疏单格升号 `col-row`），向下兼容 `TMX_v3`/`TMX_v4`；两阶段严格先校验后分配 |
| 顺序流协议、混音器、动森语音与 Suno 参考导出 | [src/stream/TmxStream.ts](../../src/stream/TmxStream.ts)、[src/stream/StreamMixer.ts](../../src/stream/StreamMixer.ts)、[src/stream/Animalese.ts](../../src/stream/Animalese.ts)、[src/export/SunoExporter.ts](../../src/export/SunoExporter.ts) | `TMX_s1\|` 零前瞻顺序二进制流（`CHORD_U64` 防膨胀 + 长音自动回退 `NOTE_LONG`）；固定声部池 `StreamMixer`（4..128 声部，独立 `brownState`，无爆音 ducking 包络，跨 `render()` 复位）；零浏览器 Suno 参考 WAV 与 Prompt 导出 |
| MCP / HTTP API / CLI 本地音频后端 | [server/mcp.mjs](../../server/mcp.mjs)、[server/index.mjs](../../server/index.mjs)、[server/cli.mjs](../../server/cli.mjs)、[src/api/TmxCodecHelper.ts](../../src/api/TmxCodecHelper.ts)、[src/api/AudioRenderEngine.ts](../../src/api/AudioRenderEngine.ts)、[src/api/NoteMapper.ts](../../src/api/NoteMapper.ts) | MCP 提供 `list_audio_capabilities`/`encode_tmx`/`decode_tmx`/`compile_tmx_stream`/`compile_animalese`/`render_stream_mix`/`export_suno_reference`/`render_sfx`/`render_bgm`；HTTP API 同步提供零浏览器 `/api/presets`、`/api/stream/compile`、`/api/animalese`、`/api/suno` 与无头渲染 `/api/render` |
| MP3 渲染、编码、预算 | [src/export/Mp3Exporter.ts](../../src/export/Mp3Exporter.ts)：`createMp3`、`exportAll`、`estimate`、`_renderCompartment`、`_mix`、`_encodeToMp3`；[ExportLimits.ts](../../src/export/ExportLimits.ts) | 固定快照、一次一个任务；先检查时长 / 内存再分配，顺序独立 context 渲染、混叠及分块编码。仍包含全部分区，不受 isActive 过滤 |
| MP3 工程标签与读取边界 | [src/export/ProjectId3.ts](../../src/export/ProjectId3.ts)：`create`、`read`；`Mp3Exporter.extractStateFromMp3` 转发读取 | 新写 v2.3 Latin-1；读取 v2.3 / v2.4 普通 TXXX，兼容旧 v2.3 UTF-8，按 tag / frame 边界及 1 MiB 预算检查；不是全文标记扫描 |
| 导出轻量错误类型 | [src/export/ExportError.ts](../../src/export/ExportError.ts)：`ExportError` | Toolbar 可识别失败原因而不在首屏导入编码器；导出器仍重新导出该类型 |
| Canvas 网格与频谱 | [src/renderer/GridRenderer.ts](../../src/renderer/GridRenderer.ts)：`setState`、`markDirty`、`_geometry`；[SpectrumVisualizer.ts](../../src/renderer/SpectrumVisualizer.ts)：`start`、`stop` | 脏标记最多预约一帧，空闲不循环；几何键变化 / resize 才重算。频谱由 App 在展开并播放时连接 / 运行 |
| 文案、说明、评论开关、样式 | [src/core/i18n.ts](../../src/core/i18n.ts)、[public/lang.json](../../public/lang.json)、[src/main_config.ts](../../src/main_config.ts)、[src/style.css](../../src/style.css) | `tmx_lang` 存语言偏好，切换发 `i18n-change` 并重标分区标题；说明在 `public/description_zh.html` / `description_en.html`。CSS 断点主要为 900 / 768 / 640 / 600px，Canvas 自身以 768px 分支，改移动布局需联查 |
| 展示音乐索引 | [vite.config.ts](../../vite.config.ts)：`generatePmIndexPlugin`；[generate_pm_index.js](../../generate_pm_index.js) | 每个 `public/pm/<folder>/` 下同名 MP3 是灵感原曲，其余为成品；`common` 全为成品。仅网页模式启动 / 构建扫描并写索引；根脚本可用 `node generate_pm_index.js` 手动重建，空目录过滤与插件略有差异 |
| 运行资源基址、语言回退 | [src/core/assets.ts](../../src/core/assets.ts)：`assetUrl`；[i18n.ts](../../src/core/i18n.ts)：`initI18n`；[build/pwa.mjs](../../build/pwa.mjs)：`bundledLanguagePlugin` | lang URL 稳定；虚拟模块读取同一 public/lang.json 打包回退，类型见 src/env.d.ts，无重复翻译源；相对 / Pages 共用基址 |
| PWA 构建清单、缓存与安装元信息 | [build/pwa.mjs](../../build/pwa.mjs)：`pwaPlugin`、`createOfflineBuild`、`isOfflineAsset`；[public/sw.js](../../public/sw.js)、[manifest.json](../../public/manifest.json) | web writeBundle 注入内容哈希 / 预算，模板不改；安装严格校验，已知清单缓存优先。无 pm / 第三方运行缓存，新 worker 等旧标签关闭；缓存所有权协议清理废弃等待版本 |
| 构建、部署与桌面入口 | [package.json](../../package.json)、[vite.config.ts](../../vite.config.ts)：`desktopPublicAssetsPlugin`；[src-tauri/tauri.conf.json](../../src-tauri/tauri.conf.json)、[src-tauri/src/lib.rs](../../src-tauri/src/lib.rs) | desktop mode（或兼容 OFFLINE_BUILD=true）优先于 GITHUB_PAGES：相对 base、关闭默认 public 复制、writeBundle 只复制非 pm 资源；define 的 VITE_DESKTOP_BUILD 控制 AppConfig.enableShowcase |
| CI 发布 | [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml)、[.github/workflows/tauri-release.yml](../../.github/workflows/tauri-release.yml) | npm ci + npm test；日构建按桌面输入过滤，包含依赖锁 / 配置，排除 docs / archive / 纯测试 / pm。本地验证不触发发布 |

## 主要调用关系

```text
main.bootstrap → App → Toolbar / CompartmentPanel / SpectrumVisualizer
网格操作 → AppStore → 事件订阅 → UI
面板参数操作 → AppStore；音色 / 效果 → AudioEngine.replacePool → 准备成功再提交配置；音量直接更新
main → SessionRecovery ↔ App.getCodecDraft / restoreCodecDraft / loadProject + AudioEngine.recoverAfterBackground
AppStore 配置事件 → PlaybackController（启用状态 / 列数；BPM 由下一步读取）
PlaybackController → AudioEngine → AudioFactory → Tone.js
工程输入 → App.loadProject → ProjectSerializer ↔ BitmapCodec → 准备 CompartmentPanel + AudioEngine.whenReady → 成功后 AppStore.loadProject / 交换面板
MP3 导出 → createMp3 → 编码 / 独立工程快照 → estimate → 逐段 OfflineContext + AudioFactory(context) → 混叠 / 分块 PCM → lamejs + ProjectId3 → exportAll 下载
MP3 导入 → extractStateFromMp3 → App.loadProject
```

## 数据与资源边界

- `AppStore` 是单例，真实状态是布尔数组。`GridModel` 虽提供不可变风格 API，目前业务只引入其可变辅助类用于维度转换，不能把应用整体描述成不可变状态架构。
- 新分区默认：16 列、pentatonic、120 BPM、启用、sine、音量 0.8、面板宽 720、无效果。复制保留音乐配置与网格，重新生成 ID / 标题，面板宽恢复默认。
- 实际工程格式：规范输出 `TMX_v5|active,bpm,range,width,wave,volume,panelWidth,fx,isParallel,transpose,octaveOffset,fullChromatic,HEX[,sharps]|…`（完全向下兼容 `TMX_v3` / `TMX_v4` 导入）；另有只读顺序播放二进制协议 `TMX_s1|<base64url>` 用于零前瞻游戏多轨流式解码。网格每 4 个连续行打包 1 个十六进制字符，列优先；ID、标题与播放游标不持久化，导入重建。
- 实时与离线共用 AudioFactory；工厂返回 ready Promise 供导入 / 实时替换等待采样，并清理同步构造失败的部分链。AudioEngine.whenReady 访问池的准备状态，replacePool 管理暂存池 / 取消 / 超时；CompartmentPanel 接受未提交状态。App.destroy 释放观察器、全局事件、试听与频谱等，main 的 HMR dispose 调用它；正常 pagehide 只保存，不销毁 BFCache 页面。其余实时 / 离线调度仍独立；sustain 延长包络释放，不创建额外效果节点。
- MP3 状态存入 ID3 TXXX、description 为 TONEMATRIX_STATE；ProjectId3 只读有边界的普通工程帧，再由 App.loadProject 校验编码。导出预算 / 取消 / 支持范围见 README。工程文本复制 / 粘贴在 App 编码区；Toolbar 按钮为播放、安装、语言、导出及导出期间的取消，旧注释不代表仍有保存 / 加载按钮。
- `public/samples/` 是音色输入，`public/pm/` 是用户作品展示，两者均不当临时文件清理。`musicbox.wav` 是未直接用于当前音高映射的素材，仍保留。README 引用的根目录截图、品牌 SVG 源文件与 Tauri 图标也保留。
- `src-tauri/src/main.rs` → `lib.rs::run` 启动桌面 WebView，`build.rs` 调用 `tauri_build`；目前没有自定义 Rust 业务命令，音频仍由前端处理。依赖锁文件、图标和生成目录不作为业务源码入口。

## 历史实验与模板归档

统一按用途保留在 `archive/`，不复制 Git 历史版本，不参与 TypeScript 主工程或 Vite public 复制。归档内容保持原字节，不能当作当前功能实现或已通过的测试。

| 位置 | 来源与用途 | 使用限制 |
| --- | --- | --- |
| [archive/experiments/test_reverb.ts](../../archive/experiments/test_reverb.ts) | 原根目录 Freeverb 幅度实验；引入于 `b0c1d56` | 未配置独立运行器，依赖 Web Audio；不覆盖现行 AudioFactory，不能当作自动回归测试 |
| [archive/experiments/fx_demo.html](../../archive/experiments/fx_demo.html) | 原 `public/fx_demo.html`；`5e7bb4d` 引入的独立效果试听室 | 依赖 CDN Tone.js 14.8.49，包含现已移除的效果；不再随产品发布，历史地址不再提供该页面 |
| [archive/vite-template/](../../archive/vite-template/) | 初始提交 `9bc8f20` 的 `counter.ts`、`assets/hero.png`、`assets/typescript.svg`、`assets/vite.svg`、`icons.svg` | 全仓引用检查未见业务依赖；仅保留模板参考，不作为品牌素材 |

## 验证入口

- `npm run dev`：本地交互验证；`npm run build`：TypeScript 与生产构建检查，代码修改后必须执行。
- `npm run build:desktop`：安全的桌面前端构建；检查 dist 不含 pm、保留 samples / lang / manifest 等资源、界面不创建试听区，并比较 public/pm 源文件哈希。该命令不执行 Rust 打包；桌面和网页构建共用 dist，最后一次构建决定当前产物类型。
- `npm test`：[tests/project-loading.test.cjs](../../tests/project-loading.test.cjs)，含格式、分配前预算、交互预算、失败清理、超时、并发限制与提交回滚；辅助加载器运行实际 TS 源码并注入边界适配器。历史实验位于上表，不属于自动回归套件。
- 同一 npm test 也执行 [tests/playback.test.cjs](../../tests/playback.test.cjs)：单列 / 不等长接力、变速、延迟 Draw、停止重启、待解锁取消、删分区 / 缩列数与严格零增益。
- [tests/recovery.test.cjs](../../tests/recovery.test.cjs) 与 [tests/lifecycle.test.cjs](../../tests/lifecycle.test.cjs)：会话 / 草稿、旧快照迁移与失败保护、存储异常、健康 / 冻结音频、过期检测、BFCache、文件选择取消、实时替换及拖拽 / 频谱清理。真实浏览器手动回归：修改工程、输入多行草稿、失焦并刷新，核对两者；使采样请求 404 后切换音色，核对旧配置 / 失败提示，再选正常钢琴验证可继续使用。
- [tests/export.test.cjs](../../tests/export.test.cjs) 与 [tests/id3.test.cjs](../../tests/id3.test.cjs)：快照、预算、并发、采样 / 渲染失败清理、取消 / 重试、尾音混叠、PCM、ID3 编码 / 旧文件兼容 / 帧边界 / 截断等；同一 npm test 执行。
- [tests/browser/playback.html](../../tests/browser/playback.html)：启动 npm run dev 后访问 `/tests/browser/playback.html` 并点击 Run checks，验证真实 Tone Transport 时钟及正弦波 / 钢琴离线静音，不向扬声器播放测试音。仅开发环境使用，不随产品发布。
- `npm run test:browser` 启动 [tests/browser/server.mjs](../../tests/browser/server.mjs)，仅监听 127.0.0.1:4184，主动让 musicbox 采样返回 404；访问 [tests/browser/export.html](../../tests/browser/export.html) 点击 Run checks，验证实际 MP3 编码 / 解码、六种效果的 context / 清理、故障后静音播放及取消后重试。也可在此服务执行 playback 页面。测试服务不用于正常八音盒试听；验证文件不进入生产构建。
- 同一开发验证服务可访问 [tests/browser/content.html](../../tests/browser/content.html)，验证实际展示 UI、评论文本 / 行内工程码 / 链接和确认框不会把输入当 HTML。
- [tests/offline.test.cjs](../../tests/offline.test.cjs)、[tests/content-rendering.test.cjs](../../tests/content-rendering.test.cjs)、[tests/api.test.cjs](../../tests/api.test.cjs)、[tests/mcp.test.cjs](../../tests/mcp.test.cjs)、[tests/stream-and-scales.test.cjs](../../tests/stream-and-scales.test.cjs) 覆盖离线缓存、DOM/键盘步进与铺底、NoteMapper/WavEncoder、MCP/HTTP 零浏览器接口、ScaleBuilder/`TMX_v5`/`TMX_s1`/StreamMixer/Animalese/SunoExporter 回归；同一 npm test 执行。
- 生产离线验证：先构建（Pages 子路径需 GITHUB_PAGES=true），运行 `node tests/browser/production-server.mjs /ToneMatrixEX/ 4190`（根路径用 `/`），访问打印的检查页。Prepare online 完成后停止服务，再点击离线检查；点击 Open offline app to export 后在顶层实际页面导出。相关 [offline.html](../../tests/browser/offline.html) / [offline.js](../../tests/browser/offline.js) 仅为测试，不进入 dist。
- 归档后 `npm run build` 通过；索引的 39 个展示音乐文件与工厂使用的 26 个音色采样均存在，归档未进入 dist。少量内存检查只覆盖有效网格往返与若干解析边界，不能替代浏览器试听、移动恢复、PWA 离线和桌面打包验收。
