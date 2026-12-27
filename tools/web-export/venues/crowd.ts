/** Expand native grandstand rows once at bake time with the seat spacing,
 * pose distribution, yaw jitter and height variation from StintSpectators. */
export function crowd(seats: Buffer) {
  const n = seats.readUInt32LE(4);
  if (seats.toString('ascii', 0, 4) !== 'SR01' || n > 20000 || seats.length !== 8 + n * 28) {
    throw Error('Invalid spectator seating rows');
  }
  const groups: number[][] = [[], [], []];
  let seed = 2026;
  const random = () => {
    seed = (Math.imul(seed, 196314165) + 907633515) >>> 0;
    return (seed >>> 9) / 8388608;
  };
  for (let i = 0; i < n; i++) {
    const [ax, ay, az, bx, by, bz, yaw] = Array.from({ length: 7 }, (_, k) => seats.readFloatLE(8 + i*28 + k*4));
    const count = Math.min(512, Math.max(1, Math.floor(Math.hypot(bx-ax, by-ay, bz-az)/.62)));
    for (let j = 0; j < count; j++) {
      const t = (j + .39 + random() * .22) / count;
      const heading = yaw * 180 / Math.PI + random()*28 - 14;
      const height = .91 + random()*.22;
      const pose = random() < .12 ? 2 : Math.floor(random()*2);
      groups[pose].push(ax+(bx-ax)*t, ay+(by-ay)*t, az+(bz-az)*t, heading, 1, 1, height, 0);
    }
  }
  return groups.map((rows, i) => {
    if (!rows.length || rows.length > 800000) throw Error('Invalid spectator count');
    const chunk = Buffer.alloc(20 + rows.length*4);
    chunk.write('Spectator'+i);
    chunk.writeUInt32LE(rows.length/8, 16);
    rows.forEach((v, j) => chunk.writeFloatLE(v, 20 + j*4));
    return chunk;
  });
}
