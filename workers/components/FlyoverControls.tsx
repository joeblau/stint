"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { Pause, Play, Repeat, X } from "lucide-react";
import type { FlyoverClock } from "@stint/scene/map/flight";
import { FlyoverDrag, flyoverTarget } from "./calendar/flyoverInput";
import { timestamp } from "./hud/format";
import player from "./hud/Player.module.css";
import styles from "./FlyoverControls.module.css";

interface Props {
  clock: FlyoverClock;
  onEnd: () => void;
}

function sample(clock: FlyoverClock) {
  return { seconds: clock.time(), playing: clock.playing, loop: clock.loop, suspended: clock.suspended };
}

export default function FlyoverControls({ clock, onEnd }: Props) {
  const range = useRef<HTMLInputElement>(null);
  const drag = useMemo(() => new FlyoverDrag(clock), [clock]);
  const [{ seconds, playing, loop, suspended }, update] = useState(() => sample(clock));
  const label = playing ? "Pause flyover" : "Play flyover";

  useEffect(() => {
    // Seek immediately, but refresh the time display at most ten times per second.
    let frame = 0, last = 0;
    function tick(now: number) {
      if (now - last >= 100) {
        last = now;
        update(sample(clock));
      }
      frame = requestAnimationFrame(tick);
    }
    function refresh() {
      cancelAnimationFrame(frame);
      update(sample(clock));
      if (clock.playing && !clock.suspended) frame = requestAnimationFrame(tick);
    }
    const unsubscribe = clock.subscribe(refresh);
    const release = () => drag.finish();
    window.addEventListener("blur", release);
    refresh();
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      window.removeEventListener("blur", release);
      release();
    };
  }, [clock, drag]);

  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (clock.suspended || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
          document.querySelector('dialog[open], [role="menu"], :is(:popover-open)')) return;
      const target = event.target as Element | null;
      if (target !== range.current && target?.closest("input, textarea, select, [contenteditable], [role=slider]")) return;
      if (event.key === "Escape") onEnd();
      else if (drag.active) return;
      else if (event.code === "Space") {
        if (target instanceof HTMLButtonElement) return;
        if (!event.repeat) clock.setPlaying(!clock.playing);
      } else {
        const time = flyoverTarget(event.key, event.shiftKey, clock.time(), clock.duration);
        if (time === null) return;
        clock.seek(time);
      }
      event.preventDefault();
    }
    document.addEventListener("keydown", keyDown);
    return () => document.removeEventListener("keydown", keyDown);
  }, [clock, drag, onEnd]);

  function seek(event: PointerEvent<HTMLInputElement>) {
    if (drag.active) drag.move(event.pointerId, event.clientX, event.currentTarget.getBoundingClientRect());
  }
  function finish(event: PointerEvent<HTMLInputElement>) {
    if (event.type === "pointerup") seek(event);
    drag.finish(event.pointerId);
  }

  return (
    <div role="group" aria-label="Circuit flyover" className={styles.controls}>
      <button type="button" className={styles.play} data-testid="flyover-circuit" title={label + " (Space)"} aria-label={label}
        disabled={suspended} onClick={() => clock.setPlaying(!clock.playing)}>
        {playing ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
      </button>
      <span>{timestamp(seconds)}</span>
      <div className={player.scrub}>
        <span className={player.track} aria-hidden><span style={{ width: (seconds / clock.duration) * 100 + "%" }} /></span>
        <input ref={range} data-testid="flyover-scrub" type="range" min={0} max={clock.duration} step="any" value={seconds}
          aria-label="Flyover progress" aria-valuetext={timestamp(seconds) + " of " + timestamp(clock.duration)}
          disabled={suspended} onChange={event => { if (!drag.active) clock.seek(event.currentTarget.valueAsNumber); }}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0 || !drag.begin(event.pointerId)) return;
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture(event.pointerId);
            seek(event);
          }}
          onPointerMove={seek} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} />
      </div>
      <span className={styles.duration}>{timestamp(clock.duration)}</span>
      <button type="button" aria-pressed={loop} data-testid="flyover-loop" aria-label="Loop flyover" title="Loop flyover"
        disabled={suspended} onClick={() => clock.setLoop(!clock.loop)}><Repeat size={17} /></button>
      <button type="button" aria-label="End flyover" title="End flyover (Esc)" className={styles.end} onClick={onEnd}>
        <X size={17} /><span>End flyover</span>
      </button>
    </div>
  );
}
