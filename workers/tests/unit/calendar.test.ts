import { describe, expect, test } from "bun:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { circuits, season } from "@stint/replay-core/catalog";
import type { Circuit } from "@stint/replay-core/types";
import { findCircuits, monthGrid, weekendDates, weekendStatus } from "../../components/calendar/dates";
import { FlyoverDrag, flyoverTarget } from "../../components/calendar/flyoverInput";
import SeasonGlobe, { CalendarFallback, canUse2DCanvas, mountGlobe, type GlobeProps } from "../../components/SeasonGlobe";

describe("Season calendar", () => {
  test("every local race weekend appears on the right days of a Monday-first calendar", () => {
    const days = Array.from({ length: 12 }, (_, i) => monthGrid(2026, i + 1, season)).flat();
    expect(days.filter(Boolean)).toHaveLength(365);
    for (const race of season) {
      const dates = days.filter(day => day?.race === race).map(day => day!.date);
      expect(dates).toHaveLength(3);
      expect(dates.at(0)).toBe(race.startDate);
      expect(dates.at(-1)).toBe(race.endDate);
    }
    expect(monthGrid(2026, 9, season)[4]?.race?.id).toBe("monza");
    expect(monthGrid(2026, 11, season)[6]?.race?.id).toBe("mexicocity");
    expect(monthGrid(2026, 11, season)[7]?.race).toBeUndefined();
  });

  test("compact dates keep both months and skip unscheduled circuits", () => {
    const dates = (id: string) => weekendDates(circuits.find(c => c.id === id)!);
    expect(dates("monza")).toBe("4–6 Sep");
    expect(dates("mexicocity")).toBe("30 Oct–1 Nov");
    expect(dates("imola")).toBe("");
  });

  test("status switches at midnight where the event happens, including the day after the race", () => {
    const status = (id: string, now: string) =>
      weekendStatus(circuits.find(c => c.id === id)!, Date.parse(now));
    expect(status("suzuka", "2026-03-26T14:59:59Z")).toBe("Upcoming");
    expect(status("suzuka", "2026-03-26T15:00:00Z")).toBe("Race weekend");
    expect(status("lasvegas", "2026-11-22T07:59:59Z")).toBe("Race weekend");
    expect(status("lasvegas", "2026-11-22T08:00:00Z")).toBe("Completed");
    expect(status("imola", "2026-01-01T00:00:00Z")).toBeNull();
  });

  test("search covers the complete archive, country, city and accented track names", () => {
    const ids = (query: string) => findCircuits(circuits, query).map(c => c.id);
    expect(ids("")).toHaveLength(40);
    expect(ids("  sao  PAULO ")).toEqual(["interlagos"]);
    expect(ids("nurburgring")).toEqual(["nurburgring"]);
    expect(ids("Spa Francorchamps")).toEqual(["spafrancorchamps"]);
    expect(ids("Italy")).toEqual(expect.arrayContaining(["monza", "imola", "mugello"]));
    expect(ids("Italy Imola")).toEqual(["imola"]);
    expect(ids("nonexistent track")).toHaveLength(0);
  });
});

