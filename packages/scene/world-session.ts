/** This registry intentionally has no runtime dependency on Three. A viewer
 * retains its device across changes of route, circuit, replay and camera. */
import type { WorldStage } from './world-stage';

const worlds = new WeakMap<HTMLElement, WorldStage>();

export function getWorld(root: HTMLElement, create: () => WorldStage) {
  let world = worlds.get(root);
  if (!world) worlds.set(root, world = create());
  return world;
}

export function disposeWorld(root: HTMLElement) {
  const world = worlds.get(root);
  worlds.delete(root);
  world?.dispose();
}

interface Participant {
  mode: 'globe' | 'race';
  paused: boolean;
  activate(): void;
  suspend(): void;
}

/** Only one client can submit GPU work. Calendar has priority until the
 * last fifth of the dive, when its stationary image fades over the race. */
export class PresentationQueue<T extends Participant> {
  private clients = new Set<T>();
  current?: T;

  add(client: T) {
    this.clients.add(client);
    this.refresh();
  }
  remove(client: T) {
    this.clients.delete(client);
    if (client === this.current) this.current = undefined;
    this.refresh();
  }
  clear() {
    const previous = Array.from(this.clients);
    this.clients.clear();
    this.current = undefined;
    return previous;
  }
  refresh() {
    let next: T | undefined;
    for (const client of this.clients) {
      if (client.paused) continue;
      if (!next || client.mode === 'globe' || next.mode !== 'globe') next = client;
    }
    if (next === this.current) return;
    const previous = this.current;
    this.current = next;
    previous?.suspend();
    next?.activate();
  }
}
