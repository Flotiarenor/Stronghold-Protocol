// tools/ai/rl/act.mjs — the legal-intent enumerator (the action space) of the solo training environment.
//
// `enumerateIntents(m, ps)` returns every intent the engine would accept from `PlayerState` `ps` at this moment, as
// `{ type, args, apply(m, ps) }`:
//   type ∈ buy | refresh | freeze | levelUp | sell | move | equip | art | destroy | reward | choice | ready
//   args  the intent's arguments (the shape of the client's `g.*` message, without the `t`)
//   apply the engine's own handler: it sends the same `g.*` message a client would (shared/protocol.js) to the
//         match's intent router `Match._handle` (server/match/match/intents.js), which calls the PlayerState method
//         (`buy`, `refresh`, `freeze`, `levelUp`, `sell`, `move`, `equip`, `useArt`, `destroy`, `pickReward`,
//         `pickPersonalChoice` / `pickCard`, `setReady`) and returns its result unchanged.
//
// The rule this file follows: **only the engine decides legality**. Nothing here re-implements a game rule; a
// candidate is enumerated by asking the engine's own predicates and readers:
//   ps._gate()                         the prep gate (server/match/player/prep.js: alive, PREP, not Ready)
//   ps.handSlot(kind)                  the regular / equipment-row free slot (server/match/player/pieces.js)
//   ps.priceOf(slot)                   the effective price after the onPrice hooks (player/economy.js; a pure read)
//   ps.deployMap(), ps._placementOf()  the placement class / deploy map (server/match/board.js, player/basics.js)
//   ps._legal(piece, r, c[, owner])    full placement legality: tile class, chest marks, summon ranges (placement.js)
//   ps._roomForOutOfRange(...)         whether an in-place turn can return an owner's range-bound summons (placement.js)
//   ps.deployCount / ps.deployCap      the deploy cap (player/basics.js)
//   ps._slotPolicy()                   the equip-slot arithmetic of the room's rule set (shared/plugins/rules.js)
//   ps.gd.chess / item / token, m.chessExcluded, m.registry.has(...)   data lookups
// The remaining conditions are pure state reads (slot sold, funds, item type, area of a piece, offer slots) — the
// same fields the handlers read in their own first lines.
//
// What is deliberately NOT enumerated (each one is argued in NOTES-act.md):
//   * `g.ready {ready:false}` — Ready reverses the prep's terminal action; see NOTES §4.
//   * no-op moves (a piece onto its own tile with its own facing, a card into its own slot) — no state change.
//   * equip with a consume-on-equip item (博士投影 …) — the effect decides whether the target is accepted and the
//     engine has no read-only predicate for that (the engine's own external-AI digest skips them for the same reason,
//     aiDigest.js:112-117); promotion is therefore a gap of the contract's type set, not of this file.
//
// Intents live in PREP (all types) and in the 机变 draft SP_DRAFT (`choice`, its own gate); every other phase has no
// candidate. The enumerator never mutates the match and never draws from any RNG (priceOf / _legal / deployMap are
// pure reads), so calling it twice in a row yields the same list.

import { PHASE } from '../../../shared/constants.js';
import { chessIsDiy, itemForbidsDiy } from '../../../shared/itemRules.js';
import { DIRS } from '../../../server/sim/dir.js';
import { FIELD, freeSlot, inField, legalTiles, parseKey, pieceDir, tileKey } from '../../../server/match/board.js';
import { itemKey } from '../../../server/match/gamedata.js';
import { TEMP_SIZE } from '../../../server/match/player/common.js';

/** The closed type set of the shared contract, in the order the enumerator emits. */
export const INTENT_TYPES = Object.freeze([
  'buy', 'refresh', 'freeze', 'levelUp', 'sell', 'move', 'equip', 'art', 'destroy', 'reward', 'choice', 'ready',
]);

/**
 * Every intent the engine accepts from `ps` right now.
 *
 * @param {import('../../../server/match/Match.js').Match} m the owning match (a real Match: `apply` uses its router)
 * @param {import('../../../server/match/PlayerState.js').PlayerState} ps the player to act for
 * @returns {Array<{ type: string, args: object, apply: (m: any, ps: any) => { ok?: true, error?: string, detail?: string } }>}
 */
