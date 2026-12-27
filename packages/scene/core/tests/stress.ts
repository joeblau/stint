/** After asset preparation: bun packages/scene/core/tests/stress.ts
 * Uses a standalone loopback fixture so renderer failures are isolated from navigation and UI. */
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';

const build = await Bun.build({
  entrypoints: [resolve(import.meta.dir, 'stress-browser.ts')],
  target: 'browser',
  define: { 'process.env.NEXT_PUBLIC_STINT_DATA_URL': JSON.stringify('') },
});
if (!build.success) throw new AggregateError(build.logs);
const script = await build.outputs[0].text();
const root = resolve(import.meta.dir, '../../../../workers/public/data');
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/')
      return new Response('<script type="module" src="/app.js"></script>', {
        headers: { 'Content-Type': 'text/html' },
      });
    if (path === '/app.js') return new Response(script, { headers: { 'Content-Type': 'application/javascript' } });
    if (path === '/favicon.ico') return new Response(null, { status: 204 });
    if (/^\/stint\/data\/(cars|tracks|basis)\/[\w.-]+$/.test(path))
      return new Response(Bun.file(root + path.slice('/stint/data'.length)));
    return new Response(null, { status: 404 });
  },
});
const browser = await chromium.launch({
  channel: 'chromium',
  args: [
    '--enable-unsafe-webgpu',
    ...(process.platform === 'darwin' ? ['--use-angle=metal', '--ignore-gpu-blocklist'] : []),
  ],
});
try {
  for (const backend of ['webgpu', 'webgl2']) {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(server.url + '?renderStats=1&backend=' + backend);
    await page.waitForFunction(() => !!document.title, null, { timeout: 90000 });
    if ((await page.title()) !== 'passed' || errors.length) throw Error(backend + ' failed\n' + errors.join('\n'));
    console.log(backend + ' passed 10 fleet mounts, draws, disposals and loss recovery checks');
    await page.close();
  }
} finally {
  await browser.close();
  server.stop(true);
}
