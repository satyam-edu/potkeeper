import type { EngineError, Player, RestoreSeat, RoomState, Snapshot } from './types';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 10;
export const UNDO_DEPTH = 3;

export type Action =
  | { type: 'JOIN'; name: string; avatarUrl?: string }
  | { type: 'SET_CONNECTED'; connected: boolean }
  | { type: 'START_ROUND'; sessionId: string }
  | { type: 'BET' }
  | { type: 'PACK' }
  | { type: 'SHOW' }
  | { type: 'CANCEL_SHOW' }
  | { type: 'AWARD_POT'; winnerIds: string[] }
  | { type: 'TRANSFER_HOST'; toUserId: string }
  | { type: 'UNDO' }
  | { type: 'END_GAME' }
  | { type: 'REOPEN_GAME' }
  | { type: 'NEW_GAME' }
  | { type: 'REORDER'; order: string[] }
  | { type: 'SET_BASE_BET'; baseBet: number }
  | { type: 'REMOVE_PLAYER'; userId: string }
  | { type: 'REQUEST_REJOIN' }
  | { type: 'ANSWER_REJOIN'; userId: string; allow: boolean }
  | { type: 'RESTORE'; sessionId: string; round: number; seats: RestoreSeat[]; opener: string; turn?: string; currentBet?: number; log: Record<string, number>[] };

export type Result = { ok: true; state: RoomState } | { ok: false; error: EngineError };

/** Integer split of a pot between k winners; the remainder carries to the next round. */
export function splitPot(pot: number, k: number): { share: number; remainder: number } {
  const share = Math.floor(pot / k);
  return { share, remainder: pot - share * k };
}

/** At a showdown every player still in matches the current bet first; this is the pot that gets split. */
export const showdownPot = (s: RoomState) =>
  s.pot + s.players.filter((p) => p.status === 'ACTIVE').reduce((n, p) => n + (s.currentBet - p.roundBet), 0);

const ok = (state: RoomState): Result => ({ ok: true, state });
const err = (error: EngineError): Result => ({ ok: false, error });

export function createRoom(code: string, hostId: string, hostName: string, baseBet: number): RoomState {
  return {
    code,
    sessionId: '',
    hostId,
    baseBet,
    currentBet: 0,
    phase: 'LOBBY',
    players: [newPlayer(hostId, hostName, 0, 'ACTIVE')],
    pot: 0,
    carryOverPot: 0,
    currentTurnIndex: -1,
    startIndex: -1,
    roundNumber: 0,
    roundLog: [],
    showBy: null,
    settledBalances: {},
    settledRounds: 0,
    rev: 0,
    historyStack: [],
  };
}

const newPlayer = (userId: string, name: string, seat: number, status: Player['status']): Player => ({
  userId, name, seat, status, connected: true, sessionBalance: 0, roundBet: 0, cashedOut: false, wantsRejoin: false,
});

/** Zero-sum + integer invariant. Checked after every action. */
export function checkInvariant(s: RoomState): boolean {
  const vals = [s.pot, s.carryOverPot, s.baseBet, ...s.players.flatMap((p) => [p.sessionBalance, p.roundBet])];
  if (!vals.every(Number.isInteger)) return false;
  return s.players.reduce((n, p) => n + p.sessionBalance, 0) + s.pot + s.carryOverPot === 0;
}

export function reduce(state: RoomState, action: Action, actorId: string): Result {
  const r = apply(state, action, actorId);
  if (!r.ok) return r;
  const quiet = action.type === 'JOIN' || action.type === 'SET_CONNECTED'; // a reconnect is not a change to the game
  const next = { ...dropStaleShow(r.state), rev: (state.rev ?? 0) + (quiet ? 0 : 1) };
  return checkInvariant(next) ? ok(next) : err('INVARIANT');
}

