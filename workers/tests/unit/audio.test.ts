import { describe, expect, test } from "bun:test";
import { parseExtras, activeRadioAt } from "@stint/replay-core/events";
import { sha256 } from "@stint/replay-core/hash";
import type { CarState, Driver, RaceFrame, Replay, Track } from "@stint/replay-core/types";
import { type Bank, decodePCM, EngineInput, highWord, lowWord, packInput, S, SpatialSceneBox, unitFor, unread } from "../../lib/audio/input";
import { EngineSynthesizer, units } from "../../lib/audio/synth";
import { EngineProcessor } from "../../lib/audio/stint-engine";
import { Ambience, FilmMicrophone, limitScale, Reflections } from "../../lib/audio/ambience";
import { acousticSample, type Acoustics, doppler, driverHash, driverSeed, perspectives, SceneWriter } from "../../lib/audio/scene";
import { readScore } from "../../lib/audio/score";
import { Sampler } from "../../lib/audio/stint-score";
import { AudioCoordinator, policy } from "../../lib/audio/coordinator";
import { defaults } from "../../lib/preferences";
import {
  decodeRadio, duration, level, MAX_RADIO_DECODE_SECONDS, MAX_RADIO_PCM_BYTES, messages,
  RADIO_CACHE_MAX_BYTES, radioClaimKey, RadioLibrary, RadioVoice, teamInk, validateDecodedRadio,
} from "../../lib/audio/radio";
import { RaceAudio } from "../../lib/engine";
import { audioLimit } from "../../lib/sync/limits";

const resources = import.meta.dir+"/../../../apple/Stint/Resources/";
const bytes = (name: string) => Bun.file(resources+"Audio/"+name).arrayBuffer();
const telemetry = {rpm:12000,gear:7,inPit:false,drs:false,throttle:1,brake:0,speedKPH:200};
const bank: Bank = {};
for (const key of ["Montreal","Monza","Pursuit","Grandstand"] as const) bank[key] = decodePCM(await bytes(key+".wav"));