describe("Circuit flyover controls", () => {
  test("dragging pauses the clock and restores playback only for the original pointer", () => {
    const clock = {
      playing: true, suspended: false, duration: 300, seconds: 0,
      setPlaying(playing: boolean) { this.playing = playing; },
      seek(seconds: number) { this.seconds = seconds; },
    };
    const drag = new FlyoverDrag(clock);
    const slider = { left: 20, width: 112 };
    expect(drag.begin(1)).toBe(true);
    expect(clock.playing).toBe(false);
    expect(drag.begin(2)).toBe(false);
    drag.move(1, 76, slider);
    expect(clock.seconds).toBe(150);
    drag.move(2, 126, slider);
    drag.finish(2);
    expect(clock.seconds).toBe(150);
    expect(clock.playing).toBe(false);
    drag.move(1, -5, slider);
    expect(clock.seconds).toBe(0);
    drag.move(1, 500, slider);
    expect(clock.seconds).toBe(300);
    drag.finish(1);
    expect(clock.playing).toBe(true);
    expect(drag.active).toBe(false);
    clock.setPlaying(false);
    drag.begin(3);
    drag.finish();
    expect(clock.playing).toBe(false);
    clock.suspended = true;
    expect(drag.begin(4)).toBe(false);
  });

  test("keyboard seeking stays within the pass and ignores unrelated keys", () => {
    expect(flyoverTarget("ArrowLeft", false, 20, 90)).toBe(15);
    expect(flyoverTarget("ArrowRight", true, 20, 90)).toBe(50);
    expect(flyoverTarget("ArrowDown", true, 20, 90)).toBe(0);
    expect(flyoverTarget("ArrowUp", false, 87, 90)).toBe(90);
    expect(flyoverTarget("Home", false, 17, 90)).toBe(0);
    expect(flyoverTarget("End", false, 17, 90)).toBe(90);
    expect(flyoverTarget("Tab", false, 17, 90)).toBeNull();
  });
});

function injectGlobal(target: object, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  return () => {
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  };
}

function collectElements(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return out;
  out.push(node);
  collectElements(node.props.children as ReactNode, out);
  return out;
}

