import { expect, test } from 'bun:test';
import { PresentationQueue } from '../../world-session';

function participant(mode: 'globe' | 'race', log: string[]) {
  return { mode, paused: false, activate() { log.push('start ' + mode); }, suspend() { log.push('stop ' + mode); } };
}

test('one stage presents the dive before handing off to the race, and back on reverse', () => {
  const queue = new PresentationQueue<ReturnType<typeof participant>>();
  const log: string[] = [];
  const globe = participant('globe', log), race = participant('race', log);
  queue.add(globe);
  queue.add(race);
  expect(queue.current).toBe(globe);
  globe.paused = true;
  queue.refresh();
  expect(queue.current).toBe(race);
  queue.remove(globe);
  const next = participant('globe', log);
  queue.add(next);
  expect(queue.current).toBe(next);
  queue.remove(race);
  expect(log).toEqual(['start globe', 'stop globe', 'start race', 'stop race', 'start globe']);
  expect(queue.clear()).toEqual([next]);
  expect(queue.current).toBeUndefined();
});

test('direct entry and cancellation never revive a released renderer client', () => {
  const log: string[] = [];
  const queue = new PresentationQueue<ReturnType<typeof participant>>();
  const race = participant('race', log), globe = participant('globe', log);
  queue.add(race);
  queue.add(globe);
  queue.remove(globe);
  expect(queue.current).toBe(race);
  queue.remove(race);
  queue.refresh();
  expect(queue.current).toBeUndefined();
  expect(log).toEqual(['start race', 'stop race', 'start globe', 'start race']);
});
