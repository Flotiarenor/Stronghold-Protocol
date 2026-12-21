# 远程好友采集版（browser-recorder 增补）

> 目标：让不在本机的朋友在**自己的电脑、浏览器**里打 `act3autochess@V3_1_1` / `coop1:ABYSS`（同盟模拟、终极、1 座位、不加 AI）/
> 复奏 `band_bonus`，数据落在**你的机器**上。保留原有录制、回合级回退、digest、resume；只改 `tools/ai/rl/browser-recorder*`
> 并新增 `browser-recorder-seeds.json`、`browser-recorder-control.html`、`browser-recorder-friends.selftest.mjs`、本 NOTES。
> **没有改 `server/**`、`public/**`、模拟器、规则或数据**；没有 git、没有装依赖、没有联网。

## 0. 结论 / 多人方案

- **采用多实例**：一个朋友 = 一个启动器进程（独立 `--port`、`--player`、输出目录、seed 状态、version host 子进程）。
  多个朋友同时打互不干扰；每人一个 URL。没有做「一个 recorder 进程内按房间分发多个玩家」——version host 只有一份
  `SP_REC_OUT`，且 attempt 编号 / sweep / resume 都按目录，单实例单玩家最稳。机器内存够就并行起多个；端口别撞。
- 每个实例默认 `--host 127.0.0.1`（仅本机）。远程要显式 `--host ::`（IPv6 通配，Windows 上同时接 IPv4）或
  `--host 0.0.0.0`（IPv4 通配）。启动器打印 `朋友可达` URL；页面/接口全部使用同源根相对路径（`/__rec/status` 等），
  不再写死 `127.0.0.1`。
- 控制页新增：**重开当前 seed**、**用下一个 seed 开新局**、**从可打种子清单选一个 seed 开新局**、**保存昵称**、
  **刷新状态**、**查看原始状态 JSON**；回合级回退按钮照旧。种子不再只由命令行固定：启动参数、页面、URL 都能选。
- 数据仍在 `tools/ai/rl/out/browser-recorder/...`；用 `--player` 启动时默认按玩家分目录 `players/<player>/`。
  每条记录带 `player`；manifest 另有 `playerId`（浏览器 session 的 playerId）和 `playerName`（游戏内昵称）。

## 1. 怎么启动

```powershell
# 一个朋友（alice），监听所有地址（IPv6 通配；Windows 上 IPv4 也通）
node tools/ai/rl/browser-recorder.mjs --host :: --port 3001 --player alice

# 多个朋友同时打：每人一个进程 + 不同端口 + 不同 --player（默认输出目录随之分开）
node tools/ai/rl/browser-recorder.mjs --host :: --port 3001 --player alice --seeds 1010,1014,1038,1007,1039,1030,1080,1012,1035,1011,1025,1036,1018,1037
node tools/ai/rl/browser-recorder.mjs --host :: --port 3002 --player bob   --seeds 1014,1038,1007,1039,1030,1080,1012,1035,1011,1025,1036,1018,1037,1010
node tools/ai/rl/browser-recorder.mjs --host :: --port 3003 --player carol --seed 1038          # 指定首局，之后固定该 seed（旧的固定行为）

# 仅 IPv4 的机器 / IPv6 不可用时
node tools/ai/rl/browser-recorder.mjs --host 0.0.0.0 --port 3001 --player alice
# 只在同一台机器自己玩（旧行为）
node tools/ai/rl/browser-recorder.mjs --seed 1080
```

参数（`node tools/ai/rl/browser-recorder.mjs --help` 也有）：

| 参数 | 说明 |
|---|---|
| `--host <addr>` | 默认 `127.0.0.1`。远程用 `::`（IPv6 通配，Windows 双栈）或 `0.0.0.0`（IPv4 通配）。 |
| `--port <n>` | 默认 3000。多实例用不同端口。 |
| `--player <nick>` | 玩家标识，1..32 个字母/数字/下划线/连字符/点/空格/间隔号；默认 `friend`。默认输出目录也随之按玩家分开。 |
| `--seeds <csv>` | 可打种子轮转清单，逗号分隔，按顺序。省略 = 读 `browser-recorder-seeds.json` 的 `order`。 |
| `--seed <n>` | 指定第一局的 seed。**同时没给 `--seeds` 时保持旧的固定 seed 行为**（每个新 Match 都用它；旧 selftest 依赖这个）。给了 `--seeds` 时首局用它，之后按清单轮转。省略时按清单轮转。 |
| `--allow-any-seed` | 允许页面/URL 使用清单外的任意 32 位正 seed；默认只接受清单内 + 当前/初始 seed。 |
| `--out <dir>` | 数据目录；省略时见 §4。 |
| `--no-obs` | 不写 obs 编码（仍写 privateView + digest），数据更小。 |
| `--resume-attempt <A> --round <R>` | 原有断点续跑（本地采集用；远程实例一般不用）。仍要求 `--seed` 与旧记录一致或 `--out` 指向旧目录。 |

**朋友访问的 URL**（启动器会打印本机与所有 `朋友可达` 地址；也可用 `ipconfig` / `[ipconfig /all]` 查看）：

- 游戏页：`http://<本机可达 IPv4>:3001/` 或 `http://[<本机全局 IPv6>]:3001/`（URL 里的 IPv6 要方括号）。
- 控制台：`http://<同一可达地址>:3001/__rec/`。
- 也可带参数：`http://<地址>:3001/?player=alice&seed=1014`（在游戏页 URL 上；见 §3/§4 语义）。

`--host ::` 会同时监听 IPv6 与 IPv4（Windows 默认；Linux 若 `net.ipv6.bindv6only=1` 则只 IPv6，IPv4 朋友请另起
`--host 0.0.0.0` 的实例）。`lanUrls` 会跳过 `fe80::` 链路本地地址（浏览器 URL 没有 zone id 用不了）。

## 2. 朋友怎么用

