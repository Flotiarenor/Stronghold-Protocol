// tools/ai/rl/lab/ai-arm.mjs — the 「AI 新策略」 arm used by the AI-worst queue (generator + layout-lab AI queue host).
//
// Which strategy is "the new strategy" the player asked about: the lab's own default buying arm — the unit-score
// ranker re-ranking the legacy buy loop (`--arm chess`: the model only chooses among affordable chess slots, never an
// item), with legacy's prep/arrange/rehearsal/battle playing the rest. This is exactly the strategy object
// `run-unit-score-ab.mjs` builds for arm `chess` (createUnitScoreBot { rerank: 'chess', band: 'band_bonus',
// base: 'legacy' }), used as the match's `botStrategy` on a bot seat. Both the queue generator and the lab's AI-queue
// replay call these helpers so they cannot drift apart.

import { getData } from '../../../../server/data.js';
import { officialModeId } from '../../../../shared/versions.js';
import { createUnitScoreBot } from '../bot-unit-score.mjs';

export const AI_ARM_DEFAULT = 'chess';
export const AI_BAND = 'band_bonus';
export const AI_ROOM = 'AB-UNIT';
export const AI_SEAT = { seat: 0, playerId: 'ai_0', name: 'AI-1', isBot: true, connected: true };
export const AI_NOOP_LOG = { info() {}, debug() {}, warn() {}, error() {} };

/** Human-readable policy label stored in the queue file and shown by the dock. */
export function aiPolicyLabel(arm = AI_ARM_DEFAULT) {
  return `unit-score 购买臂 ${arm}（bot-unit-score.mjs createUnitScoreBot rerank=${arm}, band=${AI_BAND}, base=legacy）+ legacy 布阵/rehearsal`;
}

/** The version data installed in this process (the host child runs setData before importing the queue host). */
export function aiData() { return getData({ log: AI_NOOP_LOG }); }

/** Official coop ABYSS mode of the installed data (as run-unit-score-ab.mjs: officialModeId(config, 'coop', 'ABYSS')). */
export function aiModeOf(data) {
  const modeId = officialModeId(data.config, 'coop', 'ABYSS');
  if (!modeId) throw new RangeError('ai-arm: no coop ABYSS mode in the installed data');
  return { mode: 'coop', modeId, difficulty: data.config.modes[modeId].difficulty };
}

/** Build the arm exactly as run-unit-score-ab.mjs does for `chess` (base legacy, band 复奏, default rehearsal). */
export function buildAiOpponent(arm = AI_ARM_DEFAULT) {
  return createUnitScoreBot({ id: `unit-score-${arm}`, band: AI_BAND, rerank: arm, base: 'legacy' });
}

/** Board pieces (chess + token) with position / dir / items — the layout label / benchmark board. */
export function snapBoard(ps) {
  const gd = ps.gd;
  const board = [];
  for (const [key, p] of ps.board) {
    if (p.kind !== 'chess' && p.kind !== 'token') continue;
    const comma = String(key).indexOf(',');
    board.push({
      key, uid: p.uid, kind: p.kind, id: p.id, golden: p.kind === 'chess' ? !!gd.isGolden(p.id) : false,
      row: Number(String(key).slice(0, comma)), col: Number(String(key).slice(comma + 1)),
      dir: p.dir ?? 'RIGHT', items: (p.items || []).map((it) => it.id),
    });
  }
  board.sort((a, b) => a.uid - b.uid);
  return board;
}

/** `${uid}|kind|id@row,col:dir:items` keys for comparing boards (same form as the queue benchmark board). */
export function boardKeys(board) {
  return (board || []).map((p) => `${p.uid}|${p.kind}|${p.id}|${p.row}|${p.col}|${p.dir}|${(p.items || []).map((x) => x.id ?? x).join('+')}`).sort();
}
