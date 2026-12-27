import { memo, useLayoutEffect, useRef } from "react";
import { digitAt, rollProgress, targetPhase, wheelGlyphs } from "./odometer";
import s from "./Telemetry.module.css";

interface Props {
  value: number | null;
  text: string;
  animated: boolean;
}

function Wheel({ value, digit, animated }: Omit<Props, "text"> & { digit: number }) {
  const strip = useRef<HTMLSpanElement>(null);
  const state = useRef({ phase: digit, target: digit, value });
  useLayoutEffect(() => {
    const wheel = state.current;
    const element = strip.current!;
    const from = wheel.phase;
    const roll = animated && value !== null && wheel.value !== null;
    if (!roll) {
      wheel.target = digit;
    } else if (wheel.value !== value) {
      // A changing units digit must not restart a full turn of a slower wheel.
      if (digitAt(wheel.target) !== digit) {
        wheel.target = targetPhase(from, digit, Number(value) >= Number(wheel.value), true);
      }
    } else if (digitAt(wheel.target) !== digit) {
      wheel.target = digit; // Formatting changed without a corresponding change in the reading.
      wheel.phase = digit;
    }
    wheel.value = value;
    const start = performance.now();
    let raf = 0;
    let last = NaN;
    function draw(now: number) {
      const progress = roll && wheel.phase !== wheel.target ? rollProgress(now - start) : 1;
      wheel.phase = progress === 1 ? wheel.target : from + (wheel.target - from) * progress;
      const middle = Math.floor(wheel.phase);
      if (middle !== last) {
        wheelGlyphs(middle).forEach((glyph, i) => {
          element.children[i].textContent = String(glyph);
        });
        last = middle;
      }
      // Three stacked glyphs, each one em high. Never read layout during a roll.
      element.style.transform = "translate3d(0," + (middle - 1 - wheel.phase) + "em,0)";
      if (progress < 1) raf = requestAnimationFrame(draw);
    }
    draw(start);
    return () => cancelAnimationFrame(raf);
  }, [digit, value, animated]);

  return <span className={s.wheel}>8<span className={s.strip} ref={strip}><i /><i /><i /></span></span>;
}

export const RollingDigits = memo(function RollingDigits({ text, value, animated }: Props) {
  const characters = Array.from(text);
  return <span className={s.number}>
    <span className={s.sr}>{text}</span>
    <span aria-hidden="true">{characters.map((char, index) => {
      const place = characters.length - index - 1;
      return /[0-9]/.test(char)
        ? <Wheel key={place} value={value} digit={Number(char)} animated={animated} />
        : <span key={place}>{char}</span>;
    })}</span>
  </span>;
});
