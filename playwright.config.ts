import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Give the macOS Firefox runner an isolated profile home, including on
// hosts where the user's Library is unavailable to a headless test process.
const ffHome = resolve("build/playwright/firefox");
if (process.platform === "darwin") {
  for (const path of ["Library/Application Support/Firefox/Profiles", "Library/Caches"]) {
    mkdirSync(resolve(ffHome, path), { recursive: true });
  }
}
const metal = process.platform === "darwin" && process.env.STINT_SWIFTSHADER !== "1";
const gpuArgs = metal ? ["--use-angle=metal", "--ignore-gpu-blocklist"] : [];
const production = process.env.STINT_PRODUCTION === "1";
const baseURL = process.env.STINT_BASE_URL || "http://127.0.0.1:20000";

export default defineConfig({
  testDir: "workers/tests/e2e",
  outputDir: "workers/test-results",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: Number(process.env.STINT_TEST_WORKERS || 1),
  snapshotPathTemplate: "{testDir}/goldens/{projectName}/{arg}{ext}",
  retries: process.env.CI ? 1 : 0,
  use: { baseURL, screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium-webgpu",
      use: { ...devices["Desktop Chrome"], channel: "chromium", launchOptions: { args: ["--enable-unsafe-webgpu", ...gpuArgs] } },
    },
    {
      name: "chromium-webgl2-fallback",
      use: {
        ...devices["Desktop Chrome"], channel: "chromium",
        launchOptions: { args: metal ? gpuArgs : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] },
      },
    },
    { name: "chromium-canvas2d-fallback", use: { ...devices["Desktop Chrome"] }, testIgnore: "visual.spec.ts" },
    { name: "webkit-macos", testIgnore: "visual.spec.ts", use: { ...devices["Desktop Safari"] } },
    { name: "firefox", testIgnore: "visual.spec.ts", use: { ...devices["Desktop Firefox"], launchOptions: process.platform === "darwin"
      ? { env: { ...process.env, CFFIXED_USER_HOME: ffHome } as Record<string, string> } : undefined } },
  ],
  webServer: process.env.STINT_BASE_URL ? undefined : {
    command: production ? "bun run --cwd workers start" : "bun run --cwd workers dev",
    url: baseURL + "/stint",
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
