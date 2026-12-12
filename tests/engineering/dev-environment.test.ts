import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortReservation } from "../../src/launcher/supervisor.js";

vi.mock("../../src/services/ddgs-process-runner.js", () => ({ probeDdgs: async () => false }));

let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "dev-env-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("developer environment", () => {
  it("pins the release runtime and rejects a different Node patch or npm major", async () => {
    const release = JSON.parse(readFileSync("release-lock.json", "utf8"));
    expect(readFileSync(".node-version", "utf8").trim()).toBe(release.node.version);
    const { checkToolchain } = await import("../../scripts/dev/env-check.js");
    expect(() => checkToolchain(release.node.version, "11.6.2")).not.toThrow();
    expect(() => checkToolchain("24.0.0", "11.6.2")).toThrow(/Node/);
    expect(() => checkToolchain(release.node.version, "10.8.0")).toThrow(/npm/);
  });

  it("uses isolated defaults without creating directories, with separate configurable ports", async () => {
    const { resolveDevEnvironment } = await import("../../scripts/dev/dev-environment.js");
    const defaults = resolveDevEnvironment({ LOCALAPPDATA: root });
    expect(defaults.teacherRoot).toBe(path.join(root, "CourseAgent", "dev", "teacher"));
    expect(defaults.studentRoot).toBe(path.join(root, "CourseAgent", "dev", "student"));
    expect(existsSync(defaults.teacherRoot)).toBe(false);
    expect(defaults.ports).toEqual({ teacherApi: 3010, studentApi: 3011, teacherWeb: 5173, studentWeb: 5174 });
    const custom = resolveDevEnvironment({
      PORT: "4010",
      COURSE_AGENT_API_PORT: "4999",
      STUDENT_PORT: "4011",
      COURSE_AGENT_WEB_PORT: "6173",
      STUDENT_WEB_PORT: "6174",
      COURSE_AGENT_WORKSPACE: path.join(root, "custom"),
      STUDENT_WORKSPACE_ROOT: path.join(root, "custom-2"),
    });
    expect(custom.teacherRoot).toBe(path.join(root, "custom"));
    expect(custom.studentRoot).toBe(path.join(root, "custom-2"));
    expect(custom.ports).toEqual({ teacherApi: 4010, studentApi: 4011, teacherWeb: 6173, studentWeb: 6174 });
  });

  it("rejects repository paths, identical or nested roots, and links to the same missing subtree", async () => {
    const { resolveDevEnvironment } = await import("../../scripts/dev/dev-environment.js");
    symlinkSync(root, path.join(root, "alias"), "junction");
    const teacher = path.join(root, "new");
    for (const student of [
      teacher,
      root,
      path.join(teacher, "child"),
      path.join(root, "alias", "new"),
      "workspace",
    ]) {
      expect(() =>
        resolveDevEnvironment({ COURSE_AGENT_WORKSPACE: teacher, STUDENT_WORKSPACE_ROOT: student }),
      ).toThrow(/目录/);
    }
    expect(existsSync(teacher)).toBe(false);
  });

  it("rejects duplicate, malformed and out-of-range ports without echoing input", async () => {
    const { resolveDevEnvironment } = await import("../../scripts/dev/dev-environment.js");
    expect(() => resolveDevEnvironment({ STUDENT_WEB_PORT: "3010" })).toThrow(/端口/);
    expect(() => resolveDevEnvironment({ STUDENT_PORT: "65536" })).toThrow(/端口/);
    expect(() => resolveDevEnvironment({ PORT: "private-value" })).toThrow(/^(?!.*private-value).*端口/);
  });

  it("reports occupied ports as fatal, releases probes, and warns only for missing DDGS", async () => {
    const { checkEnvironment } = await import("../../scripts/dev/env-check.js");
    const leases = await Promise.all(Array.from({ length: 4 }, () => PortReservation.acquire([0])));
    const [api, student, web, studentWeb] = leases.map((lease) => String(lease.port));
    const env = {
      LOCALAPPDATA: root,
      npm_config_user_agent: "npm/11.6.2 node/v24.11.1",
      PORT: api,
      STUDENT_PORT: student,
      COURSE_AGENT_WEB_PORT: web,
      STUDENT_WEB_PORT: studentWeb,
    };
    const lines: string[] = [];
    try {
      expect(await checkEnvironment(env, (line) => lines.push(line))).toBe(1);
      expect(lines.join("\n")).toContain(String(api));
    } finally {
      await Promise.all(leases.map((lease) => lease.release()));
    }
    lines.length = 0;
    expect(await checkEnvironment(env, (line) => lines.push(line))).toBe(0);
    expect(lines.join("\n")).toMatch(/DDGS.*联网搜索/);
    expect(lines.join("\n")).toContain("SQLite");
    expect(lines.join("\n")).toContain("MuPDF");
    const probe = await PortReservation.acquire([Number(api)]);
    await probe.release();
  });
});

describe("dev:all lifecycle", () => {
  const children: ChildProcess[] = [];
  function child(code?: number) {
    const body = code === undefined ? "setInterval(() => {}, 1000)" : `process.exit(${code})`;
    const processHandle = spawn(process.execPath, ["-e", body], { stdio: "ignore", windowsHide: true });
    children.push(processHandle);
    return processHandle;
  }
  afterEach(() => {
    for (const processHandle of children.splice(0)) processHandle.kill();
  });
  it("restarts just the teacher API on 42 and tears down peers on failure", async () => {
    const { supervise } = await import("../../scripts/dev/dev-all.js");
    let teacherStarts = 0;
    const code = await supervise((role) => {
      if (role === "teacherApi") return child(++teacherStarts === 1 ? 42 : 7);
      return child();
    }, new AbortController().signal);
    expect(code).toBe(7);
    expect(children).toHaveLength(5);
    expect(children.every((p) => p.exitCode !== null || p.signalCode !== null)).toBe(true);
  });
  it("waits for all four children on requested shutdown", async () => {
    const { supervise } = await import("../../scripts/dev/dev-all.js");
    const controller = new AbortController();
    const result = supervise(() => child(), controller.signal);
    controller.abort();
    expect(await result).toBe(0);
    expect(children).toHaveLength(4);
    expect(children.every((p) => p.exitCode !== null || p.signalCode !== null)).toBe(true);
  });
});
