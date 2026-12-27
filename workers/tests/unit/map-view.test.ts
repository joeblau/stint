import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import MapView from "../../components/MapView";
import type { ViewProps } from "../../lib/viewer";

test("pinch input covers the viewport even before the lazy map stylesheet loads", () => {
  const html = renderToStaticMarkup(createElement(MapView, {
    track: { id: "monza" },
    circuit: { title: "Monza", venue: true },
    prefs: { satellite: false },
  } as ViewProps));
  const map = html.match(/<div[^>]*data-testid="race-map"[^>]*>/)?.[0];
  const canvases = html.match(/<canvas[^>]*>/g) ?? [];
  expect(canvases).toHaveLength(2);
  for (const tag of [map, ...canvases]) {
    expect(tag).toContain("position:absolute");
    expect(tag).toContain("inset:0");
    expect(tag).toContain("width:100%");
    expect(tag).toContain("height:100%");
  }
  expect(canvases[1]).toContain('role="region"');
  expect(canvases[1]).toContain("touch-action:none");
});