describe("Engine and worklet", () => {
  test("all control fields round-trip, clamp and never alias the unread sentinel", () => {
    const word = packInput({...telemetry,inPit:true,drs:true,brake:.25},4,255);
    expect(word).toEqual(0xff8040ff04372ee0n);
    const input = new EngineInput();
    input.read(word);
    expect({...input}).toEqual({rpm:12000,gear:7,inPit:true,drs:true,unitIndex:4,throttle:1,brake:64/255,roadSpeed:128/255,source:255});
    const max = packInput({...telemetry,rpm:1e9,gear:35,inPit:true,brake:2,speedKPH:410},255,511,true);
    expect(max).not.toBe(unread);
    input.read(max);
    expect([input.rpm,input.gear,input.inPit,input.brake,input.roadSpeed,input.source]).toEqual([65535,8,false,1,1,255]);
    expect(packInput({...telemetry,rpm:-2,gear:-99,speedKPH:-1,throttle:-1},0,256)).toBe(0n);
  });
  test("triple buffering takes the latest complete snapshot once", () => {
    const producer = new SpatialSceneBox(), consumer = new SpatialSceneBox(producer.buffer);
    for (let i=1;i<=120;i++) {
      producer.next.scene[2] = i;
      const input = packInput(telemetry,i%5,i);
      producer.publish(input);
      if (i%3) continue;
      const packet = consumer.read()!;
      expect(packet.scene[2]).toBe(i);
      const a = new EngineInput(), b = new EngineInput();
      a.read(input);
      b.readParts(Atomics.exchange(packet.words,lowWord,0xffffffff),Atomics.exchange(packet.words,highWord,0xffffffff));
      expect(b).toEqual(a);
      expect(Atomics.load(packet.word,0)).toBe(unread);
      expect(consumer.read()).toBeUndefined();
    }
  });
  test("five profiles match OpenF1 team names and 513-sample unit-RMS tables", () => {
    expect(["Alpine","Haas F1 Team","Visa Cash App Racing Bulls","Aston Martin","Audi","Cadillac","unknown"].map(unitFor))
      .toEqual([0,1,2,3,4,1,0]);
    for (const unit of units) for (const channel of unit.tables) {
      expect(channel[512]).toBe(channel[0]);
      expect(channel.slice(0,512).reduce((x,y)=>x+y*y,0)/512).toBeCloseTo(1,5);
    }
    expect(bank.Montreal![0].length).toBe(61921);
    expect(bank.Monza![1].length).toBe(82081);
    expect(() => decodePCM(new ArrayBuffer(12))).toThrow();
  });
  test("4.5 seconds across recorded loop seams, all suppliers", () => {
    const l = new Float32Array(216000), r = new Float32Array(l.length);
    for (let unit=0;unit<5;unit++) {
      const synth = new EngineSynthesizer(48000,bank);
      synth.set(packInput(telemetry,unit,1));
      synth.render(l,r,0,l.length);
      expect(l.every(x=>Math.abs(x)<.82) && r.every(x=>Math.abs(x)<.82)).toBe(true);
      const rms: number[] = [], hf: number[] = [];
      let low = 0;
      for (let i=16000; i+9600<=l.length; i+=9600) {
        let full = 0, high = 0;
        for (let j=i; j<i+9600; j++) {
          const x = l[j];
          low += .28*(x-low);
          full += x*x; high += (x-low)**2;
        }
        rms.push(full); hf.push(high);
      }
      const swing = (powers: number[]) => 10*Math.log10(Math.max(...powers)/Math.min(...powers));
      expect(swing(rms)).toBeLessThan(2.8);
      expect(swing(hf)).toBeLessThan(3);
    }
  },30000);
  test("shift direction, pit limiter, generation reset and pure synthesis", () => {
    const synth = new EngineSynthesizer();
    const left = new Float32Array(4800), right = new Float32Array(4800);
    const run = (gear: number, count: number, source = 0, inPit = false) => {
      synth.set(packInput({...telemetry,gear,inPit},0,source));
      synth.render(left,right,0,count);
    };
    run(6,4800);
    expect(left.some(x=>Math.abs(x)>.1)).toBe(true);
    expect(right.every(x=>Math.abs(x)<.82)).toBe(true);
    run(7,1); expect(synth.cut).toBeGreaterThan(.99); expect(synth.blip).toBe(0);
    run(5,1); expect(synth.cut).toBe(0); expect(synth.blip).toBeGreaterThan(.99); expect(synth.popEnv).toBeGreaterThan(.5);
    run(2,390,1); expect(synth.cut+synth.blip+synth.popEnv).toBe(0);
    expect(synth.pitPhase).toBe(0);
    run(2,1200,1,true); expect(synth.pitPhase).toBeCloseTo(21/40,2);
  });
  test("sample watchdog including release at 48 and 44.1 kHz", () => {
    for (const rate of [48000,44100]) {
      const engine = new EngineProcessor(rate,{});
      const l = new Float32Array(rate), r = new Float32Array(rate);
      engine.submit(packInput(telemetry,2,1),new Float32Array(S.length));
      engine.render(l,r);
      const stop = rate/2+Math.round(.008*rate);
      expect(l.slice(stop-30,stop).some(x=>x!==0)).toBe(true);
      expect(l.slice(stop).every(x=>x===0) && r.slice(stop).every(x=>x===0)).toBe(true);
    }
  });
});

