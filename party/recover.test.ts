import { describe, expect, it } from 'vitest';
import { createRoom, reduce, type Action } from '../shared/engine';
import type { RoomState, RoundCopy } from '../shared/types';
import { acceptCopy } from './recover';
import { loadSaved, makeSaved } from './persist';

const run = (s: RoomState, a: Action, who: string): RoomState => {
  const r = reduce(s, a, who);
  if (!r.ok) throw new Error(`${a.type}: ${r.error}`);
  return r.state;
};
const turn = (s: RoomState) => s.players[s.currentTurnIndex]!.userId;
const lobby = () => ['p2', 'p3', 'p4', 'p5'].reduce((s, id) => run(s, { type: 'JOIN', name: id }, id), createRoom('4829', 'p1', 'P1', 5));
// round 1 played and won, so the saved game is a finished round (what a restarted room loads)
const finished = () => {
  let s = run(lobby(), { type: 'START_ROUND', sessionId: 'sess' }, 'p1');
  for (const id of ['p1', 'p2', 'p3', 'p4']) s = run(s, { type: 'PACK' }, id);
  return s;
};
// round 2: p1 packs, the rest bet up
const inPlay = () => {
  let s = run(finished(), { type: 'START_ROUND', sessionId: 'x' }, 'p1');
  s = run(s, { type: 'PACK' }, turn(s));
  for (let i = 0; i < 6; i++) s = run(s, { type: 'BET' }, turn(s));
  return s;
};
const copyOf = (s: RoomState): RoundCopy => ({
  sessionId: s.sessionId, roundNumber: s.roundNumber, rev: s.rev, pot: s.pot, currentBet: s.currentBet, currentTurnIndex: s.currentTurnIndex, showBy: s.showBy,
  players: s.players.map((p) => ({ userId: p.userId, status: p.status as 'ACTIVE' | 'PACKED', sessionBalance: p.sessionBalance, roundBet: p.roundBet })),
});
// what the room holds right after a restart: the saved game, through storage, everyone offline
const restarted = (): RoomState => {
  const r = loadSaved(JSON.parse(JSON.stringify(makeSaved(finished(), undefined, 1))), 1);
  if (!r.ok) throw new Error(r.reason);
  return r.state;
};
const accept = (c: unknown, base = restarted(), current = base, recovered: number | null = null) => acceptCopy(base, current, recovered, c);

describe('a phone copy brings the round in play back', () => {
  it('rebuilds the same round: pot, stakes, who is out, current bet and turn', () => {
    const live = inPlay();
    const r = accept(JSON.parse(JSON.stringify(copyOf(live))));
    if (!r.ok) throw new Error(r.reason);
    expect(r.state.phase).toBe('BETTING');
    expect(r.state.pot).toBe(live.pot);
    expect(r.state.currentBet).toBe(live.currentBet);
    expect(r.state.currentTurnIndex).toBe(live.currentTurnIndex);
    expect(r.state.rev).toBe(live.rev);
    expect(r.state.players.map((p) => [p.userId, p.status, p.sessionBalance, p.roundBet])).toEqual(live.players.map((p) => [p.userId, p.status, p.sessionBalance, p.roundBet]));
    expect(r.state.roundLog).toEqual(live.roundLog); // finished rounds come from the server's own save
    expect(r.state.players.reduce((n, p) => n + p.sessionBalance, 0) + r.state.pot + r.state.carryOverPot).toBe(0);
  });
  it('the restored round plays on: the next bet works', () => {
    const live = inPlay();
    const r = accept(copyOf(live));
    if (!r.ok) throw new Error(r.reason);
    expect(run(r.state, { type: 'BET' }, turn(r.state)).currentBet).toBe(live.currentBet + 5);
  });
  it('a newer copy from another phone replaces one already taken, an older one does not', () => {
    const live = inPlay();
    const first = accept(copyOf(live));
    if (!first.ok) throw new Error(first.reason);
    const later = run(live, { type: 'BET' }, turn(live));
    const base = restarted();
    expect(acceptCopy(base, first.state, live.rev, copyOf(later)).ok).toBe(true);
    expect(acceptCopy(base, first.state, live.rev, copyOf(live)).ok).toBe(false);
  });
});

describe('a copy that does not fit is refused', () => {
  const reason = (c: unknown, base = restarted(), current = base, recovered: number | null = null) => {
    const r = accept(c, base, current, recovered);
    return r.ok ? 'ACCEPTED' : r.reason;
  };
  const tweak = (f: (c: RoundCopy) => void) => { const c = copyOf(inPlay()); f(c); return c; };

  it('money that did not come from this round, a wrong pot or a break in the zero sum', () => {
    expect(reason(tweak((c) => { c.players[1]!.sessionBalance += 1; }))).toBe('money did not come from this round');
    expect(reason(tweak((c) => { c.pot += 1; }))).toBe('the pot is not the stakes');
    expect(reason(tweak((c) => { const p = c.players.find((x) => x.status === 'PACKED')!; p.sessionBalance += 5; p.roundBet -= 5; }))).toBe('a stake outside the round'); // below the entry stake
  });
  it('another game, another round, other players or a different order', () => {
    expect(reason(tweak((c) => { c.sessionId = 'other'; }))).toBe('another game');
    expect(reason(tweak((c) => { c.roundNumber = 5; }))).toBe('not the round after the saved one');
    expect(reason(tweak((c) => { c.players.pop(); }))).toBe('different players');
    expect(reason(tweak((c) => { c.players.reverse(); }))).toBe('different players or order');
  });
  it('a bet that is not a step of the base bet, a stake above the table or a turn on someone out', () => {
    expect(reason(tweak((c) => { c.currentBet += 1; }))).toBe('current bet is not a step of the base bet');
    expect(reason(tweak((c) => { c.players[2]!.roundBet = c.currentBet + 5; c.players[2]!.sessionBalance -= 0; }))).toBe('a stake outside the round');
    expect(reason(tweak((c) => { c.currentTurnIndex = c.players.findIndex((p) => p.status === 'PACKED'); }))).toBe('the turn is not on a player still in');
    expect(reason(tweak((c) => { c.showBy = 'ghost'; }))).toBe('unknown player on show');
  });
  it('the round would already be over, or the shape is wrong', () => {
    expect(reason(tweak((c) => { for (const p of c.players.slice(2)) p.status = 'PACKED'; }))).toBe('the round would already be over');
    expect(reason({ ...copyOf(inPlay()), rev: 1.5 })).toBe('malformed copy');
    expect(reason(null)).toBe('malformed copy');
    expect(reason('hello')).toBe('malformed copy');
  });
  it('a copy that is not newer than the room', () => {
    expect(reason(tweak((c) => { c.rev = 0; }))).toBe('not newer than the room');
  });
  it('once the game has moved on after the restart nothing can replace it', () => {
    const base = restarted();
    const started = run(base, { type: 'START_ROUND', sessionId: 'y' }, 'p1'); // the host tapped Next Round
    expect(reason(copyOf(inPlay()), base, started)).toBe('the game has moved on since the restart');
    const edited = run(base, { type: 'SET_BASE_BET', baseBet: 10 }, 'p1');
    expect(reason(copyOf(inPlay()), base, edited)).toBe('the game has moved on since the restart');
  });
  it('only a room that came back between rounds', () => {
    const lobbyBase = lobby();
    expect(acceptCopy(lobbyBase, lobbyBase, null, copyOf(inPlay())).ok).toBe(false);
  });
});