/** A Show only lives while the round does and while whoever called it is still in (the host's pot tap always counts). */
function dropStaleShow(s: RoomState): RoomState {
  if (!s.showBy) return s;
  const by = s.players.find((p) => p.userId === s.showBy);
  const live = s.phase === 'BETTING' && !!by && (by.status === 'ACTIVE' || by.userId === s.hostId);
  return live ? s : { ...s, showBy: null };
}

function apply(s: RoomState, a: Action, actorId: string): Result {
  const isHost = actorId === s.hostId;
  switch (a.type) {
    case 'JOIN': return join(s, actorId, a.name, cleanAvatar(a.avatarUrl));
    case 'SET_CONNECTED':
      return mapPlayer(s, actorId, (p) => ({ ...p, connected: a.connected }));
    case 'START_ROUND':
      return isHost ? startRound(s, a.sessionId) : err('NOT_HOST');
    case 'BET': return s.showBy ? err('NOT_ALLOWED') : bet(s, actorId);
    case 'PACK': return s.showBy ? err('NOT_ALLOWED') : pack(s, actorId);
    case 'SHOW': {
      if (s.phase !== 'BETTING') return err('WRONG_PHASE');
      if (s.showBy) return err('NOT_ALLOWED');
      if (!isHost) { // the host can call it any time (pot tap); a player only on their turn
        const i = turnCheck(s, actorId);
        if (typeof i !== 'number') return i;
      }
      return ok({ ...s, showBy: actorId });
    }
    case 'CANCEL_SHOW':
      if (!s.showBy) return err('WRONG_PHASE');
      return isHost || actorId === s.showBy ? ok({ ...s, showBy: null }) : err('NOT_ALLOWED');
    case 'AWARD_POT': {
      if (s.phase !== 'BETTING') return err('WRONG_PHASE');
      const actor = s.players.find((p) => p.userId === actorId);
      if (!isHost && actor?.status !== 'ACTIVE') return err('NOT_ALLOWED');
      const r = award(matchBets(s), a.winnerIds);
      return r.ok ? ok(withHistory({ ...s, showBy: null }, r.state)) : r; // Undo must not reopen the popup
    }
    case 'TRANSFER_HOST': {
      if (!isHost) return err('NOT_HOST');
      const to = s.players.find((p) => p.userId === a.toUserId);
      if (!to || to.cashedOut) return err('NOT_FOUND');
      if (to.userId === s.hostId) return err('BAD_INPUT');
      return ok({ ...s, hostId: to.userId });
    }
    case 'UNDO': return isHost ? undo(s) : err('NOT_HOST');
    case 'END_GAME': return isHost ? endGame(s) : err('NOT_HOST');
    case 'REOPEN_GAME': return isHost ? reopen(s) : err('NOT_HOST');
    case 'NEW_GAME': return isHost ? newGame(s) : err('NOT_HOST');
    case 'REORDER': return isHost ? reorder(s, a.order) : err('NOT_HOST');
    case 'SET_BASE_BET': {
      if (!isHost) return err('NOT_HOST');
      if (s.phase !== 'LOBBY' && s.phase !== 'BETWEEN_ROUNDS') return err('WRONG_PHASE');
      if (!Number.isInteger(a.baseBet) || a.baseBet < 1) return err('BAD_INPUT');
      return ok({ ...s, baseBet: a.baseBet, historyStack: [] });
    }
    case 'REMOVE_PLAYER': return isHost ? remove(s, a.userId) : err('NOT_HOST');
    case 'REQUEST_REJOIN': return requestRejoin(s, actorId);
    case 'ANSWER_REJOIN': return isHost ? answerRejoin(s, a.userId, a.allow) : err('NOT_HOST');
    case 'RESTORE': return isHost ? restore(s, a) : err('NOT_HOST');
  }
}

// ---------- helpers ----------

const snap = (s: RoomState): Snapshot => {
  const { historyStack, ...rest } = s;
  void historyStack;
  return rest;
};

