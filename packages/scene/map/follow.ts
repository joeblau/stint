import { wrapAngle } from './camera';

/** Heading is clockwise in degrees. Time is sampled from replay, elapsed from presentation. */
export class FollowCamera {
  heading?: number;
  followedDriverId?: string;
  lastReplayTime?: number;
  reset() {
    this.heading = this.followedDriverId = this.lastReplayTime = undefined;
  }
  update(target: number, elapsed: number, snap = false) {
    const fraction = 1 - Math.exp(-Math.max(0, elapsed) / 0.18);
    const next =
      this.heading === undefined || snap
        ? target
        : this.heading + wrapAngle(target - this.heading) * fraction;
    return (this.heading = ((next % 360) + 360) % 360);
  }
  track(id: string, heading: number, time: number, elapsed: number, playing: boolean, reduced: boolean) {
    const last = this.lastReplayTime;
    const snap =
      id !== this.followedDriverId ||
      last === undefined ||
      time < last ||
      time - last > 1 ||
      !playing ||
      reduced;
    this.followedDriverId = id;
    this.lastReplayTime = time;
    return this.update(heading, elapsed, snap);
  }
}
