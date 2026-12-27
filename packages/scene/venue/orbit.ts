import type { Camera } from '@stint/replay-core/types';
import { Vector3 } from 'three/webgpu';
import { clamp, type MiamiRoad } from './road';

interface OrbitInput {
  mode(): Camera;
  active(): boolean;
  select(id: string): void;
  pick(x: number, y: number): string | undefined;
  breakout(): void;
  invalidate(): void;
  reduced(): boolean;
}
const rad = Math.PI / 180;

/** Keep tracking the selected car until a pan explicitly detaches the aim. */
export class FreeOrbitController {
  readonly target = new Vector3();
  azimuth = 0;
  elevation = 18 * rad;
  radius = 12;
  detached = false;
  private yawRate = 0;
  private pitchRate = 0;
  private hero?: string;

  recenter() {
    this.detached = false;
    this.azimuth = 0;
    this.elevation = 18 * rad;
    this.radius = 12;
    this.stop();
  }
  private stop() {
    this.yawRate = this.pitchRate = 0;
  }
  rotate(x: number, y: number) {
    this.azimuth = (this.azimuth - x * 0.006) % (Math.PI * 2);
    this.elevation = clamp(this.elevation + y * 0.006, 2 * rad, 85 * rad);
  }
  zoom(delta: number) {
    this.radius = clamp(this.radius * Math.exp(delta * 0.0015), 3.5, 180);
  }
  pan(x: number, y: number, height: number) {
    this.detached = true;
    const c = Math.cos(this.azimuth),
      s = Math.sin(this.azimuth),
      f = this.radius / Math.max(1, height);
    this.target.x -= f * (x * c + y * s);
    this.target.z += f * (x * s - y * c);
  }
  coast(ms: number, reduced: boolean) {
    if (reduced || ms > 100 || Math.abs(this.yawRate) + Math.abs(this.pitchRate) < 0.01) {
      this.stop();
      return false;
    }
    const fade = Math.exp(-ms / 125);
    this.rotate(this.yawRate * 125 * (1 - fade), this.pitchRate * 125 * (1 - fade));
    this.yawRate *= fade;
    this.pitchRate *= fade;
    return true;
  }
  place(id: string, pivot: Vector3, eye: Vector3, target: Vector3, road: MiamiRoad) {
    if (this.hero !== id) {
      this.hero = id;
      this.detached = false;
    }
    if (!this.detached) {
      this.target.copy(pivot);
      this.target.y += 0.65;
    } else this.target.y = road.orbitFloor(this.target, this.target.y - 0.65) + 0.65;
    const r = this.radius * Math.cos(this.elevation);
    target.copy(this.target);
    eye
      .set(Math.sin(this.azimuth) * r, this.radius * Math.sin(this.elevation), Math.cos(this.azimuth) * r)
      .add(target);
    eye.y = Math.max(eye.y, road.orbitFloor(eye, target.y - 0.65) + 0.45);
  }

