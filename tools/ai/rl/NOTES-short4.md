# NOTES-short4 — 四回合工具房驱动（short4）

`short4` 是在现有真实引擎上挂的 AI 工具房驱动，不是正式游戏模式：真人控制全部经济（买/卖/刷新/升级/装备/摆阵），
驱动只自动答非经济阶段（INFO/BAND/DIY/机变），战斗默认浏览器打，也可由服务端接管跳过；第 4 回合结算后停在 SETTLE，
不进入 R5，不伪造胜利/奖励。启动与边界见 `DESIGN-refactor.md` 的「实施状态」节。

## 控制面

- `GET /__ai/status` 返回 `schema:'sp-ai-status/1'`、`mode:'short4'`、`seed`、`seeds`、`seedCatalog`、`seedLine`、
  `seedSource`，以及
  `live {runId, seed, round, phase, ended, ready, funds, level, upgradePrice, owned}`、`can.skip`（`skipAvailability`
  的同口径对象）、`completed`（R4 完成后 `{reason:'round-limit', afterRound:4, round, phase, at}`）、`lastResult`、
  `outFile`、`errors`。没有进行中的对局时 `live:null`，但 `seed`/`seeds` 仍在。
- `POST /__ai/action` 支持 `skip`、`restart`（可带 `seed`）、`seed`（带 `seed`，等同换种子重开）、`shutdown`（仅脚本/测试）。
- `seeds`/`seedCatalog` 由 `lab/seeds.mjs` 生成：优先读 `tools/ai/rl/seeds-catalog.json`（`order` + `seeds[]`，条目
  `{seed,stage,boss,coreThree,forced:{victory,roundsPassed,lpLeft},bucket,played:{full,short4}}`；缺失时按 `forced`
  推 `bucket`）；文件缺失、写了一半或没有有效条目时退回 `browser-recorder-seeds.json` + `out/human-seeds/seeds-act3.md`
  的旧格式。当前 seed 不在 order 时仍补齐并标 `custom`。status 每次请求重读，所以 catalog 晚出现后不用重启启动器。
- **实时已打叠加**：每次 `loadSeedCatalog()` 都在 catalog 的静态 `played` 上 OR 实时数据：`short4` 从
  `out/short4/runs/*.manifest.json` 的 `stopped/ended` run 取；`full` 从 `out/browser-recorder/**/attempts/` 取
  **未 discarded 且有进度**的 attempt（manifest.counts 的 accepted/retainedSteps/checkpoints/roundFinals 任一 >0；
  running 且无 counts 时看 JSONL 是否已有 accepted intent/checkpoint/成功 rollback）。因此打完 short4 后下一次
  status 轮询就会把该 seed 的 `played.short4` 变成 true，不需要重建 catalog。
- `m.public.aiLab = {schema:'sp-ai-public/1', mode:'short4', actions:['skip','restart','seed']}`；`Short4Dock` 由它显示。
  Recorder 的 `/__rec/status` 保留旧 `seeds`（兼容 CLI/轮转清单），另给 `seedCatalog` 供新筛选 UI 使用。

## Dock

- `public/js/ui/aiLabDock.js` 的 `Short4Dock` 使用通用 `DockFrame`。seed 行有输入框 + 可打种子下拉；上面有四个筛选项：
  模式（整局录制 / short4）、复奏难度（全部 / 胜 / ≥13 / <13 / <10 / <7，按 `bucket`，缺失时由 `forced` 推）、
  已打（全部 / 已打 / 未打，按所选模式的 `played.full` / `played.short4`）、地图 stage（全部 / 各 stage）。
  最终下拉只显示筛选后的种子；下拉项显示 `（已打）/（未打）` 和可选的 `· 复奏胜/负 R14 · stage`。选清单只改输入框，
  点「用这个 seed 开新局」才发 `/__ai/action seed`。筛选逻辑在 `public/js/ui/aiLabSeedFilter.js`，可脱离 Preact 单测。
- Dock 指针/滚动：`DockFrame` 的 `<aside>` 不再设 `pointer-events:none`，`RecorderDock`/`Short4Dock`/`LayoutLabDock`
  共用正常指针；按钮/输入/select/列表上为穿透加的 inline `pointer-events:auto` 已移除。`.testconsole__body` 保留
  `overflow:auto`、`overscroll-behavior:contain` 和打开时的 `min-height:0`/flex 约束（移动端 48vh），默认位置/尺寸未改。
- seed 输入框只在首次拿到状态、或 status 的 seed 真正变化时自动填（记上一次自动值）。用户编辑/清空后不再被轮询覆盖；
  成功开新局后由响应里的 seed 回填。Recorder dock 用同一规则（初始值取 `selectedSeed ?? live.seed ?? seed`）。

## 输出

`tools/ai/rl/out/short4/runs/run-NNN.jsonl` + manifest，schema `sp-ai/1`。行：`run`、`checkpoint`、`intent`、`skip`、
`result`、`stop`、`run-end`（放弃时为 `abandon`）；`stop` 后 manifest status 为 `stopped`，不是胜利结算。
