/** Reader for the constant-tempo format-1 score and SoundFont subset produced
 * by apple/Scripts/{bake-score,score_bank}.py. No embedded musical sequence. */
export interface Zone {
  sample: number; end: number; startLoop: number; endLoop: number; rate: number;
  root: number; low: number; high: number; quiet: number; loud: number;
  attack: number; hold: number; decay: number; sustain: number; release: number;
  left: number; right: number; filter: number; vibrato: number; delay: number; hz: number;
}
export interface Score {
  tracks: Uint32Array[]; end: number; ppq: number; tempo: number;
  pcm: Int16Array; presets: Zone[][];
}

const corrupt = () => { throw Error("Invalid Stint score data."); };
const tag = (v: DataView, offset: number) =>
  String.fromCharCode(v.getUint8(offset),v.getUint8(offset+1),v.getUint8(offset+2),v.getUint8(offset+3));

export function readMIDI(midi: ArrayBuffer) {
  const v = new DataView(midi), ppq = v.getUint16(12), count = v.getUint16(10);
  if (tag(v,0) !== "MThd" || v.getUint16(8) !== 1 || !ppq || ppq >= 32768 || count < 2 || count > 256) corrupt();
  let p = 8 + v.getUint32(4), tempo = 0, end = 0;
  const byte = () => v.getUint8(p++);
  const length = () => {
    let value = 0;
    for (let i = 0; i < 4; ++i) {
      const b = byte();
      value = value * 128 + (b & 127);
      if (b < 128) return value;
    }
    throw Error("Invalid MIDI delta.");
  };
  const tracks: Uint32Array[] = [];
  for (let i = 0; i < count; ++i) {
    if (tag(v,p) !== "MTrk") corrupt();
    const stop = p + 8 + v.getUint32(p+4);
    if (stop > v.byteLength) corrupt();
    p += 8;
    let tick = 0, status = 0;
    const events: number[] = [];
    while (p < stop) {
      tick += length();
      if (v.getUint8(p) & 128) status = byte();
      if (status === 255) {
        const type = byte(), size = length();
        if (type === 81 && size === 3) tempo = v.getUint16(p)*256 + v.getUint8(p+2);
        p += size;
      } else if (status === 240 || status === 247) {
        const size = length(); p += size;
      } else {
        if (!status || status >= 240) corrupt();
        const kind = status >> 4, key = byte(), value = kind === 12 || kind === 13 ? 0 : byte();
        if (kind === 9 || kind === 8) events.push(tick, key, kind === 9 ? value : 0);
        if (kind === 11 && key === 11) events.push(tick, 128, value);
      }
    }
    if (p !== stop || tick > 0xffffffff) corrupt();
    if (i) tracks.push(Uint32Array.from(events));
    end = Math.max(end,tick);
  }
  if (!end || !tempo) corrupt();
  return { tracks, ppq, end, tempo };
}

export function readScore(midi: ArrayBuffer, sf: ArrayBuffer): Score {
  const clock = readMIDI(midi);
  const v = new DataView(sf);
  if (tag(v,0) !== "RIFF" || tag(v,8) !== "sfbk") corrupt();
  const chunks = new Map<string,DataView>();
  for (let p = 12; p + 8 <= v.byteLength;) {
    const name = tag(v,p), size = v.getUint32(p+4,true);
    if (name === "LIST") { p += 12; continue; }
    chunks.set(name,new DataView(sf,p+8,size));
    p += 8 + size + (size & 1);
  }
  const chunk = (key: string) => chunks.get(key) ?? corrupt();
  const sample = chunk("smpl"), pcm = new Int16Array(sf,sample.byteOffset,sample.byteLength/2);
  const inst = chunk("inst"), ibag = chunk("ibag"), igen = chunk("igen"), shdr = chunk("shdr");
  const hdr = chunk("phdr"), pbag = chunk("pbag"), pgen = chunk("pgen");
  const presets = clock.tracks.map((_, track) => {
    if (hdr.getUint16(track*38+20,true) !== track || hdr.getUint16(track*38+22,true) !== 0) corrupt();
    const bag = hdr.getUint16(track*38+24,true);
    const instrument = pgen.getUint16(pbag.getUint16(bag*4,true)*4+2,true);
    const zones: Zone[] = [];
    const first = inst.getUint16(instrument*22+20,true), last = inst.getUint16((instrument+1)*22+20,true);
    for (let i = first; i < last; i++) {
      const g = new Map<number,number>();
      for (let j = ibag.getUint16(i*4,true); j < ibag.getUint16(i*4+4,true); ++j) {
        g.set(igen.getUint16(j*4,true),igen.getInt16(j*4+2,true));
      }
      const base = (g.get(53) ?? corrupt())*46+20;
      const at = (offset: number) => shdr.getUint32(base+offset,true);
      if (at(4) > pcm.length || at(4) <= at(0) || at(12) >= at(4) || at(8) >= at(12)) corrupt();
      const time = (op: number) => g.has(op) ? 2**(g.get(op)!/1200) : 0;
      const keys = g.get(43) ?? 0x7f00, velocity = g.get(44) ?? 0x7f00;
      const angle = ((g.get(17) ?? 0) + 500)*Math.PI/2000;
      const level = 10**(-(g.get(48) ?? 0)/200);
      zones.push({
        sample: at(0), end: at(4), startLoop: at(8), endLoop: g.get(54) ? at(12) : 0,
        rate: at(16), root: g.get(58) ?? shdr.getUint8(base+20), low: keys & 255, high: keys >> 8,
        quiet: velocity & 255, loud: velocity >> 8,
        attack: time(34), hold: time(35), decay: time(36), sustain: 10**(-(g.get(37) ?? 0)/200),
        release: time(38), left: level*Math.cos(angle), right: level*Math.sin(angle),
        filter: 8.1757989156*time(8), vibrato: (g.get(6) ?? 0)/1200, delay: time(22), hz: 8.1757989156*time(23),
      });
    }
    if (!zones.length) corrupt();
    return zones;
  });
  return {...clock,presets,pcm};
}