export function enumerateIntents(m, ps) {
  const out = [];
  if (!m || !ps || !ps.alive || typeof ps._gate !== 'function') return out;
  const seen = new Set();
  const add = (type, args) => {
    const key = type + '|' + JSON.stringify(args);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type, args, apply: (mm, pp) => applyIntent(mm, pp, type, args) });
  };
  // 机变 draft: one card per turn, its own gate (MatchSpDraft.pickCard), not the prep gate
  if (m.phase === PHASE.SP_DRAFT) {
    addDraftChoices(m, ps, add);
    return out;
  }
  if (m.phase !== PHASE.PREP) return out;
  if (ps._gate()) return out; // eliminated / not PREP / already Ready: no prep intent is legal
  addBuys(m, ps, add);
  addRefresh(m, ps, add);
  add('freeze', {}); // the only condition is the prep gate (PlayerEconomy.freeze)
  addLevelUp(m, ps, add);
  addSells(ps, add);
  addMoves(ps, add);
  addEquips(ps, add);
  addArts(m, ps, add);
  addDestroys(ps, add);
  addRewards(m, ps, add);
  addPersonalChoices(m, ps, add);
  addReady(ps, add);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// buy / refresh / levelUp / sell

/**
 * g.buy {slot}. PlayerEconomy.buy's own checks: slot present and unsold, the effective price ≤ funds, room in the
 * regular hand (or the equipment row in 规程: ps.handSlot(kind)), and a chess slot the player may gain from.
 */
function addBuys(m, ps, add) {
  const slots = Array.isArray(ps.shop?.slots) ? ps.shop.slots : [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (!slot || slot.sold) continue;
    if (ps.funds < ps.priceOf(slot)) continue;
    if (ps.handSlot(slot.kind) < 0) continue;
    if (slot.kind === 'chess') {
      const rec = ps.gd.chess(slot.id);
      if (!rec || (rec.isDiy && !rec.diyFor) || m.chessExcluded(rec)) continue;
    } else if (!ps.gd.item(slot.id)) continue;
    add('buy', { slot: i });
  }
}

/** g.refresh {}: a free refresh, or one the player can pay for (PlayerEconomy.refresh). */
function addRefresh(m, ps, add) {
  const free = ps.shop.freeRefreshes > 0;
  if (free || ps.funds >= ps.gd.refreshPrice) add('refresh', {});
}

/** g.levelUp {}: below the max level, test-shop queue empty, price affordable (PlayerEconomy.levelUp). */
function addLevelUp(m, ps, add) {
  if (m.test === true && ps._testShopNext) return; // a queued test shop blocks the upgrade
  if (ps.shop.level >= ps.gd.maxShopLevel) return;
  if (ps.funds < Math.max(0, ps.shop.upgradePrice)) return;
  add('levelUp', {});
}

/** g.sell {uid}: every owned chess, wherever it stands (PlayerEconomy.sell refuses items and tokens). */
function addSells(ps, add) {
  for (const piece of ps.allChess()) add('sell', { uid: piece.uid });
}

// ---------------------------------------------------------------------------------------------------------------
// move

/**
 * g.move {uid, to, dir}. The candidate targets are the engine's own answer to "where may this piece go":
 *   board  the tiles `legalTiles(deployMap, placementClass)` lists that `ps._legal` then accepts, for each facing
 *   hand   every slot (a move or a swap; `_moveToHand` decides), for every card; items only off 规程
 *   temp   the visible equipment row, 规程 only, items only (`move` refuses every other temp destination)
 * A move that would only re-assert the current state (own tile with its own facing, own slot) is skipped.
 */
