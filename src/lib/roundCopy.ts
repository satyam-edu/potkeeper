import type { RoomState, RoundCopy } from '../../shared/types';

const key = (code: string) => `pk_copy_${code}`;

/** Read this phone's copy of the round in play for a room, if it kept one. */
export function readCopy(code: string): RoundCopy | null {
  try {
    const raw = localStorage.getItem(key(code));
    return raw ? (JSON.parse(raw) as RoundCopy) : null;
  } catch {
    return null; // storage blocked or unreadable: this phone just can't help a recovery
  }
}

/**
 * After every update from the server: keep what a restarted room would need to take the round in play back. Only while betting.
 * Between rounds the copy is kept until the round it belongs to is behind us, because that is exactly when a restarted room asks for it.
 */
export function keepCopy(code: string, s: RoomState) {
  try {
    if (s.phase === 'BETTING') {
      const copy: RoundCopy = {
        sessionId: s.sessionId, roundNumber: s.roundNumber, rev: s.rev, pot: s.pot, currentBet: s.currentBet,
        currentTurnIndex: s.currentTurnIndex, showBy: s.showBy,
        players: s.players.map((p) => ({ userId: p.userId, status: p.status, sessionBalance: p.sessionBalance, roundBet: p.roundBet })),
      };
      localStorage.setItem(key(code), JSON.stringify(copy));
    } else {
      const old = readCopy(code);
      if (old && (s.phase !== 'BETWEEN_ROUNDS' || old.sessionId !== s.sessionId || old.roundNumber <= s.roundNumber)) localStorage.removeItem(key(code));
    }
  } catch {
    /* storage blocked (private window, full): the game works the same, this phone just keeps no copy */
  }
}

/** Should this phone offer its copy? Only when the room is between rounds at the round before the copy's, and the copy is newer. */
export function worthSending(copy: RoundCopy | null, s: RoomState): copy is RoundCopy {
  return !!copy && s.phase === 'BETWEEN_ROUNDS' && copy.sessionId === s.sessionId && copy.roundNumber === s.roundNumber + 1 && copy.rev > s.rev;
}
