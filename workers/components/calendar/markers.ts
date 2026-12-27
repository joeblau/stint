import type { Circuit } from "@stint/replay-core/types";
import type { Frame } from "@stint/scene/globe/view";
import { cityName, pinLabel, pins, pinSignature, type Pin } from "@stint/scene/globe/pins";

interface Memo {
  signature?: bigint;
  x?: number;
  y?: number;
  label?: string;
  flying?: boolean;
}

/** The buttons remain mounted across animation frames. Only their compositor
 * transforms change during an ordinary pan. */
export function markers(viewport: HTMLElement, ctx: CanvasRenderingContext2D) {
  const widths = new Map<string, number>();
  const memos = new WeakMap<HTMLButtonElement, Memo>();
  let visible = new Map<string, Pin>();
  let last: Circuit[] | undefined;
  let indices = new Map<string, number>();
  let buttons: NodeListOf<HTMLButtonElement>;

  function update(frame: Frame, circuits: Circuit[], selected: Circuit | null,
                  completed: Set<string>, flying: boolean) {
    if (last !== circuits) {
      last = circuits;
      indices = new Map(circuits.map((race, i) => [race.id, i]));
      buttons = viewport.querySelectorAll<HTMLButtonElement>("[data-circuit]");
      buttons.forEach(button => memos.delete(button));
    }
    ctx.font = '600 11px "Inter Variable", Arial, sans-serif';
    const groups = pins(frame, circuits, selected, text => {
      if (!widths.has(text)) widths.set(text, ctx.measureText(text).width);
      return widths.get(text)!;
    });
    visible = new Map(groups.map(group => [group.races[0].id, group]));
    ctx.setLineDash([]);
    const leader = (x: number, y: number, dx: number, dy: number, tint: string) => {
      ctx.strokeStyle = tint;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(dx, dy);
      ctx.stroke();
    };
    for (const button of buttons) {
      const group = visible.get(button.dataset.circuit!);
      if (!group) {
        if (!button.hidden) button.hidden = true;
        continue;
      }
      const { x, y, races, label, anchor } = group;
      if (anchor) leader(anchor.x, anchor.y, x, y, "#f5faffb8");
      const race = races[0];
      const active = race.id === selected?.id;
      const cluster = races.length > 1;
      const complete = races.every(c => completed.has(c.id));
      if (active && label) {
        const endX = Math.max(label.x, Math.min(label.x + label.w, x));
        const endY = Math.max(label.y, Math.min(label.y + label.h, y));
        if (Math.hypot(x - endX, y - endY) > 23) leader(x, y, endX, endY, "#e10600");
      }
      const memo = memos.get(button) ?? {};
      if (!memos.has(button)) memos.set(button, memo);
      if (button.hidden) button.hidden = false;
      if (memo.x === undefined || memo.y === undefined || Math.hypot(memo.x - x, memo.y - y) >= .25) {
        button.style.transform = `translate3d(${x - 18}px,${y - 18}px,0)`;
        memo.x = x;
        memo.y = y;
      }
      const marker = button.children[0] as HTMLSpanElement;
      const caption = button.children[1] as HTMLSpanElement;
      const signature = pinSignature(races, indices, selected, complete);
      if (memo.signature !== signature || memo.flying !== (active && flying)) {
        memo.signature = signature;
        memo.flying = active && flying;
        button.dataset.testid = `venue-${cluster ? "cluster-" : ""}${race.id}`;
        button.toggleAttribute("data-active", active);
        button.toggleAttribute("data-cluster", cluster);
        button.toggleAttribute("data-future", !complete);
        if (active) button.setAttribute("aria-current", "location");
        else button.removeAttribute("aria-current");
        marker.textContent = cluster ? races.length + "×" : race.round ? String(race.round) : "•";
        caption.textContent = pinLabel(group);
        const title = cluster ? races.length + " races. Zoom in." :
          active ? (flying ? "Flying over " : "Fly over ") + race.title : "Select " + race.title;
        button.setAttribute("aria-label", title);
        const info = cluster ? races.map(cityName).join(", ") :
          [race.round ? "Round " + race.round : "Archive", race.name, cityName(race)].join(", ");
        button.setAttribute("aria-description", info);
        button.title = info;
      }
      if (caption.hidden === !!label) caption.hidden = !label;
      if (label) {
        const offset = `translate(${Math.round((label.x - x) * 4) / 4}px,${Math.round((label.y - y) * 4) / 4}px)`;
        if (memo.label !== offset) {
          memo.label = offset;
          caption.style.transform = offset;
          caption.style.width = label.w + "px";
          caption.style.height = label.h + "px";
        }
      }
    }
  }
  return { update, get: (id: string) => visible.get(id), refresh: () => widths.clear() };
}