describe("Spatial sound", () => {
  test("all venue profiles, crowd seam, portal and pit overrides", async () => {
    const data: Acoustics = await Bun.file(resources+"VenueAcoustics.json").json();
    expect(Object.keys(data)).toHaveLength(23);
    for (const [id,site] of Object.entries(data)) {
      expect(site.crowd.length).toBe(Math.ceil(site.stations/5));
      expect(acousticSample(data,id,site.stations,site.stations-1,1,false).crowd).toBeCloseTo(site.crowd[0]/255);
    }
    expect(data.monaco.covers).toEqual([[744,927]]);
    expect(data.madrid.covers).toEqual([[709,741],[1947,2011]]);
    expect(acousticSample(data,"monaco",data.monaco.stations,750,0,false).tunnel).toBe(.5);
    expect(acousticSample(data,"yasmarina",data.yasmarina.stations,33,0,true).tunnel).toBe(.85);
    expect(acousticSample(data,"monaco",1,750,0,false)).toEqual({crowd:.16,tunnel:0});
  });
  test("causal delay, snap across cuts, prefill, and no stale reflection tail", () => {
    const mic = new FilmMicrophone(48000), reflections = new Reflections(48000);
    for (let i=0; i<5000; i++) mic.mix(.1,.1,0);
    mic.position(34.3,0);
    expect(mic.delay).toBeCloseTo(4800);
    mic.mix(.1,.1,0);
    expect(mic.blend).toBeGreaterThan(0);
    mic.position(100,0);
    expect(mic.delay).toBeCloseTo(100*48000/343);
    mic.reset(); mic.position(34.3,0);
    for (let i=0; i<4799; i++) mic.mix(1,1,0);
    expect(mic.blend).toBe(0);
    reflections.mix(1,0,1,1,0);
    for (let i=0; i<627; i++) reflections.mix(0,0,1,1,0);
    expect(reflections.left).toBeCloseTo(.26);
    reflections.reset();
    for (let i=0; i<4500; i++) reflections.mix(0,0,1,1,0);
    expect(reflections.left+reflections.right).toBe(0);
  });
  test("six rival slots, air and Doppler, stereo limiter at peak load", () => {
    expect(Object.keys(perspectives)).toHaveLength(7);
    expect(doppler(12000,80,false)).toBeGreaterThan(600);
    expect(doppler(12000,-80,false)).toBeLessThan(600);
    expect(limitScale(.7)).toBe(1);
    expect(100*limitScale(100)).toBeLessThan(.955);
    const scene = new Float32Array(S.length).fill(1);
    for (let i=0; i<6; i++) {
      scene.set([i+1,driverSeed("car"+i),1,i/6,550+i*20,.8,1,1,i%5],S.rivals+i*S.stride);
    }
    for (const samples of [{},bank]) {
      const mixer = new Ambience(48000,samples);
      const left = new Float32Array(8000).fill(.81), right = new Float32Array(8000).fill(.81);
      mixer.set(scene);
      mixer.render(left,right,left.length);
      expect(mixer.rivals.every(v=>v.gain>.9)).toBe(true);
      expect(left.every(x=>Math.abs(x)<.956) && right.every(x=>Math.abs(x)<.956)).toBe(true);
      const before = mixer.rivals[0].id;
      const newcomer = before + 6;
      scene.set([newcomer,driverSeed("incoming-"+before)],S.rivals);
      mixer.set(scene);
      expect(mixer.rivals[0].id).toBe(before);
      expect(mixer.rivals[0].target).toBe(0);
      mixer.render(left,right,left.length);
      expect(mixer.rivals[0].gain).toBeLessThan(.0005);
      mixer.set(scene);
      expect(mixer.rivals[0].id).toBe(newcomer);
      expect(mixer.rivals[0].gain).toBe(0);
      mixer.reset();
      expect(mixer.rivals.every(v=>v.gain===0)).toBe(true);
    }
  });
  test("drivers with colliding 32-bit FNV hashes get distinct voice identities in scene and ambience", () => {
    expect(driverHash("8VHZ3_1B")).toBe(3072865812);
    expect(driverHash("E721_HGP")).toBe(3072865812);
    expect(driverHash("8VHZ3_1B")).toBe(driverHash("E721_HGP"));
    expect(driverSeed("8VHZ3_1B")).toBe(driverSeed("E721_HGP"));

    const makeDriver = (id: string, number: number, team: string): Driver =>
      ({id,name:id,number,color:"#FFFFFF",team});
    const heroDriver = makeDriver("HERO",1,"Alpine");
    const firstDriver = makeDriver("8VHZ3_1B",2,"Ferrari");
    const secondDriver = makeDriver("E721_HGP",3,"Mercedes");
    const makeCar = (driver: Driver, x: number, z: number, rpm: number, throttle: number): CarState => ({
      driver,x,y:0,z,heading:0,pitch:0,roll:0,steering:0,
      lat:0,lon:0,mapX:x,mapZ:z,mapHeading:0,distance:0,s:10,inPit:false,visible:true,onCircuit:true,
      opacity:1,position:driver.number,lap:1,speedKPH:240,gear:6,rpm,throttle,brake:0,drs:false,
      provenance:{},gap:0,interval:0,lastLap:null,bestLap:null,sectors:[],tyre:"MEDIUM",tyreAge:1,pitStops:0,gridPosition:driver.number,
    });
    const track: Track = {
      id:"test",origin:{lat:0,lon:0,latMetersPerDeg:111132,lonMetersPerDeg:111320},
      points:[
        {x:0,y:0,z:0,s:0,halfWidth:6,bank:0,line:0,speed:60},
        {x:0,y:0,z:-100,s:100,halfWidth:6,bank:0,line:0,speed:60},
        {x:0,y:0,z:-200,s:200,halfWidth:6,bank:0,line:0,speed:60},
      ],
      pit:[],pitWidth:6,length:300,cameras:[],gridS:0,timingS:0,gantryS:0,
    };
    const replay = {drivers:[heroDriver,firstDriver,secondDriver]} as Replay;
    const writer = new SceneWriter();
    writer.install(replay);

    const idA = writer.voiceId("8VHZ3_1B");
    const idB = writer.voiceId("E721_HGP");
    expect(idA).toBeGreaterThan(0);
    expect(idB).toBeGreaterThan(0);
    expect(idA).not.toBe(idB);

    const hero = makeCar(heroDriver,0,0,11500,1);
    const carA = makeCar(firstDriver,-10,0,10500,0.9); // closer -> slot 0, left pan
    const carB = makeCar(secondDriver,18,0,12200,0.4); // farther -> slot 1, right pan
    const frame: RaceFrame = {time:10,lap:1,cars:[hero,carA,carB]};
    const scene = new Float32Array(S.length);
    writer.write(scene,frame,hero,"chase",{track,follow:true,weather:null,replay});

    // Both colliding drivers appear in packed rival slots with distinct IDs and deterministic hash seeds.
    expect(scene[S.rivals]).toBe(idA);
    expect(scene[S.rivals + 1]).toBe(driverSeed("8VHZ3_1B"));
    expect(scene[S.rivals + S.stride]).toBe(idB);
    expect(scene[S.rivals + S.stride + 1]).toBe(driverSeed("E721_HGP"));

    const mixer = new Ambience(48000,bank);
    const left = new Float32Array(4000), right = new Float32Array(4000);
    mixer.set(scene);
    mixer.render(left,right,left.length);

    const voiceA = mixer.rivals.find(v => v.id === idA)!;
    const voiceB = mixer.rivals.find(v => v.id === idB)!;
    expect(voiceA).toBeDefined();
    expect(voiceB).toBeDefined();
    expect(voiceA).not.toBe(voiceB);
    expect(voiceA.seed).toBe(driverSeed("8VHZ3_1B"));
    expect(voiceB.seed).toBe(driverSeed("E721_HGP"));
    expect(voiceA.gain).toBeGreaterThan(0.1);
    expect(voiceB.gain).toBeGreaterThan(0.1);
    expect(voiceA.pan).toBeLessThan(0.2);
    expect(voiceB.pan).toBeGreaterThan(0.8);
    expect(voiceA.pitch).toBeLessThan(voiceB.pitch);

    // Swap their sorted loudness order; each rival retains its own voice slot without reset.
    const gainABefore = voiceA.gain;
    const gainBBefore = voiceB.gain;
    carA.x = -22;
    carB.x = 8;
    writer.write(scene,frame,hero,"chase",{track,follow:true,weather:null,replay});
    expect(scene[S.rivals]).toBe(idB);
    expect(scene[S.rivals + S.stride]).toBe(idA);
    mixer.set(scene);
    expect(mixer.rivals.find(v => v.id === idA)).toBe(voiceA);
    expect(mixer.rivals.find(v => v.id === idB)).toBe(voiceB);
    expect(voiceA.gain).toBe(gainABefore);
    expect(voiceB.gain).toBe(gainBBefore);
  });
});

