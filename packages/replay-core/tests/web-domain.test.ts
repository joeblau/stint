import { test, expect } from "bun:test";
import { circuits, grid } from "../catalog";
import { CircuitRoute, meters } from "../circuitRoute";
import { smoothed } from "../circuitSpline";
import { teams, modelAliases } from "../grid";
import { parseHexColor, relativeLuminance, contrastInk, computeHUDLayout } from "../palette";
import { lightingIsDay, lightingTimeLabel } from "../sun";
import { validateReplay } from "../validate";
import { RaceTiming } from "../timing";
import { TelemetryEstimator } from "../telemetryEstimator";
import { movingStartDelay, type RaceData } from "../trajectory/types";

const loop = [{lat:0,lon:0},{lat:0,lon:.001},{lat:.001,lon:.001},{lat:.001,lon:0}];
const route = new CircuitRoute(loop);
const point = (metres: number) => {
  const { lat:latitude, lon:longitude } = route.point(metres);
  return {latitude, longitude};
};
const race: RaceData = {
  version:1,title:"Grid",circuit:loop.map(p => ({latitude:p.lat,longitude:p.lon})),
  recordings:grid.slice(0,2).map((driver,k) => ({
    driver, samples:Array.from({length:151},(_,time) => ({time, heading:0,...point(10*time-5-10*k)})),
  })),
};

test("grid reserves native slots before assigning team substitutes", () => {
  expect(teams).toHaveLength(11);
  expect(modelAliases(grid)).toEqual({});
  const entries = grid.filter(d => !["LAW","OCO","HAD"].includes(d.id)).map(({id,team})=>({id,team}));
  entries.push({id:"LAW",team:"Red Bull"},{id:"TSU",team:"Racing Bulls"},{id:"CAM",team:"Haas F1 Team"});
  const expected = {LAW:"HAD",TSU:"LAW",CAM:"OCO"};
  expect(modelAliases(entries)).toEqual(expected);
  expect(modelAliases(entries.reverse())).toEqual(expected);
  expect(modelAliases([{id:"A",team:"Aston Martin Aramco"},{id:"B",team:"Scuderia Ferrari"}]))
    .toEqual({A:"ALO",B:"LEC"});
});

test("ellipsoidal closed spline, cyclic projection and sector boundaries", () => {
  const line = smoothed([...loop,loop[0],loop[0]]);
  expect(line.at(-1)).toEqual(line[0]);
  expect(meters(loop[0],loop[1])).toBeCloseTo(111.31949,5);
  expect(meters({lat:0,lon:179.999},{lat:0,lon:-179.999})).toBeCloseTo(222.63898,4);
  const curve = new CircuitRoute(line);
  const sector = curve.sectors();
  expect(sector[0].at(-1)).toEqual(sector[1][0]);
  expect(sector[2].at(-1)).toEqual(sector[0][0]);
  expect(curve.point(-50)).toEqual(curve.point(curve.length-50));
  for (let i=1;i<curve.length;i+=7) {
    const p = curve.point(i);
    const actual = curve.project(p);
    expect(actual.distance).toBeCloseTo(i,6);
    expect(curve.project(p,actual.index+1).distance).toBeCloseTo(i,6);
  }
  expect(curve.project(curve.point(curve.length/2),0).distance).toBeCloseTo(curve.length/2,6);
  expect(route.project({lat:-.00001,lon:.0005}).lateral).toBeGreaterThan(1);
  expect(() => new CircuitRoute([{lat:91,lon:0},...loop])).toThrow();
});

test("causal timing starts before the line, inverts distance and seeks without spoilers", () => {
  const timing = RaceTiming.derive(validateReplay(race),route);
  expect(timing.data.NOR.crossings[0][0]).toBe(0);
  expect(timing.data.NOR.crossings[0][1]).toBeCloseTo(.5,5);
  expect(timing.distance("NOR",0)).toBeCloseTo(-5,5);
  expect(timing.timeBehind("PIA","NOR",100)).toBeCloseTo(1,5);
  expect(timing.timeBehind("PIA","NOR",6)).toBeCloseTo(1,5);
  const copy = structuredClone(race);
  copy.recordings[0].samples[1].time = 0;
  expect(() => validateReplay(copy)).toThrow();
  copy.recordings[0].samples[1] = { ...copy.recordings[0].samples[0], time:1.5, speedKPH:20 };
  expect(movingStartDelay(validateReplay(copy).recordings[0].samples)).toBe(1.5);
  copy.recordings[0].pitStops = [{lap:1,entryTime:1,exitTime:3},{lap:1,entryTime:2,exitTime:4}];
  expect(() => validateReplay(copy)).toThrow();
});

test("raw telemetry estimates missing channels and holds gears through a shift", () => {
  const samples = race.recordings[0].samples;
  const e = new TelemetryEstimator(samples);
  expect(e.at(4).speedKPH).toBeCloseTo(36,4);
  expect(e.at(4).provenance.gear).toBe("estimated");
  const raw = new TelemetryEstimator([{...samples[0],gear:4,rpm:11900,throttle:1,drs:true},
    {...samples[1],gear:5,rpm:10500,throttle:0,drs:false}]);
  expect(raw.at(.5)).toMatchObject({gear:4,rpm:11900,throttle:.5,drs:true});
  expect(raw.at(1)).toMatchObject({gear:5,rpm:10500,throttle:0,drs:false});
});

test("venue twilight and clock labels stay local, stable over each minute", () => {
  const yas = circuits.find(c=>c.id==="yasmarina")!;
  const sepang = circuits.find(c=>c.id==="sepang")!;
  expect(lightingTimeLabel(sepang,0)).toBe("Demo time · 15:00 local");
  expect(lightingTimeLabel(yas,59.9)).toBe("Race time · 17:00 local");
  expect(lightingIsDay(yas,0)).toBe(true);
  expect(lightingIsDay(yas,7200)).toBe(false);
  expect(lightingIsDay(yas,0,"night")).toBe(false);
  expect(lightingIsDay(yas,7200,"day")).toBe(true);
});

test("brand colors, contrast and compact breakpoint", () => {
  expect(parseHexColor("f00ba5")).toBe(parseHexColor("#F00BA5"));
  expect(parseHexColor("invalid")).toBe("#FFFFFF");
  expect(relativeLuminance("#000000")).toBe(0);
  expect(contrastInk("#FFFFFF")).toBe("#0B0B0B");
  expect(computeHUDLayout(375)).toMatchObject({compact:true,playerWidth:240,standingsWidth:155});
  expect(computeHUDLayout(800)).toMatchObject({compact:false,playerWidth:254,standingsWidth:245});
});