1. 打开你给的**游戏页** URL（例如 `http://192.168.31.4:3001/` 或 `http://[2409:...]:3001/`）。
2. 创建同盟（coop）→ 难度 **终极（ABYSS）** → 只留 **1 个座位**，**不加 AI 队友** → 开始对局。
3. 确认本局信息（`g.infoReady`）→ 选策略 **复奏**（`band_bonus`）→ 第三期接着的「选择自编」按默认确认（`g.diyBring`）。
4. 进入休整期后正常玩（买/卖/刷新/移动/装备/用牌/机变选牌/Ready）。战斗在浏览器里正常打。
5. 另开一个标签页打开**控制台** URL（同地址 + `/__rec/`）：
   - **回合级回退**：列出已到达回合的按钮「回到第 N 回合开始」（只在 PREP / SP_DRAFT 可用，行为同旧版：同 seed 重放前缀 + digest 校验）。
   - **重开当前 seed**：结束当前对局（若在打；结果记 `abandoned`，旧 attempt 保留并 discarded），立刻用**当前 seed** 同一房间开新一局（attempt+1）。
   - **用下一个 seed 开新局**：用轮转清单里当前 seed 的下一个，立刻开新局。
   - **用所选 seed 开新局**：下拉框里选（清单 + 已打/未打 + `seeds-act3.md` 的 stage/boss/复奏胜负），立刻开新局。
   - **保存昵称**：写进之后 attempt 的 manifest 与每一行 JSONL；也可在游戏页 URL 加 `?player=昵称`。
   - **刷新状态 / 原始 JSON**：查看当前 seed、玩家、房间、attempt、分支、回合、阶段、步骤数、checkpoint 列表、上一个 attempt 结果。
6. 输了/打完：不用做别的，在控制台点「重开当前 seed」或选一个 seed 开新局即可（**不需要先回游戏大厅点开始**）；
   如果朋友只是自然结束后想继续，直接点选种子按钮最省事。新局开始后游戏标签页会自动切到新对局；若页面还停在旧结算/旧界面，
   **刷新游戏标签页**（会重连 resync，状态已是新局）。
7. 想换人打：控制台改昵称只影响之后开始的 attempt（manifest/行带新 player）；**数据目录仍是本实例启动时的目录**。
   若要按人分目录，启动时就给 `--player`（见 §4）。

## 3. 种子分配

**2026-12 增补 3 起**默认轮转清单改为**四盟约 35 个**（见 §10；`browser-recorder-seeds.json` 的 `preset:"four-bond"` / `order`）。
下面这段是旧的「莱塔尼亚三核心」预设（现保留在 `threeBondOrder`，可用 `--seeds` 指定）：

- `played`：`1080, 1012, 1035, 1011, 1025, 1036, 1018, 1037`（lead 给的已打 8 个；`1037` 同时出现在未打清单里，这里按已打处理、只保留一次）。
- `untried`：`1010, 1014, 1038, 1007, 1039, 1030`（lead 给的未打）。
- `order`：先未打、再已打 = `1010, 1014, 1038, 1007, 1039, 1030, 1080, 1012, 1035, 1011, 1025, 1036, 1018, 1037`。
- 启动时若 `tools/ai/rl/out/human-seeds/seeds-act3.md` 存在，解析其对照表给清单每项补 `stageId/bossId/forcedResult/forcedRounds/forcedLp`，
  **只用于界面展示**，不参与筛选；文件缺失就只显示 seed 与已打/未打。清单是 lead 指定的，不按真实胜率重筛。

分配规则（一个实例内串行）：

- **轮转**（默认：`--seed` 省略，或同时给了 `--seeds`）：首局用初始 seed（`--seed` 或清单第一个），之后每个**新 Match**
  取 `order` 的下一个（循环）；从页面选的 seed 用完后，下一次自动取它在 `order` 里的下一个。
- **固定**（`--seed` 给定且没给 `--seeds`）：每个新 Match 都用该 seed（旧行为；selftest 依赖）。页面/URL 选的新 seed 会被采用并成为
  之后的固定 seed，直到再改。
- 控制台「重开当前 seed」= 强制用最近一次实际开始的 seed（`activeSeed`）开新局；「用下一个 seed」= 当前 seed 在清单里的下一个；
  「用所选 seed」= 指定清单内 seed（清单外要 `--allow-any-seed`）。
- URL `GET /?seed=1014`（游戏页或任何同源 GET）：只设置「下次 startMatch 用的 seed」，不会自己开局；随后在游戏里按开始，或控制台
  点「重开/换 seed」时生效。**注意**：带 `?seed=` 的 URL 每次刷新都会重新设置它（会钉住下次 seed）；想让它按清单轮转，刷新前去掉 URL 参数。
- `POST /__rec/seed {"seed":N}` 同样只设置 pending（返回 `selectedSeed`）；`POST /__rec/new-match {"seed":N}` / `{"mode":"same"}` /
  `{"mode":"next"}` 才立即开新局。`new-match` 无参数（或空对象）时：优先 pending（URL/seed 接口设的），否则轮转的下一个/固定 seed。

## 4. 玩家标识与数据布局

- `--player alice`：本次启动的 profile 玩家；写在 `<out>/rooms/<房间码>.json`（每次 `startMatch` 之前由启动器写），
  version host 子进程的录制外观创建 attempt 时读它 → manifest 与**每一行** JSONL 的 `player` 字段。
- `playerId` = 浏览器 session 的 `playerId`（随机，`p_xxxxxxxxxx`）；`playerName` = 游戏内座位名（`hello` 的名字）；
  三者都写进 manifest；intent/checkpoint/roundFinal/rollback/abandon 行的 `player` 取昵称。
- 控制台「保存昵称」→ `POST /__rec/player {"player":"bob"}`；或 `GET /?player=bob`。对**之后开始的** attempt 生效（当前对局
  manifest 已在开局时写好，不改）。`player` 只接受 1..32 个字母/数字/`_- . ·` 与空格，其他拒绝（`BAD_MSG`）。