/** Commit `next` and remember `prev` for Undo (depth UNDO_DEPTH). */
const withHistory = (prev: RoomState, next: RoomState): RoomState => ({
  ...next,
  historyStack: [...prev.historyStack, snap(prev)].slice(-UNDO_DEPTH),
});

function mapPlayer(s: RoomState, userId: string, f: (p: Player) => Player): Result {
  if (!s.players.some((p) => p.userId === userId)) return err('NOT_FOUND');
  return ok({ ...s, players: s.players.map((p) => (p.userId === userId ? f(p) : p)) });
}

/** Next ACTIVE seat strictly after index `from` (wraps). -1 if none. */
function nextActive(players: Player[], from: number): number {
  const n = players.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from + k) % n) + n) % n;
    if (players[i]?.status === 'ACTIVE') return i;
  }
  return -1;
}

const liveCount = (s: RoomState) => s.players.filter((p) => !p.cashedOut).length;

// ---------- actions ----------

/** A profile photo link is only kept if it is a short https link on Google's own picture host: nothing else can be loaded into every player's screen. */
export function cleanAvatar(url: unknown): string | undefined {
  return typeof url === 'string' && url.length <= 300 && /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\/[\w\-./=%~:+?&]*$/i.test(url) ? url : undefined;
}

function join(s: RoomState, userId: string, name: string, avatarUrl?: string): Result {
  const existing = s.players.find((p) => p.userId === userId);
  if (existing) {
    // A cashed out player still connects (to see their screen and ask to rejoin) but stays out until the host allows it.
    return mapPlayer(s, userId, (p) => ({ ...p, name, connected: true, avatarUrl: avatarUrl ?? p.avatarUrl }));
  }
  if (s.phase === 'ENDED') return err('WRONG_PHASE');
  if (liveCount(s) >= MAX_PLAYERS) return err('ROOM_FULL');
  const status = s.phase === 'LOBBY' ? 'ACTIVE' : 'WAITING';
  return ok({ ...s, players: [...s.players, { ...newPlayer(userId, name, s.players.length, status), ...(avatarUrl && { avatarUrl }) }] });
}

function startRound(s: RoomState, sessionId: string): Result {
  if (s.phase !== 'LOBBY' && s.phase !== 'BETWEEN_ROUNDS') return err('WRONG_PHASE');
  if (liveCount(s) < MIN_PLAYERS) return err('NOT_ENOUGH_PLAYERS');
  const players = s.players.map((p) =>
    p.cashedOut ? p : { ...p, status: 'ACTIVE' as const, sessionBalance: p.sessionBalance - s.baseBet, roundBet: s.baseBet },
  );
  const next: RoomState = {
    ...s,
    players,
    phase: 'BETTING',
    sessionId: s.sessionId || sessionId,
    pot: s.carryOverPot + liveCount(s) * s.baseBet,
    currentBet: s.baseBet,
    carryOverPot: 0,
    roundNumber: s.roundNumber + 1,
  };
  const start = nextActive(players, s.startIndex);
  return ok(withHistory(s, { ...next, startIndex: start, currentTurnIndex: start }));
}

/** BET raises the table's stake by baseBet; the bettor pays up to the new level (their total in = the new level). */
export const betCost = (s: RoomState, p: Player) => s.currentBet + s.baseBet - p.roundBet;

function bet(s: RoomState, actorId: string): Result {
  const i = turnCheck(s, actorId);
  if (typeof i !== 'number') return i;
  const level = s.currentBet + s.baseBet;
  let cost = 0;
  const players = s.players.map((p, idx) => {
    if (idx !== i) return p;
    cost = level - p.roundBet;
    return { ...p, sessionBalance: p.sessionBalance - cost, roundBet: level };
  });
  return ok(withHistory(s, { ...s, players, pot: s.pot + cost, currentBet: level, currentTurnIndex: nextActive(players, i) }));
}

function pack(s: RoomState, actorId: string): Result {
  const i = turnCheck(s, actorId);
  if (typeof i !== 'number') return i;
  return ok(withHistory(s, foldAt(s, i)));
}

