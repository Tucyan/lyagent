import { readdirSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { strToU8, zipSync } from "fflate";
import { chromium } from "@playwright/test";
import config from "../../playwright.config.ts";
import { createServer } from "../../dist/src/api/server.js";
import { LocalDocumentConversionClient } from "../../dist/src/services/local-conversion-client.js";

async function entry(browser, folder, route) {
  const app = Fastify();
  const root = path.resolve("dist", folder);
  await app.register(fastifyStatic, { root });
  app.get(route, (_req, reply) => reply.sendFile("index.html"));
  app.get("/api/auth/status", () => ({ initialized: true, user: null }));
  app.get("/api/system/models", () => ({
    primary: { configured: false, providerId: "deepseek", modelId: "demo", baseUrl: "https://example.invalid" },
  }));
  app.get("/api/system/runtime", () => ({}));
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const samples = [];
  try {
    for (let i = 0; i < 3; i++) {
      const page = await browser.newPage({ serviceWorkers: "block" });
      try {
        await page.route("**/*", (r) => (new URL(r.request().url()).origin === origin ? r.continue() : r.abort()));
        await page.goto(origin + route);
        await page.locator("input").first().waitFor({ state: "visible", timeout: 8000 });
        const sample = await page.evaluate(() => ({
          readyMs: Math.round(performance.now()),
          jsBytes: performance
            .getEntriesByType("resource")
            .filter((e) => e.name.endsWith(".js"))
            .reduce((n, e) => n + e.decodedBodySize, 0),
        }));
        samples.push(sample);
      } finally {
        await page.close();
      }
    }
    const assets = path.join(root, "assets");
    const size = (suffix) =>
      readdirSync(assets)
        .filter((file) => file.endsWith(suffix))
        .reduce((a, f) => a + statSync(path.join(assets, f)).size, 0);
    console.log({ folder, totalJS: size(".js"), totalCSS: size(".css"), samples });
  } finally {
    await app.close();
  }
}
async function load(origin, count, bytes) {
  const converter = new LocalDocumentConversionClient();
  const lag = monitorEventLoopDelay({ resolution: 5 });
  const ping = async () => {
    const start = performance.now();
    const response = await fetch(origin + "/api/health");
    if (!response.ok) throw Error("health");
    await response.text();
    return Math.round(performance.now() - start);
  };
  await ping();
  lag.enable();
  await delay(20);
  const start = performance.now();
  const pending = ping();
  await Promise.all(
    Array.from({ length: count }, async () => {
      const { taskId } = await converter.submit({ filename: "synthetic.docx", bytes });
      await converter.result(taskId);
    }),
  );
  const parseMs = Math.round(performance.now() - start);
  const apiMs = await pending;
  await delay(20);
  lag.disable();
  console.log({
    count,
    bytes: bytes.length,
    parseMs,
    apiMs,
    maxLagMs: Math.round(lag.max / 1e6),
    peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  });
}

const workspaceRoot = mkdtempSync(path.join(tmpdir(), "course-perf-"));
try {
  const app = await createServer({ workspaceRoot });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const paragraph = "<w:p><w:r><w:t>" + "合成段落".repeat(80) + "</w:t></w:r></w:p>";
    const bytes = zipSync(
      { "word/document.xml": strToU8("<w:body>" + paragraph.repeat(3200) + "</w:body>") },
      { level: 0 },
    );
    for (const count of [1, 4]) await load(origin, count, bytes);
  } finally {
    await app.close();
  }
} finally {
  rmSync(workspaceRoot, { recursive: true, force: true });
}
const browser = await chromium.launch({ channel: config.use.channel });
try {
  console.log("browser", browser.version());
  await entry(browser, "web", "/setup");
  await entry(browser, "web-student", "/login");
} finally {
  await browser.close();
}
