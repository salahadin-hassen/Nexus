import { expect, test } from "@playwright/test";

test("on a phone the list opens as a sheet and closes on selection", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2026-12-16T14:00:00Z"));
  await page.goto("/");
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
  await expect(page.locator("#panel")).toBeHidden();
  await page.getByRole("button", { name: "Satellites" }).click();
  await expect(page.locator("#panel")).toBeVisible();
  await page.locator(".row").first().click();
  await expect(page.locator("#panel")).toBeHidden();
  await expect(page.locator("#detail")).toBeVisible();
  // Nothing overflows the viewport sideways.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("the phone's compass guides you to the satellite", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(DeviceOrientationEvent, { requestPermission: async () => "granted" });
  });
  await page.clock.setSystemTime(new Date("2026-12-16T14:00:00Z"));
  await page.goto("/#25544");
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
  await page.getByRole("button", { name: "Find in the sky" }).click();
  await page.getByRole("button", { name: "Point with my phone" }).click();
  const aim = (alpha: number) =>
    page.evaluate((alpha) => {
      for (let i = 0; i < 60; i++)
        window.dispatchEvent(new DeviceOrientationEvent("deviceorientationabsolute", { alpha, beta: 90, gamma: 0, absolute: true }));
    }, alpha);
  const guidance = page.locator(".sky-guidance");
  await aim(0); // upright, facing north
  await expect(guidance).toContainText(/Turn (left|right) \d+°/);
  const [, side, deg] = (await guidance.innerText()).match(/Turn (left|right) (\d+)°/)!;
  await aim(side === "left" ? Number(deg) : 360 - Number(deg)); // do what it says
  await expect(guidance).toHaveText("You're facing where it will rise.");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(guidance).toHaveText("");
});