/** Mark player i PACKED; advance the turn; auto-award if one ACTIVE is left. Caller adds history. */
function foldAt(s: RoomState, i: number): RoomState {
  const players = s.players.map((p, idx) => (idx === i ? { ...p, status: 'PACKED' as const } : p));
  const active = players.filter((p) => p.status === 'ACTIVE');
  const next = { ...s, players };
  if (active.length === 1 && active[0]) {
    const r = award(next, [active[0].userId]);
    // award only fails on bad input; a lone ACTIVE winner is always valid
    return r.ok ? r.state : next;
  }
  return { ...next, currentTurnIndex: s.currentTurnIndex === i ? nextActive(players, i) : s.currentTurnIndex };
}

function turnCheck(s: RoomState, actorId: string): number | Result {
  if (s.phase !== 'BETTING') return err('WRONG_PHASE');
  const p = s.players[s.currentTurnIndex];
  if (!p || p.userId !== actorId || p.status !== 'ACTIVE') return err('NOT_YOUR_TURN');
  return s.currentTurnIndex;
}

/** Showdown: every ACTIVE player pays up to the current bet (the show costs what the last bet cost). */
function matchBets(s: RoomState): RoomState {
  let pot = s.pot;
  const players = s.players.map((p) => {
    if (p.status !== 'ACTIVE') return p;
    const due = s.currentBet - p.roundBet;
    pot += due;
    return { ...p, sessionBalance: p.sessionBalance - due, roundBet: s.currentBet };
  });
  return { ...s, players, pot };
}

/** Splits the pot among winners (all must be ACTIVE). Callers add history. */
function award(s: RoomState, winnerIds: string[]): Result {
  const ids = new Set(winnerIds);
  if (ids.size === 0 || ids.size !== winnerIds.length) return err('BAD_INPUT');
  const winners = s.players.filter((p) => ids.has(p.userId));
  if (winners.length !== ids.size) return err('NOT_FOUND');
  if (winners.some((p) => p.status !== 'ACTIVE')) return err('NOT_ACTIVE');
  const { share, remainder } = splitPot(s.pot, ids.size);
  const net = Object.fromEntries(s.players.filter((p) => p.roundBet > 0 || ids.has(p.userId)).map((p) => [p.userId, (ids.has(p.userId) ? share : 0) - p.roundBet]));
  const players = s.players.map((p) => ({
    ...p,
    sessionBalance: p.sessionBalance + (ids.has(p.userId) ? share : 0),
    roundBet: 0,
  }));
  return ok({
    ...s,
    players,
    carryOverPot: remainder,
    pot: 0,
    currentBet: 0,
    phase: 'BETWEEN_ROUNDS',
    currentTurnIndex: -1,
    roundLog: [...s.roundLog, net],
  });
}

function undo(s: RoomState): Result {
  const prev = s.historyStack.at(-1);
  if (!prev || s.phase === 'ENDED') return err('NOTHING_TO_UNDO');
  const players = s.players.map((p) => {
    const o = prev.players.find((x) => x.userId === p.userId);
    return o ? { ...p, sessionBalance: o.sessionBalance, roundBet: o.roundBet, status: o.status } : p;
  });
  return ok({
    ...s,
    players,
    phase: prev.phase,
    pot: prev.pot,
    carryOverPot: prev.carryOverPot,
    currentBet: prev.currentBet,
    currentTurnIndex: prev.currentTurnIndex,
    startIndex: prev.startIndex,
    roundNumber: prev.roundNumber,
    roundLog: prev.roundLog,
    sessionId: prev.sessionId,
    historyStack: s.historyStack.slice(0, -1),
  });
}

