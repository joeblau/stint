import { anchor, limit, radians, type Point, type Shape, type View } from './camera';

interface Bindings {
  getSize(): Shape;
  getView(): View;
  move(view: View): void;
  hit(p: Point): string | null;
  select(id: string): void;
}

const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const length = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const angle = (a: Point, b: Point) => Math.atan2(b.y - a.y, b.x - a.x) / radians;

export function bindControls(canvas: HTMLCanvasElement, target: Bindings, signal: AbortSignal) {
  const pointers = new Map<number, Point>();
  let start: Point | null = null;
  let dragged = false;
  let rotate = false;
  const point = (event: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const zoom = (factor: number, p?: Point) => {
    const size = target.getSize();
    const at = p ?? { x: size.width / 2, y: size.height / 2 };
    target.move(anchor(target.getView(), size, at, at, factor));
  };
  const north = () => target.move({ ...target.getView(), bearing: 0 });

  canvas.addEventListener(
    'pointerdown',
    (e) => {
      if (pointers.size > 1) return;
      const p = point(e);
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, p);
      if (pointers.size === 1) {
        start = p;
        dragged = false;
        rotate = e.button !== 0 || e.shiftKey || e.ctrlKey;
      } else {
        // A second finger starts a manual gesture immediately. Browsers may
        // coalesce a short pinch into start/end, without delivering a move.
        dragged = true;
        target.move(target.getView());
      }
    },
    { signal },
  );
  canvas.addEventListener(
    'pointermove',
    (e) => {
      const p = point(e);
      const previous = pointers.get(e.pointerId);
      if (!previous || !start) {
        if (!pointers.size) canvas.style.cursor = target.hit(p) ? 'pointer' : 'grab';
        return;
      }
      if (!dragged && length(start, p) < 4) return;
      dragged = true;
      canvas.style.cursor = 'grabbing';
      const size = target.getSize(),
        view = target.getView();
      if (pointers.size === 2) {
        const other = [...pointers.values()].find((loc) => loc !== previous)!;
        const ratio = length(p, other) / Math.max(1, length(previous, other));
        const turn = angle(previous, other) - angle(p, other);
        target.move(
          anchor(view, size, midpoint(previous, other), midpoint(p, other), limit(ratio, 0.5, 2), turn),
        );
      } else if (rotate) {
        const center = { x: size.width / 2, y: size.height / 2 };
        target.move(
          anchor(view, size, center, center, 1, (p.x - previous.x) * 0.42, (previous.y - p.y) * 0.24),
        );
      } else target.move(anchor(view, size, previous, p));
      pointers.set(e.pointerId, p);
    },
    { signal },
  );
  function release(e: PointerEvent) {
    if (!pointers.delete(e.pointerId) || pointers.size) return;
    if (e.type === 'pointerup' && !dragged && start && !rotate) {
      const id = target.hit(point(e));
      if (id) target.select(id);
    }
    start = null;
    canvas.style.cursor = 'grab';
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    canvas.addEventListener(name, release, { signal });
  }
  let gestureScale = 1;
  for (const type of ['gesturestart', 'gesturechange']) {
    canvas.addEventListener(
      type,
      (event) => {
        event.preventDefault();
        // iOS dispatches both PointerEvents and GestureEvents for the same pinch.
        if (pointers.size >= 2) return;
        const gesture = event as MouseEvent & { scale: number };
        const scale = gesture.scale > 0 ? gesture.scale : 1;
        if (type === 'gesturestart') target.move(target.getView());
        else zoom(limit(scale / gestureScale, 0.5, 2), point(gesture));
        gestureScale = scale;
      },
      { passive: false, signal },
    );
  }
  const clear = () => {
    for (const id of pointers.keys()) if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    pointers.clear();
    start = null;
    canvas.style.cursor = 'grab';
  };
  globalThis.window?.addEventListener('blur', clear, { signal });
  signal.addEventListener('abort', clear, { once: true });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const delta = limit(e.deltaY * (e.deltaMode === 0 ? 1 : 16), -250, 250);
      zoom(Math.exp(-delta * (e.ctrlKey ? 0.012 : 0.0032)), point(e));
    },
    { signal, passive: false },
  );
  canvas.addEventListener(
    'dblclick',
    (e) => {
      if (!target.hit(point(e))) zoom(e.shiftKey ? 0.5 : 2, point(e));
    },
    { signal },
  );
  canvas.addEventListener(
    'keydown',
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === '+' || key === '=') zoom(1.45);
      else if (key === '-') zoom(1 / 1.45);
      else if (key === 'n') north();
      else if (['w', 'a', 's', 'd'].includes(key)) {
        const size = target.getSize(),
          view = target.getView();
        const from = { x: size.width / 2, y: size.height / 2 };
        const dx = Number(key === 'a') - Number(key === 'd');
        const dy = Number(key === 'w') - Number(key === 's');
        const to = { x: from.x + 72 * dx, y: from.y + 72 * dy };
        target.move(
          e.shiftKey ? anchor(view, size, from, from, 1, dx * 15, dy * 10) : anchor(view, size, from, to),
        );
      } else return;
      e.preventDefault();
    },
    { signal },
  );
  return { zoom, north };
}
