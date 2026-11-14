import { checkInvariant, reduce } from '../shared/engine';
import type { Player, RoomState, RoundCopy } from '../shared/types';

export type Accepted = { ok: true; state: RoomState } | { ok: false; reason: string };

const bad = (reason: string): Accepted => ({ ok: false, reason });
const int = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= 1_000_000;

/** A phone's copy is only a claim: this is the shape of what the server is willing to read from it. */
function asCopy(raw: unknown): RoundCopy | null {
  const c = raw as Partial<RoundCopy> | null;
  if (!c || typeof c !== 'object' || typeof c.sessionId !== 'string') return null;
  if (!int(c.roundNumber) || !int(c.rev) || !int(c.pot) || !int(c.currentBet) || !int(c.currentTurnIndex)) return null;
  if (c.showBy !== null && typeof c.showBy !== 'string') return null;
  if (!Array.isArray(c.players) || c.players.length > 10) return null;
  const ok = c.players.every((p) => p && typeof p.userId === 'string' && (p.status === 'ACTIVE' || p.status === 'PACKED') && int(p.sessionBalance) && int(p.roundBet));
  return ok ? (c as RoundCopy) : null;
}

/**
 * A restarted room came back at the end of a finished round (`base`) and has lost the round in play. One phone kept the newest
 * copy it saw; this decides whether the room may take it. The round is rebuilt from `base` by starting the next round (so the
 * entry stakes, seats, opener, round number and every finished round come from the server's own saved game), and the copy may
 * only move what happens inside that round: stakes, who is packed, the pot, the current bet, whose turn. Everything else is
 * rechecked: money only moved into the round, the pot is exactly the stakes, the zero sum holds.
 *
 * `current` is the room as it is now, and it may only be replaced while nothing has happened since the restart (`recoveredRev` is
 * the revision of a copy already taken, so a newer copy from another phone can still replace it).
 */
export function acceptCopy(base: RoomState, current: RoomState, recoveredRev: number | null, raw: unknown): Accepted {
  if (base.phase !== 'BETWEEN_ROUNDS') return bad('the room did not come back between rounds');
  if (current.phase === 'BETTING' ? current.rev !== recoveredRev : current.rev !== base.rev) return bad('the game has moved on since the restart');
  const c = asCopy(raw);
  if (!c) return bad('malformed copy');
  if (c.rev <= current.rev) return bad('not newer than the room');
  if (c.sessionId !== base.sessionId) return bad('another game');

  const start = reduce(base, { type: 'START_ROUND', sessionId: base.sessionId }, base.hostId);
  if (!start.ok) return bad(`cannot start the next round (${start.error})`);
  const s0 = start.state;
  if (c.roundNumber !== s0.roundNumber) return bad('not the round after the saved one');
  if (c.players.length !== s0.players.length) return bad('different players');
  if (!(c.currentBet >= base.baseBet) || (c.currentBet - base.baseBet) % base.baseBet !== 0) return bad('current bet is not a step of the base bet');

  const players: Player[] = [];
  for (const [i, p] of s0.players.entries()) {
    const x = c.players[i];
    if (!x || x.userId !== p.userId) return bad('different players or order');
    if (p.cashedOut) {
      players.push(p);
      continue;
    }
    if (x.roundBet < p.roundBet || x.roundBet > c.currentBet) return bad('a stake outside the round');
    if (x.sessionBalance + x.roundBet !== p.sessionBalance + p.roundBet) return bad('money did not come from this round');
    players.push({ ...p, status: x.status, sessionBalance: x.sessionBalance, roundBet: x.roundBet });
  }
  if (players.filter((p) => p.status === 'ACTIVE').length < 2) return bad('the round would already be over');
  if (players[c.currentTurnIndex]?.status !== 'ACTIVE') return bad('the turn is not on a player still in');
  if (c.showBy !== null && !players.some((p) => p.userId === c.showBy)) return bad('unknown player on show');
  const staked = players.reduce((n, p) => n + p.roundBet, 0);
  const startStaked = s0.players.reduce((n, p) => n + p.roundBet, 0);
  if (c.pot !== s0.pot - startStaked + staked) return bad('the pot is not the stakes');

  const state: RoomState = { ...s0, players, pot: c.pot, currentBet: c.currentBet, currentTurnIndex: c.currentTurnIndex, showBy: c.showBy, rev: c.rev, historyStack: [] };
  return checkInvariant(state) ? { ok: true, state } : bad('money does not add to zero');
}
