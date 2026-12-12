import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createServer } from "../../src/api/server.js";

it("returns only sanitized launcher runtime state", async () => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-api-"));
  const requestRestart: number[] = [];
  const app = await createServer({ workspaceRoot, runtimeStatus: { appVersion: "1.2.3", appPort: 3002, converter: { provider: "local", status: "ready", version: "local-mupdf-fflate", device: "in-process", port: 0 }, workspaceConfigured: true }, runtimeOwnerToken: "instance-1", requestRestart: () => requestRestart.push(42) });
  const response = await app.inject({ method: "GET", url: "/api/system/runtime" });
  expect(response.json()).toEqual({ appVersion: "1.2.3", appPort: 3002, converter: { provider: "local", status: "ready", version: "local-mupdf-fflate", device: "in-process", port: 0 }, workspaceConfigured: true });
  expect(response.body).not.toMatch(/[A-Z]:\\|"pid"|error/i);
  expect((await app.inject({ method: "GET", url: "/api/health" })).json()).toMatchObject({ ok: true, ready: true, instanceId: "instance-1" });
  await app.close(); await rm(workspaceRoot, { recursive: true, force: true });
});

it("re-checks document engine health dynamically on /api/system/runtime and /api/health", async () => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-api-live-"));
  let healthy = false;
  const conversionClient = {
    async health() {
      if (!healthy) throw new Error("converter offline");
      return { ok: true as const, version: "local-mupdf-fflate" };
    },
    async submit() {
      throw new Error("not used");
    },
    async status() {
      throw new Error("not used");
    },
    async result() {
      throw new Error("not used");
    },
  };
  const app = await createServer({
    workspaceRoot,
    conversionClient,
    runtimeStatus: {
      appVersion: "1.2.3",
      appPort: 3002,
      converter: { provider: "local", status: "unavailable", version: "development", device: "in-process", port: 0 },
      workspaceConfigured: true,
    },
  });
  try {
    expect((await app.inject({ method: "GET", url: "/api/system/runtime" })).json().converter.status).toBe("unavailable");
    expect((await app.inject({ method: "GET", url: "/api/health" })).json()).toMatchObject({ ok: true, ready: false });

    healthy = true;
    const recovered = (await app.inject({ method: "GET", url: "/api/system/runtime" })).json();
    expect(recovered.converter).toMatchObject({ status: "ready", version: "local-mupdf-fflate" });
    expect((await app.inject({ method: "GET", url: "/api/health" })).json()).toMatchObject({ ok: true, ready: true });
  } finally {
    await app.close();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});
