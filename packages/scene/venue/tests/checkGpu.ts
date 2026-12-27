/** Run explicitly with bun packages/scene/venue/tests/checkGpu.ts on a machine
 * with a WebGPU adapter. No app server, generated assets or external requests. */
import { chromium } from '@playwright/test';

const build = await Bun.build({
  entrypoints: [import.meta.dir + '/gpuScene.ts'], target: 'browser',
  define: { 'process.env.NEXT_PUBLIC_STINT_DATA_URL': 'undefined' },
});
if (!build.success) throw new AggregateError(build.logs, 'Could not bundle the GPU verification scene');
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch: request => request.url.endsWith('.js') ? new Response(build.outputs[0])
    : new Response('<!doctype html><script type="module" src="/scene.js"></script>', {
      headers: { 'Content-Type': 'text/html' },
    }),
});
try {
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu'] });
  try {
    for (const [quality, adapter] of [
      ['low', 'available'], ['auto', 'available'], ['high', 'available'],
      ['low', 'missing'], ['high', 'declined'],
    ]) {
      const page = await browser.newPage();
      if (adapter === 'missing') await page.addInitScript(() => {
        Object.defineProperty(navigator, 'gpu', { value: undefined });
      });
      if (adapter === 'declined') await page.addInitScript(() => {
        Object.defineProperty(Reflect.get(navigator, 'gpu'), 'requestAdapter', { value: async () => null });
      });
      const mode = quality + ' with ' + adapter + ' adapter';
      const errors: string[] = [];
      page.on('console', msg => {
        if (msg.type() === 'error' || /validation error|is invalid|exceeds the maximum/i.test(msg.text())) {
          errors.push(msg.text());
        }
      });
      page.on('pageerror', err => errors.push(err.message));
      const params = new URLSearchParams({ quality, expected: adapter === 'available' ? 'webgpu' : 'webgl2' });
      await page.goto(server.url.href + '?' + params);
      await page.waitForFunction(() => document.body.dataset.result || document.body.dataset.failure,
        undefined, { timeout: 120_000 }).catch(error => {
        throw new AggregateError([error, ...errors], mode + ' venue verification did not finish');
      });
      const result = await page.evaluate(() => ({ ...document.body.dataset }));
      await page.close();
      if (result.failure) errors.push(result.failure);
      if (errors.length) throw new Error(errors.join('\n'));
      console.log(mode, result.result);
    }
  } finally {
    await browser.close();
  }
} finally {
  server.stop(true);
}