describe("Score, channel policy and team radio", () => {
  test("bundled score tempo, seven tracks, note counts and pause continuity", async () => {
    const score = readScore(await bytes("StintGrid.mid"),await bytes("StintGrid.sf2"));
    expect(score.ppq).toBe(960);
    expect(score.end/score.ppq).toBeCloseTo(6683.599,3);
    expect(score.presets.length).toBe(7);
    expect(score.tracks.map(events => {
      let count = 0;
      for (let i=0; i<events.length; i+=3) if (events[i+1] < 128 && events[i+2]) count++;
      return count;
    })).toEqual([26343,5452,3980,26240,29770,8364,2322]);
    // The first actual held note remains audible across a suspended rendering quantum.
    const sampler = new Sampler(score,48000);
    sampler.render(new Float32Array(48000),new Float32Array(48000));
    const l = new Float32Array(128), r = new Float32Array(128);
    sampler.render(l,r);
    expect(l.some(x=>Math.abs(x)>.001)).toBe(true);
    // A destroyed context restores the held voices at a new sample rate.
    const rebuilt = new Sampler(score,44100,1);
    l.fill(0);
    rebuilt.render(l,r);
    expect(l.some(x=>Math.abs(x)>.001)).toBe(true);
  });
  test("music, race and hidden/modal policy remain mutually exclusive", () => {
    const state = {prefs:{...defaults,audio:true},musicScreen:false,suspended:false,hidden:false};
    const coordinator = new AudioCoordinator();
    let stops = 0;
    coordinator.stopRadio = () => { stops++; };
    coordinator.sync(state);
    expect(policy(state)).toEqual({engine:true,music:false,radio:true});
    coordinator.sync({...state,musicScreen:true});
    expect(stops).toBe(1);
    expect(policy({...state,musicScreen:true})).toEqual({engine:false,music:true,radio:false});
    expect(policy({...state,hidden:true})).toEqual({engine:false,music:false,radio:false});
    expect(policy({...state,suspended:true,musicScreen:true})).toEqual({engine:false,music:false,radio:false});
  });
  const remoteURL = "https://livetiming.formula1.com/static/radio/1.mp3";
  const clip = {id:"one",driverName:"A",driverID:"A",driverNumber:1,time:1,teamColor:"#AABBCC",remoteURL};
  test("radio normalization, equalizer, active window, token and one play per session", () => {
    const extras = parseExtras({teamRadio:[clip,{...clip,id:"two",time:3,remoteURL:"file:///tmp/1.mp3"}]});
    expect(extras.teamRadio[0].remoteURL).toBe(remoteURL);
    expect(extras.teamRadio[1].remoteURL).toBeUndefined();
    expect(activeRadioAt(extras,3)?.id).toBe("two");
    expect(activeRadioAt(extras,11.001)).toBeUndefined();
    expect([duration(NaN),duration(-1),duration(Infinity)]).toEqual([0,0,0]);
    expect(teamInk("#FFFFFF").color).toBe("#0B0B0B");
    expect(teamInk("#00352F").color).toBe("#F5F5F5");
    for (let i=0;i<5;i++) expect(level(5,i)).toBeWithin(3/14,1.0001);
    const library = new RadioLibrary();
    expect(library.claim(clip)).toBe(true);
    expect(library.claim(clip)).toBe(false);
    const first = library.begin(), second = library.begin();
    expect(first.current()).toBe(false);
    expect(first.signal.aborted).toBe(true);
    expect(second.current()).toBe(true);
    library.reset();
    expect(library.claim(clip)).toBe(true);
  });
  test("verified local audio wins, digest retries once, proxy errors and cache eviction", async () => {
    const old = globalThis.fetch;
    const library = new RadioLibrary(), signal = new AbortController().signal;
    const body = new Uint8Array([1,2,3]);
    const local = {...clip,audioUrl:"/local",audioFile:{path:"audio/1.mp3",bytes:3,sha256:await sha256(body)}};
    const calls: string[] = [];
    try {
      globalThis.fetch = (async (url: string) => {
        calls.push(url);
        if (url==="/local") return new Response(calls.length===1 ? new Uint8Array(3) : body);
        if (url.includes("404.mp3")) return new Response(null,{status:404});
        if (url.includes("empty.mp3")) return new Response(null);
        return new Response(body);
      }) as unknown as typeof fetch;
      expect((await library.resolve(local,signal)).local).toBe(true);
      expect(calls).toEqual(["/local","/local"]);
      const remote = (n: number|string) => library.resolve({...clip,remoteURL:remoteURL.replace("1.mp3",n+".mp3")},signal);
      for (let i=1; i<=24; i++) await remote(i);
      // Touching entry 1 refreshes its LRU position so entry 2 is evicted when entry 25 arrives.
      await remote(1);
      expect(calls.length).toBe(26);
      expect(calls[2]).toStartWith("/stint/api/openf1?audio=");
      await remote(25);
      await remote(1);
      expect(calls.length).toBe(27);
      await remote(2);
      expect(calls.length).toBe(28);
      await expect(remote(404)).rejects.toThrow(messages.http(404));
      await expect(remote("empty")).rejects.toThrow(messages.empty);
      await expect(library.resolve({...clip,remoteURL:undefined},signal)).rejects.toThrow(messages.missing);
    } finally { globalThis.fetch = old; }
  });
  test("radio cache enforces aggregate byte budget, evicts before exceeding ceiling, and handles oversized clips", async () => {
    expect(RADIO_CACHE_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_RADIO_DECODE_SECONDS).toBe(180);

    const old = globalThis.fetch;
    const signal = new AbortController().signal;
    const calls: string[] = [];
    const payloads = new Map<string, Uint8Array>();
    const makePayload = (size: number, fill: number) => new Uint8Array(size).fill(fill);

    try {
      let maxObservedTotal = 0;
      const smallBudget = new RadioLibrary({ maxBytes: 1000, maxEntries: 24 });
      globalThis.fetch = (async (url: string) => {
        calls.push(url);
        const match = /\/([^/%]+)\.mp3/i.exec(decodeURIComponent(url));
        const key = match?.[1] ?? "default";
        const bytes = payloads.get(key) ?? makePayload(300, 7);
        // Stream in two chunks to verify incremental in-flight eviction before completion.
        const mid = Math.floor(bytes.byteLength / 2);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (mid > 0) controller.enqueue(bytes.subarray(0, mid));
            maxObservedTotal = Math.max(maxObservedTotal, smallBudget.cachedBytes + smallBudget.inFlightBytes);
            if (bytes.byteLength - mid > 0) controller.enqueue(bytes.subarray(mid));
            controller.close();
          },
        });
        return new Response(stream);
      }) as unknown as typeof fetch;

      const fetchClip = (name: string) =>
        smallBudget.resolve({...clip, id: name, remoteURL: remoteURL.replace("1.mp3", name + ".mp3")}, signal);

      // Three 300-byte clips: storing + returning slice(0) copy needs 600 bytes for the newest clip,
      // so at most 2 clips (600 cached + 300 copy = 900 <= 1000) can remain cached.
      for (const name of ["c1", "c2", "c3", "c4"]) {
        payloads.set(name, makePayload(300, name.charCodeAt(1)));
        const resolved = await fetchClip(name);
        expect(resolved.data.byteLength).toBe(300);
        expect(smallBudget.cachedBytes + resolved.data.byteLength).toBeLessThanOrEqual(smallBudget.maxBytes);
        expect(smallBudget.inFlightBytes).toBe(0);
      }
      expect(maxObservedTotal).toBeLessThanOrEqual(smallBudget.maxBytes);
      expect(smallBudget.cachedBytes).toBe(600);
      expect(smallBudget.cacheSize).toBe(2);

      // c3 and c4 remain cached (hits), while c1 and c2 were evicted in LRU order.
      const beforeHits = calls.length;
      const hitC3 = await fetchClip("c3");
      expect(calls.length).toBe(beforeHits);
      expect(smallBudget.cachedBytes + hitC3.data.byteLength).toBeLessThanOrEqual(smallBudget.maxBytes);

      // A clip whose cache entry + decode copy (2 * 600 = 1200) exceeds maxBytes (1000) plays one-shot without caching.
      payloads.set("half", makePayload(600, 9));
      const beforeHalf = calls.length;
      const half1 = await fetchClip("half");
      expect(half1.data.byteLength).toBe(600);
      expect(smallBudget.cachedBytes + half1.data.byteLength).toBeLessThanOrEqual(smallBudget.maxBytes);
      expect(calls.length).toBe(beforeHalf + 1);
      // Refetching "half" misses cache since it was not cached.
      await fetchClip("half");
      expect(calls.length).toBe(beforeHalf + 2);

      // A single clip larger than maxBytes (1500 > 1000, still <= audioLimit) clears cache and plays one-shot.
      payloads.set("huge", makePayload(1500, 11));
      const huge = await fetchClip("huge");
      expect(huge.data.byteLength).toBe(1500);
      expect(smallBudget.cachedBytes).toBe(0);
      expect(smallBudget.cacheSize).toBe(0);

      // A clip exceeding audioLimit is rejected cleanly and releases in-flight accounting.
      globalThis.fetch = (async () => new Response(new Uint8Array(audioLimit + 1))) as unknown as typeof fetch;
      await expect(smallBudget.resolve({...clip, remoteURL: remoteURL.replace("1.mp3", "toolarge.mp3")}, signal))
        .rejects.toThrow(RangeError);
      expect(smallBudget.inFlightBytes).toBe(0);

      // Default 32 MiB budget caps aggregate encoded memory across many multi-MB clips.
      const defaultBudget = new RadioLibrary();
      const fourMB = new Uint8Array(4 * 1024 * 1024);
      globalThis.fetch = (async () => new Response(fourMB)) as unknown as typeof fetch;
      for (let i = 1; i <= 12; i++) {
        const res = await defaultBudget.resolve(
          {...clip, id: "big-" + i, remoteURL: remoteURL.replace("1.mp3", "big" + i + ".mp3")},
          signal,
        );
        expect(res.data.byteLength).toBe(fourMB.byteLength);
        expect(defaultBudget.cachedBytes + res.data.byteLength).toBeLessThanOrEqual(RADIO_CACHE_MAX_BYTES);
      }
      expect(defaultBudget.cachedBytes).toBeLessThanOrEqual(RADIO_CACHE_MAX_BYTES - fourMB.byteLength);
      defaultBudget.reset();
      expect(defaultBudget.cachedBytes).toBe(0);
      expect(defaultBudget.cacheSize).toBe(0);
    } finally { globalThis.fetch = old; }
  });
  test("decoded radio duration and PCM size bounds are enforced and RadioVoice releases buffers on stop", async () => {
    expect(validateDecodedRadio({ duration: 12.5 })).toBe(12.5);
    expect(validateDecodedRadio({
      duration: MAX_RADIO_DECODE_SECONDS,
      length: MAX_RADIO_DECODE_SECONDS * 48000,
      numberOfChannels: 2,
      sampleRate: 48000,
    })).toBe(MAX_RADIO_DECODE_SECONDS);

    expect(() => validateDecodedRadio({ duration: MAX_RADIO_DECODE_SECONDS + 0.1 })).toThrow(messages.tooLong);
    expect(() => validateDecodedRadio({ duration: NaN })).toThrow(messages.decode);
    expect(() => validateDecodedRadio({ duration: Infinity })).toThrow(messages.decode);
    expect(() => validateDecodedRadio({ duration: 0 })).toThrow(messages.decode);
    expect(() => validateDecodedRadio({ duration: -3 })).toThrow(messages.decode);
    // Reject mismatched sample frames exceeding max duration even if duration is spoofed.
    expect(() => validateDecodedRadio({
      duration: 5,
      length: (MAX_RADIO_DECODE_SECONDS + 10) * 48000,
      numberOfChannels: 1,
      sampleRate: 48000,
    })).toThrow(messages.tooLong);
    // Reject decompression bombs exceeding MAX_RADIO_PCM_BYTES (e.g. 32 channels at 192 kHz).
    expect(() => validateDecodedRadio({
      duration: 10,
      length: Math.ceil(MAX_RADIO_PCM_BYTES / (32 * 4)) + 1,
      numberOfChannels: 32,
      sampleRate: 192000,
    })).toThrow(messages.tooLong);

    const okCtx = { decodeAudioData: async () => ({ duration: 15 } as AudioBuffer) };
    const overlongCtx = { decodeAudioData: async () => ({ duration: MAX_RADIO_DECODE_SECONDS + 1 } as AudioBuffer) };
    expect((await decodeRadio(okCtx, new ArrayBuffer(8))).duration).toBe(15);
    await expect(decodeRadio(overlongCtx, new ArrayBuffer(8))).rejects.toThrow(messages.tooLong);

    const race = new RaceAudio();
    try {
      expect(() => new RadioVoice(race, { duration: MAX_RADIO_DECODE_SECONDS + 5 } as AudioBuffer, () => {}))
        .toThrow(messages.tooLong);
      const voice = new RadioVoice(race, { duration: 10 } as AudioBuffer, () => {});
      expect(voice.released).toBe(false);
      voice.stop();
      expect(voice.released).toBe(true);
    } finally {
      race.dispose();
    }
  });
  test("radio autoplay claims distinguish duplicate clip IDs and resist delimiter collisions", () => {
    const library = new RadioLibrary();
    const first = {...clip, id: "dup", driverID: "VER", time: 10, remoteURL: remoteURL.replace("1.mp3", "a.mp3")};
    const second = {...clip, id: "dup", driverID: "HAM", time: 20, remoteURL: remoteURL.replace("1.mp3", "b.mp3")};
    expect(radioClaimKey(first)).not.toBe(radioClaimKey(second));
    expect(library.claim(first)).toBe(true);
    expect(library.claim({...first})).toBe(false);
    // A second distinct clip sharing the same raw id is not suppressed by the first.
    expect(library.claim(second)).toBe(true);
    expect(library.claim(second)).toBe(false);

    // Delimiter-like characters inside id/driverID cannot alias each other.
    const left = {...clip, id: "a:b", driverID: "c", time: 5};
    const right = {...clip, id: "a", driverID: "b:c", time: 5};
    expect(radioClaimKey(left)).not.toBe(radioClaimKey(right));
    expect(library.claim(left)).toBe(true);
    expect(library.claim(right)).toBe(true);
  });
});
