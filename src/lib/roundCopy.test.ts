import { describe, expect, it } from 'vitest';
import { createRoom, reduce, type Action } from '../../shared/engine';
import type { RoomState, RoundCopy } from '../../shared/types';
import { worthSending } from './roundCopy';
import { roundWinners } from './roundResult';

const run = (s: RoomState, a: Action, who: string): RoomState => {
  const r = reduce(s, a, who);
  if (!r.ok) throw new Error(`${a.type}: ${r.error}`);
  return r.state;
};
const lobby = () => ['p2', 'p3'].reduce((s, id) => run(s, { type: 'JOIN', name: id }, id), createRoom('4829', 'p1', 'P1', 5));
const turn = (s: RoomState) => s.players[s.currentTurnIndex]!.userId;
const copyOf = (s: RoomState): RoundCopy => ({ sessionId: s.sessionId, roundNumber: s.roundNumber, rev: s.rev, pot: s.pot, currentBet: s.currentBet, currentTurnIndex: s.currentTurnIndex, showBy: s.showBy, players: [] });

describe('rev', () => {
  it('counts every change in the game but not a join or a reconnect', () => {
    const s = lobby();
    expect(run(s, { type: 'JOIN', name: 'P2' }, 'p2').rev).toBe(s.rev);
    expect(run(s, { type: 'SET_CONNECTED', connected: false }, 'p2').rev).toBe(s.rev);
    const started = run(s, { type: 'START_ROUND', sessionId: 'x' }, 'p1');
    expect(started.rev).toBe(s.rev + 1);
    expect(run(started, { type: 'BET' }, turn(started)).rev).toBe(started.rev + 1);
  });
});

describe('the winner card', () => {
  const started = () => run(lobby(), { type: 'START_ROUND', sessionId: 'x' }, 'p1');
  it('shows for a round that really ended', () => {
    const b = started();
    const ended = run(run(b, { type: 'PACK' }, turn(b)), { type: 'PACK' }, turn(run(b, { type: 'PACK' }, turn(b))));
    expect(roundWinners(b, ended)).toHaveLength(1);
  });
  it('does not show when a restarted room goes back to an earlier round', () => {
    const r1 = started();
    const done = run(run(r1, { type: 'PACK' }, turn(r1)), { type: 'PACK' }, turn(run(r1, { type: 'PACK' }, turn(r1)))); // round 1 over
    let r2 = run(done, { type: 'START_ROUND', sessionId: 'y' }, 'p1');
    r2 = run(r2, { type: 'BET' }, turn(r2));
    expect(roundWinners(r2, done)).toEqual([]); // the room fell back to the end of round 1: everyone's balance goes up, nobody won
  });
});

describe('worthSending: when a phone offers its copy', () => {
  const between = () => { let s = run(lobby(), { type: 'START_ROUND', sessionId: 'x' }, 'p1'); s = run(s, { type: 'PACK' }, turn(s)); return run(s, { type: 'PACK' }, turn(s)); };
  const inPlay = () => { const s = run(between(), { type: 'START_ROUND', sessionId: 'x' }, 'p1'); return run(s, { type: 'BET' }, turn(s)); };
  it('yes: the room is back between rounds and the copy is the next round and newer', () => {
    expect(worthSending(copyOf(inPlay()), { ...between(), rev: 1 })).toBe(true);
  });
  it('no: nothing stored, the room is mid round, another round, another game or an older copy', () => {
    const base = between();
    expect(worthSending(null, base)).toBe(false);
    expect(worthSending(copyOf(inPlay()), inPlay())).toBe(false); // normal reconnect mid round
    expect(worthSending({ ...copyOf(inPlay()), roundNumber: 9 }, base)).toBe(false);
    expect(worthSending({ ...copyOf(inPlay()), sessionId: 'other' }, base)).toBe(false);
    expect(worthSending({ ...copyOf(inPlay()), rev: base.rev }, base)).toBe(false);
  });
});
