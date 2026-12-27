import { expect, test } from "bun:test";
import { basename } from "node:path";
import { assetURLs } from "@stint/scene/cars/assets";
import { validateFleet, validateReplayIndex } from "./stage-fixtures";

test("release QA requires the capture fleet and rejects undeclared files", () => {
  const files = [...assetURLs, "Car-LICENSE.txt"].map(url => ({
    path: "cars/" + basename(url), bytes: 1, sha256: "a".repeat(64),
  }));
  const fleet = { source: "MiamiFleet", files };
  expect(() => validateFleet(fleet)).not.toThrow();
  expect(() => validateFleet({ ...fleet, source: "CAR1" })).toThrow("full-detail");
  expect(() => validateFleet({ ...fleet, files: files.slice(1) })).toThrow("Incomplete");
  expect(() => validateFleet({ ...fleet, files: [...files, files[0]] })).toThrow("duplicate");
  expect(() => validateFleet({ ...fleet, files: [...files, { ...files[0], path: "cars/../notes" }] })).toThrow("Unexpected");
});

test("release QA rejects missing or mislabeled replay sources", () => {
  const packs = { monaco: "preview", monza: "historical", spafrancorchamps: "historical",
    yasmarina: "historical", miami: "historical", lasvegas: "historical" };
  expect(() => validateReplayIndex(packs)).not.toThrow();
  expect(() => validateReplayIndex({ ...packs, monza: "preview" })).toThrow("monza");
  expect(() => validateReplayIndex({ ...packs, monaco: "historical" })).toThrow("monaco");
  expect(() => validateReplayIndex({})).toThrow("monza");
});
