/** Offline Basis Universal encoding. All venue and fleet textures share the
 * same encoder, mip filter and content-addressed local build cache. */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { raw, write } from './venues/archive';

const cache = resolve(import.meta.dir, '../../build/web-ktx2');
const magic = 'ab4b5458203230bb0d0a1a0a';
const hash = (image: Buffer) => createHash('sha256').update(raw(image)).digest('hex');

export async function encodeKTX2(image: Buffer, srgb: boolean, max = 2048): Promise<Buffer> {
  const options = ['-ktx2', '-mipmap', '-max_threads', '4', ...(srgb
    ? ['-q', '160', '-comp_level', '1', '-mip_srgb']
    : ['-uastc', '-uastc_level', '1', '-linear', '-mip_linear', '-ktx2_zstandard_level', '9'])];
  const key = hash(Buffer.from(JSON.stringify(['basis-1.16.4', max, options, hash(image)])));
  const target = join(cache, key + '.ktx2');
  if (existsSync(target) && existsSync(target + '.sha256')) {
    const result = readFileSync(target);
    if (hash(result) === readFileSync(target + '.sha256', 'utf8') &&
        !(result.readUInt32LE(20) % 4 || result.readUInt32LE(24) % 4)) return result;
  }

  const dir = mkdtempSync(join(tmpdir(), 'stint-basis-'));
  try {
    const input = join(dir, 'input.png'), output = join(dir, 'output.ktx2');
    const executable = join(dirname(require.resolve('@gpu-tex-enc/basis')), 'bin',
      process.platform + '-' + process.arch, process.platform === 'win32' ? 'basisu.exe' : 'basisu');
    // BC/ETC2/ASTC level zero must be block-aligned, including narrow banners.
    const source = sharp(image);
    const { width, height } = await source.metadata();
    const scale = Math.min(1, max / Math.max(width, height));
    const align = (v: number) => 4 * Math.max(1, Math.round(v * scale / 4));
    await source.resize(align(width), align(height), { fit: 'fill' }).png().toFile(input);
    const task = Bun.spawn([executable, '-file', input, '-output_file', output, ...options], {
      stdout: 'ignore', stderr: 'pipe',
    });
    const message = await new Response(task.stderr).text();
    if ((await task.exited) !== 0) throw Error('Basis texture bake failed: ' + message);
    const result = readFileSync(output);
    if (result.toString('hex', 0, 12) !== magic || result.readUInt32LE(44) !== (srgb ? 1 : 2)) {
      throw Error('Expected a supercompressed KTX2 texture');
    }
    write(target, raw(result));
    write(target + '.sha256', hash(result));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
