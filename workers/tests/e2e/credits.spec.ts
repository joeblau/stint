import { expect, test } from "./fixture";

test("offline settings include source credits and full licenses", async ({ page, context }) => {
  await page.goto("/stint/calendar");
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Credits" }).click();
  await settings.getByText("Race audio", { exact: true }).press("Enter");
  await expect(settings.getByText("VSCO 2 Community Edition", { exact: true })).toBeVisible();
  const notices = settings.getByRole("link", { name: "Full notices and licenses" });
  await expect(notices).toHaveAttribute("href", "/stint/credits/notices.txt");
  await page.goto("/stint/credits/notices.txt");
  const text = await page.locator("body").innerText();
  for (const name of ["Sam Gossner", "OpenFreeMap", "PMTiles", "Basis Universal", "GNU GENERAL PUBLIC LICENSE"]) {
    expect(text).toContain(name);
  }
});
