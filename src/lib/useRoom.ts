import { useCallback, useEffect, useRef, useState } from 'react';
import PartySocket from 'partysocket';
import { reduce } from '../../shared/engine';
import { toAction } from '../../shared/messages';
import type { ClientMessage, ErrorCode, RoomState, ServerMessage } from '../../shared/types';
import { keepCopy, readCopy, worthSending } from './roundCopy';
import type { Session } from './session';

// Dev default follows the page's own address, so a phone on the laptop's IP reaches the laptop's room server.
const HOST = import.meta.env.VITE_ROOM_HOST ?? `${location.hostname}:1999`;

// Messages whose result we predict locally with the same engine the server runs.
const OPTIMISTIC = new Set<ClientMessage['t']>(['BET', 'PACK', 'SHOW', 'CANCEL_SHOW', 'AWARD_POT', 'REORDER', 'SET_BASE_BET']);

/** Shown when the room server restarted under a game: the round in play is being taken back from a phone, was restored, or could not be. */
export type RoomNotice = 'RESTARTED' | 'RESTORED' | 'CANCELLED';
const RECOVERY_WAIT_MS = 8000;

export interface RoomError {
  code: ErrorCode;
  id: number;
}

/** Live connection to one room: server state, optimistic overlay, auto-reconnect and re-JOIN. */
export function useRoom(code: string, session: Session, createBaseBet?: number) {
  const [server, setServer] = useState<RoomState | null>(null);
  const [optimistic, setOptimistic] = useState<RoomState | null>(null);
  const [error, setError] = useState<RoomError | null>(null);
  const [online, setOnline] = useState(false);
  const [save, setSave] = useState<'saving' | 'saved' | 'failed'>('saving'); // wallet update after End Game
  const [notice, setNotice] = useState<RoomNotice | null>(null);
  const seen = useRef<RoomState | null>(null); // the last state the server itself sent
  const sentRev = useRef(0);
  const wait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sock = useRef<PartySocket | null>(null);
  const view = useRef<RoomState | null>(null);
  const joined = useRef(false);
  const createRef = useRef(createBaseBet);
  if (createBaseBet) createRef.current = createBaseBet; // kept after `?create` is removed from the URL, so that doesn't reconnect

  useEffect(() => {
    joined.current = false;
    setSave('saving');
    const ws = new PartySocket({ host: HOST, room: code });
    sock.current = ws;

    ws.addEventListener('open', () => {
      setOnline(true);
      sentRev.current = 0; // a fresh connection may be to a restarted room: offer the copy again
      // `create` only on the very first JOIN; reconnects must not try to create again.
      const create = createRef.current && !joined.current ? { create: { baseBet: createRef.current } } : {};
      ws.send(JSON.stringify({ t: 'JOIN', token: session.token, name: session.name, avatarUrl: session.avatarUrl, ...create }));
    });
    ws.addEventListener('close', () => setOnline(false));
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as ServerMessage;
      if (m.t === 'STATE') {
        joined.current = true;
        if (m.state.phase !== 'ENDED') setSave('saving'); // the next End Game is a new save
        // The server's counter went backwards in the middle of a round: it restarted and came back at its last finished round.
        const last = seen.current;
        if (last && m.state.rev < last.rev && last.phase === 'BETTING' && m.state.phase === 'BETWEEN_ROUNDS') {
          setNotice('RESTARTED');
          if (wait.current) clearTimeout(wait.current);
          wait.current = setTimeout(() => setNotice((n) => (n === 'RESTARTED' ? 'CANCELLED' : n)), RECOVERY_WAIT_MS);
        } else if (m.state.phase === 'BETTING' && wait.current) {
          clearTimeout(wait.current);
          wait.current = null;
          setNotice((n) => (n === 'RESTARTED' ? 'RESTORED' : n));
        }
        seen.current = m.state;
        // Offer this phone's copy of the round in play, before keepCopy can tidy it away.
        const copy = readCopy(code);
        if (worthSending(copy, m.state) && sentRev.current !== copy.rev) {
          sentRev.current = copy.rev;
          ws.send(JSON.stringify({ t: 'RECOVER', copy } satisfies ClientMessage));
        }
        keepCopy(code, m.state);
        view.current = m.state;
        setServer(m.state);
        setOptimistic(null);
      } else if (m.t === 'SAVE') {
        setSave(m.status);
      } else if (m.t === 'ERROR') {
        view.current = null;
        setOptimistic(null); // roll back any prediction
        setError({ code: m.code, id: Date.now() });
      }
    });

    // Back from WhatsApp: don't wait for the backoff timer.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && ws.readyState !== WebSocket.OPEN) ws.reconnect();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (wait.current) clearTimeout(wait.current);
      ws.close();
    };
  }, [code, session.token, session.name]);

  const clearNotice = useCallback(() => setNotice(null), []);

  const send = useCallback(
    (msg: ClientMessage) => {
      sock.current?.send(JSON.stringify(msg));
      const base = view.current;
      const action = OPTIMISTIC.has(msg.t) ? toAction(msg, '') : null;
      if (!base || !action) return;
      const r = reduce(base, action, session.userId);
      if (r.ok) {
        view.current = r.state;
        setOptimistic(r.state);
      }
    },
    [session.userId],
  );

  return { state: optimistic ?? server, online, error, save, send, notice, clearNotice };
}
