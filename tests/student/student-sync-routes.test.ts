import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { setImmediate } from "node:timers/promises";
import Fastify from "fastify";
import { zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { registerStudentSyncRoutes } from "../../src/student/routes/sync-routes.js";
import { KnowledgeSyncError, KnowledgeSyncService } from "../../src/student/services/knowledge-sync-service.js";

function createRoutes() {
  const app = Fastify();
  const courseId = randomUUID();
  const syncService = new KnowledgeSyncService("unused-workspace");
  const result = { courseId, releaseId: randomUUID(), courseName: "Test course", manifestHash: "a".repeat(64), deduplicated: false };
  const importRelease = vi.spyOn(syncService, "importReleaseBundle").mockResolvedValue(result);
  const accounts = { verifySyncToken: (token?: string) => token === "test-token" };
  registerStudentSyncRoutes(app, { accounts, syncService });
  const url = `/api/sync/courses/${courseId}/releases`;
  const payload = Buffer.from(zipSync({ "course.json": new Uint8Array() }));
  return { app, importRelease, url, payload, result };
}

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  return { waiting, release };
}

describe("student sync upload admission", () => {
  it("rejects unauthenticated uploads before parsing the body", async () => {
    const { app, importRelease, url, payload } = createRoutes();
    try {
      const preParsing = vi.fn(async () => {});
      app.addHook("preParsing", preParsing);
      const response = await app.inject({ method: "POST", url, headers: { "content-type": "application/zip" }, payload });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: "UNAUTHORIZED" });
      expect(preParsing).not.toHaveBeenCalled();
      expect(importRelease).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("scopes the binary parser to sync uploads", async () => {
    const { app, payload } = createRoutes();
    const otherHandler = vi.fn(async () => ({ received: true }));
    app.post("/api/other", otherHandler);
    try {
      const response = await app.inject({
        method: "POST", url: "/api/other", headers: { "content-type": "application/zip" }, payload,
      });
      expect(response.statusCode).toBe(415);
      expect(otherHandler).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("limits authenticated requests before parsing and recovers after completed and failed imports", async () => {
    const { app, importRelease, url, payload, result } = createRoutes();
    const firstUpload = gate();
    const secondUpload = gate();
    const uploadsStarted = gate();
    let started = 0;
    importRelease.mockImplementationOnce(async () => {
      if (++started === 2) uploadsStarted.release();
      await firstUpload.waiting;
      return result;
    }).mockImplementationOnce(async () => {
      if (++started === 2) uploadsStarted.release();
      await secondUpload.waiting;
      throw new KnowledgeSyncError("INTEGRITY_FAILED", "Simulated import failure");
    });
    const headers = { authorization: "Bearer test-token", "content-type": "application/zip" };
    const preParsing = vi.fn(async () => {});
    app.addHook("preParsing", preParsing);
    const send = () => app.inject({ method: "POST", url, headers, payload }).then((response) => response);
    const held = [send(), send()];
    try {
      await uploadsStarted.waiting;
      const response = await send();
      expect(response.statusCode).toBe(429);
      expect(response.json()).toMatchObject({ code: "SYNC_BUSY" });
      expect(preParsing).toHaveBeenCalledTimes(2);
      expect(importRelease).toHaveBeenCalledTimes(2);
      firstUpload.release();
      secondUpload.release();
      expect((await Promise.all(held)).map(({ statusCode }) => statusCode).sort()).toEqual([200, 422]);
      expect((await Promise.all([send(), send()])).map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    } finally {
      firstUpload.release();
      secondUpload.release();
      await Promise.all(held);
      await app.close();
    }
  });

  it("keeps an oversized request on the stable bundle error and releases admission after parser errors", async () => {
    const { app, url, payload } = createRoutes();
    const headers = { authorization: "Bearer test-token", "content-type": "application/zip" };
    try {
      const send = (extraHeaders = {}) => app.inject({ method: "POST", url, headers: { ...headers, ...extraHeaders }, payload });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const oversized = await send({ "content-length": String(100 * 1024 * 1024 + 1) });
        expect(oversized.statusCode).toBe(413);
        expect(oversized.json()).toMatchObject({ code: "INVALID_BUNDLE" });
      }
      expect((await send()).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("releases admission when a pending upload disconnects", async () => {
    const { app, importRelease, url, payload } = createRoutes();
    const admitted = gate();
    const aborted = gate();
    let uploads = 0;
    app.addHook("preParsing", async () => {
      uploads += 1;
      if (uploads === 2) admitted.release();
    });
    app.addHook("onRequestAbort", async (_request) => { aborted.release(); });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const headers = { authorization: "Bearer test-token", "content-type": "application/zip" };
    const start = () => {
      const request = httpRequest(address + url, {
        method: "POST", headers: { ...headers, "content-length": payload.length },
      });
      request.on("error", () => {});
      request.write(payload.subarray(0, 1));
      return request;
    };
    const held = [start(), start()];
    try {
      await admitted.waiting;
      const send = () => app.inject({ method: "POST", url, headers, payload });
      expect((await send()).statusCode).toBe(429);
      held[0]!.destroy();
      await aborted.waiting;
      await setImmediate();
      expect((await send()).statusCode).toBe(200);
      expect(importRelease).toHaveBeenCalledTimes(1);
    } finally {
      for (const request of held) request.destroy();
      await app.close();
    }
  });
});
