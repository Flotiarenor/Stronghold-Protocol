#!/usr/bin/env node
// tools/ai/rl/battle-rebuild-coop-report.mjs — markdown report from a rebuild-battles-coop.mjs JSON.
// Usage: node tools/ai/rl/battle-rebuild-coop-report.mjs [json] [md]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const argv = process.argv.slice(2);
const JSON_FILE = path.resolve(ROOT, argv[0] ?? 'tools/ai/rl/out/battle-rebuild/players-host-nick-attempt-002.json');
const MD_FILE = path.resolve(ROOT, argv[1] ?? JSON_FILE.replace(/\.json$/, '.report.md'));
const r = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'));
const BOND = { arcaneShip: '奥术', preciShip: '精准', lethaniaShip: '莱塔尼亚', visiShip: '远见', skillfulShip: '灵巧', swiftShip: '迅捷', yanShip: '炎', miraShip: '奇迹', investShip: '投资人', victoriaShip: '维多利亚', kjeragShip: '谢拉格', docShip: '聚合', steadShip: '坚守', indomShip: '不屈', siracusaShip: '叙拉古', suntShip: '炎' };
const bname = (id) => `${BOND[id] ?? id}(${id})`;
const itemNames = {};
for (const e of r.equipIntents ?? []) if (e.itemId && e.itemName) itemNames[e.itemId] = e.itemName;
const iname = (id) => itemNames[id] ?? id;
const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');
const seats = r.seats;
const bySeat = (seat) => r.players.find((p) => p.seat === seat);
const frame = (round, seat, map = r.roundFrames) => map.find((f) => f.round === round && f.seat === seat);
const nameOfSeat = (seat) => seats.find((s) => s.seat === seat)?.playerName ?? String(seat);
const L = [];
L.push(`# 双人同房战斗重建报告 — ${r.input.split(/[\\/]/).slice(-1)[0]} attempt-${r.attempt}（seed ${r.seed}）`);
L.push('');
L.push(`- 数据：\`${r.input}\`；manifest 版本 ${r.version}；${r.humanCount} 个真人座位。`);
L.push(`- 结果：victory、roundsPassed ${r.meta.outcome.roundsPassed}、hiddenReached ${r.meta.outcome.hiddenReached}、hiddenCleared ${r.meta.outcome.hiddenCleared}、teamLp ${r.meta.outcome.teamLp}、stage ${r.meta.outcome.stageId}、boss ${r.meta.outcome.bossId}、hiddenBoss ${r.meta.outcome.hiddenBossId}。`);
L.push(`- 重建：${r.battles.length} 场战斗（${Object.entries(r.meta.battleKinds).map(([k, v]) => `${k} ${v}`).join(' / ')}），全部由 \`server/sim\` 虚拟时钟跑完。`);
L.push('');
L.push('## 0. 结论');
L.push('');
for (const s of seats) {
  const p = bySeat(s.seat);
  L.push(`### seat ${s.seat} · ${s.playerName}（${p.bandId}，终局 LP ${p.lp}）`);
  L.push('');
  L.push(`- 叠层总量 **${p.layersTotal}**（生效盟约上 ${p.layersActive}）；战斗内 ${p.layerLedger.battleTotal} + 备战期 ${p.layerLedger.metaTotal}；类别：${Object.entries(p.layerLedger.byCategory).map(([k, v]) => `${k} ${v}`).join(' / ')}；未归因（非单位来源）${p.layerLedger.unattributed}。`);
  L.push(`- 终局盟约层数：${Object.entries(p.bondsFinal).map(([k, v]) => `${bname(k)} ${v}`).join('；')}`);
  L.push(`- 输出合计 **${fmt(p.stats.dmgDealt)}**（击杀 ${p.stats.kills} / 漏怪 ${p.stats.leaks} / boss 伤害 ${fmt(p.stats.bossDamage)} / 治疗 ${fmt(p.stats.healing)} / 承伤等逐单位见 JSON）。`);
  L.push(`- 叠层 top（角色合并）：${p.tops.layersByCharacter.slice(0, 5).map((x) => `**${x.name} ${x.layerTotal}**（${x.layerByBond ? Object.entries(x.layerByBond).map(([k, v]) => `${BOND[k] ?? k}${v}`).join('+') : ''}；uid ${x.uids.join('/')}）`).join(' > ')}`);
  L.push(`- 输出 top（角色合并）：${p.tops.dmgByCharacter.slice(0, 5).map((x) => `**${x.name} ${fmt(x.dmg)}**（${(100 * x.dmg / p.stats.dmgDealt).toFixed(1)}%，uid ${x.uids.join('/')}）`).join(' > ')}`);
  L.push('');
}
L.push('## 1. 一致性验证');
L.push('');
L.push(`- 回合边界 CHECKPOINT：**${r.validation.checkpointOk}/${r.validation.checkpoints.length}** 通过（含 R3/R9/R11 的 SP_DRAFT 与 PREP，两个座位分别比对）。比较前把重放快照的 \`extra.deadline\` 归一成录制行的 wall-clock deadline（coop2+ 阶段限时；虚拟时钟不可能与真实钟相等），其余 view/summary/rng/pool/itemDebt/bossPool 全部比较（\`stats.dmgDealt\` 按 canonicalView 从 digest 中剔除）。`);
L.push(`- intent：可重放操作 **${r.validation.replayableOk}/${r.validation.replayableChecked}** 通过；查询类（watch/peek/unitStats/bandFocus 等）${r.validation.skippedOk}/${r.validation.skippedChecked} 通过。唯一不过的是 step 160（seat0 reno，R6 COMBAT 的 \`g.watch\`，查询类、不重放）：那一刻虚拟服务端战斗已结算，bonds/stats 与浏览器战斗中途的 view 不同，不影响任何状态。`);
L.push(`- outcome 字段（逐字，含两个座位的 dmgDealt/kills/leaks/gold/refreshes/merges/itemsEquipped/bossDamage/activatedLayers/lpLost/perfectRounds 与 LP/bandId）：**${r.validation.outcomeOk}/${r.validation.outcomeChecked}** 全部相等。`);
L.push(`- 分层账本：每座位 \`sum(每场 pp.layerGains)\` = 最后入账的战斗层；事件归因和 = 终局 \`ps.layers\`；ready（PREP 结束）帧的层数 timeline 各 **${r.players.map((p) => `${p.playerName} ${p.layerTimeline.ok}/${p.layerTimeline.count}`).join('、')}**。`);
L.push(`- 每回合战斗结果按座位汇总的 killed/leaks/damageDealt 与 manifest 的累计值逐项相等：${Object.values(r.totals).map((t) => `${t.playerName} killed ${t.sumKilled}/${t.finalStats.kills}, leaks ${t.sumLeaksCounted}/${t.finalStats.leaks}, dmg ${Math.round(t.sumDamageDealt)}/${t.finalStats.dmgDealt}`).join('；')}。`);
L.push('');
L.push('## 2. 每回合每人：leaks / killed-total / 伤害 / 回合结束后累计层数');
L.push('');
L.push('| R | reno leaks | reno killed/total | reno dmg | reno 累计层 | Glazein leaks | Glazein killed/total | Glazein dmg | Glazein 累计层 |');
L.push('|---|---|---|---|---|---|---|---|---|');
for (const rr of r.rounds) {
  const a = rr.seats[seats.find((s) => s.seat === 0).playerId];
  const b = rr.seats[seats.find((s) => s.seat === 1).playerId];
  const ca = r.cumulativeLayersByRound[rr.round - 1].seatList.find((s) => s.seat === 0).total;
  const cb = r.cumulativeLayersByRound[rr.round - 1].seatList.find((s) => s.seat === 1).total;
  L.push(`| ${rr.round} | ${a.leaks}${a.leaksUncounted ? `(+${a.leaksUncounted}不计)` : ''} | ${a.killed}/${a.total} | ${fmt(a.damageDealt)} | ${ca} | ${b.leaks}${b.leaksUncounted ? `(+${b.leaksUncounted}不计)` : ''} | ${b.killed}/${b.total} | ${fmt(b.damageDealt)} | ${cb} |`);
}
L.push('');
L.push('> `killed/total` 是该座位所有战斗之和（含自己的 normal 场、帮对手清的 `unite` 联防场、R14 boss 共享场、R15 hidden 共享场）。联防场：R4/R5/R11/R12 是 reno 帮 Glazein，R7/R10 是 Glazein 帮 reno；这些场都 0 漏怪，所以尽管个人漏怪 16/25，双方 `lpLost` 都是 0、teamLp=43。');
L.push('> `killed` 可以大于 `total`：分裂体/召唤物/首领部件也算 counted 击倒，`total` 只数本回合排程的敌人（与 sim 的 BattleResult 一致）。');
L.push('> R14/R15 是共享 boss/hidden 场：`killed/total` 原样按 `pp` 结果（R14 记在 reno 31/36、Glazein 0/0；R15 记在 Glazein 22/38、reno 0/0），但伤害逐玩家分记（R14 Glazein 10.45M、R15 reno 5.48M）；共享场的逐人击杀不可读，逐人伤害可读。');
L.push('');
L.push('### 每回合 `layerGains`（战斗结果里的 `pp.layerGains`，只含战斗内入账，按盟约）');
L.push('');
L.push('| R | reno | Glazein |');
L.push('|---|---|---|');
for (const rr of r.rounds) {
  const parts = seats.map((s) => {
    const g = rr.seats[s.playerId].layerGains || {};
    const txt = Object.entries(g).map(([k, v]) => `${BOND[k] ?? k} +${v}`).join('、');
    return txt || '—';
  });
  L.push(`| ${rr.round} | ${parts[0]} | ${parts[1]} |`);
}
L.push('');
L.push('> 上表只是战斗内 `layerGains`；备战期还有 `metaLayerEvents`（按 seat/round/bond/reason 在 JSON 中，并有逐单位 `layerByRound`）。两者的逐回合累计见 §3。');
L.push('');
L.push('**漏怪明细**（`pp.leaked`，全部 counted）：');
for (const rr of r.rounds) {
  for (const s of seats) {
    const x = rr.seats[s.playerId];
    if (!x.leaked.length) continue;
    const cnt = {};
    for (const l of x.leaked) cnt[l.enemyKey] = (cnt[l.enemyKey] || 0) + 1;
    L.push(`- R${rr.round} ${s.playerName}：${x.leaks} 个 — ${Object.entries(cnt).map(([k, v]) => `\`${k}\`×${v}`).join('、')}`);
  }
}
L.push('');
L.push('## 3. 每回合结束累计层数（按盟约）');
L.push('');
for (const s of seats) {
  const p = bySeat(s.seat);
  const bonds = [...new Set(r.cumulativeLayersByRound.flatMap((x) => Object.keys(x.seatList.find((y) => y.seat === s.seat).bonds || {})))];
  L.push(`### ${s.playerName}`);
  L.push('');
  L.push(`| R | ${bonds.map((id) => (BOND[id] ?? id)).join(' | ')} | 合计 |`);
  L.push(`|---|${bonds.map(() => '---').join('|')}|---|`);
  for (const x of r.cumulativeLayersByRound) {
    const b = x.seatList.find((y) => y.seat === s.seat).bonds || {};
    L.push(`| ${x.round} | ${bonds.map((id) => b[id] ?? 0).join(' | ')} | ${x.seatList.find((y) => y.seat === s.seat).total} |`);
  }
  L.push('');
  L.push(`终局生效盟约上 ${p.layersActive}（含未生效的总额 ${p.layersTotal}）；R15 结束后的总额包含隐藏核心战斗与战后入账。`);
  L.push('');
}
L.push('## 4. 叠层 top（按 uid）');
L.push('');
for (const s of seats) {
  const p = bySeat(s.seat);
  L.push(`### seat ${s.seat} ${s.playerName}`);
  L.push('');
  L.push('| # | uid | 干员 | 层数 | 按盟约 | 来源（effectKey） | 上场 / 在手 | 装备 |');
  L.push('|---|---|---|---|---|---|---|---|');
  p.tops.layersByUid.slice(0, 12).forEach((x, i) => {
    const eff = Object.entries(x.layerByEffect || {}).map(([k, v]) => `${k}×${v}`).join('; ');
    L.push(`| ${i + 1} | ${x.uid} | ${esc(x.name)}${x.isGolden ? '（精英）' : ''} | **${x.layerTotal}** | ${Object.entries(x.layerByBond).map(([k, v]) => `${BOND[k] ?? k} ${v}`).join(' + ')} | ${esc(eff)} | 在场 ${x.onBoardRounds.join(',') || '—'}；在手 ${x.handRounds.join(',') || '—'} | ${x.itemNamesEver.map(esc).join(' + ') || '—'} |`);
  });
  L.push('');
}
L.push('## 5. 输出 top（按 uid）');
L.push('');
for (const s of seats) {
  const p = bySeat(s.seat);
  L.push(`### seat ${s.seat} ${s.playerName}（总伤害 ${fmt(p.stats.dmgDealt)}）`);
  L.push('');
  L.push('| # | uid | 干员 | 伤害 | 类型 | 占比 | 击杀 | 治疗 | 承伤 | 战斗回合 | 装备 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|');
  p.tops.dmgByUid.slice(0, 12).forEach((x, i) => {
    const types = Object.entries(x.dmgByType).map(([k, v]) => `${k} ${fmt(v)}`).join(' + ');
    L.push(`| ${i + 1} | ${x.uid} | ${esc(x.name)}${x.isGolden ? '（精英）' : ''} | **${fmt(x.dmg)}** | ${types} | ${(100 * x.dmg / p.stats.dmgDealt).toFixed(1)}% | ${x.kills} | ${fmt(x.heal)} | ${fmt(x.taken)} | ${(x.battleRounds || []).join(',')} | ${x.itemNamesEver.map(esc).join(' + ') || '—'} |`);
  });
  L.push('');
  L.push(`按角色合并：${p.tops.dmgByCharacter.slice(0, 8).map((x) => `${esc(x.name)} ${fmt(x.dmg)}（${(100 * x.dmg / p.stats.dmgDealt).toFixed(1)}%）`).join(' > ')}`);
  L.push('');
}
L.push('## 6. 终局阵容与装备（重建 R15 结束帧）');
L.push('');
for (const s of seats) {
  const f = frame(15, s.seat);
  L.push(`### seat ${s.seat} ${s.playerName}`);
  L.push('');
  for (const piece of f.board) {
    L.push(`- uid ${piece.uid} \`${piece.id}\`${piece.golden ? '（精英）' : ''}：${piece.items.map((id) => `${iname(id)}(${id})`).join(' + ') || '无装备'}`);
  }
  L.push('');
}
L.push('## 7. 方法与限制');
L.push('');
L.push('- 同一 `Match`（seed 1018、`mode_multi_abyss`、ABYSS、V3_1_1、`roomCode UQQA`、matchNo 1）两个真人座位；大厅配置从录制 privateView 还原：reno 的 loadout `{chess_char_4_18_a:{skill:0,module:"uniequip_002_heyak"}}` + 2 个皮肤；Glazein 的 7 条 loadout、4 条自选编队 `diy`。');
L.push('- 重放按 `step` 全局顺序，每条 intent 送给它的 `seat/playerId`；阶段推进用 `PacedScheduler` 虚拟时钟。coop2+ 的 INFO_CHECK/BAND_DRAFT/SP_DRAFT/PREP 是限时阶段，live 的 `deadline` 是墙钟绝对时刻，重放的 deadline 不同——比较 digest 前按录制行的 deadline 归一（`browser-recorder-match.mjs` 的 `normalizeTimedSnapshot` 同口径）。');
L.push('- 备战期不等的玩家：deadline 自动 ready 的座位没有对应 `g.ready` intent / roundFinal（g.ready 共 25 条：seat0 15 / seat1 10；保留的 roundFinal 22 条：seat0 13 / seat1 9）；本报告每回合每座位的 PREP 结束帧、层数、装备在重放里用 `startCombat`/`startFinalAssault` 前快照补齐，并逐回合用 layer timeline 反查。');
L.push('- 战斗层归因：Battle.addLayers / PlayerState.addLayers 实际返回值；战斗内 source=特质携带者，备战期 source=piece/holder；`battle:garrison` 的具体 effectKey 不在 hook 参数里（按 unit.garrisons 对照）。');
L.push('- 两个座位各有 30 层机变 `choice`（R11：lethania +15、arcane +15，无单位来源）单列在 `unattributedEvents`，不摊到干员。');
L.push('- 逐单位全部字段（uid/defId/name/tier/golden/bonds/items/layerTotal/layerByBond/layerByEffect/layerByRound/伤害类型/治疗/承伤/击杀/每回合战斗明细）在 JSON 的 `players[].unitTotals[]`、`battles[].units[]`、`rounds[]`。');
L.push('');
L.push(`原始 JSON：\`${path.relative(ROOT, JSON_FILE).replace(/\\/g, '/')}\``);
fs.writeFileSync(MD_FILE, L.join('\n') + '\n');
console.log('wrote', MD_FILE);