function addMoves(ps, add) {
  const equipHand = ps.equipHand === true;
  const map = ps.deployMap();
  const hand = ps.hand;
  const free = freeSlot(hand);
  for (const piece of ownedPieces(ps)) {
    const loc = ps.find(piece.uid);
    if (!loc || loc.area === 'equipped') continue;
    const onBoard = loc.area === 'board';
    // --- board targets -------------------------------------------------------
    if (piece.kind !== 'item') {
      const pos = ps._placementOf(piece);
      for (const [r, c] of legalTiles(map, pos)) {
        const key = tileKey(r, c);
        const occ = ps.board.get(key) || null;
        // a summon dropped onto its own owner swaps with it: legality is checked from the owner's new tile
        const ownerAfter = piece.kind === 'token' && onBoard && occ && occ !== piece && occ.uid === piece.ownerUid
          ? { key: loc.key, piece: occ, dir: pieceDir(occ) } : null;
        if (!ps._legal(piece, r, c, ownerAfter)) continue;
        if (occ === piece) {
          // in-place re-orientation; a range-bound owner's summons must have a way back (placement.js _reorient)
          for (const dir of DIRS) {
            if (pieceDir(piece) === dir) continue;
            if (piece.kind === 'chess' && !ps._roomForOutOfRange(piece, key, dir)) continue;
            add('move', { uid: piece.uid, to: { area: 'board', row: r, col: c }, dir });
          }
          continue;
        }
        if (piece.kind === 'chess') {
          if (onBoard) {
            // board → board: the displaced occupant must be legal on the tile the moving piece leaves
            if (occ) {
              const ownSummon = occ.kind === 'token' && occ.ownerUid === piece.uid;
              if (!ownSummon) {
                const [sr, sc] = parseKey(loc.key);
                if (!ps._legal(occ, sr, sc)) continue;
              }
            }
          } else if (!occ || occ.kind !== 'chess') {
            // hand / temp → board: entering the field costs a deploy slot unless a chess card is swapped out
            if (ps.deployCount >= ps.deployCap) continue;
          }
        } else if (onBoard) {
          // board → board: the swapped-out piece must be legal back on the dragged summon's tile
          if (occ) {
            const [sr, sc] = parseKey(loc.key);
            if (!ps._legal(occ, sr, sc)) continue;
          }
        } else {
          // hand / temp → board: a summon takes an empty tile, and only while its owner is deployed
          if (occ) continue;
          if (![...ps.board.values()].some((p) => p.uid === piece.ownerUid)) continue;
        }
        for (const dir of DIRS) add('move', { uid: piece.uid, to: { area: 'board', row: r, col: c }, dir });
      }
    }
    // --- hand targets --------------------------------------------------------
    for (let idx = 0; idx < hand.length; idx++) {
      if (loc.area === 'hand' && loc.idx === idx) continue; // no-op
      if (equipHand && piece.kind === 'item') continue; // move() refuses an item into the regular hand (BAD_TILE)
      const occ = hand[idx] || null;
      if (piece.kind === 'token' && onBoard) {
        // _moveToHand: a withdrawn summon joins its owner's stack, takes the slot, or a free one; else HAND_FULL
        const stack = [...hand, ...ps.temp].some((p) => p && p.kind === 'token' && p.ownerUid === piece.ownerUid && p.id === piece.id);
        if (!(occ == null || stack || free >= 0)) continue;
      } else if (piece.kind === 'chess' && onBoard) {
        if (occ == null) {
          // free slot
        } else if (occ.kind === 'token' && occ.ownerUid === piece.uid) {
          // the withdrawn piece takes a slot held by one of its own summons (which leaves with it)
        } else if (occ.kind === 'chess') {
          // swap: the bench card takes the withdrawn piece's tile, so it must be legal there
          const [sr, sc] = parseKey(loc.key);
          if (!ps._legal(occ, sr, sc)) continue;
        } else if (!(free >= 0 || hand.some((p) => p && p.kind === 'token' && p.ownerUid === piece.uid))) {
          continue; // a summon of another owner blocks the slot and nothing else is free: HAND_FULL
        }
      }
      add('move', { uid: piece.uid, to: { area: 'hand', idx } });
    }
    // --- temp targets (规程 equipment row) ------------------------------------
    if (equipHand && piece.kind === 'item') {
      for (let idx = 0; idx < TEMP_SIZE; idx++) {
        if (loc.area === 'temp' && loc.idx === idx) continue; // no-op
        add('move', { uid: piece.uid, to: { area: 'temp', idx } });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// equip

/**
 * g.equip {itemUid, targetUid, replaceUid?}. PlayerState.equip's checks: an EQUIP card in the hand / temp, a chess
 * target (bench targets only while the room allows bench equipping), the item's own 「不可装备于自选干员」
 * restriction, the room's slot policy, and — with every slot used — which equipped card is replaced (`replaceUid`,
 * enumerated for each card on the target). Consume-on-equip items are not enumerated (see the header).
 */
function addEquips(ps, add) {
  const policy = ps._slotPolicy();
  const benchOk = ps.gd.config.version?.rules?.benchEquip !== false;
  const targets = ps.allChess();
  for (const item of ps.itemCards()) {
    const rec = ps.gd.item(item.id);
    if (!rec || rec.itemType !== 'EQUIP') continue;
    if (typeof rec.kind === 'string' && rec.kind.startsWith('consume_on_equip')) continue;
    const forbidsDiy = itemForbidsDiy(rec);
    for (const target of targets) {
      if (!benchOk && ps.find(target.uid)?.area !== 'board') continue;
      if (forbidsDiy && chessIsDiy(ps.gd.chess(target.id))) continue;
      if (!policy.accepts(target.items || [], rec)) continue;
      const items = target.items || [];
      const full = policy.occupies(rec) && policy.slotsUsed(items) >= policy.slotCap(ps.gd.equipSlots(target.id));
      if (full && items.length) {
        // the replace dialog: every equipped card is a legal pick (absent ⇒ the first, the engine's default)
        for (const worn of items) if (worn && Number.isInteger(worn.uid)) add('equip', { itemUid: item.uid, targetUid: target.uid, replaceUid: worn.uid });
      } else {
        add('equip', { itemUid: item.uid, targetUid: target.uid });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// art

/**
 * g.art {itemUid, row, col, dir?}. PlayerState.useArt's checks: a MAGIC card in the hand / temp, a registered effect,
 * the per-round Art limit, a tile inside the own row band, and a facing. The facing is only a decision while the
 * Art's own range grid (`rec.rangeGrid`, the field useArt reads) is more than the single tile under the cursor; a
 * one-tile Art is offered once, with the default facing (RIGHT).
 *
 * Whether the *effect* accepts the tile (画卷 needs an operator in its range, 教鞭 needs no open choice) is decided
 * inside the effect handler and cannot be asked without running it; such a candidate is still returned here and its
 * `apply` then carries the engine's own `{ error }` (nothing changes on a refusal — see NOTES-act.md §5).
 */
function addArts(m, ps, add) {
  if (!(ps.round.arts < ps.gd.maxArtsPerRound)) return;
  for (const item of ps.itemCards()) {
    const rec = ps.gd.item(item.id);
    if (!rec || rec.itemType !== 'MAGIC') continue;
    if (!m.registry.has('item:' + itemKey(item.id))) continue;
    const grid = Array.isArray(rec.rangeGrid) && rec.rangeGrid.length ? rec.rangeGrid : [[0, 0]];
    const single = grid.length === 1 && Array.isArray(grid[0]) && grid[0][0] === 0 && grid[0][1] === 0;
    for (let r = FIELD.r0; r <= FIELD.r1; r++) {
      for (let c = FIELD.c0; c <= FIELD.c1; c++) {
        if (!inField(r, c)) continue;
        if (single) add('art', { itemUid: item.uid, row: r, col: c });
        else for (const dir of DIRS) add('art', { itemUid: item.uid, row: r, col: c, dir });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// destroy / reward / choice / ready

/** g.destroy {uid}: every item in the hand / temp; equipped cards are locked (PlayerItems.destroy). */
function addDestroys(ps, add) {
  for (const item of ps.itemCards()) add('destroy', { uid: item.uid });
}

/** g.reward {idx}: the slots of the first queued offer (PlayerPrep.pickReward). */
function addRewards(m, ps, add) {
  const offer = ps.offers && ps.offers[0];
  if (!offer || !Array.isArray(offer.slots)) return;
  for (let idx = 0; idx < offer.slots.length; idx++) {
    const slot = offer.slots[idx];
    if (!slot || slot.sold) continue;
    if (ps.handSlot(slot.kind) < 0) continue;
    if (slot.kind === 'chess') {
      const rec = ps.gd.chess(slot.id);
      if (!rec || (rec.isDiy && !rec.diyFor) || m.chessExcluded(rec)) continue;
    } else if (!ps.gd.item(slot.id)) continue;
    const price = Number.isFinite(slot.price) && slot.price > 0 ? Math.trunc(slot.price) : 0;
    if (price > ps.funds) continue;
    add('reward', { idx });
  }
}

/** g.choice {idx, choiceId}: the open personal 教鞭 choice for its owner, held inside PREP (MatchSpDraft). */
function addPersonalChoices(m, ps, add) {
  const pending = ps.personalChoice;
  if (!pending || ps.ready || pending.round !== m.round || !Array.isArray(pending.cards)) return;
  for (let idx = 0; idx < pending.cards.length; idx++) add('choice', { idx, choiceId: pending.id });
}

/** g.choice {idx}: this player's 机变 turn, one of the cards still available (MatchSpDraft.pickCard). */
function addDraftChoices(m, ps, add) {
  const sp = m.sp;
  if (!sp || typeof m.spTurn !== 'function' || m.spTurn() !== ps.playerId) return;
  if (sp.picks && sp.picks[ps.playerId] != null) return;
  for (const card of sp.cards || []) {
    if (!card || !Number.isInteger(card.idx)) continue;
    if (!m.spCardAvailable(card)) continue;
    add('choice', { idx: card.idx });
  }
}

/**
 * g.ready {ready:true}. PlayerPrep.setReady refuses while a personal choice or a command draft is open and while the
 * temp row blocks Ready (the 规程 family accepts overflow after its client confirmation). The prep gate already
 * guarantees alive / PREP / not Ready.
 */
function addReady(ps, add) {
  if (ps.personalChoice) return;
  if (ps.commandDrafts && ps.commandDrafts.length) return;
  if (ps.tempBlocksReady) return;
  add('ready', { ready: true });
}

// ---------------------------------------------------------------------------------------------------------------
// apply: the client's message → the match's existing intent router

/** The `g.*` message a client sends for this intent (shared/protocol.js, the `C2S` table). */
function messageOf(type, args) {
  const msg = { t: 'g.' + type };
  switch (type) {
    case 'buy': msg.slot = args.slot; break;
    case 'sell': msg.uid = args.uid; break;
    case 'destroy': msg.uid = args.uid; break;
    case 'reward': msg.idx = args.idx; break;
    case 'levelUp': case 'refresh': case 'freeze': break;
    case 'move':
      msg.uid = args.uid;
      msg.to = args.to;
      if (args.dir !== undefined) msg.dir = args.dir;
      break;
    case 'equip':
      msg.itemUid = args.itemUid;
      msg.targetUid = args.targetUid;
      if (args.replaceUid !== undefined) msg.replaceUid = args.replaceUid;
      break;
    case 'art':
      msg.itemUid = args.itemUid;
      msg.row = args.row;
      msg.col = args.col;
      if (args.dir !== undefined) msg.dir = args.dir;
      break;
    case 'choice':
      msg.idx = args.idx;
      if (args.choiceId !== undefined) msg.choiceId = args.choiceId;
      break;
    case 'ready': msg.ready = args.ready; break;
    default: throw new TypeError(`unknown intent type ${type}`);
  }
  return msg;
}

/**
 * Run one enumerated intent through the engine. `Match._handle` is the intent router the platform itself uses
 * (server/match/match/platform.js): it hands the message to the PlayerState method and returns its result unchanged.
 */
function applyIntent(m, ps, type, args) {
  return m._handle(ps, messageOf(type, args));
}

// ---------------------------------------------------------------------------------------------------------------
// small readers shared by the builders

/** Every owned piece in the containers: board / hand / temp (equipped items are reached through their holder). */
function ownedPieces(ps) {
  const out = [];
  for (const p of ps.board.values()) out.push(p);
  for (const p of ps.hand) if (p) out.push(p);
  for (const p of ps.temp) if (p) out.push(p);
  return out;
}
