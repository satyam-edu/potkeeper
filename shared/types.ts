export type Status = 'ACTIVE' | 'PACKED' | 'WAITING';
export type Phase = 'LOBBY' | 'BETTING' | 'BETWEEN_ROUNDS' | 'ENDED';

export interface Player {
  userId: string;
  name: string;
  seat: number; // clockwise order; players[] is kept sorted by seat
  status: Status;
  connected: boolean;
  sessionBalance: number; // integer ₹, may be negative
  roundBet: number; // integer ₹ put in this round (incl. entry); 0 outside BETTING
  cashedOut: boolean; // removed early; balance locked
  wantsRejoin: boolean; // a cashed out player asked to come back; the host decides
  avatarUrl?: string; // Google profile photo link (only googleusercontent.com, checked in the engine); the seat shows the first letter without it
}

export interface RoomState {
  code: string;
  sessionId: string; // minted at first START_ROUND; settle idempotency key
  hostId: string;
  baseBet: number;
  currentBet: number; // the table's stake level this round; each BET raises it by baseBet. 0 outside BETTING
  phase: Phase;
  players: Player[];
  pot: number;
  carryOverPot: number;
  currentTurnIndex: number; // index into players[]; -1 when no round is running
  startIndex: number; // index of the player who opened the last round; -1 before the first
  showBy: string | null; // userId whose Show (or the host's pot tap) is waiting for a winner; every screen shows the winner popup
  roundNumber: number;
  roundLog: Record<string, number>[]; // one entry per finished round: each player's net (payout minus what they put in), by userId
  settledBalances: Record<string, number>; // balances wallets already hold from an earlier save of this room (set by REOPEN_GAME)
  settledRounds: number; // rounds already counted by that save
  rev: number; // counts every change that matters (not a join or a connection change); a phone keeps the newest one it saw so a restarted room can take the round in play back
  historyStack: Snapshot[]; // last UNDO_DEPTH pre-action snapshots
}
export type Snapshot = Omit<RoomState, 'historyStack'>;

// Client → server messages (the `t` discriminator is the wire format).
export type ClientMessage =
  | { t: 'JOIN'; token: string; name: string; avatarUrl?: string; create?: { baseBet: number } }
  | { t: 'START_ROUND' }
  | { t: 'BET' }
  | { t: 'PACK' }
  | { t: 'SHOW' }
  | { t: 'CANCEL_SHOW' }
  | { t: 'AWARD_POT'; winnerIds: string[] }
  | { t: 'TRANSFER_HOST'; toUserId: string }
  | { t: 'UNDO' }
  | { t: 'END_GAME' }
  | { t: 'REOPEN_GAME' }
  | { t: 'NEW_GAME' }
  | { t: 'REORDER'; order: string[] }
  | { t: 'SET_BASE_BET'; baseBet: number }
  | { t: 'REMOVE_PLAYER'; userId: string }
  | { t: 'REQUEST_REJOIN' }
  | { t: 'ANSWER_REJOIN'; userId: string; allow: boolean }
  | { t: 'RECOVER'; copy: RoundCopy }
  | { t: 'RESTORE'; round: number; seats: RestoreSeat[]; opener: string; turn?: string; currentBet?: number; log: Record<string, number>[] };

/** What a phone keeps of the round in play (only while betting) and sends back when a restarted room has lost it. The server checks every part against what it already knows. */
export interface RoundCopy {
  sessionId: string;
  roundNumber: number;
  rev: number;
  pot: number;
  currentBet: number;
  currentTurnIndex: number;
  showBy: string | null;
  players: { userId: string; status: Status; sessionBalance: number; roundBet: number }[];
}

/** One player in a Restore: `total` is their Game total before the round in play (finished rounds only), `roundBet` what they have put into the round in play. */
export interface RestoreSeat {
  userId: string;
  total: number;
  roundBet?: number;
  packed?: boolean;
}

// Server → client messages.
export type ServerMessage =
  | { t: 'STATE'; state: RoomState }
  | { t: 'SETTLEMENT'; leaderboard: { userId: string; name: string; net: number }[]; payments: Payment[] }
  | { t: 'SAVE'; status: 'saved' | 'failed' } // outcome of the End Game wallet update
  | { t: 'ERROR'; code: ErrorCode; message?: string };

export interface Payment {
  from: string;
  to: string;
  amount: number;
}

export type EngineError =
  | 'NOT_HOST'
  | 'NOT_YOUR_TURN'
  | 'WRONG_PHASE'
  | 'ROOM_FULL'
  | 'BAD_INPUT'
  | 'NOT_FOUND'
  | 'NOT_ENOUGH_PLAYERS'
  | 'NOTHING_TO_UNDO'
  | 'NOT_ACTIVE'
  | 'NOT_ALLOWED'
  | 'INVARIANT';

export type ErrorCode = EngineError | 'BAD_TOKEN' | 'NOT_SAVED' | 'BAD_MESSAGE' | 'ROOM_EXISTS' | 'ROOM_NOT_FOUND' | 'NOT_JOINED';
