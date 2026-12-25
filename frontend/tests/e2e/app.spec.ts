import { expect, test, type Page } from "@playwright/test";

// The fixture catalog was captured on this date; pin the page clock near it
// so element ages and passes stay meaningful whenever the tests run.
const FIXTURE_TIME = new Date("2026-12-16T14:00:00Z");

async function open(page: Page, path = "/") {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.clock.setSystemTime(FIXTURE_TIME);
  await page.goto(path);
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
  return errors;
}

test("loads the catalog and draws the globe", async ({ page }) => {
  const errors = await open(page);
  await expect(page.locator("#freshness")).toContainText(/\d+ satellites, updated/);
  await expect(page.locator("#freshness")).toHaveAttribute("title", /measured Earth rotation and polar motion from IERS/);
  await expect(page.locator("#globe canvas")).toBeVisible();
  await expect(page.locator(".chip")).toHaveCount(4); // stations, navigation, geo, bright in the fixture
  await expect(page.locator("#list-summary")).toHaveText(/^\d+ satellites$/);
  expect(errors).toEqual([]);
});

test("search finds the ISS first and shows live state and passes", async ({ page }) => {
  await open(page);
  await page.fill("#search", "iss");
  await expect(page.locator(".row").first()).toContainText("ISS (ZARYA)");
  await page.keyboard.press("Enter");

  const detail = page.locator("#detail");
  await expect(detail).toBeVisible();
  await expect(detail.locator("h2")).toHaveText("ISS (ZARYA)");
  await expect(detail).toContainText("NORAD 25544");
  await expect(page).toHaveURL(/#25544$/);

  const altitude = Number((await detail.locator(".readouts dd").first().textContent())!.replace(/[^\d.]/g, ""));
  expect(altitude).toBeGreaterThan(380);
  expect(altitude).toBeLessThan(450);
  await expect(detail).toContainText("Low Earth orbit");
  await expect(detail.locator(".pass").first()).toBeVisible();
  await expect(detail).toContainText("Passes over Addis Ababa");

  await page.keyboard.press("Escape"); // clears the search box
  await expect(page.locator("#search")).toHaveValue("");
  await page.keyboard.press("Escape"); // closes the card
  await expect(detail).toBeHidden();
  await expect(page).not.toHaveURL(/#/);
});

test("the card shows a credited photo, a description and catalog facts", async ({ page }) => {
  const errors = await open(page, "/#25544");
  const about = page.locator("#detail .about");
  const photo = about.locator("img");
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(100);
  await expect(about.locator("figcaption")).toContainText("Public domain");
  await expect(about.getByRole("link", { name: "Wikimedia Commons" })).toHaveAttribute("href", /commons\.wikimedia\.org/);
  await expect(about).toContainText("Modular space station in low Earth orbit");
  await expect(about.getByRole("link", { name: "Read more on Wikipedia" })).toHaveAttribute("target", "_blank");
  await expect(about.locator(".about-facts")).toContainText("International Space Station");
  await expect(about.locator(".about-facts")).toContainText("Tyuratam");
  expect(errors).toEqual([]);
});

test("a satellite with nothing on file shows no about section", async ({ page }) => {
  await open(page, "/#19548"); // TDRS 3: no cached info, and the e2e server never fetches
  await expect(page.locator("#detail h2")).toHaveText("TDRS 3");
  await expect(page.locator("#detail .about")).toHaveCount(0);
});

test("a deep link opens that satellite", async ({ page }) => {
  await open(page, "/#25544");
  await expect(page.locator("#detail h2")).toHaveText("ISS (ZARYA)");
});

test("a geostationary satellite has no passes, only a fixed position", async ({ page }) => {
  await open(page, "/#19548"); // TDRS 3
  await expect(page.locator("#detail")).toContainText("Geostationary orbit");
  await expect(page.locator("#detail")).toContainText(/Always above your horizon|Never rises above your horizon/);
});

test("hiding a category removes it from the list", async ({ page }) => {
  await open(page);
  const chip = page.locator(".chip", { hasText: "Space stations" });
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".row", { hasText: "Space stations" })).toHaveCount(0);
});

test("changing the observer location updates the passes", async ({ page }) => {
  await open(page, "/#25544");
  await page.locator("#detail").getByText("Change location").click();
  await page.locator("#detail").getByLabel("Latitude").fill("59.91");
  await page.locator("#detail").getByLabel("Longitude").fill("10.75");
  await page.locator("#detail").getByRole("button", { name: "Set location" }).click();
  await expect(page.locator("#detail")).toContainText("Passes over 59.91° N, 10.75° E");
  await page.reload();
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
  await expect(page.locator("#detail")).toContainText("Passes over 59.91° N, 10.75° E");

  await page.locator("#detail").getByText("Change location").click();
  await page.locator("#detail").getByLabel("Latitude").fill("123");
  await page.locator("#detail").getByRole("button", { name: "Set location" }).click();
  await expect(page.locator("#detail .form-error")).toContainText("between −90 and 90");
});

test("time controls say when the view is not live", async ({ page }) => {
  await open(page);
  await expect(page.locator(".mode")).toHaveText("Live");
  await page.getByRole("button", { name: "600×" }).click();
  await expect(page.locator(".mode")).toHaveText("Simulated");
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.locator(".mode")).toHaveText("Paused");
  await page.getByRole("button", { name: "Back to now" }).click();
  await expect(page.locator(".mode")).toHaveText("Live");
  await expect(page.getByRole("button", { name: "Back to now" })).toBeHidden();
});

test("tells you when the server is unreachable and retries", async ({ page }) => {
  let fail = true;
  await page.route("**/api/catalog", (route) => (fail ? route.abort() : route.continue()));
  await page.clock.setSystemTime(FIXTURE_TIME);
  await page.goto("/");
  await expect(page.locator("#status-text")).toContainText("didn't respond");
  fail = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("#status")).toBeHidden({ timeout: 30_000 });
});