- 默认输出目录（`--out` 省略时）：
  - 给了 `--player`：`tools/ai/rl/out/browser-recorder/players/<player>/`
  - 只给 `--seed`（且没给 `--player`）：`tools/ai/rl/out/browser-recorder/seed-<seed>/`（旧默认）
  - 都没给（轮转）：`tools/ai/rl/out/browser-recorder/players/default/`
- 目录内容：

```
<out>/
  session.json / sessions.jsonl     本次启动：seed/player/seeds/rotation/url/lan/outDir/obs…
  rooms/<CODE>.json                 启动器写的房间映射：{player, playerSource, seed, outDir, at}
  attempts/
    attempt-001.jsonl               一行一个事件（intent/checkpoint/roundFinal/rollback/rollback-failed/abandon/resume）
    attempt-001.manifest.json       {schema,attempt,seed,player,playerId,playerName,playerSource,version,mode,difficulty,modeId,roomCode,matchNo,startedAt,status,discarded,supersededBy,outcome,counts,…}
    attempt-002.jsonl …             每个新 Match（重开/换 seed/自然结束后再开/续跑）= 下一个 attempt；旧 manifest 标 discarded+supersededBy
```

  行格式与 `NOTES-browser-recorder.md` §3 相同（sp-browser/1；intent 有 state/privateView、digest、obs；checkpoint 有 round/phase/digest/summary/state；
  roundFinal/rollback/resume 等照旧），只多了每行 `player`。`new-match` 放弃的当前局写一条 `{kind:"abandon", status:"ok", reason, round, phase}`，
  该 attempt 的 manifest `outcome.reason = "abandoned"`（之后被下一 attempt 标 discarded）。
- 多实例时**每个朋友的 `--out` 必须不同**（给了不同 `--player` 就自动不同；或显式 `--out`）。不要两个进程同时指向同一输出目录：
  attempt 编号用文件独占创建（`wx`）不会撞号，但启动时的 `sweepAttempts` 会把对方的 running manifest 误标 aborted，且 seed 状态各自为政。

## 5. 控制接口

全部同源（`<协议>://<主机>:<端口>` + 路径），页面里用根相对路径，不依赖 127.0.0.1：

| 方法/路径 | 说明 |
|---|---|
| `GET /__rec/`（或 `/__rec`） | 控制页（`browser-recorder-control.html`，含回退/重开/换 seed/昵称/状态） |
| `GET /__rec/status` | JSON：`seed`(当前/上次)、`initialSeed`、`selectedSeed`(pending)、`player`、`version`、`outDir`、`rotation`、`nextSeed`、`seeds[]`、`allowAnySeed`、`room`、`live`(进行中对局 recInfo，含 round/phase/attempt/branch/steps/rounds[])、`last`(最新 manifest 摘要)、`urls{local,control,lan}`、`host`、`resume` |
| `POST /__rec/rollback {"round":N}` | 回合级回退（同旧版；PREP/SP_DRAFT 可用） |
| `POST /__rec/new-match {"mode":"same"}` | 结束当前对局（若有）→ 同 seed 新 attempt 立刻开局 |
| `POST /__rec/new-match {"mode":"next"}` | 下一个清单 seed → 新 attempt 立刻开局 |
| `POST /__rec/new-match {"seed":N}` | 指定 seed（默认须在清单内）→ 新 attempt 立刻开局 |
| `POST /__rec/seed {"seed":N}` | 只设置下次 startMatch 的 seed，不立即开局 |
| `POST /__rec/player {"player":"..."}` | 设置之后 attempt 的昵称 |
| `POST /__rec/shutdown` | 优雅关闭本实例（收尾 manifest） |
| `GET /?player=...&seed=...` | 游戏页静态 HTML，同时设置 pending 玩家/seed（非回环地址同样可用） |

`new-match` 的实际流程：若 room.match 在跑 → `match.recAbandon('restart')`（内部 `inner.finish({victory:false,reason:'abandoned'})`）→
等 lobby `onMatchEnd` 把 `room.match` 清空 → `srv.lobby.start(hostSession)` → 用 wrapper 选好的 seed 新建 Match / 新 attempt →
浏览器收到 `room.state`(inMatch) + `m.public` + `m.private`。自然结束（已 `room.match === null`）的对局直接走 `lobby.start`。
没有房间时返回 `{error:'NO_ROOM',detail:'请先在游戏页创建房间…'}`；没有 host session 返回 `NO_SESSION`。旧对局在 `recAbandon` 后保留并 discarded；
失败（超时/启动被拒）时旧状态尽量保留，控制页显示错误。

## 6. 自测（seed 1010/1014/1038）

```powershell
node tools/ai/rl/browser-recorder-friends.selftest.mjs    # 远程版专用（约 20–40 s；产物 out/browser-recorder-friends-selftest/）
node tools/ai/rl/browser-recorder.selftest.mjs            # 原回退 selftest（仍通过）
node tools/ai/rl/browser-recorder-digest.selftest.mjs     # digest v2 selftest（仍通过）
node tools/ai/rl/browser-recorder-resume.selftest.mjs     # resume selftest（仍通过；见下）
```

远程版 selftest 做了什么（最近一次实跑）：

- spawn `browser-recorder.mjs --host :: --player alice --seeds 1010,1014,1038 --out ... --no-obs`（版本固定 V3_1_1）。
- 用**非回环 IPv4 `26.234.197.234`** 与**非回环 IPv6 `fdfd::1aea:c5ea`** 访问 `/__rec/status`、`/`、`/__rec/`：HTTP 200，
  控制页包含「重开当前 seed」「换 seed」「回到第」「保存昵称」。`ws://<IPv4>:port/ws` 与 `ws://[<IPv6>]:port/ws` 都 hello 成功。
- 用 IPv4 ws 客户端（`test/match/simClient.js` 同 sim 跑战斗）建房/开局：attempt-001 seed 1010、player alice（manifest 与行都有 `player`）、R1 PREP。
- `POST /__rec/new-match {"mode":"same"}`（经 IPv6 地址）→ attempt-002 seed 1010；`{"seed":1014}` → attempt-003 seed 1014；
  `{"mode":"next"}` → attempt-004 seed 1038；每次 `ok`、seed/attempt/player 正确、能继续玩到 R1 PREP（新局 m.public/private 到达）。
