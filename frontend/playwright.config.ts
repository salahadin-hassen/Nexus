import { defineConfig, devices } from "@playwright/test";

const PORT = 8020;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] },
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, testIgnore: /mobile/ },
    { name: "mobile", use: { ...devices["Pixel 7"] }, testMatch: /mobile/ },
  ],
  // The real API, serving the built frontend and a frozen catalog (no network).
  webServer: {
    command: `${process.env.NEXUS_PYTHON ?? "../backend/.venv/bin/python"} -m uvicorn nexus.app:app --app-dir ../backend --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    env: {
      NEXUS_DATA_DIR: "tests/e2e/data",
      NEXUS_STATIC_DIR: "dist",
      NEXUS_FETCH_ON_STARTUP: "0",
    },
  },
});
