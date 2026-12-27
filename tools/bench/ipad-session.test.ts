import { expect, test } from "bun:test";
import { authorize, entryPath } from "./ipad-session";

test("iPad fixtures and collector are private to the active launch session", () => {
  const origin = "https://192.168.10.5:20000";
  const session = "__Host-StintQA=random";
  const access = (path: string, cookie = "", method = "GET") =>
    authorize(new Request(new URL(path, origin), { method, headers: { cookie } }), origin, "run", session);
  const route = entryPath + "?runId=run";
  const fixture = "/stint/data/replays/monza/manifest.json";
  expect(access(route)).toBe("launch");
  expect(access(entryPath + "?runId=other")).toBeFalse();
  expect(access(fixture + "?runId=run")).toBeFalse();
  expect(access(fixture, "different-" + session)).toBeFalse();
  expect(access(fixture, "other=1; " + session)).toBe("session");
  expect(access("https://different.example" + route, session)).toBeFalse();
  expect(access("/__stint_bench/run", "", "POST")).toBeFalse();
  expect(access("/__stint_bench/run", session, "POST")).toBe("session");
});