- `GET /?seed=1010&player=bob` 后 `POST /__rec/new-match {}` → attempt-005 seed 1010、player bob；
  `POST /__rec/player {"player":"carol"}` 后 `{"mode":"next"}` → attempt-006 seed 1014、player carol。
  manifest-001..005 依次 `discarded:true, supersededBy:next`，attempt-006 是当前保留；清单外 seed 与非法昵称分别被 `BAD_TARGET`/`BAD_MSG` 拒绝。
- 另起 `--host 0.0.0.0 --seed 1080` 实例，用 LAN IPv4 访问 `/` 200、ws hello OK。
- 结果：`FRIENDS SELFTEST OK`，`failures:0`（详见 `out/browser-recorder-friends-selftest/friends-selftest-result.json`）。

原有 selftest 回归：
- `browser-recorder.selftest.mjs`：`SELFTEST OK`（固定 `--seed 1080` 路径不变；rollback/roundFinal/attempt2/3 全过）。
- `browser-recorder-digest.selftest.mjs`：`DIGEST SELFTEST OK`。
- `browser-recorder-resume.selftest.mjs`：`RESUME SELFTEST OK`。注意：它的源夹具目录 `out/browser-recorder/seed-1022/attempts`
  在别人后来的一次续跑后多了 `attempt-004` 且 `attempt-003.manifest` 被标了 discarded；本次把该 selftest 的**夹具复制**改为只复制
  `1..FROM` 的 attempt，并在**副本**里把 FROM 的 manifest 恢复成续跑前状态（源目录一字未动）。不改这一步的话，
  它会在 `failed preflight leaves no attempt-004 behind` / `old attempt not yet superseded` 处因夹具污染而失败（与录制器行为无关）。

## 7. 已知限制 / 网络与安全

- **没有鉴权、没有 HTTPS**：能连到端口的人就能看状态、回退、重开、改昵称、读录制数据。仅发给信任的朋友，用防火墙只放行
  3001 等端口（或 Radmin/ZeroTier/Tailscale 等组网/VPN）；不要在公网无防护暴露。`--host ::` 等于对所有接口开放。
- **IPv6**：需要服务器这台机器有全局/ULA IPv6 且防火墙放行 Node 的入站；朋友也要有 IPv6 出口（家庭宽带/手机热点可能只有 IPv4）。
  URL 用方括号 `http://[2409:...]:3001/`。`fe80::` 链路本地地址清单会跳过。Linux `bindv6only=1` 时 `::` 不接 IPv4，要另起 `0.0.0.0` 实例。
- **IPv4/NAT**：局域网直接可用；公网需要路由器端口转发/虚拟组网；ISP CGNAT 下 IPv4 通常无法被外部主动连入。
- **Windows 防火墙**：首次监听会弹「是否允许 Node.js 通过防火墙」，要勾选专用/公用网络对应项；也可手动建入站规则允许
  `node.exe` 的 TCP 端口。手机上用热点/更换网络后 IP 会变，按启动器新打印的 `朋友可达` 地址为准。
- **多实例**：每实例一个 Node 进程 + 一个 version host 子进程（内存开销随实例数线性增长）；端口、`--player`、输出目录都要不同。
  **不要两个进程共用同一 `--out`**（启动 sweep 会把对方的 running manifest 误标 aborted；attempt 编号虽不会撞但状态会乱）。
  一个实例 = 一个玩家的工作区；多人请多开。没有做单进程多房间分玩家的调度。
- **种子清单是策展的**：`played/untried/order` 来自 lead，1037 按已打处理；`seeds-act3.md` 的 stage/boss/复奏结果是旧 bot 数据，
  只用于展示、可能与真人实际分叉；`--allow-any-seed` 才能选清单外 seed。带 `?seed=` 的 URL 每次刷新会重新钉住 pending。
- **页面重同步**：`new-match` 后新局帧（room.state/m.public/m.private）在协议层已验证会让 ws 客户端进入新局；**真实 Chrome UI 没有
  自动化 e2e**。如果朋友的游戏页没有自动切到新局（或还停在旧结算/旧动画），刷新游戏标签页即可（重连 resync 会拿到新局）。
  旧对局被 `finish` 后服务端会立刻 dispose 其上下文；如果 `recAbandon` 没在 6 s 内完成会报错并尽量保留旧局。
- **回退与目标配置限制同旧版**：仅单个真人、无 AI 队友、`mode_multi_abyss`、V3_1_1；回退只在 PREP/SP_DRAFT；只录玩家座位的
  `g.*`（不录 `b.*` 战斗回报、`room.*`、`room.loadout`/skins/rerollSetup；比赛前大厅的准备也不录）；名称为 `g.autoplay/g.leave/g.test`
  的前缀拒绝回退；boss/最终攻势/隐秘核心的回退未验证，失败会安全保留原局。详见 `NOTES-browser-recorder.md` §7。
- 昵称只是标签、没有认证；无法防朋友伪冒/改昵称。若要保证归属，建议一朋友一实例固定 `--player`，并告知别改控制台昵称。
- 录制数据包含 privateView 与 obs（游戏局面信息），不含系统凭证；仍是游戏数据，按需分享。
- `out/rooms/` 的映射文件每个房间一个小 JSON，不自动清理（`out/attempts` 的 manifest 是主记录）。

## 8. 文件与撤销

