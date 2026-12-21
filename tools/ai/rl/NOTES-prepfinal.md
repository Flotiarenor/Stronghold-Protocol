# 准备前有效记录（roundFinal）与导出器

> 适用范围：`tools/ai/rl/browser-recorder.mjs` 的固定种子真人录制（`coop1:ABYSS`、第三期 `act3autochess@V3_1_1`、
> 1 个真人座位、不加 AI 队友、复奏 `band_bonus`）。只改了 `tools/ai/rl/` 下的文件，**没有改 `server/**`**。
>
> 玩家原话：「我其实是有那种来回调整的可能的，最好记录那种**点击准备前的有效记录**而不是重复一些。」——
> `g.move`/`g.equip`/`g.buy` 等来回调整的中间 intent 是过程噪声；真正有效的是点 `g.ready`（准备）之前那一版摆好的局面。

## 0. 一句话

- **录制端**：每次 `g.ready { ready: true }` 被引擎接受、且该 intent 的意图前 `state.ready !== true` 时，录制器在
  intent 行之后追加一条派生行 `kind: "roundFinal"`——它就是该回合点击 Ready 之前的最终局面。
- **导出端**：`node tools/ai/rl/export-round-finals.mjs <attempt.jsonl>` 输出每回合恰好一条 JSONL（默认
  `tools/ai/rl/out/browser-recorder/seed-1080/finals.jsonl`）。中间的 `g.move` 等一律不进导出。
- **训练样本 = 每回合一条 `roundFinal`（即 `finals.jsonl` 的一行）**；原始 intent/checkpoint 行仍然保留在 attempt
  JSONL 里，只用于回退重放/审计，不作为训练样本逐条喂给策略。

## 1. 为什么中间 intent 必须保留

1. **回退重放需要**：`rollbackToRound(N)` 用保留路径上 `round < N` 的已接受 `g.*` intent 按顺序重放（`rec.path`），
   并用每回合起点 checkpoint 的 digest 校验；删掉中间 intent 就没法重放，回合级回退会失效。
2. **过程可审计 / 可做行为克隆**：每个 intent 都带意图前完整 `privateView`（`state`）、`obs`、`digest`、`accepted`，
   研究“玩家怎么改摆位”时仍可逐条分析；`roundFinal` 只是在它之上多一层“哪一条才是这个回合的有效终版”的标记。
3. **回退需要标记而不是删除**：回合回退时 `round >= N` 的 intent/checkpoint/roundFinal 标 `discarded:true`
   （保留在文件里），同一回合 un-ready 重新调整后再 Ready 时，旧的 `roundFinal` 标 `superseded:true`。所以原始行只增
   不丢，读方可按标记过滤。

## 2. `roundFinal` 行格式（`attempt-NNN.jsonl` 内，`schema: "sp-browser/1"`）

在 `g.ready` intent 行之后**紧跟着**写一行，同一 attempt/branch：

```json
{
  "schema": "sp-browser/1", "kind": "roundFinal", "attempt": 1, "branch": 0, "seed": 1080,
  "playerId": "p1", "round": 4, "phase": "PREP", "at": 1797801000000,
  "readyStep": 39, "readyDigest": "<g.ready intent 的意图前 digest>",
  "funds": 0, "shopLevel": 2,
  "finalBoard": [
    {"uid":15,"kind":"chess","id":"chess_char_2_07_a","golden":false,"tier":2,"items":[],"count":1,"ownerUid":null,"row":12,"col":4,"dir":"RIGHT"},
    "…"
  ],
  "hand": ["…privateView.hand 原样（含 null 槽）…"],
  "temp": ["…privateView.temp 原样…"],
  "bonds": [{"bondId":"lethaniaShip","count":3,"active":true,"tier":1,"layers":0}, "…"],
  "roundStartRef": {"kind":"checkpoint","round":4,"phase":"PREP","branch":0,"digest":"e7a5973f81…"}
}
```

字段说明：

