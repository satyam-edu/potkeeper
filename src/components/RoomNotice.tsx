import { useEffect } from 'react';
import type { RoomNotice as Kind } from '../lib/useRoom';

const TEXT: Record<Kind, string> = {
  RESTARTED: 'The room restarted. Getting your round back…',
  RESTORED: 'The room restarted and your round is back. Carry on.',
  CANCELLED: 'The room restarted. The round in play was cancelled. Start the next round.',
};

/** Tells everyone at the table that the room server restarted under the game, and what became of the round in play. */
export function RoomNotice({ notice, onDone }: { notice: Kind | null; onDone: () => void }) {
  useEffect(() => {
    if (!notice || notice === 'RESTARTED') return; // the first one stays until the result is known
    const t = setTimeout(onDone, 8000);
    return () => clearTimeout(t);
  }, [notice, onDone]);
  if (!notice) return null;
  return (
    <p role="status" className="fixed inset-x-3 top-3 z-50 mx-auto max-w-[420px] rounded-xl border border-neon bg-ink px-4 py-3 text-center text-sm font-bold text-neon shadow-lg">
      {TEXT[notice]}
    </p>
  );
}