| 文件 | 说明 |
|---|---|
| `tools/ai/rl/browser-recorder.mjs` | 启动器：非回环绑定、动态 seed 选择/轮转、玩家 profile、`startMatch` 包装、`/__rec/*` 控制接口（new-match/seed/player）与 `GET /?seed=&player=`、控制页读取 |
| `tools/ai/rl/browser-recorder-match.mjs` | version host 外观：manifest/每行加 `player`（+playerId/playerName/playerSource）、`recAbandon`（finish with reason abandoned）、`recInfo` 带玩家字段；回退/resume 逻辑不变 |
| `tools/ai/rl/browser-recorder-control.html` | 远程控制页（同源相对路径；回退 + 重开/换 seed + 状态 + 昵称） |
| `tools/ai/rl/browser-recorder-seeds.json` | 默认可打种子清单（played/untried/order） |
| `tools/ai/rl/browser-recorder-friends.selftest.mjs` | 远程版 selftest（非回环 IPv4/IPv6、换 seed/重开、玩家标识、0.0.0.0） |
| `tools/ai/rl/out/browser-recorder-friends-selftest/` | 本次 selftest 产物（attempt-001..006 的 jsonl/manifest、rooms/、session(s)、friends-selftest-result.json） |
| `tools/ai/rl/NOTES-friends-collect.md` | 本文件 |
| `tools/ai/rl/browser-recorder-resume.selftest.mjs` | 仅夹具复制健壮性修改（见 §6），不涉及 server |

撤销远程版：把上述新文件/新目录删掉，把 `browser-recorder.mjs` / `browser-recorder-match.mjs` 恢复到增补前版本即可；
`server/**`、`public/**`、其他 lane 的数据从未被改。

## 9. 游戏内悬浮「采集台」dock（2026-12 增补 2）

玩家不再需要开 `/__rec/` 页面或回命令行：**开局后游戏里直接有一个悬浮 dock**。`/__rec/` 页面保留（备用）。

- **文件（以当前代码为准）**：dock 已由共享外壳重构到 `public/js/ui/aiLabDock.js`：`DockFrame` + `RecorderDock` + `LayoutLabDock`
  + 种子筛选（`aiLabSeedFilter.js`）；`public/js/screens/game.js` 导入 `AiLabDock` 并在 `pub.aiLab.mode === 'record'` 或
  `pub.recorder === true`（`allowedMode(pub,'record','recorder')`）时显示「采集台」面板。之前放在 `testConsole.js` 的副本已被这次重构取代
  （`testConsole.js` 只剩 `TestConsole`/`TestMark`）。普通对局不显示、不轮询；`m.public.recorder === true` 仍是显示条件。
  `AiLabDock` 在 GameScreen 里渲染（`active` 参数控制非结算态）；结算/失败画面（`m.public.phase === RESULT`，路由仍是 game）也能显示，
  朋友输了以后可以直接在 dock 里重开/换 seed/从旧 attempt 续跑。若离开了 game 屏（回到房间/大厅）dock 会卸载；用 `/__rec/` 页面或回到 game 屏即可。
- **样子/交互**：收起是一个小按钮「采集」（`data-testid="recorder-dock"`）；点开是半透明测试台样式的卡片（标题「采集台」+ 测试 mark +
  状态摘要）；可按住标题栏或「采集」按钮拖动；位置记在 `localStorage['sp.recorderDockPos']`，开合状态在
  `localStorage['sp.recorderDockOpen']`（与 LayoutLab 的 key 分开）；右键「采集」按钮 = 复位；Escape 收起。默认家与
  LayoutLabDock 相同（测试台右侧、顶栏下、手牌上；≤720px 变顶部 sheet）。`pointer-events` 只让按钮/输入框/下拉/旧 attempt 列表区域可点，
  其余穿透到游戏（棋盘/准备/手牌照常可点）。
- **能做什么**（全部相对同源根路径 fetch，不依赖 127.0.0.1，不需要 `/__rec/` 页面）：
  - 顶部状态：`seed · attempt · 第 R 回合 · phase · 分支 · 步骤`（来自 `/__rec/status.live`）；无进行中对局时显示上一个 attempt。
  - **seed**：数字输入框 + 可打种子清单下拉（`已打/未打`、复奏结果）；「用这个 seed 开新局」→ `POST /__rec/new-match {seed}`。
  - **重开当前 seed** → `POST /__rec/new-match {mode:'same'}`。
  - **回合回退**：按 `status.live.rounds` 列出 R1..Rn 按钮（当前回合标「当前」、机变回合标「机变前」）→ `POST /__rec/rollback {round}`；
    只在 PREP/SP_DRAFT 可用（否则按钮 disabled，提示等回到休整期）。
  - **从旧 attempt 的某回合续跑**：点「从旧 attempt 的回合续跑」展开；按当前 seed（输入框里的 seed）从
    `GET /__rec/attempts` 过滤出旧 attempt（编号、seed、玩家、status、是否旧/胜负），每个 attempt 列出其未丢弃 checkpoint 回合的按钮
    （`R7` 等）；点按钮 → `POST /__rec/resume {attempt, round}`。确认后服务端：同 CLI `--resume-attempt/--round` 的只读 preflight
    （独立子进程重放到目标边界 + digest/checkpoint 比对）→ 结束当前对局（若有，`recAbandon`）→ 用它记录的 seed 与「房间映射里带
    `resume:{attempt,round}`」立刻 `lobby.start` → worker 的录制外观在 `_startResume` 里重放旧 attempt 的保留前缀到目标回合，
    写成一个**新 attempt**（旧 attempt 保留并标 discarded/resumedBy），浏览器收到新局帧继续打。旧 attempt 可以是已 discarded 的、
    已结束的、甚至另一个 seed 的（新局使用旧 attempt 的 seed；dock 的 seed 输入会跟着刷新）。
  - 错误显示在 dock 底部消息里（如 `RESUME_FAILED: no retained checkpoint for round 99` / `NO_ROOM`）。
