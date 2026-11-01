# 代码快捷跳转总览

本表是任务入口索引，不复制源码；功能范围见 [README](README.md)，当前工作见 [PLAN](PLAN.md)。符号用于编辑器搜索。

## 按问题定位

| 要处理的问题 | 文件与关键符号 | 联动注意 |
| --- | --- | --- |
| 启动、后台恢复、Service Worker 注册 | [src/main.ts](../../src/main.ts)：`bootstrap`、`visibilitychange` | `tmx_recovery` / `tmx_needs_reload`、`window.__tmx_prevent_reload`；与 App 文件导入流程联动 |
| 页面布局、工程输入、MP3 导入、展示区、评论 | [src/ui/App.ts](../../src/ui/App.ts)：`App`、`_buildLayout`、`_initShowcase`、`_bindGlobalEvents`、`_subscribeStore` | 集中了多个页面功能；工程加载后还通过 `app:project-loaded` 重建面板 |
| 工具栏、播放与导出按钮 | [src/ui/Toolbar.ts](../../src/ui/Toolbar.ts)：`Toolbar._build` | 调用播放控制器与 MP3 导出器 |
| 分区参数与面板交互 | [src/ui/CompartmentPanel.ts](../../src/ui/CompartmentPanel.ts)：`_buildSidebar`、`_subscribeStore`、`_setupRenderer` | UI 修改经 AppStore 进入状态；不要只改控件显示 |
| 分区增删复制、网格状态、事件 | [src/core/AppStore.ts](../../src/core/AppStore.ts)：`appStore`、`updateConfig`、`loadProject`、`subscribe` | 中央状态与事件总线；修改维度时重建网格 |
| 数据类型、事件与音域行数 | [src/core/types.ts](../../src/core/types.ts)：`CompartmentConfig`、`CompartmentState`、`AppEvent`、`NOTE_RANGE_ROWS` | 配置变动需同步考虑序列化、UI、实时音频与导出 |
| 网格数据访问、位图编码 | [src/core/GridModel.ts](../../src/core/GridModel.ts)：`MutableGridModel`；[src/codec/BitmapCodec.ts](../../src/codec/BitmapCodec.ts)：`BitmapCodec` | `grid[col][row]`，不是行优先；第 0 行是最高音 |
| 音高与音域排列 | [src/core/ScaleBuilder.ts](../../src/core/ScaleBuilder.ts)：`getScaleNotes`、`rowToFrequency`、`rowToNoteName` | 网格标签、试听、播放、导出共用音高映射 |
| 接力时序、变速、分区切换 | [src/core/PlaybackController.ts](../../src/core/PlaybackController.ts)：`start`、`stop`、`_tick`、`_switchTo` | 当前使用一个持续的 `scheduleRepeat('16n')`；切分区更新指针与 BPM，避免随意取消再调度引入断续 |
| 实时音频初始化与资源释放 | [src/audio/AudioEngine.ts](../../src/audio/AudioEngine.ts)：`init`、`createPool`、`playColumn`、`disposePool` | 涉及浏览器音频解锁、分区音频池与停止发声 |
| 音色、采样、效果与尾音 | [src/audio/AudioFactory.ts](../../src/audio/AudioFactory.ts)：`buildAudioChain`、`calculateTailSeconds` | 实时播放和离线导出共用工厂；采样位于 `public/samples/` |
| 工程字符串格式 | [src/codec/ProjectSerializer.ts](../../src/codec/ProjectSerializer.ts)：`serialize`、`deserialize`、`VERSION_PREFIX` | 当前实际为 `TMX_v3`，不要照抄文件顶部旧 v2 注释；URL hash 辅助方法存在不代表 UI 已接入分享 |
| MP3 渲染、编码、内嵌状态 | [src/export/Mp3Exporter.ts](../../src/export/Mp3Exporter.ts)：`exportAll`、`_renderCompartment`、`_encodeToMp3`、`extractStateFromMp3` | `exportAll` 当前包含全部分区，不受 `isActive` 过滤；需区分接力播放与导出语义 |
| Canvas 网格与频谱 | [src/renderer/GridRenderer.ts](../../src/renderer/GridRenderer.ts)：`setState`、`markDirty`；[src/renderer/SpectrumVisualizer.ts](../../src/renderer/SpectrumVisualizer.ts)：`SpectrumVisualizer` | 网格交互回调转入 Store；频谱由 App 连接音频节点 |
| 文案、说明、评论开关、样式 | [src/core/i18n.ts](../../src/core/i18n.ts)、[public/lang.json](../../public/lang.json)、[src/main_config.ts](../../src/main_config.ts)、[src/style.css](../../src/style.css) | 说明内容在 `public/description_zh.html` / `description_en.html` |
| 展示音乐索引 | [vite.config.ts](../../vite.config.ts)：`generatePmIndexPlugin`；[generate_pm_index.js](../../generate_pm_index.js) | Vite 构建会扫描 `public/pm` 并写入 `index.json`；普通构建也可能产生索引差异，检查后再处理 |
| PWA 缓存与安装元信息 | [public/sw.js](../../public/sw.js)、[public/manifest.json](../../public/manifest.json) | 网络优先、失败回退已缓存请求；不是完整资源预缓存 |
| 构建、部署与桌面入口 | [package.json](../../package.json)、[vite.config.ts](../../vite.config.ts)、[src-tauri/tauri.conf.json](../../src-tauri/tauri.conf.json)、[src-tauri/src/lib.rs](../../src-tauri/src/lib.rs) | Pages 基路径由 `GITHUB_PAGES` 控制；桌面构建禁令见 README |
| CI 发布 | [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml)、[.github/workflows/tauri-release.yml](../../.github/workflows/tauri-release.yml) | 这里只描述配置，不触发发布；桌面 workflow 也有删除展示音乐的步骤 |

## 主要调用关系

```text
main.bootstrap → App → Toolbar / CompartmentPanel / SpectrumVisualizer
网格、参数操作 → AppStore → 事件订阅 → UI / PlaybackController / 音频更新
PlaybackController → AudioEngine → AudioFactory → Tone.js
工程输入 → ProjectSerializer ↔ BitmapCodec → AppStore.loadProject
MP3 导出 → Mp3Exporter → AudioFactory + ProjectSerializer → lamejs + 内嵌状态
MP3 导入 → extractStateFromMp3 → ProjectSerializer → AppStore + 面板重建
```

## 验证入口

- `npm run dev`：本地交互验证；`npm run build`：TypeScript 与生产构建检查，代码修改后必须执行。
- `package.json` 目前没有统一的 `test` 脚本。根目录 [test_reverb.ts](../../test_reverb.ts) 是单独的音频实验脚本，不是完整自动测试套件。
- 本轮仅抽查入口与主要实现，没有执行构建、浏览器试听或桌面打包。不要把这份索引当作测试报告。
