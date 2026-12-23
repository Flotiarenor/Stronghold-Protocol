# layout_min：最小纯 RL 全盘布局原型

本目录是仓库内的最小布局策略原型。它只使用仓库精确的 `rl-layout-env.mjs` 回放和 preview Battle；不改 `server/sim/` 或战斗规则。输出写到被 `tools/ai/rl/.gitignore` 忽略的 `tools/ai/rl/out/layout-min/`。

## 文件

- `serve_min.mjs`：本地精简快照 worker。状态回放到按下 Ready 后、战斗前的精确 `Match/PlayerState`；读 `ps.bonds` 的层数/人数/档位，用 `pieceBonds()` 计算装备后的有效盟约（含变形同构体），容量用 `deployCap`（8/9）。另提供真实 `rollout`。
- `target_layer_sources.json`：从 10 条重建记录的 `layerByBond` 归因得到的“目标盟约层数来源位”（莱塔尼亚/精准/奥术/远见）。这是观测功能先验，不是完整规则推导；未出现的干员为全 0。
- `py/min_env.py`：异步 worker 客户端。
- `py/min_model.py`：小型全盘自回归策略。
- `py/min_rl.py`：纯 REINFORCE/组内 baseline 训练。
- `py/eval_min.py`：保存权重后的逐盟约精确评估。

## 状态与动作

每个候选干员只给 21 维离散功能位：

- 阻挡 1/2/3；
- 对当前威胁档的可承受粗分（小怪/普通/精英/Boss）；
- 基础对空、是否治疗位；
- 4 类范围；
- 4 条目标盟约的有效成员位（自身 ∪ 装备授予）；
- 4 条目标盟约的层数来源位。

不进网络：基础 DPS、HP/DEF/RES 原始数值、费用、部署时间、干员 ID、技能/天赋/特质/装备 ID token、状态编号 embedding。

全局给回合、LP、容量、人数、波次汇总；4 条目标盟约 token 给精确层数、距下一档差值、当前档位、有效成员数、距下一档人数差；36 个格 token 给静态坐标和可部署统计。当前还没有每回合威胁场/远程暴露场，这是已知缺口。

网络：`d=48`、2 层 Transformer encoder、4 头、FFN96、总计 **80,353 参数**。策略按干员顺序自回归，每步在“板凳 / 36 格×4 朝向”中选，带合法格、占用和容量 mask；不是从人类盘改一步。value 头辅助预测终局奖励，用于稳定价值和以后搜索，不参与组内 advantage 的 baseline（advantage 用同状态 K 个布局的组内标准化 reward）。

## 已跑实验

### 1. 早期多状态纯 RL（leaks only）

训练 seed1011 R2–R7（6 状态），留出 seed1012 R3/R5/R7。300 iter、K16、6 workers、28,800 条 rollout、257s。

- 训练初始采样平均漏：4.69 / 5.50 / 4.00 / 3.25 / 2.69 / 3.69。
- 最终贪心漏：训练 6 个状态全部 **0**；留出 R3/R5/R7 = **1 / 0 / 0**（人类皆 0）。
- 留出 50/100/150/200/250/300 iter 的漏怪总数波动明显（1→15→10→16→0→1），未稳定超过人类。
- 目标盟约叠层在这一批几乎为 0，奖励也没叠层项，所以没有叠层能力。精确逐盟约评估见 `out/min-rl-r2-r7-eval-detail.json`：留出人类目标层 0/2/8，策略 0/0/0。

### 2. 中后期目标叠层（leaks + target layers）

训练 seed1011 R8/R9/R10（3 状态），留出 seed1012 R8/R9/R10。300 iter、K32、6 workers、28,800 条 rollout、450s。

奖励：`-1000*leaks -5*unfinished + 1.0 * target_layer_gain`，target 只算莱塔尼亚/精准/奥术/远见四类。非目标（灵巧/奇迹等）不计分。

最终贪心（训练 / 留出，leaks / 目标层数）：

| 状态 | 人类 | 模型 |
|---|---|---|
| train 1011 R8 | 5 / 0 | 7 / 0 |
| train 1011 R9 | 0 / 32 | **0 / 32** |
| train 1011 R10 | 0 / 52 | 4 / **56** |
| holdout 1012 R8 | 2 / 13 | 10 / 11 |
| holdout 1012 R9 | 0 / 28 | 0 / 8 |
| holdout 1012 R10 | 0 / 28 | 7 / 16 |

训练中 R9 的目标层从随机 17.5 提升到 32（与人类持平）；R10 从 19.8 提升到 56（超过人类层数）但仍漏 4。留出集没有稳定泛化：R9 能清场但目标层数仅 8；R8/R10 既漏怪又低于人类叠层。说明目标层信号能让模型学会叠层的部分行为，但当前数据/训练还远未达到“既清场又叠层”的留出泛化。

## 下一轮应做什么

1. 扩到 R10–R13（目标层主要在那里），加更多 seeds 作训练，不同 seeds 做留出。
2. 加每回合每格的威胁场/远程暴露特征；当前格 token 只有静态统计。
3. 把有效盟约成员/关键凑档（含变形同构体、8/9 容量）作为显式派生特征；现在状态能算但未完整进入网络目标/奖励。
4. 对目标盟约用逐盟约辅助头或按盟约归一后的 target reward；评估必须同时报 leaks 和四类目标层数。
5. 只有留出集稳定超过人类后再谈更大网络/搜索标签；目前 80k 小模型已显示策略梯度真实有效。


## 56 层实例（seed1011 R10，训练 idx2）

`min-rl-layer-r8-r10.pt` 贪心策略（原图 act3autochess_m10）：

| 行 | 列 | 朝向 | 干员 |
|---:|---:|---|---|
| 11 | 3 | RIGHT | 折光（精锐） |
| 11 | 4 | RIGHT | 车尔尼 |
| 11 | 5 | RIGHT | 霍尔海雅（精锐） |
| 11 | 6 | RIGHT | 薇薇安娜 |
| 10 | 3 | RIGHT | 纯烬艾雅法拉 |
| 10 | 7 | RIGHT | 空弦 |
| 9 | 3 | RIGHT | 薇薇安娜 |
| 9 | 4 | RIGHT | 车尔尼 |

目标层数增量：奥术 16 + 精准 16 + 莱塔尼亚 24 = **56**（另有 4 leaks、13/17 killed）。同状态人类布局 64 层（目标 52 + 灵巧6 + 奇迹6）、0 leaks。模型布局有两份车尔尼、两份薇薇安娜；它们各自作为独立身体/叠层源，但同角色对“不同成员人数”只计一次。

## 换敌人 / 换地图的零样本反事实

脚本：`serve_variants.mjs` + `py/generalize_min.py`；固定 1011 R10 的干员、等级、装备、层数、回合、LP，不改其它状态；只改波次/关卡。换敌人使用 seed1036 R10 的波次（同回合不同敌群）。换地图用 stage act3autochess_m06，并按新地形重算合法格、清掉原图召唤物/棋子落点缓存。结果 `out/layout-min/generalization-r10-56.json`：