- **新增/扩展的后端**（都在 `tools/ai/rl`，不改 server）：
  - `GET /__rec/attempts[?seed=N]`：读 `<out>/attempts` 的 manifest + JSONL 中 `kind:"checkpoint"` 且未 discarded 的行，返回
    `{ok, outDir, seed, attempts:[{attempt, seed, player, status, discarded, supersededBy, outcome, rounds:[{round, phase, at, branch, digest?}]}]}`；
    解析结果按文件 `mtime+size` 缓存，避免 dock 轮询读大文件。
  - `POST /__rec/resume {attempt, round}`：`runResumePreflight`（同一个 `browser-recorder-resume-check.mjs` 子进程）→ 设 pendingSeed=旧 seed、
    pendingResume；`startMatch` wrapper 把它写进 `out/rooms/<code>.json` 的 `resume`；worker `browser-recorder-match.mjs` 的构造函数优先读
    房间映射里的 `resume`（否则才是 CLI 环境变量 `SP_REC_RESUME_*`）并调用 `_startResume(..., { runtime:true })`；runtime 失败不会把
    进程的 env-resume 状态标 failed（之后的普通新局仍可用），CLI 续跑行为不变。`recInfo`/manifest 照旧带 `resumedFrom`/`resume`。
  - `status`/`new-match`/`seed`/`player`/`rollback`/`attempts` 均为同源路由，远程 `--host ::` 下一样可用。
- **验证**：`node tools/ai/rl/browser-recorder-dock.selftest.mjs` → `DOCK SELFTEST OK`（failures=0，产物
  `out/browser-recorder-dock-selftest/`）：
  - 客户端收到的 `m.public.recorder === true`（dock 显示条件）。
  - seed 1010 打到 R2（attempt-001）；`GET /__rec/attempts` 列出 attempt-001 且 rounds = `[1(PREP), 2(PREP)]`。
  - `POST /__rec/new-match {seed:1014}` → attempt-002 seed 1014；attempt-001 仍在列表且 `discarded:true`、rounds 仍有 `[1,2]`。
  - `POST /__rec/resume {attempt:1, round:1}` → attempt-003 seed 1010、R1 PREP、`resumedFrom` 正确、manifest.resume.fromAttempt=1/round=1、
    旧 attempt-001 `resumedBy:3`；客户端收到新局帧（private band_bonus）并继续玩到 R2（attempt-003 的 rounds 变 `[1,2]`）。
  - `POST /__rec/resume {attempt:1, round:2}` → attempt-004 seed 1010、R2 PREP；旧 attempt-001 R1 被再次续跑也通过。
  - `POST /__rec/resume {attempt:1, round:99}` → `RESUME_FAILED`（no retained checkpoint for round 99），live 仍 attempt-004，
    不产生 attempt-005。
  - 同时 `node --test test/client-static.test.js`（867 tests）通过；旧 `browser-recorder.selftest`、`browser-recorder-friends.selftest`、
    `browser-recorder-digest.selftest`、`browser-recorder-resume.selftest` 全部仍通过。
- **限制**：
  - dock 是开发者/采集工具，文案是硬编码中文并带 `i18n-ignore`（不走 t() 的玩家界面本地化）。
  - **没有真实 Chrome 的 UI 自动化**：只验证了 `test/client-static.test.js` 静态约束 + ws 协议层（dock 依赖的 status/attempts/new-match/
    rollback/resume 全部走通）；Preact 渲染/点击/拖拽实际效果未在浏览器里自动驱动。若 dock 不出现，先确认 `m.public.recorder === true`
    且游戏在 `GameScreen`；若点了重开/续跑游戏页没有切到新局，刷新游戏标签页。
  - `POST /__rec/resume` 的 preflight 在启动器进程里用 `spawnSync` 跑（旧 attempt 越长越慢，约 1–3 s），期间启动器事件循环被阻塞，
    dock/status 轮询会停顿一下；worker 里还会再重放一次（再约 1–2 s），所以点击到新局出现有几秒延迟。preflight 失败则不动 live。
  - 续跑只接受该 attempt 中**未丢弃**、带 state/digest 的 checkpoint 回合（PREP / SP_DRAFT），且保留前缀不能含 `g.autoplay/g.leave/g.test`；
    与 CLI 版同一套 `inspectResumeSource`/`prepareResumeAttempt` 规则。续跑旧 attempt 会新建一个 attempt（不是同 attempt 的分支回退）；
    同 attempt 内的回合回退仍用 `/__rec/rollback`。
  - `/__rec/attempts` 列出的是**当前实例 outDir** 的 attempt（多朋友多实例各自目录，互不可见；一个实例内换过昵称也都在同目录）。
  - dock 里没有昵称编辑（沿用 `/__rec/` 页面或 URL `?player=` 设置）；换 seed/重开/续跑失败时旧对局尽量保留。

## 10. 双人同房录制 + 四盟约种子预设（2026-12 增补 4）

### 10.1 四盟约种子（默认轮转）

- `tools/ai/rl/browser-recorder-seeds.json` 改为 `preset: "four-bond"`：`order` = 35 个「莱塔尼亚 + 奥术 + 精准 + 远见
  （`lethaniaShip / arcaneShip / preciShip / visiShip`）都未被 ban」的种子（来自 `tools/ai/rl/seeds-catalog.json` 的 70 个
  三条齐种子，逐条按 `drawnBans` 核对过恰好 35 个）：
  `1012,1018,1028,1030,1036,1041,1043,1059,1065,1076,1122,1129,1141,1170,1192,1216,1240,1257,1262,1263,1284,1288,1325,1334,1347,1381,1384,1401,1432,1435,1440,1451,1466,1472,1483`。
- **默认轮转**（不传 `--seed`/`--seeds`）使用这 35 个：首局 `1012`，之后每个新 Match 取下一个。`--seeds <csv>` 可覆盖；
  `--seed <n>` 单独给时仍是旧的固定行为。旧的 14 个三核心种子保留在 `threeBondOrder`（用 `--seeds` 指定它即可）；70 个三核心目录仍在
  `seeds-catalog.json` 供 dock 的筛选/展示（`status.seedCatalog`），但默认轮转不再用它。`played` 取目录的 `played.full`
  （这 35 个里只有 `1012/1018/1036` 是旧单人 coop1 对局打过；仅界面标签，不用于筛选）。