/** Close the books: refund the unfinished round, leftover carry → Host. */
function endGame(s: RoomState): Result {
  if (s.phase !== 'BETTING' && s.phase !== 'BETWEEN_ROUNDS') return err('WRONG_PHASE');
  const staked = s.players.reduce((n, p) => n + p.roundBet, 0);
  // After refunding every roundBet, only the carry-over that rolled into this round's pot is left.
  const leftover = s.pot - staked + s.carryOverPot;
  const players = s.players.map((p) => ({
    ...p,
    sessionBalance: p.sessionBalance + p.roundBet + (p.userId === s.hostId ? leftover : 0),
    roundBet: 0,
  }));
  return ok({ ...s, players, pot: 0, carryOverPot: 0, currentBet: 0, phase: 'ENDED', currentTurnIndex: -1, historyStack: [], roundNumber: s.roundNumber - (s.phase === 'BETTING' ? 1 : 0) }); // a refunded round doesn't count
}

/** After End Game (and a successful save): keep playing with the same totals. Wallets already hold everything so far, so the next save only sends what changes from here. */
function reopen(s: RoomState): Result {
  if (s.phase !== 'ENDED') return err('WRONG_PHASE');
  const settledBalances = Object.fromEntries(s.players.map((p) => [p.userId, p.sessionBalance]));
  return ok({ ...s, phase: 'BETWEEN_ROUNDS', sessionId: '', settledBalances, settledRounds: s.roundNumber, historyStack: [] });
}

/** After End Game (and a successful save): same room and players, everything back to zero. Cashed out players are dropped. */
function newGame(s: RoomState): Result {
  if (s.phase !== 'ENDED') return err('WRONG_PHASE');
  const players = s.players
    .filter((p) => !p.cashedOut)
    .map((p, seat): Player => ({ ...p, seat, status: 'ACTIVE', sessionBalance: 0, roundBet: 0 }));
  return ok({
    ...s, players, phase: 'LOBBY', sessionId: '', pot: 0, carryOverPot: 0, currentBet: 0, currentTurnIndex: -1, startIndex: -1,
    roundNumber: 0, roundLog: [], settledBalances: {}, settledRounds: 0, historyStack: [],
  });
}

function reorder(s: RoomState, order: string[]): Result {
  if (s.phase !== 'LOBBY' && s.phase !== 'BETWEEN_ROUNDS') return err('WRONG_PHASE');
  const byId = new Map(s.players.map((p) => [p.userId, p]));
  if (order.length !== s.players.length || new Set(order).size !== order.length) return err('BAD_INPUT');
  const players: Player[] = [];
  for (const [seat, id] of order.entries()) {
    const p = byId.get(id);
    if (!p) return err('BAD_INPUT');
    players.push({ ...p, seat });
  }
  // startIndex is a seat number: follow the last opener to their new seat, so the next round still opens with whoever is next after them.
  const opener = s.players[s.startIndex];
  const startIndex = opener ? players.findIndex((p) => p.userId === opener.userId) : s.startIndex;
  return ok({ ...s, players, startIndex, historyStack: [] });
}

/** A cashed out player asks to come back; nothing changes until the host answers. */
function requestRejoin(s: RoomState, userId: string): Result {
  if (s.phase === 'ENDED') return err('WRONG_PHASE');
  const p = s.players.find((q) => q.userId === userId);
  if (!p?.cashedOut) return err('NOT_ALLOWED');
  return mapPlayer(s, userId, (q) => ({ ...q, wantsRejoin: true }));
}

/** Allow: they return with their locked balance and play from the next round (at once in the lobby). Decline: the request is dropped. */
function answerRejoin(s: RoomState, userId: string, allow: boolean): Result {
  const p = s.players.find((q) => q.userId === userId);
  if (!p?.cashedOut || !p.wantsRejoin) return err('NOT_FOUND');
  if (!allow) return mapPlayer(s, userId, (q) => ({ ...q, wantsRejoin: false }));
  if (s.phase === 'ENDED') return err('WRONG_PHASE');
  if (liveCount(s) >= MAX_PLAYERS) return err('ROOM_FULL');
  const status: Player['status'] = s.phase === 'LOBBY' ? 'ACTIVE' : 'WAITING';
  const players = s.players.map((q) => (q.userId === userId ? { ...q, cashedOut: false, wantsRejoin: false, status } : q));
  return ok({ ...s, players, historyStack: [] }); // like a removal, Undo can't go back past it
}