| 变体 | 地图 | 敌波 | 策略重新布局 leaks / 目标层数 | 原 56 层布局 leaks | 原人类布局 leaks |
|---|---|---|---|---:|---:|
| original | m10 | 1011 R10 | 4 / 56 | 4 | 0 |
| enemy_only | m10 | 1036 R10 | **10 / 62** | 10 | **0** |
| map_only | m06 | 1011 R10 | **14 / 16** | n/a（原坐标不保证合法） | n/a |
| both | m06 | 1036 R10 | **22 / 34** | n/a | n/a |

读法：同一张图只换敌人，人类原布局仍 0 leaks，说明这套阵容能打；但模型重新布局仍漏 10，且与原 56 层布局结果相同（没适应敌人）。换图后掉到 14 漏/16 层；两者都换 22 漏/34 层。**当前权重没有换敌人/换地图的零样本泛化。** 地图变体没有合法的人类布局基线（原图坐标不保证新图合法），所以 map_only/both 的“14/22 漏”只作为模型退化证据，不能直接和人类比。

下一步若要泛化：先做同图敌群数据增强（换 wave.spawns）再测；地图泛化需要训练时纳入多张地图，并补地图/威胁场特征（当前 tile embedding 是按坐标 ID 学的，无法识别不同地图）。


## 存档一步出图

`py/inspect_policy.py` 读取 checkpoint，启动一个精确状态 worker，对指定状态做 greedy 布局、跑精确战斗，并输出：

- `--out-json`：完整布局/UID/朝向/逐盟约层数/人机对比；
- `--out-png`：真实棋盘坐标 + 仓库头像素材的布局图（1600×900）。

56 层实例命令（Pillow 若不在 RL venv 中，用 `--pil-site` 指向带 Pillow 的 site-packages；本机为 DSH 运行时）：

```powershell
python tools/ai/rl/layout_min/py/inspect_policy.py `
  --ckpt tools/ai/rl/out/layout-min/min-rl-layer-r8-r10.pt `
  --seeds 1011 --rounds 10 --state 0 `
  --out-png tools/ai/rl/out/layout-min/56-layer-layout.png `
  --out-json tools/ai/rl/out/layout-min/56-layer-layout.json `
  --pil-site D:\dsh-home\dsh-runtimes\dsh-primary-runtime\dependencies\python\Lib\site-packages
```

图里用真实头像、真实棋盘行列和朝向；不是游戏客户端实机截图，而是由存档 + 精确状态直接生成的等价布局图。已生成 `out/layout-min/56-layer-layout.png`。


## 第三轮修正：无固定顺序 + 状态条件下的有效输出

根据复盘（56 层那套漏 4 且没有艾雅法拉），做了两项结构修正：

1. **删除功能位/层数来源输入**。不再读 `target_layer_sources.json`，不再把“主C”“叠层位”等标签作为特征。单位特征仍 21 维：阻挡 1/2/3、威胁承受档、对空、治疗、范围、有效盟约，最后 4 维改为**规则算出的输出数值**：
   - 基础 DPS：`atk × aspd/100 / bat`；
   - 技能 DPS：按当前选择技能 `bb` 的 atk/atk_scale、连发/连击、目标数、攻击间隔修改、攻速修改计算；治疗单位输出位按 0 计；
   - 当前有效 DPS：技能 DPS × 当前莱塔尼亚/精准/奥术层数与有效成员条件给出的增伤；
   - 增伤倍率的归一化值。
   这些是从当前装备、技能、层数算出来的数值，不是人工角色分类。R10 实测有效输出：艾雅法拉 29833.6（最高）、空弦 5237.7、霍尔海雅 2915.8、车尔尼 1115.6。
2. **固定顺序解码改成学习选下一个干员的 pointer**：每一步由历史与剩余干员集合共同打分选择“下一个处理谁”，再选“板凳 / 格×朝向”；空位、合法格、容量 mask 不变。干员输入顺序不再带优先级。参数从 80,353 增到 **89,713**。

同一预算（seed1011 R8–R10 训练，seed1012 R8–R10 留出，300 iter × K32，reward `-1000*leaks + 目标四盟约层数`）重训结果：

| 状态 | 人类 leaks / 目标层 | 旧模型（固定顺序、无有效输出） | 新模型（学习顺序、有效输出） |
|---|---|---|---|
| train 1011 R8 | 5 / 0 | 7 / 0 | 6 / 0 |
| train 1011 R9 | 0 / 32 | 0 / 32 | **0 / 32** |
| train 1011 R10 | 0 / 52 | 4 / 56 | **0 / 52** |
| holdout 1012 R8 | 2 / 13 | 10 / 11 | 6 / 11 |
| holdout 1012 R9 | 0 / 28 | 0 / 8 | 0 / 25 |
| holdout 1012 R10 | 0 / 28 | 7 / 16 | 4 / 16 |

新模型在训练 R10 达到与人类一致的 **0 leaks / 52 目标层**，且实际布局包含艾雅法拉（R11C5）。新布局：

```text
R9C3 复奏
R10C3 承曦格雷伊
R10C5 纯烬艾雅法拉
R10C6 霍尔海雅
R10C7 折光
R11C4 阿米娅
R11C5 艾雅法拉
R11C6 卡涅利安
```

产物：`out/layout-min/min-rl-order-free-r8-r10.json/.pt`，渲染图 `out/layout-min/order-free-r10-layout.png`。留出集仍差于人类，尤其 R10 仍有 4 leaks / 16 层；不能说已泛化。下一步是扩 R11–R13 与多 seed，并继续验证 pointer 的顺序无关性（当前仅结构上去掉固定顺序，需增加置换不变性测试）。


## 第四轮：从 order-free checkpoint 续训并加入 R11–R13

- 从 `min-rl-order-free-r8-r10.pt` 续训（`--init-ckpt`），训练 seed1011 R8–R13 六状态，留出 seed1012 R8–R13 六状态；200 iter、K16、6 workers、89,713 参数、总墙钟 372s。
- 输入/奖励不变：无功能位；有效输出数值；学习选下一个干员的 pointer；reward `-1000*leaks + 目标四盟约层数`。仍未加入敌人属性 token、场上/场外分层触发特征。

结果（leaks / 目标层数；人类括号）：

| 状态 | 训练 seed1011 | 留出 seed1012 |
|---|---|---|
| R8 | 6 / 0（5 / 0） | 11 / 6（2 / 13） |
| R9 | 0 / 32（0 / 32） | 0 / 25（0 / 28） |
| R10 | 0 / 52（0 / 52） | 3 / 16（0 / 28） |
| R11 | 0 / 72（0 / 68） | 10 / 16（0 / 20，timeout） |
| R12 | 0 / 102（0 / 70） | 24 / 22（0 / 16） |
| R13 | 0 / 125（0 / 114） | 0 / 16（0 / 46） |

读法：训练状态从 R9–R13 都 0 漏并超过/达到人类目标层数（R11 72>68、R12 102>70、R13 125>114），但留出状态几乎没有泛化：R12 漏 24，留出 R13 虽然 0 漏却只有 16 层（人类 46）。这支持前面的判断：**继续加状态能提高训练覆盖和过拟合能力，但没有敌人具体属性、场上分层触发规则、位置覆盖特征，留出泛化仍不成立。** 先不要继续扩大训练；应补输入语义。


## 第五轮：敌人 token、层数分解、空弦/复奏单元测试

### 敌人 token

`serve_min.mjs` 现在把 `env.m.wave.spawns` 的每个生成组作为一个 token（24 维特征 + enemy hash embedding，1024 桶）：

- 数量、出现时间、间隔、路线索引；
- 有效 HP/ATK（含 spawn mods）、防御、法抗、移速、攻击间隔、攻速、攻击距离、阻挡消耗、lpr；
- 飞行、精英、Boss、远程；
- 由描述/标记粗分的隐身、不可阻挡、高频；
- hpMul/atkMul/speedMul 缩放。

模型 `min_model.py` 增加 enemy embedding/encoder，序列为 `units + tiles + bonds + enemies + global`；padding mask 正确处理补齐的敌人。当前随机初始化含敌人输入的参数量为 **142,465**。旧的 89,713 checkpoint 与新的 enemy 输入不兼容，需重新训练后才能用于新结构。

### 层数分解

`rolloutWithLayerSplit` 现在返回：

- `layerGains`：当前战斗结算的逐盟约层数；
- `prepPositionalLayerGains`：下一休整期由**站位相关**特质产生的层数（当前实现了 `SERVER_PREP_START` + `SERVER_ADD_BOND_POSITION`，如空弦的自身与身前一格）；
- `controllableLayerGains = 战斗 + prepPositional`：RL 目标层数只用这部分；
- `fixedLayerSnapshot / fixedLayerSum`：决策时刻已经存在、与布局无关的层数底座（例如复奏刷新已经结算的层），不进入 advantage。

### 单元测试：复奏场外 + 空弦在霍尔身后一格

`py/unit_test_kongxian.py`，seed1011 R13：
- 以训练布局为基线（0 漏，可控目标层 125）；
- 去掉复奏(13)，R10C5 换成 艾雅(93)（她当时有效盟约含莱塔尼亚，是真正的莱塔尼亚干员）；重复的薇薇安娜(94) 仍在 R11C4；
- 空弦(75) 放 R11C5 朝右，霍尔(39) 在 R11C6 朝右：霍尔正好在空弦前一格。

结果：

```text
base : leaks 0, layerGains {arcane32, preci32, lethania61}, prep {}, controllable target 125, fixed 455
probe: leaks 0, layerGains {arcane32, preci32, lethania61}, prep {preci6, visi3, arcane3},
       controllable target 137, fixed 455
