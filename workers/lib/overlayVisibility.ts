import { useEffect, useState } from "react";

/** The HUD clock runs in monotonic seconds, independent of replay rate and seeks. */
export class OverlayVisibility {
  private last = 0;
  private pointer?: { x: number; y: number };
  private locked = false;
  visible = true;

  reveal(at: number) {
    this.last = at;
    return this.visible = true;
  }

  move(at: number, x: number, y: number) {
    if (this.pointer?.x === x && this.pointer.y === y) return this.visible;
    this.pointer = { x, y };
    return this.reveal(at);
  }

  update(at: number, interacting: boolean, enabled: boolean, idleAfter = 5) {
    const wasLocked = this.locked;
    this.locked = interacting || !enabled;
    if (this.locked || wasLocked) return this.reveal(at);
    return this.visible = at < this.last + idleAfter;
  }
}

export function useOverlayVisibility(enabled: boolean, film: boolean, transitioning = false) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    setVisible(true);
    if (!enabled) return;
    const clock = new OverlayVisibility();
    const now = () => performance.now() / 1000;
    const reveal = () => setVisible(clock.reveal(now()));
    const move = (e: PointerEvent) => setVisible(clock.move(now(), e.clientX, e.clientY));
    const poll = () => {
      // :is() keeps the other locks working in engines without :popover-open.
      const locked = transitioning || !!document.querySelector(':is(:focus-visible, dialog[open], [role="alert"], :popover-open)');
      setVisible(clock.update(now(), locked, true, film ? 1.6 : 5));
    };
    reveal();
    // Listen above both rendering canvases so renderer replacement needs no re-binding.
    const events = ["pointerdown", "wheel", "keydown", "focusin", "click", "gesturestart", "gesturechange"];
    const options = { capture: true, passive: true };
    for (const name of events) window.addEventListener(name, reveal, options);
    window.addEventListener("pointermove", move, options);
    const timer = window.setInterval(poll, transitioning ? 16 : 100);
    return () => {
      window.clearInterval(timer);
      for (const name of events) window.removeEventListener(name, reveal, true);
      window.removeEventListener("pointermove", move, true);
    };
  }, [enabled, film, transitioning]);
  return visible || !enabled || transitioning;
}