| 字段 | 含义 |
|---|---|
| `round`, `phase` | 点击 Ready 时的回合/阶段（正常是 `PREP`）。 |
| `readyStep` | 触发它的那条 `g.ready` intent 的 `step`（保留路径下标，与 intent 行一致；回退后新 intent 从截断处继续编号）。 |
| `readyDigest` | 该 `g.ready` intent 的意图前权威状态 digest（= intent 行的 `digest`），可用来反查 intent。 |
| `finalBoard` | **点击 Ready 之前** `privateView.board` 的完整数组：每项含 `uid/kind/id/golden/tier/items/count/ownerUid/row/col/dir`（位置/朝向/装备）。 |
| `hand`, `temp` | `privateView.hand` / `privateView.temp` 原样（保留 null 槽）。 |
| `funds`, `shopLevel` | `privateView.funds` 与 `privateView.shop.level`。 |
| `bonds` | 从 `privateView.bonds` 压出的摘要：每项 `{bondId, count, active, tier, layers}`（含层数 `layers` 与是否激活）。 |
| `roundStartRef` | 该回合**起点** checkpoint 的引用 `{kind, round, phase, branch, digest}`；机变回合（如第 3 回合）指向 `SP_DRAFT` 进场的 checkpoint，其余指向 `PREP` 进场；没有则为 `null`。 |
| `superseded` / `supersededAt` / `supersededByStep` | 仅当同一回合 un-ready 调整后再次 Ready 时，给旧 `roundFinal` 打上；导出只取未被取代的最新一条。 |
| `discarded` / `discardedByRollbackTo` / `discardedAt` | 回合回退到 `N` 时，`round >= N` 的 `roundFinal` 与 intent/checkpoint 一样标记。 |

写入时机（`browser-recorder-match.mjs` 的 `Match.handle` → `AttemptRecorder.recordRoundFinal`）：`g.ready` 的 intent 行
先正常落盘（`accepted:true`，`step` 已分配），随后立即从该 intent 的意图前 `state` 派生 `roundFinal`，不重新读取引擎状态。
以下情况**不写**：

- `g.ready` 被拒（`accepted:false`）；
- `g.ready { ready:false }`（un-ready）；
- 意图前 `state.ready === true` 的重复 Ready（引擎对已 ready 再次 `setReady(true)` 返回 OK 但不改变状态）；
- `state` 快照失败（`stateError`）。

`g.ready` 被接受后引擎不会同步改写这份 `state`，所以 `finalBoard` 就是“点 Ready 那一刻”的 board。manifest 的 `counts`
新增 `roundFinals`（总行数）与 `roundFinalsRetained`（未 discarded/superseded 的行数）；`recInfo().roundFinals` 给出当前
保留数量；`rollback` 事件与返回里新增 `discardedRoundFinals`。

## 3. 导出器用法

```powershell
# 默认输出：…/seed-1080/attempts/attempt-001.jsonl → …/seed-1080/finals.jsonl（覆盖写，先写 tmp 再改名）
node tools/ai/rl/export-round-finals.mjs tools/ai/rl/out/browser-recorder/seed-1080/attempts/attempt-001.jsonl

# 指定输出文件 / 目录（目录下写 finals.jsonl）
node tools/ai/rl/export-round-finals.mjs <attempt.jsonl> --out tools/ai/rl/out/my-session/finals.jsonl
node tools/ai/rl/export-round-finals.mjs <attempt.jsonl> --out tools/ai/rl/out/my-session

# 没有同目录 manifest（或 manifest 没有 seed）时显式给 seed；--out - 把 JSONL 写到 stdout
node tools/ai/rl/export-round-finals.mjs <attempt.jsonl> --seed 1080 --out -
```

- **输入只读**：不改 attempt JSONL，不碰 manifest；读取时若文件在 append / 回退重写中被改动或出现坏行，会短暂重试，
  仍失败则非零退出。建议在录制器空闲或停掉后导出，保证得到某个确定时刻的快照。
- **seed/attempt**：`seed` 取 `--seed` → 同目录 `attempt-NNN.manifest.json` 的 `seed` → `roundFinal.seed`；`attempt` 取行里的
  `attempt`（所有行必须是同一个 attempt）。`--out -` 时不写文件。
- **来源选择**：优先 `kind:"roundFinal"` 中未 `discarded`、未 `superseded` 的行（同一回合多于一条未取代的会直接报错）；
  若某回合没有 `roundFinal`（改动前的旧 attempt 或旧 worker 进程录的），回退为保留路径上的 `g.ready(ready=true)` intent，
  同一回合取最后一条。两种来源**都会**做下面的核对。
- **逐字段核对（不通过即抛错、不写输出）**：用 `readyStep` 找到那条保留的、`accepted` 的 `g.ready` intent，断言
  `finalBoard`、`hand`、`temp`、`funds`、`shopLevel` 与该 intent 的 `state.board/hand/temp/funds/shop.level` 深度相等；
  `bonds` 等于 `state.bonds` 的 `{bondId,count,active,tier,layers}` 投影；`finalBoard` 每项都有 `row/col/dir/items[]`；
  `roundStartRef.digest` 必须能对上一条保留的 checkpoint（同回合、同 phase）。
