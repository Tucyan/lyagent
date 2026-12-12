import { existsSync } from "node:fs";
import path from "node:path";
import { chromium, defineConfig } from "@playwright/test";

function localBrowser() {
  if (process.env.CI || process.platform !== "win32" || existsSync(chromium.executablePath())) return {};
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA];
  const installed = (file: string) => roots.some((root) => root && existsSync(path.join(root, file)));
  if (installed("Google/Chrome/Application/chrome.exe")) return { channel: "chrome" };
  if (installed("Microsoft/Edge/Application/msedge.exe")) return { channel: "msedge" };
  return {};
}

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  expect: { timeout: 10_000 },
  use: {
    ...localBrowser(),
    browserName: "chromium",
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
});
