import type { RoomState } from '../../shared/types';

export interface Winner {
  userId: string;
  name: string;
  gain: number;
}

/** Who got paid when a round just ended (BETTING → BETWEEN_ROUNDS), from the balance change. */
export function roundWinners(prev: RoomState, next: RoomState): Winner[] {
  if (prev.phase !== 'BETTING' || next.phase !== 'BETWEEN_ROUNDS') return [];
  // A restarted room that went back to an earlier round is not a win: a round that really ends keeps its number and moves the counter on.
  if (next.roundNumber !== prev.roundNumber || (next.rev ?? 0) <= (prev.rev ?? 0)) return [];
  return next.players.flatMap((p) => {
    const before = prev.players.find((q) => q.userId === p.userId)?.sessionBalance ?? p.sessionBalance;
    return p.sessionBalance > before ? [{ userId: p.userId, name: p.name, gain: p.sessionBalance - before }] : [];
  });
}

/** What a seat shows: this round's net. While betting that is minus what they have put in; between rounds it is the last finished round. */
export function seatNet(state: RoomState, p: { userId: string; roundBet: number }): number {
  return state.phase === 'BETTING' ? -p.roundBet : ((state.roundLog ?? []).at(-1)?.[p.userId] ?? 0);
}