  bind(canvas: HTMLCanvasElement, input: OrbitInput, signal: AbortSignal) {
    const pointers = new Map<number, { x: number; y: number; startX: number; startY: number; button: number }>();
    let dragged = false,
      last = 0,
      vx = 0,
      vy = 0;
    const orbit = () => input.active() && input.mode() === 'orbit';
    const moveAllowed = () => orbit() || input.mode() === 'chase' || input.mode() === 'rearQuarter';
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        if (!input.active() || (e.button !== 0 && e.button !== 2)) return;
        if (!pointers.size) {
          dragged = false;
          this.stop();
          vx = vy = 0;
          last = e.timeStamp;
        }
        pointers.set(e.pointerId, {
          x: e.clientX,
          y: e.clientY,
          startX: e.clientX,
          startY: e.clientY,
          button: e.button,
        });
        canvas.setPointerCapture(e.pointerId);
        if (pointers.size > 1) {
          dragged = true;
          if (moveAllowed() && !orbit()) input.breakout();
        }
      },
      { signal },
    );
    canvas.addEventListener(
      'pointermove',
      (e) => {
        const p = pointers.get(e.pointerId);
        if (!input.active() || !p) return;
        if (!dragged && Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < 8) return;
        dragged = true;
        if (!moveAllowed()) return;
        if (!orbit()) input.breakout();
        const dx = e.clientX - p.x,
          dy = e.clientY - p.y;
        const other = pointers.size > 1 && [...pointers.values()].find((q) => q !== p);
        if (other) {
          const old = Math.hypot(p.x - other.x, p.y - other.y),
            next = Math.hypot(e.clientX - other.x, e.clientY - other.y);
          if (old > 1 && next > 1) this.radius = clamp((this.radius * old) / next, 3.5, 180);
          this.pan(dx / 2, dy / 2, canvas.clientHeight);
          vx = vy = 0;
        } else if (e.shiftKey || p.button === 2) {
          this.pan(dx, dy, canvas.clientHeight);
          vx = vy = 0;
        } else {
          this.rotate(dx, dy);
          const dt = Math.max(8, e.timeStamp - last);
          vx = clamp(dx / dt, -2, 2);
          vy = clamp(dy / dt, -2, 2);
        }
        last = e.timeStamp;
        p.x = e.clientX;
        p.y = e.clientY;
        input.invalidate();
      },
      { signal },
    );
    canvas.addEventListener(
      'pointerup',
      (e) => {
        const p = pointers.get(e.pointerId);
        pointers.delete(e.pointerId);
        if (!input.active() || !p || pointers.size) return;
        if (!dragged && p.button === 0 && Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < 8) {
          const rect = canvas.getBoundingClientRect();
          const id = input.pick(e.clientX - rect.left, e.clientY - rect.top);
          if (id) input.select(id);
        } else if (orbit() && !input.reduced() && e.timeStamp - last < 60) {
          this.yawRate = vx;
          this.pitchRate = vy;
          input.invalidate();
        }
      },
      { signal },
    );
    const cancel = (e: PointerEvent) => pointers.delete(e.pointerId);
    canvas.addEventListener('pointercancel', cancel, { signal });
    canvas.addEventListener('lostpointercapture', cancel, { signal });
    canvas.addEventListener(
      'contextmenu',
      (e) => {
        if (input.active() && moveAllowed()) e.preventDefault();
      },
      { signal },
    );
    canvas.addEventListener(
      'dblclick',
      () => {
        if (orbit()) {
          this.recenter();
          input.invalidate();
        }
      },
      { signal },
    );
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!orbit()) return;
        e.preventDefault();
        this.zoom(e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1));
        input.invalidate();
      },
      { signal, passive: false },
    );
    document.addEventListener(
      'keydown',
      (e) => {
        if (
          !orbit() ||
          e.defaultPrevented ||
          e.altKey ||
          e.ctrlKey ||
          e.metaKey ||
          (e.target as Element | null)?.closest('input,textarea,select,button,[contenteditable],[role=slider]') ||
          document.querySelector('dialog[open],[role=dialog],[role=menu]')
        )
          return;
        let x = 0,
          y = 0;
        switch (e.code) {
          case 'KeyR':
            this.recenter();
            break;
          case 'Equal':
          case 'NumpadAdd':
            this.zoom(-90);
            break;
          case 'Minus':
          case 'NumpadSubtract':
            this.zoom(90);
            break;
          case 'KeyW':
          case 'ArrowUp':
            y = 14;
            break;
          case 'KeyS':
          case 'ArrowDown':
            y = -14;
            break;
          case 'KeyA':
          case 'ArrowLeft':
            x = 14;
            break;
          case 'KeyD':
          case 'ArrowRight':
            x = -14;
            break;
          default:
            return;
        }
        if (x || y) {
          if (e.shiftKey || e.code.startsWith('Key')) this.pan(x, y, canvas.clientHeight);
          else this.rotate(x, y);
        }
        e.preventDefault();
        this.stop();
        input.invalidate();
      },
      { capture: true, signal },
    );
  }
}
