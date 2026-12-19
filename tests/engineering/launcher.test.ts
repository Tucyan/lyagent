import { useTempDirs } from "../support/workspace.js";
import net from "node:net";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  APP_RESTART_EXIT_CODE,
  launcherPortCandidates,
  PortReservation,
  descriptorFor,
  readHealthyDescriptor,
  runSupervisor,
  type LauncherChild,
} from "../../src/launcher/supervisor.js";

const tempDir = useTempDirs();

describe("launcher ports and runtime descriptor", () => {
  it("keeps the preferred ports ahead of a system-assigned fallback when Windows reserves the range", async () => {
    const candidates = launcherPortCandidates();
    expect(candidates).toEqual([3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010, 0]);
    const reservation = await PortReservation.acquire(candidates);
    try {
      expect(reservation.port).toBeGreaterThan(0);
    } finally {
      await reservation.release();
    }
  });

  it("reserves the first actually bindable loopback port until released", async () => {
    const occupied = net.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const used = (occupied.address() as net.AddressInfo).port;
    const reservation = await PortReservation.acquire([used, 0]);
    expect(reservation.port).not.toBe(used);
    expect(reservation.port).toBeGreaterThan(0);
    await expect(
      new Promise<void>((resolve, reject) =>
        net
          .createServer()
          .once("error", reject)
          .listen({ port: reservation.port, host: "127.0.0.1" }, () => resolve()),
      ),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    await reservation.release();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  });

  it("accepts only current-owner, healthy, loopback descriptors", async () => {
    const root = await tempDir("launcher-descriptor-");
    const file = path.join(root, "runtime.json");
    const owner = "11111111-1111-4111-8111-111111111111";
    const valid = descriptorFor({
      workspaceHash: "a".repeat(64),
      ownerToken: owner,
      pid: 123,
      appPort: 3002,
      startedAt: new Date().toISOString(),
    });
    await writeFile(file, JSON.stringify(valid));
    await expect(
      readHealthyDescriptor(file, {
        workspaceHash: "a".repeat(64),
        ownerToken: owner,
        isProcessAlive: () => true,
        health: async () => true,
      }),
    ).resolves.toEqual(valid);
    await writeFile(file, JSON.stringify({ ...valid, appUrl: "http://evil.example:3002" }));
    await expect(
      readHealthyDescriptor(file, {
        workspaceHash: "a".repeat(64),
        ownerToken: owner,
        isProcessAlive: () => true,
        health: async () => true,
      }),
    ).resolves.toBeUndefined();
    await writeFile(file, JSON.stringify({ ...valid, pid: 999 }));
    await expect(
      readHealthyDescriptor(file, {
        workspaceHash: "a".repeat(64),
        ownerToken: owner,
        isProcessAlive: () => false,
        health: async () => true,
      }),
    ).resolves.toBeUndefined();
    await writeFile(file, JSON.stringify({ ...valid, startedAt: "2020-01-01T00:00:00.000Z" }));
    await expect(
      readHealthyDescriptor(file, {
        workspaceHash: "a".repeat(64),
        ownerToken: owner,
        isProcessAlive: () => true,
        health: async () => true,
      }),
    ).resolves.toBeUndefined();
    await writeFile(file, JSON.stringify({ ...valid, supervisorPid: 456 }));
    await expect(
      readHealthyDescriptor(file, {
        workspaceHash: "a".repeat(64),
        ownerToken: owner,
        isProcessAlive: (pid) => pid === valid.pid,
        health: async () => true,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("Node app supervision", () => {
  it("restarts the app cleanly on APP_RESTART_EXIT_CODE and exits 0 when app exits 0", async () => {
    const starts: string[] = [];
    const killed: number[] = [];
    let appStarts = 0;
    const child = (pid: number, code: number): LauncherChild => ({ pid, wait: () => Promise.resolve(code) });
    const result = await runSupervisor({
      maxUnexpectedRestarts: 2,
      startApp: async () => {
        appStarts += 1;
        starts.push("app");
        return child(100 + appStarts, appStarts === 1 ? APP_RESTART_EXIT_CODE : 0);
      },
      terminateTree: async (pid) => {
        killed.push(pid);
      },
    });
    expect(result.exitCode).toBe(0);
    expect(starts).toEqual(["app", "app"]);
    expect(killed).toEqual([]);
  });

  it("caps abnormal app restart loops", async () => {
    let appStarts = 0;
    const result = await runSupervisor({
      maxUnexpectedRestarts: 2,
      startApp: async () => ({ pid: 30 + ++appStarts, wait: async () => 1 }),
      terminateTree: async () => undefined,
    });
    expect(result.exitCode).not.toBe(0);
    expect(appStarts).toBe(3);
  });

  it("caps repeated requested restart exits", async () => {
    let appStarts = 0;
    const result = await runSupervisor({
      maxUnexpectedRestarts: 2,
      maxRequestedRestarts: 2,
      startApp: async () => ({ pid: 30 + ++appStarts, wait: async () => APP_RESTART_EXIT_CODE }),
      terminateTree: async () => undefined,
    });
    expect(result.exitCode).toBe(1);
    expect(appStarts).toBe(3);
  });

  it("stops the owned app process tree when the supervisor shuts down", async () => {
    let stop!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const killed: number[] = [];
    const resultPromise = runSupervisor({
      maxUnexpectedRestarts: 2,
      startApp: async () => ({ pid: 30, startedAt: 200, wait: () => new Promise(() => undefined) }),
      terminateTree: async (pid, startedAt) => {
        killed.push(pid + (startedAt ?? 0));
      },
      shutdown,
    });
    await vi.waitFor(() => expect(killed).toEqual([]));
    stop();
    await expect(resultPromise).resolves.toMatchObject({ exitCode: 0 });
    expect(killed).toEqual([230]);
  });
});
