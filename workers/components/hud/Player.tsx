import { memo, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { LoaderCircle, Pause, Play, SkipBack } from "lucide-react";
import type { Replay } from "@stint/replay-core/types";
import type { HUDProps } from "@/lib/viewer";
import { timestamp } from "./format";
import s from "./Player.module.css";

const rates = [0.5, 1, 2, 4];

// A live replay keeps its identity as its event snapshot and duration change.
const Markers = memo(function Markers({
  extras, duration, firstPlaybackTime,
}: Pick<Replay, "extras" | "duration" | "firstPlaybackTime">) {
  if (!extras || (!extras.teamRadio.length && !extras.raceControl.length) || duration <= Math.max(firstPlaybackTime, 1)) return null;
  const offset = (time: number) => (time - firstPlaybackTime) / (duration - firstPlaybackTime) * 100 + "%";
  return (
    <span className={s.markers} data-testid="timeline-markers" aria-hidden>
      {extras.raceControl
        .filter(({ time, flag, message }) => time >= firstPlaybackTime && time <= duration &&
          (/^(RED|DOUBLE YELLOW)$/i.test(flag || "") || /safety car|red flag/i.test(message)))
        .slice(0, 40)
        .map(({ id, time, flag, message }) => (
          <i key={id} data-red={flag?.toUpperCase() === "RED" || /red flag/i.test(message)}
            style={{ left: offset(time) }} />
        ))}
      {extras.teamRadio.filter(({ time }) => time >= firstPlaybackTime && time <= duration).slice(0, 60).map(({ id, time }) => (
        <b key={id} style={{ left: offset(time) }} />
      ))}
    </span>
  );
});

type PlayerProps = Pick<HUDProps,
  "replay" | "frame" | "playing" | "buffering" | "rate" | "onSeek" | "onScrub" | "onTogglePlay" | "onRate"
>;

export function Player({ replay, frame, playing, buffering, rate, onSeek, onScrub, onRate, onTogglePlay }: PlayerProps) {
  const { duration, firstPlaybackTime } = replay;
  const span = duration - firstPlaybackTime;
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const pointer = useRef<number | null>(null);
  const sentAt = useRef(-Infinity);
  const current = drag ?? frame.time;
  const preview = drag ?? hover;
  const nextRate = rates[(rates.indexOf(rate) + 1) % rates.length];
  const percent = (time: number) => span > 0 ? Math.max(0, Math.min(1, (time - firstPlaybackTime) / span)) * 100 + "%" : "0%";

  useEffect(() => () => {
    if (pointer.current !== null) onScrub(false);
  }, [onScrub]);

  function timeAt(event: PointerEvent<HTMLInputElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    // Position the thumb's center between the two ends of the visible track.
    const fraction = (event.clientX - rect.left - 6) / Math.max(1, rect.width - 12);
    return firstPlaybackTime + Math.max(0, Math.min(1, fraction)) * span;
  }

  function begin(event: PointerEvent<HTMLInputElement>) {
    if (!event.isPrimary || event.button !== 0 || pointer.current !== null) return;
    // WebKit stops delivering native range updates under pointer capture.
    event.preventDefault();
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    sentAt.current = -Infinity;
    setHover(null);
    onScrub(true);
    change(timeAt(event));
  }

  function change(value: number) {
    if (pointer.current == null) return onSeek(value);
    // Keep the thumb responsive without requesting a new replay chunk on every input sample.
    setDrag(value);
    const now = performance.now();
    if (now - sentAt.current >= 50) {
      sentAt.current = now;
      onSeek(value);
    }
  }

  function finish(event: PointerEvent<HTMLInputElement>) {
    if (event.pointerId !== pointer.current) return;
    pointer.current = null;
    onSeek(event.type === "pointerup" ? timeAt(event) : event.currentTarget.valueAsNumber);
    setDrag(null);
    onScrub(false);
  }

  function previewTime(event: PointerEvent<HTMLInputElement>) {
    if (event.pointerId === pointer.current) change(timeAt(event));
    else if (event.pointerType !== "touch" && pointer.current === null) setHover(timeAt(event));
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    const direction = ["ArrowRight", "ArrowUp"].includes(event.key) ? 1
      : ["ArrowLeft", "ArrowDown"].includes(event.key) ? -1 : 0;
    if (!direction) return;
    event.preventDefault();
    onSeek(Math.max(firstPlaybackTime, Math.min(duration, current + direction * (event.shiftKey ? 30 : 5))));
  }

  return (
    <div className={s.player} role="group" aria-label="Race playback">
      <button type="button" className={s.restart} aria-label="Restart replay" title="Restart replay"
        onClick={() => onSeek(firstPlaybackTime)}>
        <SkipBack size={16} fill="currentColor" />
      </button>
      <button type="button" className={s.play} aria-label={playing ? "Pause replay" : "Play replay"}
        title={(playing ? "Pause" : "Play") + " (Space)"} onClick={onTogglePlay} aria-busy={buffering}>
        {buffering ? <LoaderCircle size={19} className={s.loading} />
          : playing ? <Pause size={17} fill="currentColor" strokeWidth={2} />
          : <Play size={17} fill="currentColor" strokeWidth={2} style={{ marginLeft: 2 }} />}
      </button>
      <span>{timestamp(current)}</span>
      <div className={s.scrub}>
        <span className={s.track} aria-hidden><span style={{ width: percent(current) }} /></span>
        <Markers extras={replay.extras} duration={duration} firstPlaybackTime={firstPlaybackTime} />
        {preview !== null && (
          <span className={s.preview} style={{ "--at": percent(preview) } as CSSProperties} aria-hidden>
            {timestamp(preview)}
          </span>
        )}
        <input type="range" aria-label="Replay position" aria-valuetext={timestamp(current) + " of " + timestamp(duration)}
          min={firstPlaybackTime} max={Math.max(1, duration)} step="any" value={current}
          onChange={(event) => change(event.currentTarget.valueAsNumber)} onKeyDown={onKey}
          onPointerDown={begin} onPointerMove={previewTime} onPointerLeave={() => setHover(null)}
          onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} />
      </div>
      <span className={s.duration}>{timestamp(duration)}</span>
      <button type="button" className={s.rate} aria-label="Playback speed" aria-description={rate + "×"}
        title={"Change speed to " + nextRate + "×"} onClick={() => onRate(nextRate)}>
        {rate}×
      </button>
    </div>
  );
}
