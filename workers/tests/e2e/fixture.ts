import { expect, test as base } from "@playwright/test";
export { expect, type Page } from "@playwright/test";

export function disableGPU(canvasOnly: boolean) {
  Reflect.deleteProperty(Object.getPrototypeOf(navigator), "gpu");
  Reflect.deleteProperty(navigator, "gpu");
  if (!canvasOnly) return;
  for (const proto of [HTMLCanvasElement.prototype, globalThis.OffscreenCanvas?.prototype]) {
    if (!proto) continue;
    const get = proto.getContext;
    Object.defineProperty(proto, "getContext", {
      configurable: true, writable: true,
      value(this: HTMLCanvasElement, type: string, options?: object) {
        return type.includes("webgl") || type === "webgpu" ? null : Reflect.apply(get, this, [type, options]);
      },
    });
  }
}

export function requestedBackend(project: string) {
  if (project === "chromium-webgpu") return "webgpu";
  if (project === "chromium-webgl2-fallback") return "webgl2";
  if (project === "chromium-canvas2d-fallback") return "canvas2d";
  return /^(webgpu|webgl2|canvas2d)$/;
}

export const test = base.extend<{ firstLaunch: boolean; runtime: void }>({
  firstLaunch: [false, { option: true }],
  runtime: [async ({ page, firstLaunch, baseURL }, use, info) => {
    const errors: string[] = [];
    const origin = new URL(baseURL!).origin;
    const backend = requestedBackend(info.project.name);
    const offlineFaults = info.file.endsWith("/offline.spec.ts");
    page.on("pageerror", error => errors.push(error.stack ?? error.message));
    page.on("console", message => {
      if (offlineFaults && /(?:status of |HTTP )(?:409|416)\b/.test(message.text())) return;
      if (message.type() === "error") errors.push(message.text() + " " + message.location().url);
    });
    page.on("response", response => {
      if (offlineFaults && [409, 416].includes(response.status())) return;
      if (response.status() >= 400 && new URL(response.url()).origin === origin)
        errors.push(response.status() + " " + response.url());
    });
    page.on("requestfailed", request => {
      const reason = request.failure()?.errorText ?? "";
      // AbortController and cancelled navigations intentionally cancel in-flight transfers.
      if (new URL(request.url()).origin === origin && !/abort|cancel|NS_BINDING_ABORTED|interrupted/i.test(reason))
        errors.push(reason + " " + request.url());
    });
    if (!firstLaunch) await page.addInitScript(() => {
      localStorage.setItem("onboarding-completed", "true");
      const key = "stint:preferences:v1";
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ autoHide: false }));
    });
    if (backend === "webgl2" || backend === "canvas2d") await page.addInitScript(disableGPU, backend === "canvas2d");
    await page.addInitScript(() => {
      type Adapter = { requestDevice(...args: unknown[]): Promise<EventTarget & { destroy(): void }> };
      const proto = (globalThis as unknown as { GPUAdapter?: { prototype: Adapter } }).GPUAdapter?.prototype;
      if (!proto) return;
      const request = proto.requestDevice;
      proto.requestDevice = async function (...args) {
        const device = await request.apply(this, args);
        device.addEventListener("uncapturederror", e =>
          console.error("Uncaptured GPU error", (e as Event & { error: Error }).error.message));
        // Real device.destroy() signals an intentional disposal, which the
        // recovery path must ignore. Resolve lost with the unexpected reason instead.
        const lost = (device as unknown as { lost: Promise<unknown> }).lost;
        let interrupt!: (info: unknown) => void;
        const forced = new Promise(resolve => { interrupt = resolve; });
        Object.defineProperty(device, "lost", { value: Promise.race([lost, forced]) });
        Object.assign(window, { loseTestGPU: () => interrupt({ reason: "unknown", message: "test loss" }) });
        return device;
      };
    });
    await use();
    expect(errors, "Unexpected browser errors or failed same-origin resources").toEqual([]);
  }, { auto: true }],
});