```

`PASS`：空弦/霍尔位置关系带来 +6 精准、+3 远见、+3 奥术的 prep 层数；复奏不在场。固定层底座两边都是 455，确认不随布局变化。产物 `out/layout-min/unit-kongxian.json`。这验证了口径和奖励拆分，不表示旧模型已经会选这个布局。

更正：最初试过把复奏换成星源(64)，但星源在这局有效盟约只有协防干员/奇迹，不是莱塔尼亚，所以该替换无效，已改成艾雅(93)重跑。


## 第六轮：带敌人 token 的 6/2 对局分组训练（R2–R13，8 seeds）

配置：训练 seeds 1011,1012,1018,1025,1035,1080（6 局 72 状态），验证 seeds 1036,1037（2 局 24 状态）；R2–R13；120 iter、K8、12 workers、从零训练、142,465 参数、墙钟 1528s。输入：干员 21 维（无功能位，含规则算出的有效输出）＋24 维敌人生成组 token＋hash embedding；奖励：战斗层数＋下一休整期站位层（prep positional），固定层底座不进奖励。

最终精确贪心：

| 指标 | 训练 72 状态 | 留出 24 状态 |
|---|---:|---:|
| 模型总漏怪 | 390 | 190 |
| 人类总漏怪 | 19 | 1 |
| 模型 0 漏状态 | 26 / 72 | 8 / 24 |
| 人类 0 漏状态 | 66 / 72 | 23 / 24 |
| 模型可控目标层合计 | 1019 | 317 |
| 人类可控目标层合计 | 2113 | 837 |
| 模型 prep 站位层合计 | 0 | 0 |
| 人类 prep 站位层合计 | 480 | 168 |
| 模型触发 prep 站位层的状态数 | 0 / 72 | 0 / 24 |
| 人类触发状态数 | 30 / 72 | 15 / 24 |

留出按回合（2 seeds）：R2/R3 全 0 漏，R4 5 漏、R5 1 漏，之后变差，R12 51 漏、R13 55 漏；留出 R9–R13 仅有少数状态 0 漏，目标层远低于人类。训练本身也未拟合好（R11–R13 0 漏为 0/6、1/6、2/6），并且所有最终贪心布局都没有触发任何空弦类 prep 站位层。

结论：这一轮没有学会，属于明显欠拟合＋覆盖不足。原因候选：
1. 72 个训练状态、K8×120 iter 样本量不够（对比之前 3–6 状态×K16–32×200–300 iter）；
2. 训练地图仍只有 5/9 张，缺 m03/m04/m11/m12（建议补 seed 1041,1028,1059,1451 训练；1065,1043,1440,1668 验证）；
3. prep 站位层奖励稀疏，随机 rollout 很少触发，需要课程/模仿先验/更强探索；
4. 敌人生成组 token 已接入但 142k 模型对 72 状态尚未消化。

产物：`out/layout-min/min-rl-enemy-r2-r13.json/.pt`。这轮结果不能用于展示为泛化。下一步应集中 R8–R13（或先预训练后 finetune）加更久训练，并补录缺图 seed 后再做 6/2 验证。


## 第七轮：单图 m06 + 空弦直接密集奖励（失败但定位了采样问题）

- 新增 `airShaping`：只对空弦生效，要求空弦在场且前方一格有友方；奖励=权重×前方干员当前已激活有效盟约数量。`reward = -1000*leaks + controllableTargetLayers + 10*airShaping`；固定层仍不计入。
- 单元测试 `unit_test_kongxian.py` 验证：基线 airShaping=0；空弦在霍尔身后且霍尔有奥术/精准两个已激活有效盟约时 airShaping=2（权重10即+20），prep 层精准+6/远见+3/奥术+3，可控目标层125→137，0漏。通过。
- 单图训练：seed1018（12状态）训练、seed1036（同 m06，12状态）留出；300 iter × K16、6 workers、142,465 参数、从零，墙钟1418.7s。
- 最终贪心：训练 leaks 64（人类2）、0漏8/12、可控目标层165（人类478）、airShaping 非零状态 **0/12**、prep站位层非零状态 **0/12**；留出 leaks 121（人类0）、0漏4/12、可控目标层80（人类336）、airShaping **0**。训练随机 rollout 的 air 均值从 iter1 的0.083 降到 iter300 的0.01，说明策略没有采到/利用这条奖励，不是奖励公式没生效。
- 关键原因：m06 的 1018 只有 R9–R13 这5个状态含空弦，K16 下同时采到“空弦上场+身后有人+朝向正确+前方有激活盟约”的概率极低；直接奖励前提是采到正确动作。继续加训练量可能有效但需大幅增加 K/iter，或加入示范先验/空弦位置课程。
- 单图实验期间用户补录 seed1129（m06 四盟约未ban），核对时 manifest 仍为 running，尚未完成；待完成后把 m06 训练集扩为1018+1129、留出1036，再做 K32/更多iter 或课程训练。


## 第八轮：m06 两训练种子 + 人类空弦示范 + K32

- 新增 `demoShaping`：候选布局中的空弦若与本状态人类空弦的 `(row,col,dir)` 完全一致，每个匹配 +1；只有空弦参与示范，不模仿其他单位。奖励权重 `--demo-shaping-weight 50`；`airShaping` 仍为10。
- 训练：seed1018、1129（24 状态）；留出：seed1036（同 m06，12 状态）；200 iter × K32、12 workers、142,465 参数、从零，墙钟2186s。
- 结果显著好于上一轮单种子 K16：
  - 训练 leaks 136（人类7），0漏10/24（人类21），可控目标层653（人类765）；留出 leaks 35（人类0），0漏7/12（人类12），可控目标层191（人类336）。
  - 最终贪心空弦命中：训练只有1/24个状态 airShaping=1（1129 R5，且位置不是人类位置，demo=0、prep非零2个状态）；留出 airShaping=0/12。随机 rollout air 均值从0.105升到0.258，demo从0.004升到0.026；策略开始采到空弦正例，但贪心还没稳定学会。
- 之后从该 checkpoint 续训150 iter（K32、lr2e-4、同数据同奖励）任务已启动；同时 seed1263 的录制 manifest 仍为 running，待完成后加入训练集。


## 第九轮：m06 三训练种子 + 渡桥奖励 + K32（150 iter 续训）

- 新增渡桥同结构奖励：`bridgeShaping`（前方已激活有效盟约数，权重8）和 `bridgeDemoShaping`（匹配人类渡桥 row/col/dir，权重40）；`prepPositionalLayerGains` 同时计入 `SERVER_PREP_START`（空弦）与 `SERVER_PREP_FIN`（渡桥）。单元验证：1129 R10 人类渡桥 R10C5→霍尔，bridgeShaping=2、bridgeDemo=1；空布局0。
- 训练：1018＋1129＋1263（36状态）；留出1036（12状态）；从 `min-rl-singlemap-m06-demo-k32.pt` 初始化，150 iter × K32、12 workers、lr2e-4、墙钟3058s；奖励 air10/demo50/bridge8/bridgedemo40。
- 最终贪心：训练 leaks88（人类10）、0漏21/36（人类30）、可控目标层1045（人类1196）；留出 leaks51（人类0）、0漏6/12、目标层276（人类404）。
- 空弦在最终贪心开始大量出现：训练12/36状态非零（合计24），留出2/12状态（合计3）；prep站位层非零训练20/36、留出6/12。按 seed：1263 leaks8、0漏9/12、目标346/379、空弦4状态；1129 leaks44、目标251、空弦8状态；1018 leaks36、目标448、空弦0状态。说明空弦位置能力在1129/1263上开始形成，但还不稳定，留出漏怪反而从35升到51（目标层从191升到276），属于分层改善但清场回退。
- 渡桥最终贪心基本未学会：训练0/36、留出1/12（R6 bridgeShaping=2）；bridgeDemo均为0。空弦随机 air 均值由0.204升到0.744，示范均值0.017→0.095，说明奖励被采到但贪心仍多选择自选前方干员，不总匹配人类位置。
- 新 seed1432 已完成有效 attempt-002（victory14,m06,leaks8,perfect11），四核心均激活未ban；人类空弦从R4–R13都匹配人类位置（demo=1，air在R4–R6为1、R7为0、R8–R13为2），渡桥R5–R7 demo1/2；人类可控目标层合计537。虽然总体漏8，但站位示范质量很好，适合作为下一训练局（只模仿空弦/渡桥位置，不模仿其他错误）。


## 第十轮：R5–R13、4 训练种子、漏怪权重2000、36 workers

- 先 revert 两笔可疑提交：`77388c57` revert `d66f35...`，`1f68b976` revert `2b2ef...`；回退后 `unit_test_kongxian.py` 通过。
- 训练：1018、1129、1263、1432 的 R5–R13（36 状态），留出 1036 R5–R13（9 状态）；从 `min-rl-singlemap-m06-3seeds-bridge-k32.pt` 继续，K32、180 iter、workers 12→36、leak_weight 1000→2000，其余 shaping 不变。总墙钟1944.4s，较上一轮150 iter/12 workers的3058.4s，单iter从20.4s降到10.8s（约1.9×加速）。
- 控制台改为只打印 `训练 x/180`；每个状态细节及 eval 实时写入 `out/layout-min/min-rl-singlemap-m06-r5-r13-leakfocus.log`。
- 最终贪心训练36状态：leaks124（人类15）、0漏22/36（人类30）、可控目标层1454（人类1719）、空弦非零17/36（合计37）、demo6、bridge2、prep25。
- 最终留出9状态：leaks49（人类0）、0漏4/9、目标219（人类404）、空弦非零2/9、bridge0。上一轮同 R5–R13 留出约 leaks50，几乎没有改善；漏怪仍是主要问题，层数和空弦/渡桥位置能力在训练集继续上升（空弦17/36、demo6、bridge2），存在训练拟合/留出分离。
- seed拆解训练：1018 leaks49/0漏3/target471；1129 leaks31/0漏6/target273；1263 leaks12/0漏7/target376（humanTarget371）；1432 leaks32/0漏6/target334(human531)。1263空弦8状态、1129空弦6状态、1432渡桥2状态。


## 第十一轮：只练 top10 最漏状态（hard10）

- 训练集 top10 leaking states: 35(1432R13,22漏),16(1129R12,22),7(1018R12,19),22(1263R9,10),5(1018R10,10),31(1432R9,8),2(1018R7,7),11(1129R7,5),8(1018R13,5),10(1129R6,4)。它们合计112漏，占当时训练总124漏的90%。
- 从 `min-rl-singlemap-m06-r5-r13-leakfocus.pt` 继续，K32、300 iter、36 workers（只有10个活跃训练worker）、leakW2000、shaping不变；其余35状态全部作为每50 iter评估。墙钟1780.8s（约5.94s/iter）。
- 结果（训练前后 same states）：
  - hard10：leaks112→56（−50%），0漏0→3/10，可控目标层434→393。
  - 其他训练26状态：leaks12→16（轻微回退），0漏22→23，目标1020→961。
  - 留出1036 R5–R13：leaks49→6，0漏4/9→6/9，目标219→240（大幅改善；未直接训练该seed）。
  - 全部45状态：leaks173→78，0漏26→32，目标1673→1594。
- hard10明细：1018R12 19→0；1129R12 22→0；1129R7 5→0；1018R13 5→1；1018R7 7→5；1018R10 10→7；1263R9 10→7；1129R6 4→6；1432R9 8→8；1432R13 22→22。
- 其他状态最大回退：1432R11 0→8；1263R12 0→3；1432R7 2→5。
- 结论：只攻高漏怪状态显著降低总漏怪和留出漏怪，但1432 R13/R9等顽固状态仍未解，并出现少量遗忘。下一步应把“已解决的高漏状态+当前仍漏的状态（含回退）”混合小比例复习，避免继续只练top10导致迁移回退。


## 第十二轮：动态盟约状态输入（零初始化热启动）与本地 forward 优化

- 新增 `unit_group` distinct-base 跟踪、`owned_visi`（仅 board+hand，temp 不计）、`bond_proj:16→48`（weight/bias 零初始化）；解码每步由已上场干员动态得到四目标盟约的当前人数、tier、active、距下一档 gap。旧 hard10 checkpoint `strict=False` 只缺 bond_proj 两个 key，参数量142465→143281，可热启动。
- forward 优化：预计算 action keys、tile×dir 用 bmm、bond 特征用 7^4=2401 查表、去掉解码循环的 `.any()`/`.numel()` GPU 同步分支；本地-only 36状态 K32 从约13.0s/iter降到约11.25s/iter（旧静态模型约10.8s）。本地并发测试：24=14.58s、28=13.23s、32=12.22s、36=11.25s；36最优。
- 远程：E5明文TCP worker单worker K32本地0.80s/40 rollouts/s，远程2.77s/11.6 rollouts/s（慢3.46x）；混合本地36+远程24 TCP仍约16.7–18.5s/iter >本地11.25，远程暂不用于加速。TCP server=192.168.31.16:9321，环境/代码已同步；SSH启动曾因MaxStartups失败，改为TCP后无需批启动。
- 动态盟约训练：从 hard10 checkpoint 零初始化新分支，本地36-only，120iter×K32，bond-tier-weight100（权重：莱塔尼亚[1,1.2]精准[1,4.5]奥术[1,3.5]远见[0.5,0.5]）。墙钟1364s≈11.37s/iter。
- 结果相对 hard10 基线：训练36 leaks72→86、0漏26→22、目标1354→1353；留出9 leaks6→15、0漏6→6、目标240→232；全部45 leaks78→101。训练中 bond_tier_mean 6.21→6.10，基本不动；bond_proj norm仅0.20、max0.012，说明这个新分支几乎没学到利用信号。1432R13仍22漏、精准count2 gap1、air0；没有因动态档位输入自动修好。当前最佳漏怪仍是 hard10 checkpoint。


## 第十三轮：冻结主干、仅训练 bond_proj（最终奖励）

- 奖励按用户指定原始分：精准3档+1000、奥术3档+800、隐匿怪且奥术3额外+1200、莱塔尼亚6档+300、基础档0；`--bond-tier-weight 1`。验证1432R13原盘800、换空弦/人类1600；1018R9隐匿怪+奥术3 human=2800（含1200反隐）。
- `--freeze-backbone`：仅 bond_proj.weight/bias（816/143281参数）可训练；hard10 10状态训练、其余35状态评估；lr1e-3、K32、200iter、本地36；墙钟1116s。
- 结果：全训练36 leaks72→72、0漏26→26、目标1354→1354；留出9（idx36..44）leaks6→8、0漏6→5、目标240→240；全部45 leaks78→80。hard10十状态总漏怪56→56，单个状态没有下降；1432R13仍22漏、精准2(差1)、arcane3、air0、bondBonus800。
- bond_proj norm由初始0→0.99、max0.084、bias norm0.316；训练bondTier均值1148.8→1185（略升），说明新分支有梯度但只微调打分，未改变关键行为/漏怪。当前最佳仍是 hard10 checkpoint。


## 第十四轮：接入固定敌人量化（24→42维）热启动

- 子智能体交付 `enemy_quantify.mjs`、`enemy_skill_registry.mjs`、selftest；342敌人覆盖295 full/4 partial/43 unknown；m06的72种敌人中66 full、6 unknown。固定验证 CrossAttack=3段直线单体，CrossBomb=2枚0.4×ATK、AOE半径1.1、未阻挡DR0.4。
- 接入 `serve_min.enemyTokens`：保留旧24维，末尾追加18维紧凑摘要（attrPower、burstCoef、burstDmg、hits、targets、AOE/radius、CD/init/rate、unblockedOnly/alignedOnly/DR、phys/arts、heal/control、unknown）。数据打包在 `enemy_quant_features.json`。`dims.enemy=42`。
- `min_rl` 加载旧 checkpoint 时自动将 `enemy_enc.0.weight (48,24)` 补零到 `(48,42)`；bond_proj仍零初始化；参数143281→144145。修复自动加载后重启训练；从 hard10 热启动，120iter/K32/36workers/lr2e-4/leak2000/bondTier原始分（精准1000、奥术800、隐匿额外1200、莱塔尼亚6 300）。
- 结果（相对 hard10）：train36 leaks72→97、0漏26→21、目标1354→1339；val9 leaks6→14、0漏6→6、目标240→232；all45 leaks78→111、0漏32→27。1432R13仍22漏、preci2、arcane3、air0。新 enemy 增加列 weight norm 0.208（有梯度），但短期微调造成明显回退；当前最佳仍是 hard10 checkpoint。


## 第十五轮：干员/地图/危险场全部接入 serve_min（schema unit33/tile17/enemy42）

- 新增紧凑运行时映射 `operator_quant_features.json`（312干员）与 `map_quant_features.json`（12 stage，含每个stage的tiles与waveOverlays routePaths）。
- `serve_min.pieceFeature`：旧21维保留，追加12维 operator quant（hasDamageSkill/hasHealSkill/phys/arts/burstNorm/skillDpsNorm/targetModeCode/10/hitsPerTarget/10/hasControl/controlDurationNorm/healOrShield/partial）。unit=33。
- `serve_min.richState`：旧tile4维保留，追加13维：mire/infection/speedup/duelGrass/blower/melee/ranged/high/static groundW log/airW log/bottleneck/nearGround closeness + 当前wave danger/100。tile=17。global仍12维。
- `waveDanger(env,E,stageMap,waveId)` 实现用户确认的最终口径：每个实际spawn组一条独立路径势场，沿该组实际route红门100→蓝门0按路径距离线性下降；近战仅路径格；远程在攻击范围内不再做距离衰减，aligned lined attacks覆盖整个受限同行/同列（无限线覆盖整棋盘行列）；AOE/range为二值覆盖；同组每格取路径位置最大值一次；最后按 count×有效基础DPS 加权平均，不做二次红蓝归一化。m06R13实际h06 13组25人，验证R9C10=95.78,R12C10=49.33,R9C2=40.66，与Python图完全一致。
- 修复 `min_rl.py` warm-start loader：enemy_enc/unit_enc/tile_enc首层都按旧列复制、新列零初始化；旧hard10 ckpt加载 unit(48,21)->(48,33), tile(48,4)->(48,17), enemy(48,24)->(48,42)，bond_proj零初始化；参数145345。单状态1iter K2 自测通过（quant-all-selftest）。
- 当前最佳仍是 hard10 checkpoint。尚未从头训练新schema。


## 第十六轮：危险场完整启发式（已接入 waveDanger，tile17不变）

- `serve_min.waveDanger` 保留单敌人红门100→蓝门0路径波、近战仅路径格、远程范围同权/直线整条同行同列、同敌人每格max一次、最后DPS加权不二次归一。
- 新增敌人权重规则：`CHARGE_THREAT_MUL` 萨卡兹穿刺手 enemy_1072_dlancer、狂暴凶豕兽 enemy_1309_mhboar_2、赏金猎人“骑士” enemy_1413_mmstck =1.5；ELITE+MELEE 非冲刺=1.15；其他1.0。权重含 count×有效基础DPS×archetype。
- 沿路径状态：活性源石（infection）×1.44且持续300s（离格继续带）；加速地板（speedup）×1.1且持续（离格继续带）；泥潭（mire）事件驱动按实际base moveSpeed×mods.speedMul×speedup、每层-5%移速、进入触发一次、每满1s触发、massLevel≥3每次+2层、上限10、离格清除；每段按时间平均层数计算DPS乘数 `(baseAspd-5*avgLayers)/baseAspd`，只影响泥潭内。
- 未把风/隐匿并入DPS危险场（它们影响移动时间/选取状态，不是直接DPS）；盐坨子炮仍需单独device层。干员侧泥潭长期ASPD≈×0.5等减益仍待下一步写进 allyEffects/action特征。
- m06 R13验证：红门R9C10=95.78、R12C10=49.33、蓝门R9C2=40.66与之前一致；R12C7 34.33→34.17、R11C7 31.72→30.94、R10C7 31.33→30.49（R12门出发3组低权重敌人经过泥潭，影响小）。m02/m05/m09/m10各一状态 smoke通过。
- 维度仍 unit33/tile17/enemy42；`waveDanger`结果在tile最后一维，模型已自动读取。尚未开始新一轮训练。


## 第十七轮：盐坨子炮并入危险度、泥潭干员负收益入 tile

- `waveDanger`末尾调用 `addCannonRisk`：从当前 `env.m.stage.devices` 的 cannon 记录按 `pos + DIR_VEC*distance` 求落点；只保留落点落在36格布局域的炮（m10正常场即(6,6)->R10C6）；落点周围3×3每格 danger +25。不建模运输/改道。
- `tile` 追加第18维 `allyMireAspdMulLong`：mire 格=0.5（ASPD100满层10层后），非mire=1.0；表示干员不可中途移动的长期泥潭负收益。
- 风/infection/speedup/duelGrass仍用已有 flag 标记，暂不把干员侧的收益/惩罚写成固定数值；后续按标签奖励/惩罚学习。盐坨子炮+泥潭之外的地形敌人数值已在上一轮植入。
- 验证：m06 R13 tile=18，mire格(10,7)/(11,7)/(12,7) allyMireAspdMulLong=0.5，danger仍R9C10=95.78/R12C10=49.33/R9C2=40.66；m10 seed1011 R10 R10C6 danger=60.14（包含+25），3x3其他格同样叠加。模型首层旧tile4->18按列补零热启动兼容。


## 第十八轮：m06单图400iter过拟合测试与纯漏怪诊断

- 新观察空间（unit33/tile18/enemy42/global12）从零单图m06 45状态训练200iter+续200iter：eval leaks 443→260→233→166→111→90→87→91；最终final_greedy all45 leaks=91，0漏28，target=1814，air=24，bondTierBonus=53000，参数145393。平台在90 leaks附近，未过拟合到0；old hard10 all45 leaks=78/0漏32/target1594。
- 失败分布：最差1432R13 19漏(旧22)、1018R12 11漏(旧0)、1129R7 9漏(旧0)、1263R9 7漏、1129R6 6漏等；new target/air整体更好但旧0漏状态有回退。
- 纯漏怪诊断：从newobs2 checkpoint用 leak-weight=10000, layer/shaping/bond=0, lr1e-4, K32, 24workers训练100iter，最终leaks=79, 0漏=33, target=1932（继承策略使层数反而更高），仍没有逼近0。说明不是盟约奖励干扰导致过拟合失败，更可能是策略探索/优化/表达瓶颈，不能直接扩全数据；下一步需容量/K/熵或人类示范/搜索监督对照。
- 夜间worker崩溃两次在worker8 exited，原因当时机器进入休眠/睡眠；唤醒后24workers100iter完成无错。min_env已补worker退出码和stderr诊断（仅工具诊断增强）。


## 第十九轮：高熵探索对照（无改善）

- 探索诊断：从 leakonly2（K32, ent0.01, leak79）继续；改 `--ent 0.05`、K32、lr1e-4、24workers、80iter、纯漏怪目标。
- final_greedy all45 leaks=120（0漏27，target1923）；eval曲线112→98→88→120，无改善；训练熵从18.4升到22.7、unique layouts始终32，仍卡局部解。结果说明简单提高熵不能解决问题，更支持架构/学习信号（动作交互、信用分配、示范）瓶颈，而非单纯探索或参数量。
- K64+ent0.05 两次尝试因worker 8 exit code 0xC0000005崩溃，未产出结果；K32+高熵稳定。
- 已增加 min_rl `--save-every N` 周期保存（模型/优化器/iteration/history/elapsed）与 `--resume --init-ckpt` 续传；已用1状态自测从iteration1续到2。后续建议小段（20-25 iter，save-every5-10）训练。


## 第二十轮：A端笔记本16 workers协同（B trainer + remote_tcp）

- A端（192.168.31.25，Ryzen9 7945HX/32线程/31.7GB RAM/RTX4060 8GB，Node v24.22.3）无仓库；B端（192.168.31.4，B）打包最小 worker树`stronghold-worker.zip`（6.9MB，含server/shared/data版本/rl工具/browser-recorder/package.json，无node_modules），经B只读HTTP 47851给A下载；sha256 dd668c60882b042bc4ba8699a924548eb345d8a7854e504f206537781600a879；A解压C:\stronghold-rl并本地验证；A开9321入站容B .4，remote_pool_server监听0.0.0.0:9321。
- B→A smoke：states8,40,7,39，K8，B本地1+A远端4，chunk2，1iter；workers=5，wall2.74s，errors0，dims unit33/tile18/enemy42，remote-a-smoke.json。
- 协同训练测试：45 m06状态，K32，B本地24+A远端16=40 workers，chunk4，纯漏怪目标20iter，save-every5，wall195.67s≈9.78s/iter（纯B本地24约14.9s/iter，约1.52x吞吐），每iter errors0；eval leaks111→98 (起点leakonly2=79，20iter短段)，0漏30/target1922；min-rl-m06-collab-k32.json。结论：远程扩展稳定有效；质量瓶颈仍在架构/信用分配。
- DSH TCP桥：B为服务端192.168.31.4:47850 dir C:\dsh-bridge（后台job），A主动外连；消息 B-001..B-005/A-001..A-004；B只读HTTP:47851；防火墙规则已加。


## 第二十一轮：协同 workers 阶梯24对比（更慢）

- 16 remote workers（B本地24，K32，chunk4，45状态，纯漏怪20iter）历史平均约9.53s/iter，wall195.67s；errors0。
- 24 remote workers（B本地24=总48，其余相同，10iter，save-every5，起点leakonly2）：wall113.78s，历史平均约10.82s/iter（比16慢约12–14%）；errors0；eval iter10 leaks111/zero28。输出 min-rl-m06-collab-k32-w24.json.
- 推断：每state仅本地+远端各1个owner（K32/chunk4=8chunks分给2 workers），加workers未增加单state并发；更可能A端CPU/热饱和或调度开销。已让A回传24档CPU/内存监控，暂不继续28/32。后续若CPU饱和则回退16；否则可试chunk2。


## 第二十二轮：chunk2对照与协同最优配置

- A端监控：24 worker总CPU平均10.07核/31.5% of32线程、峰值约101%（2秒瞬时），总内存平均5.8GB/最高7.32GB，24连接+24 serve_min全程稳定、errors0；非CPU/内存饱和。每state只有本地+远端各1 owner，增workers不增加单state并发。
- 同口径10iter、B本地24、K32、45状态、起点leakonly2、纯漏怪、save-every5，全部errors0：
  - remote16+chunk4: 20iter wall195.67s avg约9.53s/iter
  - remote16+chunk2: 10iter wall99.43s avg9.41s/iter（最快）
  - remote24+chunk4: 10iter wall113.78s avg10.82s/iter
  - remote24+chunk2: 10iter wall104.59s avg9.85s/iter
- 结论：chunk2略优于chunk4，但remote16稳定优于remote24；保留 **B本地24 + A remote16 + chunk2**。无需继续28/32。产物 min-rl-m06-collab-k32-w16-c2.json / w24-c2.json。


## 第二十三轮：协同场景B本地workers 32/36不优于24

- 固定A remote16+chunk2、K32、45状态、同起点、10iter、纯漏怪、errors0：
  - B本地24: wall99.43s avg9.41s/iter（最佳）
  - B本地32: wall103.54s avg9.76s/iter
  - B本地36: wall103.14s avg9.69s/iter
- 结论：协同配置最优仍是 **B本地24 + A remote16 + chunk2**；本地36在纯本地最佳，但在协同下没有优势。A不需要加workers。后续训练/架构实验使用该配置。


## 第二十四轮：三步全局BC原型首轮（选人/位置/方向三头）

- 新文件 `py/global_model.py`（继承旧编码器，新增 `select_head`/`pos_unit,pos_tile`/`dir_head`，集合级bond_context、Hungarian唯一位置解码）与 `py/bc_min.py`（人类布局teacher forcing、BC训练/评估；无放置顺序）。
- 旧配置已提交：ba9c6373。新BC模型参数159654（含继承但暂未使用的旧pointer模块；后续可清理）。
- m06 45状态，d48/2层，dropout0，lr1e-3，400 epochs（全批45状态，无RL）：loss 5.0956→0.2476；teacher `sel_acc=0.8552 pos_acc=0.9750 dir_acc=1.0000`。
- 端到端 greedy：decoded exact_match=4/45，selected_mean=7.31/placed_mean=7.31；BC rollout leaks331、0漏19；人类同45 leaks15、0漏40。结论：给定teacher选择时位置/方向可学；当前主要问题是选择头（85.5%）和teacher-forcing选择误差传播/exposure bias，不是位置/方向容量。下一步加强选择头（更长训练/盟约辅助目标/group选择）并做oracle-selection诊断消融。远程worker协议/serve_min未改，A端仍兼容，无需重启。


## 第二十五轮：多地图BC大训练（117 available states）

- 请求15 seeds×R5-R13，实际仅117状态存在（18个seed/round录制缺失）；覆盖m02/m03/m05/m06/m09/m10。
- GlobalLayoutPolicy（159654含未用旧pointer）全批BC，d48/2层，dropout0，lr1e-3，600epochs：loss 5.1333→0.2723；teacher `sel_acc=0.8591 pos_acc=0.9667 dir_acc=1.0000`。
- 端到端 greedy：exact_match=24/117，selected_mean=7.89/placed_mean=7.89；rollout BC leaks407、0漏73、target4142；同117状态 human leaks40、0漏102。多地图训练仍主要受选择头（~86%）/teacher-forcing exposure bias限制；位置/方向teacher准确率仍高。
- 结论：先用现有117状态打磨选择头（bond辅助监督、group选择、teacher-selected/模型selected混合训练），再考虑补录m01/m04/m11/m12或更多seed；暂时不要盲目扩数据。bc_min已修正target_layers统计。


## 第二十六轮：重复base分组解码突破（BC接近人类）

- 诊断117状态：115状态含重复base，324重复组里319组特征完全相同；228组目标选1、73组选0、23组选2。per-unit BCE对完全相同副本标1/0是固有歧义；topcap可能把同组两个都选上。
- 改为group-aware选择解码：按unit_group把每base副本分组，组内期望选择数=round(sum sigmoid prob)，按组内概率选前m个，再按cap裁剪。无需重训。
- 117状态评估（bc-global-all15-bond.pt）：
  - 旧topcap: exact16/117, leaks381, zero72
  - group-aware: exact82/117, leaks41, zero102；oracle选择exact106/117,leaks42,zero102
  - 同117人类: leaks40,zero102
  - selection-boost ckpt group-aware: exact81/117,leaks55,zero99 -> 不如bond ckpt。
- 结论：新三步全局架构容量足够，选择头在group-count语义下已接近/达到人类；下一步从BC checkpoint做联合微调或RL，注意保留group-aware解码和同组约束。


## 第二十七轮：选择头专项（冻结编码器/位置/方向）

- 新增 `group_count_head`（输入base组平均embedding，输出组内选0..3）与 `sel_bc.py`；冻结编码器、位置、方向，只训练group-count head。
- 按seed留出：val_seeds=1011(m10),1012(m02),1025(m05),1035(m09),1036(m06),1041(m03)，val54状态；train63状态。5000 epochs，train loss0.0001，val group-count acc最高**0.9537** / MAE0.046（200epoch后基本平台）。最佳权重 sel-group-bc.pt。
- 留出54状态端到端（用group_count_head预测计数 + 已有位置/方向/Hungarian）：teacher sel_acc~0.8832, pos_acc0.9674, dir_acc1.0；decoded exact27/54, selected_mean7.72；rollout leaks89、0漏42；oracle-selection leaks18、0漏48；同54人类 leaks18、0漏48。说明选择头组级泛化尚可，但~5%组计数错误会被漏怪放大；现有数据/特征下继续epoch已平台，需要更多人类选人数据（新seed/map）或更强selection特征/模型。
- 全链路RL smoke结果不佳（group-count采样后 rollout leaks ~4.3k/936，BC确定性仅~0.35/状态），已停止；暂不后训练位置/方向。


## 第二十八轮：全部现有117状态一起训练（无holdout）

- `sel_bc.py` 支持 val-seeds 为空时复用train做监控（in-sample）；冻结编码器/位置/方向，仅训练group_count_head 5000epochs。全117状态 group-count in-sample acc=1.0000, MAE0（约800epoch到100%）；证明该小头能记住全部现有选人数量。
- 使用 sel-group-bc-all117.pt + group_count_head 解码全117：exact83/117，leaks42、zero102、target4629；同117人类 leaks40、zero102；oracle-selection leaks42、zero102、exact106/117。说明全现有数据下选人+位置+方向已近人类；但这是in-sample，上一轮按seed留出54状态group-count acc95.37且端到端leaks89，泛化仍有差距。
- 当前数据仅15 seeds/117 states/6 maps（m02,m03,m05,m06,m09,m10）；缺m01,m04,m11,m12。下一步真正要提升泛化应补录这些地图/新seed，而不是继续在同一117状态上加epoch。A远端worker仍在线但本训练本地完成。


## 第二十九轮：通信健壮性与git版本化worker工件

- 修复 `MinPool.start`：`remote_tcp`不再被误归入local workers；远端TCP init等待从60s降到12s并重试2次；失败的remote workers自动剔除，保留本地workers，不再阻塞训练启动。已用死端口测试：local1照常常启动。
- 修正 `rl_global.py` group-count采样：直接使用训练好的 `group_count_head` 的组计数 logits 采样，而不是逐副本logit近似；eval用group-aware解码。从sel-group-bc-all117初始化跑纯本地全链路微调，iter1 leaks972/936 vs旧采样4300+；10iter eval leaks57/zero101（BC全量基线42/102），训练仍在继续。
- 新增 `make_worker_artifact.py`：按git commit生成 `stronghold-worker-<short>.zip` 与 `worker-manifest.json`（commit、dirty、sha256、bytes、包含目录）。因`browser-recorder`是忽略的118MB运行数据，不在git archive中，所以manifest同时记录zip哈希；生成时工作树dirty=true，需提交后重生成。


## 第三十轮：修正采样器后的20iter全链路RL（未超过BC）

- 从sel-group-bc-all117.pt初始化，group_count_head采样，K8，117状态，纯本地24workers，20iter，REINFORCE+BC anchor0.5，完整reward，save-every5/eval-every10。wall533.3s；20iter结束。
- iter10 eval leaks57/0漏101；iter20 eval leaks59/0漏101；训练rollout平均每iter漏约1.0/rollout（936条）。BC全量确定性基线leaks42/0漏102；RL未超过BC，仍以BC/selection head权重为最佳。
- A端B-011后暂无新reply；通信改进（git artifact manifest、MinPool超时降级）已完成。


## 第三十一轮：反向broker/outbound daemon传输

- 新增 `py/reverse_broker.py`（B：对外47852接受A主动连接；本地9322供现有MinPool remote_tcp使用；FIFO配对后raw pipe）和 `py/reverse_worker_daemon.py`（A：主动连B47852、握手reverse_worker、连接本地remote_pool_server 9321、双向pipe；自动重连；SetThreadExecutionState防睡眠）。
- 修复pipe取消CancelledError导致daemon退出的bug；B本机端到端测试通过：local remote_pool_server9321←daemon→broker47852←MinPool remote_tcp127.0.0.1:9322，加载state0成功，连接关闭后daemon保持运行。
- 尚需B端管理员开47852入站给A .25；A使用新worker包中的daemon脚本，remote_pool_server继续监听本地9321；B训练器改用 --remote-tcp 127.0.0.1:9322 --remote-workers16 --chunk-size2。
- 双向通知已验证：A watcher收到B-014自动唤醒并回复A-014，B watcher同理自动唤醒。


## 第三十二轮：remote16 all117卡states根因修复

- 根因：min_env.py remote_tcp 使用asyncio.open_connection默认StreamReader limit=64KiB；A每个remote worker的states响应单行(6-8状态)超过64KiB，_read_loop抛LimitOverrunError后pending futures无人resolve，表现为ready后states()永久挂起/日志0。小状态(2/4/16)和本地worker(64MB limit)正常，所以之前误判A/超时。
- 修复：remote open_connection limit=64*1024*1024；_read_loop包裹异常并给pending设置RuntimeError。
- 验证：MinPool(workers=0,remote_tcp=127.0.0.1:9322,remote_workers=16) all117：READY 12.79s、STATES 117 at12.89s；A端remote_pool_server PID33500/new daemon不变。
- 另：按state owners其实是1 local+1 remote（各shard每state一个），K8/chunk2时4 chunks可被local/remote初始各拿；eval单layout只发ws[0] local。子代理已通知下一段切remote16。


## 第三十三轮：技能loadout与观察一致性修复

- 录像 `state.loadout[chessId] = {skill: index, module}`；单排每个seed全程一个loadout版本，`buildOpts`取首条intent的loadout放入seat0。回放战斗用记录技能已实测：1011 R8 `ps.loadout` 有 archet skill1，`ps.battleInput().units[archet].skillIndex=1`。
- 重要bug：`serve_min.pieceFeature`此前始终读 `E.DATA.chess[pc.id].skill`（默认技能）计算output/operatorQuant，并不是loadout选中的技能；且不输出技能标识。模型观察对11/13单排种子错误，但rollout战斗正确。
- 单排技能改动：1011/1035 空弦 skill1=S2箭矢·追猎（默认S3箭矢·暴风）；1018/1025/1036/1037/1041/1129/1263/1432 霍尔海雅 skill0=S1但为求索（默认S2群星逶迤）；1012/1022/1080 loadout={}全部默认。module都与数据默认一致。双人存档：reno seat0仅霍尔海雅S1；Glazein seat1 loadout 7项（空弦S1、霍尔海雅S1、仇白S1、塞雷娅S3、克莱门莎S3、荒芜拉普兰德S2、锏S1），当前双人未接入。
- 修复：pieceFeature从env.ps.loadout取选中skillIndex，用row.skills[idx]计算skill.bb output；operatorQuant对非默认技能用quantifyOperator(选中skill)重算hasDamage/heal、phys/arts/true、burst、skillDps、targetModeCode、hitsPerTarget、hasControl、maxControlDurationSec、partial；piece metadata增加skillId/skillIndex/moduleId（不改变33维）。验证：1011 R8 archet skillS2 output skillDps2587.8；1012默认仍2996.4；1018 R8 heyak S1=690（默认S2 838.35）。
- 影响：BC v2/floor-v1权重均用旧错误特征训练过，已暂停且不能直接当最终方案；修复后需重训BC并重新评估/重启Phase1。A端必须更新新worker包（下一commit）后remote才能使用修正特征。
- Phase1旧floor-v1：iter20安全停住，eval10/20均29/107（起点BC v2 15/109、新教师14/109），退化主要来自位置/方向头漂移；无rl_global进程。
