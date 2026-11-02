# 代码快捷跳转总览

本表是任务入口索引，不复制源码；功能范围见 [README](README.md)，当前工作见 [PLAN](PLAN.md)。符号用于编辑器搜索。

## 按问题定位

| 要处理的问题 | 文件与关键符号 | 联动注意 |
| --- | --- | --- |
| 启动、后台恢复、Service Worker 注册 | [src/main.ts](../../src/main.ts)：`bootstrap`；[serviceWorker.ts](../../src/core/serviceWorker.ts)：`registerServiceWorker`；[SessionRecovery.ts](../../src/core/SessionRecovery.ts)：`restore`、`save`、`acceptCurrentProject` | 生产网页版才注册；已错过 load 时仍注册。tmx_session 原子保存工程及草稿；恢复失败保护存储 |
| 原生文件选择 / 取消 | [src/ui/FilePickerGuard.ts](../../src/ui/FilePickerGuard.ts)：`begin`、`end`；`App.isNativeDialogOpen` | change / cancel / focus / 下一次交互结束选择保护；App 在文件读取及加载期间另行保护 |
| 页面布局、工程输入、MP3 导入、展示区、评论 | [src/ui/App.ts](../../src/ui/App.ts)：`loadProject`、`_buildLayout`、`_initShowcase`、`_initWalineObserver`、`_bindGlobalEvents`、`_subscribeStore` | 各入口统一走异步 loadProject，先准备独立面板 / 音频，成功后交换；PROJECT_LOADED 只通知订阅，旧 DOM 自定义重建事件已移除。评论仍先确认覆盖 |
| 展示索引与评论 DOM 边界 | [src/ui/ContentSafety.ts](../../src/ui/ContentSafety.ts)：`parseShowcaseIndex`、`showcaseAudioUrl`、`enhanceProjectCodes` | 文件名不是 HTML 或预编码 URL；两段文件名逐段编码，评论只替换文本节点，确认框设 value |
| 工具栏、播放与导出按钮 | [src/ui/Toolbar.ts](../../src/ui/Toolbar.ts)：`Toolbar._build`、`_exportController` | 导出按钮传 AbortSignal，显示进度 / 取消，销毁时取消；工程编辑无需跟随导出冻结 |
| 分区参数与面板交互 | [src/ui/CompartmentPanel.ts](../../src/ui/CompartmentPanel.ts)：`_buildSidebar`、`_replaceAudio`、`_subscribeStore`、`_setupRenderer` | 音色 / 效果准备成功后才提交 Store；改音域不重建池；destroy 同时清理拖拽、观察器及待完成采样 |
| 分区增删复制、网格状态、事件 | [src/core/AppStore.ts](../../src/core/AppStore.ts)：`appStore`、`updateConfig`、`loadProject`、`subscribe` | 维度改变按原坐标保留左上区域，不按音高迁移；新增 / 复制追加末尾；`COMPARTMENT_REORDERED` 仅定义了事件类型，没有实现排序操作 |
| 数据类型、事件与音域行数 | [src/core/types.ts](../../src/core/types.ts)：`CompartmentConfig`、`CompartmentState`、`AppEvent`、`NOTE_RANGE_ROWS` | 配置变动需同步考虑序列化、UI、实时音频与导出 |
| 网格数据访问、位图编码 | [src/core/GridModel.ts](../../src/core/GridModel.ts)：`GridModel`、`MutableGridModel`；[src/codec/BitmapCodec.ts](../../src/codec/BitmapCodec.ts)：`BitmapCodec` | `GridModel` 的有效 `set` / `toggle` 返回新实例；`MutableGridModel` 提供就地修改辅助，当前 AppStore 也直接修改布尔数组。`grid[col][row]` 为列优先，第 0 行是最高音 |
| 音高与音域排列 | [src/core/ScaleBuilder.ts](../../src/core/ScaleBuilder.ts)：`getScaleNotes`、`rowToFrequency`、`rowToNoteName` | 网格标签、试听、播放、导出共用音高映射 |
| 接力时序、变速、分区切换 | [src/core/PlaybackController.ts](../../src/core/PlaybackController.ts)：`start`、`stop`、`_tick`、`_switchTo`、`_session` | 音频回调推进接力并按音频时间设置 BPM，Draw 只更新画面；会话标识拦截旧调度、旧 Draw 和解锁中的旧 start。切分区保留一个 scheduleRepeat，不取消重建；新会话清除旧的未来 BPM 自动化 |
| 实时音频初始化与资源释放 | [src/audio/AudioEngine.ts](../../src/audio/AudioEngine.ts)：`init`、`recoverAfterBackground`、`createPool`、`replacePool`、`disposePool`、`playColumn`、`setVolume` | replacePool 准备失败保留旧池，取消 / 超时不复活；恢复探测 resume 及实时钟，跳过 OfflineAudioContext。停止的 release / FX 尾音语义保留 |
| 音色、采样、效果与尾音 | [src/audio/AudioFactory.ts](../../src/audio/AudioFactory.ts)：`buildAudioChain`、`calculateTailSeconds` | 第三个参数可显式传 BaseContext；所有链节点共用该 context，PolySynth 用根 context + 嵌套 voice options。采样位于 public/samples |
| 工程字符串格式与资源预算 | [src/codec/ProjectSerializer.ts](../../src/codec/ProjectSerializer.ts)：`deserialize`；[src/core/ProjectLimits.ts](../../src/core/ProjectLimits.ts)：`PROJECT_LIMITS` | v3 严格两轮解析：全部字段 / HEX / 预算校验通过后才解码网格；新导入 ID 隔离旧音频池。AppStore._fitsBudget 约束交互创建和尺寸调整 |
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
- 实际工程格式：`TMX_v3|active,bpm,range,width,wave,volume,panelWidth,fx,HEX|…`。网格每 4 个连续行打包 1 个十六进制字符，列优先；ID、标题与播放游标不持久化，导入重建。严格格式与预算边界见 README；BitmapCodec.decode 自身也拒绝非法位图。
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
- [tests/offline.test.cjs](../../tests/offline.test.cjs)、[tests/content-rendering.test.cjs](../../tests/content-rendering.test.cjs) 覆盖 worker 白名单 / 内容校验 / 配额 / 版本清理 / 子路径 / 存储失败、语言回退、路径规则与按需 rAF；同一 npm test 执行。
- 生产离线验证：先构建（Pages 子路径需 GITHUB_PAGES=true），运行 `node tests/browser/production-server.mjs /ToneMatrixEX/ 4190`（根路径用 `/`），访问打印的检查页。Prepare online 完成后停止服务，再点击离线检查；点击 Open offline app to export 后在顶层实际页面导出。相关 [offline.html](../../tests/browser/offline.html) / [offline.js](../../tests/browser/offline.js) 仅为测试，不进入 dist。
- 归档后 `npm run build` 通过；索引的 39 个展示音乐文件与工厂使用的 26 个音色采样均存在，归档未进入 dist。少量内存检查只覆盖有效网格往返与若干解析边界，不能替代浏览器试听、移动恢复、PWA 离线和桌面打包验收。
