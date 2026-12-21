# NOTES-short4 — 四回合工具房驱动（short4）

`short4` 是在现有真实引擎上挂的 AI 工具房驱动，不是正式游戏模式：真人控制全部经济（买/卖/刷新/升级/装备/摆阵），
驱动只自动答非经济阶段（INFO/BAND/DIY/机变），战斗默认浏览器打，也可由服务端接管跳过；第 4 回合结算后停在 SETTLE，
不进入 R5，不伪造胜利/奖励。启动与边界见 `DESIGN-refactor.md` 的「实施状态」节。

## 控制面

- `GET /__ai/status` 返回 `schema:'sp-ai-status/1'`、`mode:'short4'`、`seed`、`seeds`、`seedLine`，以及
  `live {runId, seed, round, phase, ended, ready, funds, level, upgradePrice, owned}`、`can.skip`（`skipAvailability`
  的同口径对象）、`completed`（R4 完成后 `{reason:'round-limit', afterRound:4, round, phase, at}`）、`lastResult`、
  `outFile`、`errors`。没有进行中的对局时 `live:null`，但 `seed`/`seeds` 仍在。
- `POST /__ai/action` 支持 `skip`、`restart`（可带 `seed`）、`seed`（带 `seed`，等同换种子重开）、`shutdown`（仅脚本/测试）。
- `seeds` 由 `lab/seeds.mjs` 生成：顺序/已打未打来自 `browser-recorder-seeds.json`；可选的关卡/首领/复奏结果来自
  `out/human-seeds/seeds-act3.md`（文件不存在时只少展示字段，不影响清单）。当前 seed 不在 order 时仍补齐并标 `custom`。
- `m.public.aiLab = {schema:'sp-ai-public/1', mode:'short4', actions:['skip','restart','seed']}`；`Short4Dock` 由它显示。

## Dock

- `public/js/ui/aiLabDock.js` 的 `Short4Dock` 使用通用 `DockFrame`。seed 行有输入框 + 可打种子下拉；下拉项显示
  `（已打）/（未打）` 和可选的 `· 复奏胜/负 R14`。选清单只改输入框，点「用这个 seed 开新局」才发 `/__ai/action seed`。
- seed 输入框只在首次拿到状态、或 status 的 seed 真正变化时自动填（记上一次自动值）。用户编辑/清空后不再被轮询覆盖；
  成功开新局后由响应里的 seed 回填。Recorder dock 用同一规则（初始值取 `selectedSeed ?? live.seed ?? seed`）。

## 输出

`tools/ai/rl/out/short4/runs/run-NNN.jsonl` + manifest，schema `sp-ai/1`。行：`run`、`checkpoint`、`intent`、`skip`、
`result`、`stop`、`run-end`（放弃时为 `abandon`）；`stop` 后 manifest status 为 `stopped`，不是胜利结算。