- dock 的种子筛选（模式 whole/short4、复奏难度、已打/未打、地图）来自共享的 `aiLabSeedFilter.js` + `status.seedCatalog`；
  `--seats` 只是启动器的期望人数元数据（默认 1，可传 1..4），**不限制**实际座位数，实际真人座位由谁加入房间决定。

### 10.2 双人同房：怎么启动、怎么进

```powershell
# 房主：一个 recorder 进程 + 一个房间；--seats 2 只是提示（可省）
node tools/ai/rl/browser-recorder.mjs --host :: --port 3001 --player host-nick --seats 2
# （每个对局/每对朋友仍是一个实例；两对朋友请另起 --port 3002 --out .../players/... 的实例）
```

1. 房主打开 `http://<本机可达地址>:3001/`（IPv4 或 `http://[<全局 IPv6>]:3001/`）→ 创建同盟（coop）→ 终极（ABYSS）→ 开始前的房间界面会显示 4 位房间号。
2. 朋友**打开同一个地址**（不是自己的 recorder）→ 在游戏里加入同盟，输入该房间号（`room.join {code}`；UI 的加入同盟/房间号入口）。
   两人都在同一个 `Match`（seat 0 = 房主，seat 1 = 朋友；座位按加入顺序分配），不加 AI。
3. 两人各自等页面加载完版本数据（页面自动 `room.contentReady`）并在房间点「准备」（`room.ready`）；房主点「开始对局」。
4. 对局内按正常流程各自手动操作：两人分别点「确认本局信息」（`g.infoReady`）→ 策略选秀：**同一策略不能重复选**
   （`bandTaken`：复奏 `band_bonus` 只能一个人拿），一人选复奏，另一人选别的（`g.band`）→ 两人分别确认「选择自编」（`g.diyBring`）→
   各自买/卖/刷新/移动/装备/Ready（两人都 Ready 才开战；战斗仍由各自浏览器跑自己的 `b.start` 并回报 `b.result`）。
   机变（第 3/9/11 回合）也是两人各自选（`g.choice`）。两人都会在游戏里看到「采集台」dock（`m.public.recorder === true`）。
5. 回退/重开/换 seed/续跑：任一人的 dock 点按钮（或 `/__rec/*`）作用于这个共享 Match → 双方浏览器都会收到 resync / 新局帧
   （`SessionRuntime.resync` 会遍历所有在线真人；`new-match` 会先把仍在线的队友 lobby `ready` 置回 true，否则 co-op 下房主无法直接重开）。
   队友无需刷新；若他的页面停在旧画面，刷新即可。
6. 若房主误关页面/掉线，房间/对局依赖房主 session；重新连回或重开实例。朋友不应关闭自己的游戏页（否则他的座位没有后续输入）。

### 10.3 数据怎么区分两个人（同一 attempt，按 seat）

- **一次对局 = 一个 attempt（`attempt-NNN.jsonl`），两人都在同一个文件里**；不按玩家拆目录。`manifest` 增加
  `humanCount: 2` 与 `players: [{seat, playerId, playerName, player}]`（按 seat 排序）。`player`（行内）对 1 人时沿用启动器 profile 的
  昵称；对多人时是该行**操作者**的游戏内昵称（`ps.name`），另有 `playerName`（同）、`playerId`（该浏览器 session 的随机 id）、
  `seat`（0/1）。`manifest.player` 仍是启动器 profile（房主昵称）。
- `kind:"intent"` 行：`player/seat/playerId/playerName` 全部是**发出这条 g.* 的玩家**；`state` 是**该玩家意图前的 privateView**
  （`state.playerId === playerId`），`obs` 也是该玩家视角；`round/phase/t/args/digest/deadline` 等照旧。`step` 是两人意图交错后的全局
  保留路径下标（按到达顺序），不按 seat 分开编号。要按人读：`rows.filter(r => r.kind==='intent' && r.accepted && !r.discarded && r.seat===0)`
  （或 `playerId`），各自按 `step` 排序即可；两人的 `state` 各自完整保留，不共享。
- `kind:"checkpoint"`：每个回合边界**每个真人座位各一条**（同一 `(round, phase)`，`seat` 0/1，分别带各自的 `state/digest/summary/deadline`）；
  `canonicalCheckpoints()` 给 UI 的每个回合摘要带 `seats` 与 `digests:[{seat,digest}]`。`roundFinal`（Ready 前的最终盘）也按座位各一条
  （`seat` + `playerId`=该玩家 session id）。
- 回退（`/__rec/rollback`）与续跑（`/__rec/resume`）都把**两人的已确认前缀**按录制顺序重放（按 `row.seat` 找对应座位；
  旧单人数据没有 seat 时退回 playerId / 唯一真人），在目标边界对**每个座位**的 checkpoint 分别校验（全部一致才换实例/才续跑）。
  `digest` 算法不变；coop2 的 INFO_CHECK/BAND_DRAFT/SP_DRAFT/PREP 是**限时阶段**（不是 loneHuman），`deadline` 是墙钟时刻，
  重放比较时把重放快照的 `deadline` 归一成录制行/checkpoint 里记下的 `deadline` 再重算 digest（新行多了 `deadline` 字段；单人未限时阶段是 0，
  完全不受影响）。旧数据/旧 selftest 的算法与兼容分支不变。
- 回退成功时新实例沿用旧实例的 `_battleSeq`（同一 attempt 的 `battlePrefix` 不变），避免回退后客户端战斗 `battleId` 与已结束的旧战斗重复
  （否则浏览器/SimClient 的 battles 表按 id 去重会把新 `b.start` 当重发，永远不回 `b.result`）。
- `--- 读取示例`：
  ```js
  const rows = fs.readFileSync('.../attempts/attempt-001.jsonl','utf8').trim().split('\n').map(JSON.parse);
  const manifest = JSON.parse(fs.readFileSync('.../attempt-001.manifest.json','utf8'));
  const seat0 = rows.filter(r => r.kind==='intent' && r.accepted && !r.discarded && r.seat===0).sort((a,b)=>a.step-b.step);
  const seat1 = rows.filter(r => r.kind==='intent' && r.accepted && !r.discarded && r.seat===1).sort((a,b)=>a.step-b.step);
  const ck = rows.filter(r => r.kind==='checkpoint' && r.round===2); // 每条带 seat、state、digest
  ```
