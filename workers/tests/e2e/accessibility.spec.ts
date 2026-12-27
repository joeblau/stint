import { expect, test } from "./fixture";

test.describe("first launch", () => {
  test.use({ firstLaunch: true });
  test("welcome and settings offer the external account handoff without losing dismissal", async ({ page }) => {
    const account = "https://account.formula1.com/#/en/login";
    await page.addInitScript(() => {
      window.open = (url, target, features) => {
        sessionStorage.setItem("account", JSON.stringify([url, target, features]));
        return null;
      };
    });
    await page.goto("/stint");
    const welcome = page.getByTestId("welcome-hero");
    await expect(welcome).toBeVisible();
    await page.getByTestId("welcome-login").press("Enter");
    const handoff = () => page.evaluate(() => sessionStorage.getItem("account"));
    expect(await handoff()).toBe(JSON.stringify([account, "_blank", "noopener,noreferrer"]));
    await page.evaluate(() => sessionStorage.removeItem("account"));
    await page.goto("/stint/calendar?launchCount=1&onboardingCompleted=0");
    await page.getByTestId("welcome-skip").press("Enter");
    await expect(welcome).toBeHidden();
    await page.goto("/stint");
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    await expect(settings).toBeVisible();
    await expect(welcome).toBeHidden();
    await settings.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const quality = dialog.getByRole("combobox", { name: /3D quality/i });
    for (const value of ["low", "high", "auto"]) {
      await quality.selectOption(value);
      await expect(quality).toHaveValue(value);
    }
    const photoreal = dialog.getByRole("switch", { name: "Photoreal lighting" });
    await photoreal.press("Space");
    await expect(photoreal).toHaveAttribute("aria-checked", "true");
    const size = dialog.getByRole("slider", { name: /Car size|Car scale/i });
    await size.press("End");
    await expect(dialog).toContainText("200%");
    await size.press("Home");
    await expect(dialog).toContainText("60%");
    await dialog.getByRole("button", { name: "Data & Storage" }).press("Enter");
    await page.getByTestId("settings-login").press("Enter");
    expect(await handoff()).toBe(JSON.stringify([account, "_blank", "noopener,noreferrer"]));
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});

for (const [width, height] of [[1366, 800], [390, 844], [844, 390], [1180, 820]]) {
  test(`keyboard controls and reduced motion at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/stint/race/2026/monza?source=demo&paused=1&flyover=1&t=12");
    const slider = page.getByRole("slider", { name: "Replay position" });
    await expect(slider).toBeInViewport();
    await expect(page.locator("main")).toHaveAttribute("data-reduced", "true");
    await expect(page.getByRole("group", { name: "Circuit flyover" })).toHaveCount(0);
    await expect(page.locator("[data-motion=false]")).not.toHaveCount(0);
    await expect(page.getByRole("region", { name: /circuit map/i })).toBeInViewport();
    await slider.press("ArrowRight");
    await expect(slider).toHaveValue("17");
    await page.keyboard.press("Tab");
    await expect(slider).not.toBeFocused();
    const settings = page.getByRole("button", { name: "Settings", exact: true }).first();
    await settings.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect(dialog).toBeVisible();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
    }
    const option = dialog.getByRole("switch", { name: "Reduce motion" });
    await option.press("Space");
    await expect(option).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("main")).toHaveAttribute("data-reduced", "true");
  });
}
