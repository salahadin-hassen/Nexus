import { defineConfig, devices } from "@playwright/test";

const PORT = 8020;

export default defineConfig({
  testDir: "tests/e2e",
  // Each page draws the globe in software: a load can take most of 30 s on a busy machine,
  // and some tests load twice. More than two browsers at once starve each other.
  timeout: 120_000,
  workers: 2,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    // Software rendering works everywhere; NEXUS_E2E_GPU=1 uses Chrome and a Linux GPU, many times faster.
    ...(process.env.NEXUS_E2E_GPU
      ? { channel: "chrome", launchOptions: { args: ["--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist"] } }
      : { launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] } }),
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 960, height: 540 } }, testIgnore: /mobile/ },
    { name: "mobile", use: { ...devices["Pixel 7"] }, testMatch: /mobile/ },
  ],
  // Small windows: CI draws the globe in software, where cost follows pixels.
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
