/** Opt-in Playwright shader/decoder test, independent of Next.js and private replay data. */
import { chromium } from '@playwright/test';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildCatalog } from '../catalog';
import { buildVenue, venues } from './index';

const args = process.argv.slice(2);
const ids = args.length ? args : venues;
if (!ids.every(id => venues.includes(id))) throw Error('Expected canonical season venue IDs');
const { tracks } = buildCatalog();
const folder = mkdtempSync(join(tmpdir(), 'stint-venue-browser-'));
const output = await Bun.build({
  entrypoints: [join(import.meta.dir, 'render.ts')], target: 'browser',
  define: { 'process.env.NEXT_PUBLIC_STINT_DATA_URL': JSON.stringify('') },
});
if (!output.success) throw Error(output.logs.join('\n'));
const files = new Map<string, Blob>();
for (const file of ['basis_transcoder.js', 'basis_transcoder.wasm']) {
  files.set('/basis/' + file, Bun.file(resolve(import.meta.dir, '../../../node_modules/three/examples/jsm/libs/basis', file)));
}
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/') return new Response('<!doctype html><body><script type="module" src="/render.js"></script>', {
      headers: { 'content-type': 'text/html' },
    });
    if (path === '/favicon.ico') return new Response(null, { status: 204 });
    if (path === '/render.js') return new Response(output.outputs[0], { headers: { 'content-type': 'text/javascript' } });
    const file = files.get(path);
    return file ? new Response(file) : new Response(null, { status: 404 });
  },
});
try {
  for (const id of ids) {
    const manifest = await buildVenue(id, { folder, portable: true });
    files.set('/venues/' + id + '/manifest.json', new Blob([JSON.stringify(manifest)]));
    files.set('/tracks/' + id + '.json', new Blob([JSON.stringify(tracks.find(t => t.id === id))]));
    for (const file of manifest.files) files.set('/' + file.path, Bun.file(join(folder, file.path)));
  }
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--enable-unsafe-swiftshader'] });
  try {
    for (const backend of ['webgpu', 'webgl2']) {
      const page = await browser.newPage();
      const issues: string[] = [];
      page.on('console', msg => {
        if (['warning', 'error'].includes(msg.type())) issues.push(msg.text());
      });
      page.on('pageerror', error => issues.push(error.message));
      await page.goto(server.url.href + '?' + backend);
      await page.waitForFunction(() => 'verifyVenue' in window);
      for (const id of ids) {
        const textures = await page.evaluate(id => (window as Window & typeof globalThis & {
          verifyVenue: (id: string) => Promise<{ name: string; size: number }[]>;
        }).verifyVenue(id), id);
        if (issues.length) throw Error(backend + ' ' + id + ' · ' + issues.join('\n'));
        let bytes = 0, rgba = 0;
        for (const texture of textures) {
          const header = new DataView(await files.get('/' + texture.name)!.slice(0, 48).arrayBuffer());
          const width = header.getUint32(20, true), height = header.getUint32(24, true);
          for (let i = 0; i < header.getUint32(40, true); i++) {
            rgba += Math.max(1, width >> i) * Math.max(1, height >> i) * 4;
          }
          bytes += texture.size;
        }
        const saved = 100 * (1 - bytes / rgba);
        if (saved < 60) throw Error('Texture memory over budget for ' + id);
        console.log(backend, id, textures.length + ' resident maps', saved.toFixed(1) + '% below RGBA');
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  server.stop(true);
  rmSync(folder, { recursive: true, force: true });
}
