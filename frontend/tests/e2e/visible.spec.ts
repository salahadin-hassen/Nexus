import { expect, test, type Page } from "@playwright/test";

const FIXTURE_TIME = new Date("2026-12-16T14:00:00Z");

async function open(page: Page, path = "/", time = FIXTURE_TIME) {
  // London sees the ISS several times in the fixture week; Addis Ababa, the default, never does.
  await page.addInitScript(() =>
    localStorage.setItem("nexus.observer", JSON.stringify({ name: "London", latitude: 51.5, longitude: -0.12, height: 0 })),
  );
  await page.clock.setSystemTime(time);
  await page.goto(path);
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
}

/** Pretend permission was given and record what would be shown. */
async function captureNotifications(page: Page) {
  await page.addInitScript(() => {
    const shown: string[] = [];
    Object.assign(window, { shown });
    Object.defineProperty(Notification, "permission", { get: () => "granted" });
    ServiceWorkerRegistration.prototype.showNotification = async (title: string) => void shown.push(title);
  });
}

test("the Visible passes tab lists watched satellites and what else is up", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await open(page);
  await page.getByRole("tab", { name: "Visible passes" }).click();
  await expect(page.locator("#pane-all")).toBeHidden();

  const watched = page.locator('[data-list="watched"] .sighting');
  const others = page.locator('[data-list="others"] .sighting');
  await expect(watched).toHaveCount(2);
  await expect(watched.first()).toContainText("ISS (ZARYA)");
  // The bright-satellite search takes seconds; your own list shows before it.
  await expect(others.first()).toContainText(/gets \d+° up/, { timeout: 30_000 });

  const name = await others.first().locator("strong").innerText();
  await others.first().getByRole("button", { name: /^Alert me/ }).click();
  await expect(watched).toHaveCount(3);
  await expect(watched.nth(2)).toContainText(name);

  await watched.first().locator(".sighting-open").click();
  await expect(page.locator("#detail h2")).toHaveText("ISS (ZARYA)");
  const alertBtn = page.locator("#detail").getByRole("button", { name: "Alert me" });
  await expect(alertBtn).toHaveAttribute("aria-pressed", "true");
  await alertBtn.click();
  await expect(alertBtn).toHaveAttribute("aria-pressed", "false");
  await expect(watched).toHaveCount(2);
  expect(errors).toEqual([]);
});

test("passes export to a calendar file", async ({ page }) => {
  await open(page);
  await page.getByRole("tab", { name: "Visible passes" }).click();
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Add to calendar" }).click(),
  ]);
  expect(file.suggestedFilename()).toBe("nexus-passes.ics");
});

// Skyfield has the ISS coming out of Earth's shadow over London at 04:53 UTC, already risen.
const ISS_VISIBLE = Date.UTC(2026, 11, 17, 4, 53, 30);
const shown = (page: Page) => page.evaluate(() => (window as unknown as { shown: string[] }).shown);

test("no alert long before a pass", async ({ page }) => {
  await captureNotifications(page);
  await open(page, "/", new Date(ISS_VISIBLE - 12 * 60_000));
  await page.waitForTimeout(3000);
  expect(await shown(page)).toEqual([]);
});

test("an alert fires once, a few minutes before the pass", async ({ page }) => {
  await captureNotifications(page);
  await open(page, "/", new Date(ISS_VISIBLE - 4 * 60_000));
  await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual([expect.stringMatching(/^ISS \(ZARYA\) in [34] min$/)]);

  await page.reload();
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
  await page.waitForTimeout(3000);
  expect(await shown(page)).toEqual([]);
});

test("Find in the sky opens a chart, and Escape closes only the chart", async ({ page }) => {
  await open(page, "/#25544");
  await page.getByRole("button", { name: "Find in the sky" }).click();
  const sky = page.getByRole("dialog", { name: /Find ISS/ });
  await expect(sky).toBeVisible();
  await expect(sky.locator(".sky-status")).toContainText(/rises in|° up in the/);
  await expect(sky.locator(".sky-track")).toBeAttached();
  await page.keyboard.press("Escape");
  await expect(sky).toBeHidden();
  await expect(page.locator("#detail")).toBeVisible();
});
