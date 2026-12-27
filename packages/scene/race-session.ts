import type { Replay } from '@stint/replay-core/types';
import type { RaceViewportHost } from './race-host';

// Keep Three out of the initial route. Views load it only after the circuit is interactive.
type Session = { users: number; host?: RaceViewportHost };
const sessions = new WeakMap<Replay, Session>();

export function viewportSession(replay: Replay): Session {
  let entry = sessions.get(replay);
  if (!entry) sessions.set(replay, (entry = { users: 0 }));
  return entry;
}

/** Hold the renderer through dynamic module loads, including when neither scene is mounted. */
export function retainViewport(replay: Replay) {
  const entry = viewportSession(replay);
  entry.users++;
  return () => {
    entry.users--;
    queueMicrotask(() => {
      if (!entry.users && sessions.get(replay) === entry) {
        sessions.delete(replay);
        entry.host?.dispose();
      }
    });
  };
}
