import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as base } from "@playwright/test";
import { createBatchGradingServer } from "./batch-grading-server.js";

export const test = base.extend<{ workbench: string }>({
  workbench: async ({ context }, use) => {
    const workspace = await mkdtemp(path.join(tmpdir(), "course-agent-e2e-"));
    try {
      const app = await createBatchGradingServer(workspace);
      try {
        const origin = await app.listen({ host: "127.0.0.1", port: 0 });
        await context.route("**/*", (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort("blockedbyclient"),
        );
        await use(origin);
      } finally {
        await app.close();
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  },
});
