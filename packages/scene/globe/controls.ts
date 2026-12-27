import { locationAt, type Frame, type Orbit } from './view';

interface Pointer { x: number; y: number }

export function gestures(
  target: HTMLElement,
  orbit: Orbit,
  frame: () => Frame,
  reduced: () => boolean,
  invalidate: () => void,
  localMap: () => boolean = () => false,
  onManual?: () => void,
  tourActive: () => boolean = () => false,
) {
  const pointers = new Map<number, Pointer>();
  const controller = new AbortController();
  const signal = controller.signal;
  let velocity: Pointer = { x: 0, y: 0 };
  let touched = 0;
  let coast = 0;

  function stop() {
    coast = 0;
    velocity = { x: 0, y: 0 };
  }

  function local(event: MouseEvent) {
    const { left, top } = target.getBoundingClientRect();
    return { x: event.clientX - left, y: event.clientY - top };
  }

  function capture() {
    for (const id of pointers.keys()) target.setPointerCapture(id);
    target.dataset.drag = 'true';
  }

  target.addEventListener('pointerdown', e => {
    if (localMap()) return;
    if (e.button !== 0 || pointers.size >= 2) return;
    stop();
    pointers.set(e.pointerId, local(e));
    // Let a tap activate its pin. Drags and two-finger gestures starting on
    // that same pin need the full globe to receive subsequent pointer events.
    const pin = (e.target as Element).closest('button');
    if (pointers.size === 1 && pin) pin.setPointerCapture(e.pointerId);
    else capture();
    touched = performance.now();
  }, { signal });

  target.addEventListener('pointermove', e => {
    const previous = pointers.get(e.pointerId);
    if (!previous) return;
    const p = local(e);
    const now = performance.now();
    const dx = p.x - previous.x, dy = p.y - previous.y;
    if (!target.dataset.drag) {
      if (Math.hypot(dx, dy) < 6) return;
      capture();
    }
    onManual?.();
    pointers.set(e.pointerId, p);
    const f = frame();
    if (pointers.size === 2) {
      const other = [...pointers.values()].find(x => x !== p)!;
      const distance = Math.max(8, Math.hypot(other.x - previous.x, other.y - previous.y));
      const next = Math.max(8, Math.hypot(other.x - p.x, other.y - p.y));
      orbit.zoom(f, (other.x + p.x) / 2, (other.y + p.y) / 2, next / distance);
      orbit.rotate(dx / 2, dy / 2, f.focal / (f.cameraRadius - 1));
      stop();
    } else if (dx || dy) {
      orbit.rotate(dx, dy, f.focal / (f.cameraRadius - 1));
      const dt = Math.max(4, now - touched);
      velocity.x = velocity.x * .44 + .56 * dx / dt;
      velocity.y = velocity.y * .44 + .56 * dy / dt;
    }
    touched = now;
    invalidate();
  }, { signal });

  const release = (e: PointerEvent) => {
    if (e.type === 'lostpointercapture' && e.target !== target && target.hasPointerCapture(e.pointerId)) return;
    if (!pointers.delete(e.pointerId) || pointers.size) return;
    if (!target.dataset.drag) return;
    delete target.dataset.drag;
    if (!reduced() && e.type === 'pointerup' && performance.now() - touched < 80) coast = performance.now();
    invalidate();
  };
  target.addEventListener('pointerup', release, { signal });
  target.addEventListener('pointercancel', release, { signal });
  target.addEventListener('lostpointercapture', release, { signal });
  target.addEventListener('wheel', e => {
    if (localMap()) return;
    e.preventDefault();
    stop();
    const p = local(e);
    const delta = e.deltaY * (e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? 160 : 1);
    const speed = e.ctrlKey ? .011 : .002;
    onManual?.();
    orbit.zoom(frame(), p.x, p.y, Math.exp(Math.max(-.75, Math.min(.75, -delta * speed))));
    invalidate();
  }, { signal, passive: false });
  target.addEventListener('dblclick', e => {
    if (localMap()) return;
    if ((e.target as Element).closest('button')) return;
    const f = frame(), p = local(e);
    if (Math.hypot(p.x - f.cx, p.y - f.cy) > f.radius) return;
    stop();
    onManual?.();
    orbit.focus(locationAt(f, p.x, p.y), f.zoom * 2.3, performance.now(), reduced());
    invalidate();
  }, { signal });
  target.addEventListener('keydown', e => {
    if (tourActive() || e.defaultPrevented) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const f = frame();
    switch (e.key) {
      case 'ArrowLeft': orbit.rotate(45, 0, f.focal / (f.cameraRadius - 1)); break;
      case 'ArrowRight': orbit.rotate(-45, 0, f.focal / (f.cameraRadius - 1)); break;
      case 'ArrowUp': orbit.rotate(0, 45, f.focal / (f.cameraRadius - 1)); break;
      case 'ArrowDown': orbit.rotate(0, -45, f.focal / (f.cameraRadius - 1)); break;
      case '+': case '=': orbit.zoom(f, f.cx, f.cy, 1.4); break;
      case '-': orbit.zoom(f, f.cx, f.cy, 1 / 1.4); break;
      case 'Home': case '0': orbit.reset(performance.now(), reduced()); break;
      default: return;
    }
    onManual?.();
    stop();
    e.preventDefault();
    invalidate();
  }, { signal });

  return {
    stop,
    tick(now: number) {
      if (!coast) return false;
      const dt = Math.max(0, Math.min(50, now - coast));
      coast = now;
      velocity.x *= Math.exp(-dt / 175);
      velocity.y *= Math.exp(-dt / 175);
      if (reduced() || Math.hypot(velocity.x, velocity.y) < .012) {
        stop();
        return false;
      }
      orbit.rotate(velocity.x * dt, velocity.y * dt, frame().focal / (frame().cameraRadius - 1));
      return true;
    },
    dispose() {
      controller.abort();
      pointers.clear();
    },
  };
}