- 退出码：成功 `0`；参数/校验/读取失败非零，并在 stderr 给出哪一回合、哪条 `readyStep` 不一致。

## 4. 输出格式（`finals.jsonl`，每行一个 JSON）

```json
{"seed":1080,"attempt":1,"round":1,"readyStep":7,"finalBoard":[…2 项…],"hand":[null,…],"temp":[null,…],"funds":0,"shopLevel":1,"bonds":[…],"roundStartRef":{"kind":"checkpoint","round":1,"phase":"PREP","branch":0,"digest":"c44de7a8ec…"}}
{"seed":1080,"attempt":1,"round":2,"readyStep":20,"finalBoard":[…4 项…],"hand":[null,…],"temp":[null,…],"funds":0,"shopLevel":1,"bonds":[…],"roundStartRef":{"kind":"checkpoint","round":2,"phase":"PREP","branch":0,"digest":"78cce1e0f5…"}}
…
```

- **每回合恰好一行**、按 `round` 升序；`readyStep` 互不相同。回合集合 = 当前保留路径上“有被接受的 ready”的回合。
- 不包含任何 `g.move`/`g.buy`/`g.equip` 等中间意图；`finalBoard` 是唯一权威的回合终版，`hand/temp/funds/shopLevel/bonds`
  是同一次 `g.ready` 意图前快照的其余字段。`roundStartRef` 没有对应 checkpoint 时为 `null`（仍输出该键）。
- 一个 `roundFinal` 只对应一个真人座位；**“每回合一条”的约定只在启动器的目标配置（1 个真人座位）下成立**。
  多人座位录制时同一回合会有每个座位的 Ready，导出器会因“同回合多于一条未取代的 roundFinal”而报错，而不是悄悄丢数据。

## 5. 实跑验证（2026-12-21，Node v24.22.3 / Windows 11）

### 5.1 现有 `seed-1080/attempt-001.jsonl`（改动前的旧 worker 录制，文件里没有 `roundFinal` 行 → 走 intent 回退）

该对局是**正在进行的真人示范局**（录制进程在改动前就启动了，旧 worker 不会加载新代码，所以这份 attempt 全程按旧格式写）。
导出时玩家已打到第 5 回合，`export-round-finals.mjs` 实跑输出（R1–R4 是任务要求的验证范围，R5 是当时文件里已有的最新回合）：

```
R1 readyStep=7  board=2 hand=0/10 temp=0/5 funds=0 shopLevel=1 bonds=4  active=-                                        roundStart=PREP@c44de7a8ec
R2 readyStep=20 board=4 hand=0/10 temp=1/5 funds=0 shopLevel=1 bonds=6  active=soloShipT1                             roundStart=PREP@78cce1e0f5
R3 readyStep=29 board=5 hand=0/10 temp=3/5 funds=0 shopLevel=2 bonds=9  active=soloShipT1                             roundStart=SP_DRAFT@097f72b4e7
R4 readyStep=39 board=8 hand=0/10 temp=4/5 funds=0 shopLevel=2 bonds=10 active=lethaniaShipT1                         roundStart=PREP@e7a5973f81
R5 readyStep=49 board=8 hand=3/10 temp=3/5 funds=0 shopLevel=2 bonds=8  active=lethaniaShipT1,miraShipT1              roundStart=PREP@5f5d2d13e9
OK: 5 round(s) -> …/seed-1080/finals.jsonl (seed 1080, attempt 1); finalBoard/hand/temp/funds/shopLevel/bonds all verified against the referenced g.ready intent state
```

另用独立脚本（`node:assert` 的 `deepStrictEqual`）把 `finals.jsonl` 的每一行与 attempt 中 `readyStep` 对应的保留
`g.ready` intent 比对：R1–R5 的 `finalBoard` 与 `state.board`（含 row/col/dir/items）**逐项深度相等**，`hand/temp/funds/
shopLevel/bonds` 亦相等；`roundStartRef` 对上了同回合保留的 checkpoint（R3 是 `SP_DRAFT`，其余 `PREP`）；`round` 无重复。
R4 的 8 个干员（uid→row,col,dir）：`15→12,4,RIGHT / 8→12,5,DOWN / 17→11,4,RIGHT / 4→11,5,RIGHT / 16→11,6,DOWN /
1→10,5,RIGHT / 9→9,4,RIGHT / 11→9,5,DOWN`。这是导出时刻的快照；玩家继续打/回退后请重跑导出器刷新 `finals.jsonl`。