describe("SeasonGlobe 2D canvas fallback", () => {
  const monza = season.find(c => c.id === "monza")!;
  const madrid = season.find(c => c.id === "madrid")!;

  test("mountGlobe degrades cleanly to the DOM calendar fallback when 2D and GPU contexts are unavailable", async () => {
    class FakeStyle {
      cssText = "";
      opacity = "";
      pointerEvents = "";
      transform = "";
      width = "";
      height = "";
      cursor = "";
      private values = new Map<string, string>();
      setProperty(name: string, value: string) { this.values.set(name, value); }
      removeProperty(name: string) { this.values.delete(name); }
      getPropertyValue(name: string) { return this.values.get(name) ?? ""; }
    }

    class FakeElement extends EventTarget {
      dataset: Record<string, string> = {};
      style = new FakeStyle();
      hidden = false;
      tabIndex = 0;
      title = "";
      textContent = "";
      parentNode: FakeElement | null = null;
      children: FakeElement[] = [];
      clientWidth = 1280;
      clientHeight = 720;
      private attrs = new Map<string, string>();

      setAttribute(name: string, value: string) { this.attrs.set(name, value); }
      getAttribute(name: string) { return this.attrs.get(name) ?? null; }
      removeAttribute(name: string) { this.attrs.delete(name); }
      toggleAttribute(name: string, force?: boolean) {
        if (force) this.attrs.set(name, "");
        else this.attrs.delete(name);
      }
      appendChild(child: FakeElement) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      replaceChildren(...nodes: FakeElement[]) {
        for (const existing of this.children) existing.parentNode = null;
        this.children = [];
        for (const node of nodes) this.appendChild(node);
      }
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
      }
      closest(_selector: string): FakeElement | null { return null; }
      querySelector(_selector: string): FakeElement | null { return null; }
      querySelectorAll(_selector: string): FakeElement[] { return []; }
      hasPointerCapture(_id: number) { return false; }
      setPointerCapture(_id: number) {}
      releasePointerCapture(_id: number) {}
    }

    class FakeCanvasElement extends FakeElement {
      width = 0;
      height = 0;
      getContext(_type: string): CanvasRenderingContext2D | null {
        return null;
      }
    }

    let resizeCallback: (() => void) | undefined;
    class FakeResizeObserver {
      constructor(callback: () => void) { resizeCallback = callback; }
      observe() {}
      disconnect() { resizeCallback = undefined; }
    }

    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const win = Object.assign(new EventTarget(), {
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: false }),
    });
    const doc = Object.assign(new EventTarget(), {
      hidden: false,
      fonts: { ready: Promise.resolve() },
      body: new FakeElement(),
      createElement(tag: string) {
        return tag === "canvas" ? new FakeCanvasElement() : new FakeElement();
      },
    });

    const restore = [
      injectGlobal(globalThis, "HTMLCanvasElement", FakeCanvasElement),
      injectGlobal(globalThis, "window", win),
      injectGlobal(globalThis, "document", doc),
      injectGlobal(globalThis, "location", { search: "" }),
      injectGlobal(globalThis, "ResizeObserver", FakeResizeObserver),
      injectGlobal(globalThis, "requestAnimationFrame", (cb: FrameRequestCallback) => {
        const id = nextFrameId++;
        frames.set(id, cb);
        return id;
      }),
      injectGlobal(globalThis, "cancelAnimationFrame", (id: number) => {
        frames.delete(id);
      }),
    ];

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      if (type === "2d") return null;
      return originalGetContext.call(this, type as never);
    } as typeof HTMLCanvasElement.prototype.getContext;

    try {
      expect(canUse2DCanvas()).toBe(false);

      // Verify positive detection when a 2D context is available.
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
        return type === "2d" ? ({} as CanvasRenderingContext2D) : null;
      } as typeof HTMLCanvasElement.prototype.getContext;
      expect(canUse2DCanvas()).toBe(true);

      // Restore null 2D context for the remainder of the fallback test.
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
        if (type === "2d") return null;
        return originalGetContext.call(this, type as never);
      } as typeof HTMLCanvasElement.prototype.getContext;
      expect(canUse2DCanvas()).toBe(false);

      const main = new FakeElement();
      const viewport = new FakeElement();
      const sky = new FakeCanvasElement();
      const surface = new FakeElement();
      const overlay = new FakeCanvasElement();
      const jet = new FakeElement();
      const pinButtons = season.map(circuit => {
        const button = new FakeElement();
        button.dataset.circuit = circuit.id;
        button.appendChild(new FakeElement());
        button.appendChild(new FakeElement());
        return button;
      });
      viewport.closest = (selector: string) => (selector === "main" ? main : null);
      viewport.querySelector = (selector: string) => {
        if (selector === "[data-sky]") return sky;
        if (selector === "[data-surface]") return surface;
        if (selector === "[data-routes]") return overlay;
        if (selector === "[data-jet]") return jet;
        return null;
      };
      viewport.querySelectorAll = (selector: string) => (selector === "[data-circuit]" ? pinButtons : []);

      let unavailableCount = 0;
      let flightCompleted = 0;
      const baseProps: GlobeProps = {
        circuits: season,
        selected: monza,
        transitioning: "race",
        onFlightComplete: () => { flightCompleted++; },
        reducedMotion: true,
        onSelect: () => {},
        onFlyover: () => {},
        onEnd: () => {},
        resetKey: 0,
        zoomKey: 0,
        statusTime: Date.parse("2026-09-10T00:00:00Z"),
      };

      // Rendering the component itself never throws when getContext("2d") is null.
      const initialHtml = renderToStaticMarkup(createElement(SeasonGlobe, baseProps));
      expect(initialHtml).toContain('data-testid="season-globe"');

      // Mounting exercises overlay.getContext("2d"), ResizeObserver -> drawSky, RAF -> render/drawRoutes/markers,
      // and async GPU initialization falling through to DOM fallback.
      const globe = mountGlobe(viewport as unknown as HTMLDivElement, baseProps, () => {
        unavailableCount++;
      });

      resizeCallback?.();
      for (const [id, cb] of [...frames]) {
        frames.delete(id);
        cb(16);
      }

      await globe.ready;

      expect(unavailableCount).toBe(1);
      expect(globe.unavailable).toBe(true);
      expect(viewport.dataset.backend).toBe("dom");
      expect(surface.dataset.renderer).toBe("dom");
      expect(flightCompleted).toBe(1);

      // Post-fallback calls remain safe no-ops.
      globe.update({ ...baseProps, selected: madrid, zoomKey: 1 });
      globe.select(monza.id);
      globe.dispose();
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
      for (const undo of restore.reverse()) undo();
    }
  });

  test("CalendarFallback renders an accessible DOM calendar and supports selecting and navigating races", () => {
    const statusTime = Date.parse("2026-09-10T00:00:00Z");
    const selectedHistory: Circuit[] = [];
    const onSelect = (circuit: Circuit) => { selectedHistory.push(circuit); };

    const html = renderToStaticMarkup(createElement(CalendarFallback, {
      circuits: season,
      selected: monza,
      statusTime,
      onSelect,
    }));
    expect(html).toContain('data-testid="calendar-dom-fallback"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Monza");
    expect(html).toContain("4–6 Sep");
    expect(html).toContain("Completed");
    expect(html).toContain('data-testid="venue-monza"');
    expect(html).toContain('aria-current="location"');
    expect(html).toContain('aria-label="Previous race"');
    expect(html).toContain('aria-label="Next race"');

    // Interactive clicks on Previous, Next, and individual race buttons call onSelect.
    const tree = CalendarFallback({ circuits: season, selected: monza, statusTime, onSelect });
    const elements = collectElements(tree);
    const prevButton = elements.find(el => el.type === "button" && el.props["aria-label"] === "Previous race")!;
    const nextButton = elements.find(el => el.type === "button" && el.props["aria-label"] === "Next race")!;
    const suzukaButton = elements.find(el => el.type === "button" && el.props["data-testid"] === "venue-suzuka")!;

    expect(prevButton.props.disabled).toBe(false);
    expect(nextButton.props.disabled).toBe(false);
    (prevButton.props.onClick as () => void)();
    (nextButton.props.onClick as () => void)();
    (suzukaButton.props.onClick as () => void)();

    const monzaIndex = season.findIndex(c => c.id === monza.id);
    expect(selectedHistory.map(c => c.id)).toEqual([
      season[monzaIndex - 1].id,
      season[monzaIndex + 1].id,
      "suzuka",
    ]);

    // Keyboard navigation moves focus to adjacent/first/last venue buttons.
    const focused: number[] = [];
    const fakeList = {
      children: season.map((_, idx) => ({
        querySelector: () => ({ focus: () => { focused.push(idx); } }),
      })),
    };
    const keyEvent = (key: string) => {
      let prevented = false;
      return {
        key,
        preventDefault() { prevented = true; },
        get prevented() { return prevented; },
        currentTarget: { closest: () => fakeList },
      };
    };
    const monzaButton = elements.find(el => el.type === "button" && el.props["data-testid"] === "venue-monza")!;
    const onKeyDown = monzaButton.props.onKeyDown as (event: ReturnType<typeof keyEvent>) => void;
    const down = keyEvent("ArrowDown");
    onKeyDown(down);
    const home = keyEvent("Home");
    onKeyDown(home);
    const end = keyEvent("End");
    onKeyDown(end);
    expect(down.prevented).toBe(true);
    expect(home.prevented).toBe(true);
    expect(end.prevented).toBe(true);
    expect(focused).toEqual([monzaIndex + 1, 0, season.length - 1]);

    // Overview mode (no race selected) with archive circuits disables Previous and jumps to Round 1 on Next.
    const overviewHtml = renderToStaticMarkup(createElement(CalendarFallback, {
      circuits,
      selected: null,
      statusTime,
      onSelect,
    }));
    expect(overviewHtml).toContain("Season Calendar");
    expect(overviewHtml).toContain('data-testid="venue-imola"');
    const overviewTree = CalendarFallback({ circuits, selected: null, statusTime, onSelect });
    const overviewButtons = collectElements(overviewTree);
    const overviewPrev = overviewButtons.find(el => el.type === "button" && el.props["aria-label"] === "Previous race")!;
    const overviewNext = overviewButtons.find(el => el.type === "button" && el.props["aria-label"] === "Next race")!;
    expect(overviewPrev.props.disabled).toBe(true);
    expect(overviewNext.props.disabled).toBe(false);
    (overviewNext.props.onClick as () => void)();
    expect(selectedHistory.at(-1)?.id).toBe(season[0].id);
  });
});
