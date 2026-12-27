import sharp from 'sharp';

/** Decode the two native 32768-station lap profiles from bake-rubber.py.
 * RGB stores rubber, off-line marbles and braking in lap-normalized UV space. */
export async function wearMask(profile: Buffer) {
  const { data, info } = await sharp(profile).raw().toBuffer({ resolveWithObject: true });
  if (info.width !== 4096 || info.height !== 16 || info.channels !== 4) throw Error('Invalid racing surface profile');
  const width = 128, height = 2048;
  const rgb = Buffer.alloc(width * height * 3);
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  for (let y = 0; y < height; y++) {
    const a = (y * 16 + 8) * 4, b = a + 32768 * 4;
    const line = data[a] / 255, lane = data[a + 3] * 32 / 255;
    const side = data[b + 1] * 2 / 255 - 1;
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      const u = (x + .5) / width, lateral = (u - line) * lane;
      const wheel = Math.abs(lateral) - .8;
      const groove = .7 * Math.exp(-((wheel / .33) ** 2)) + .45 * Math.exp(-((lateral / 1.5) ** 2));
      const outside = clamp(Math.abs(side) * 2) * clamp((lateral * Math.sign(side) - 1.6) / 1.2);
      const edge = clamp((lane / 2 + .2 - Math.abs((u - .5) * lane)) / .8);
      rgb[offset] = Math.round(Math.min(255, data[a + 1] * groove));
      rgb[offset + 1] = Math.round(data[b] * outside * edge);
      rgb[offset + 2] = Math.round(data[a + 2] * Math.exp(-((wheel / .18) ** 2)));
    }
  }
  return sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
}