### 5.2 `browser-recorder.selftest.mjs`（新增 [8b] 断言）

```
[8]  intents=26 accepted=26 kept=12 discarded=14 checkpoints=10 rollbacks=4
[8b] roundFinal total=4 retained(rounds)=1,2 discarded(rounds)=2,3; exporter rows=R1:step5 R2:step11 legacyFallbackIdentical=true
[9]  attempt=2 … attempt-001.manifest.discarded=true supersededBy=2
[10] attempt=3 … attempt-002.manifest.discarded=true supersededBy=3
SELFTEST OK … "roundFinals":{"total":4,"retainedRounds":[1,2],"discardedRounds":[2,3],"exportedRounds":[1,2],"legacyFallbackIdentical":true},"ok":true,"failures":0
```

[8b] 断言内容：新录制每次 Ready 写 `roundFinal`，其 `finalBoard/hand/temp/funds/shopLevel/bonds` 与引用 intent 的意图前
`state` 完全一致；`roundStartRef` 对上保留 checkpoint；回退到 R2 后 R2 旧分支的 `roundFinal` 标 `discarded`、R4 回退后
R3 的 `roundFinal` 也标 `discarded`，最终保留 R1、R2 两条；导出器输出恰好 R1、R2 各一条且与 intent 一致；把 `roundFinal`
行全部剥掉后用旧路径推导，输出与用 `roundFinal` 的输出**逐字节相同**（`legacyFallbackIdentical=true`）。

## 6. 训练约定

1. **样本单位 = 一个回合的 `roundFinal`**（`finals.jsonl` 的一行）：状态特征用 `finalBoard/hand/temp/funds/shopLevel/bonds`
   （需要完整 obs / 更多字段时，用 `readyStep` 回 attempt 里找那条 `g.ready` intent 的 `state`/`obs`）。
2. **不要把中间 `g.move` 等 intent 当作独立训练样本逐条监督**——它们是玩家反复调整的过程噪声；同一条 `roundFinal`
   对应的意图前 `g.ready` 行才是“以这个最终局面提交”的动作。
3. 需要做回退/重放、动作合法性分析、或行为克隆逐步轨迹时，仍读原始 attempt 的 intent/checkpoint（按 `accepted &&
   !discarded`、`step` 连续过滤），`roundFinal` 不替代它们。
4. 一个 attempt 只取当前保留分支：`finals.jsonl` 已按 `discarded/superseded` 过滤；若要跨 attempt 合并，用 manifest
   `discarded:false` 的 attempt（旧 attempt 的 `roundFinal` 行没有 `discarded` 字段，因为新 attempt 不会回写旧 JSONL）。

## 7. 已知限制

- **改动前已启动的录制 worker 不会热更新**：它录的 attempt 没有 `roundFinal` 行；只有重启 `browser-recorder.mjs`
  （新 attempt、新 worker）后才会写。旧 attempt 用导出器的 intent 回退路径照样能导出（已用 seed-1080 验证）。
- `roundFinal` 是 `g.ready` intent 意图前 `state` 的派生副本（不重新查询引擎，避免 Ready 后状态已推进）；若 intent 行
  `state` 快照失败则不会写 `roundFinal`（该回合导出器会走 intent 回退，若 intent 也无 state 则跳过该回合）。
- 只对 `g.ready` 且 `ready` 为真的被接受意图生成；`g.ready {ready:false}` 不生成，但它是触发 supersede 的前提——
  实际是否 supersede 由“写新 roundFinal 时把同回合同座位的旧行标 superseded”决定。
- “每回合恰好一条”面向单真人座位的目标配置（`coop1:ABYSS`、`act3autochess@V3_1_1`、无 AI 队友）；多真人座位同一回合会有
  多条（每座位一条），导出器会显式报错。
- `bonds` 是摘要（5 个字段），不含 `thresholds/countsHand`；需要完整 bonds 时看 `g.ready` intent 的 `state.bonds`。
- 导出器读取的是文件某一时刻的快照，不监听追加；真人局仍在进行时请重跑以拿到最新回合。`finalBoard` 只覆盖
  `state.board`（玩家棋盘），`shop` 只取 `level`；需要商店槽位/刷新序列等请回 `state`。
- 未改 `server/**`、未做 git、未装依赖、未联网。
