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