const MONEY_MAX = 1_000_000;
const money = (n: unknown): n is number => Number.isInteger(n) && Math.abs(n as number) <= MONEY_MAX;

/**
 * Recovery for a game whose room was lost: the Host rebuilds it in a fresh room (lobby, nothing played) from the last known
 * totals. `seats` is the clockwise order and must name exactly the players in the room. With `turn` the round in play is
 * restored too (pot = what everyone put in); without it the room resumes between rounds. Anything the engine can't make
 * sense of is rejected whole, and the zero-sum check in `reduce` still has the last word.
 */
function restore(s: RoomState, a: Extract<Action, { type: 'RESTORE' }>): Result {
  if (s.phase !== 'LOBBY' || s.roundNumber !== 0) return err('WRONG_PHASE');
  const ids = a.seats.map((x) => x.userId);
  const byId = new Map(s.players.map((p) => [p.userId, p]));
  if (ids.length !== s.players.length || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) return err('BAD_INPUT');
  const inRound = a.turn !== undefined;
  if (!Number.isInteger(a.round) || a.round < (inRound ? 1 : 0) || a.round > 10_000 || !ids.includes(a.opener)) return err('BAD_INPUT');
  if (!Array.isArray(a.log) || a.log.length > 10_000) return err('BAD_INPUT');
  for (const entry of a.log) {
    if (typeof entry !== 'object' || entry === null) return err('BAD_INPUT');
    if (!Object.entries(entry).every(([id, n]) => byId.has(id) && money(n))) return err('BAD_INPUT');
  }
  const level = inRound ? a.currentBet : 0;
  if (!money(level) || level < 0 || (inRound && level < s.baseBet)) return err('BAD_INPUT');
  let pot = 0;
  const players: Player[] = [];
  for (const [seat, x] of a.seats.entries()) {
    const staked = inRound ? x.roundBet ?? 0 : 0;
    if (!money(x.total) || !money(staked) || staked < 0 || staked > level) return err('BAD_INPUT');
    pot += staked;
    players.push({ ...byId.get(x.userId)!, seat, status: x.packed ? 'PACKED' : 'ACTIVE', sessionBalance: x.total - staked, roundBet: staked });
  }
  const turnAt = inRound ? players.findIndex((p) => p.userId === a.turn) : -1;
  if (inRound && (players[turnAt]?.status !== 'ACTIVE' || players.filter((p) => p.status === 'ACTIVE').length < MIN_PLAYERS)) return err('BAD_INPUT');
  return ok({
    ...s, players, pot, carryOverPot: 0, currentBet: level, phase: inRound ? 'BETTING' : 'BETWEEN_ROUNDS',
    sessionId: s.sessionId || a.sessionId, currentTurnIndex: turnAt, startIndex: ids.indexOf(a.opener), roundNumber: a.round,
    roundLog: a.log, showBy: null, historyStack: [],
  });
}

function remove(s: RoomState, userId: string): Result {
  if (userId === s.hostId) return err('NOT_ALLOWED'); // transfer host first
  if (s.phase === 'ENDED') return err('WRONG_PHASE');
  const i = s.players.findIndex((p) => p.userId === userId);
  const p = s.players[i];
  if (!p || p.cashedOut) return err('NOT_FOUND');
  // Mid-round, an ACTIVE leaver folds: stake stays in the pot, turn moves on, auto-win may trigger.
  const folded = s.phase === 'BETTING' && p.status === 'ACTIVE' ? foldAt(s, i) : s;
  const players = folded.players.map((q) => (q.userId === userId ? { ...q, cashedOut: true, status: 'PACKED' as const } : q));
  return ok({ ...folded, players, historyStack: [] }); // can't undo past a removal
}