- 多实例仍是「每对朋友一个 recorder 进程/端口/输出目录」；**不要**让两位朋友分别跑各自的 recorder 再以为在联机（那是两个独立 Match）。

### 10.4 验证：`node tools/ai/rl/browser-recorder-coop.selftest.mjs`

最近一次实跑 `COOP SELFTEST OK`（failures=0，产物 `out/browser-recorder-coop-selftest/`，seed 1010/1014，无 obs）：

- 两个 ws 客户端（`HostA` / `GuestB`）连同一 launcher：`room.create` → `room.join {code}` → 两座位 → 两人 contentReady + room.ready → host `room.start`。
- 两人各 `g.infoReady`；策略选秀按 `m.public.draft.turn` 轮流：第一人 `band_bonus`，第二人 `band_high`（替代 band；两人不能重复选同一 band）；
  两人 `g.diyBring []` → R1 PREP。manifest：`humanCount=2`，`players` 两个座位（seat 0 HostA / seat 1 GuestB）。
- 两人各自 buy/move/ready → 两个 SimClient 各自打自己的 `b.start` → R2 PREP。落盘检查：accepted intent **seat 0 = 6 条、seat 1 = 6 条**；
  每行有 `player/seat/playerId/playerName/digest/state`，`state.playerId === playerId`（是该操作者自己的 privateView）；R1、R2 的 checkpoint
  各含 seat 0 与 seat 1 两条（各自 digest/state 不同、shared rngDigest 相同）。`m.public.recorder === true`。
- `POST /__rec/rollback {round:1}`：`ok, digestOk, round:1, phase:'PREP'`（replayMs≈4–6 ms，discardedIntents=6, discardedCheckpoints=4）；
  两个客户端都收到新的 R1 PREP `m.public` 和自己 seat 的 `m.private`，且各自 private（删 playerId 后）与各自 R1 checkpoint 的 `state` 完全相同。
- 两人再打一遍 R1 → R2（回退后继续，battleSeq 修正后 SimClient 正常回报）；`POST /__rec/new-match {seed:1014}` → attempt-002 seed 1014，
  两人都被自动重新 ready、一起走 infoReady/draft/diy → R1 PREP（attempt-001 discarded，attempt-002 `humanCount=2`）。
- `POST /__rec/resume {attempt:1, round:2}` → attempt-003 **seed 1010、R2 PREP、两人都在**，manifest.resume.fromAttempt=1/round=2，
  attempt-003 的 R2 checkpoint 含 seat 0+1，前缀 intent 有 seat 0 与 seat 1 的（prefixSteps=12）；两个客户端都收到 R2 帧。
- 回归：`browser-recorder.selftest.mjs`、`browser-recorder-friends.selftest.mjs`、`browser-recorder-dock.selftest.mjs`、
  `browser-recorder-digest.selftest.mjs`、`browser-recorder-resume.selftest.mjs`、`card-prob.selftest.mjs` 全部仍 OK；
  默认种子探测：不传 `--seed/--seeds` 时 `status.seed=1012`、`rotation=true`、`status.seeds.length=35`、最后 `1483`。

### 10.5 已知限制（双人）

- `--seats` 只是期望/元数据（banner、status、session 里显示）；实际座位数由 lobby 决定。录制/回退/续跑代码对 1–4 个真人、无 AI 的
  `coop:ABYSS + V3_1_1` 都取了通用路径，但 **selftest 只验证了 2 个真人、seed 1010/1014、到 R2**；3/4 人、更深回合未见真机数据。
- coop2 的阶段是限时的：正常手速（selftest 里毫秒级操作）不会触发超时；**若某人让选秀/确认/准备倒计时走完自动托管/自动选**，重放需靠推进虚拟时钟
  触发同样的超时逻辑，未做专门验证（可能 digest 不一致 → 回退安全失败并保留原局）。Boss/最终攻势/隐秘核心（R14/15）与 `UNITE` 等
  阶段的重放一致性也未验证；失败时 `/__rec/rollback` 返回 mismatch 且旧局保留，`/__rec/resume` preflight 报错。
- 双人同房下两人都不能中途离开/掉线（掉线的人后续没有输入；若只剩一人，房间不再符合 2 人录制，回退校验会因座位数不符失败）。
  新-match/resume 会替在线队友把 lobby ready 置 true（仅内存），所以房主可直接重开；正常结束一局后如果房主自己在大厅点开始而队友没重新准备，
  仍按游戏原规则提示未准备（用 dock 的按钮或让队友点准备）。
- `cardprob`（AI 推荐率角标）在多人座位下返回 `{ok:false, reason:'multi-seat'}`（前端隐藏角标）——`/__rec/cardprob` 没带是哪个浏览器，
  不给队友的推荐以免误导；单人不变。
- 续跑要求旧 attempt 与当前房间的**真人座位集合完全相同**（同一组 seat 号，例如都是 0+1）；单人旧数据不能在双人房间续跑，反之亦然。
  续跑的目标 round 需在该 attempt 的保留路径上有每座位未丢弃的 checkpoint（PREP/SP_DRAFT）；`g.autoplay/g.leave/g.test` 前缀拒绝。
- 共享「AI 实验室」dock（`public/js/ui/aiLabDock.js`）是别的 lane 重构后的外壳；本任务只改 `tools/ai/rl`，未再改 `public/js`。
  dock 的种子下拉来自 70 个三核心目录（`status.seedCatalog`）并可筛选；**默认轮转/`--seeds` 未指定时是四盟约 35 个**（`browser-recorder-seeds.json`）。
  若要用「只显示四盟约 35 个」的过滤，等 dock 的 seedCatalog 过滤支持；目前默认轮转与 `status.seeds` 是 35 个。
