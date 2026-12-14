import { mkdtemp, readFile, rm, mkdir, copyFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { appLaunchSpec, defaultWorkspaceRoot, writeRuntimeDescriptor } from "../../src/launcher/runtime.js";
import { descriptorFor } from "../../src/launcher/supervisor.js";
import { launcherMutexName } from "../../src/launcher/windows-mutex.js";

it("uses LOCALAPPDATA and builds bundled Node child commands without secrets or legacy converter vars", () => {
  expect(defaultWorkspaceRoot({ LOCALAPPDATA: "C:\\Users\\教师\\App Data" })).toBe(
    path.resolve("C:\\Users\\教师\\App Data", "CourseAgent", "workspace"),
  );
  const releaseRoot = "C:\\发布 包";
  const app = appLaunchSpec(releaseRoot, { workspaceRoot: "C:\\data", appPort: 3002 });
  expect(app.command).toBe(path.join(releaseRoot, "runtime", "node", "node.exe"));
  expect(app.args).toEqual([path.join(releaseRoot, "app", "dist", "src", "main.js")]);
  expect(app.cwd).toBe(path.join(releaseRoot, "app"));
  expect(JSON.stringify(app)).not.toMatch(/api.?key|secret/i);
  expect(app.env).toMatchObject({ PORT: "3002", COURSE_AGENT_SUPERVISED: "1" });
  expect(app.env).not.toHaveProperty("COURSE_AGENT_MINERU_PORT");
  expect(app.env).not.toHaveProperty("COURSE_AGENT_CONVERTER_PORT");
});

it("atomically writes a private runtime descriptor", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "runtime-write-"));
  const file = path.join(root, "config", "runtime.json");
  const descriptor = descriptorFor({
    workspaceHash: "b".repeat(64),
    ownerToken: "11111111-1111-4111-8111-111111111111",
    pid: 12,
    appPort: 3001,
    startedAt: new Date().toISOString(),
  });
  await writeRuntimeDescriptor(file, descriptor);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(descriptor);
  await rm(root, { recursive: true, force: true });
});

it("scopes the Global Windows mutex to canonical workspace identity", () => {
  expect(launcherMutexName("a".repeat(64))).toBe(`Global\\CourseAgent.Launcher.${"a".repeat(64)}`);
});

it("BAT launches only the bundled launcher through a quoted relative path without Python runtime checks", async () => {
  const bat = await readFile(path.resolve("start-course-agent.bat"), "utf8");
  expect(bat).toContain('"%~dp0runtime\\node\\node.exe" "%~dp0app\\dist\\src\\launcher.js"');
  expect(bat).not.toMatch(/mineru-api|docling|python\.exe/i);
  expect(bat).toMatch(/if not exist/i);
});

it.skipIf(process.platform !== "win32")(
  "BAT shows actionable Chinese guidance after a launcher failure in a spaced path",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "启动提示 验证-"));
    try {
      await mkdir(path.join(root, "runtime/node"), { recursive: true });
      await mkdir(path.join(root, "app/dist/src"), { recursive: true });
      await copyFile(process.execPath, path.join(root, "runtime/node/node.exe"));
      await writeFile(path.join(root, "app/dist/src/launcher.js"), "process.exit(2);");
      const bat = path.join(root, "start-course-agent.bat");
      await copyFile(path.resolve("start-course-agent.bat"), bat);
      const result = spawnSync(
        path.join(process.env.SystemRoot!, "System32/cmd.exe"),
        ["/d", "/c", `""${bat}" <nul"`],
        { encoding: "utf8", windowsVerbatimArguments: true, timeout: 10_000 },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("启动未完成。请保留上方提示；已有业务数据请勿删除，不要反复双击启动。");
      expect(result.stderr).not.toContain("not recognized");
    } finally {
      if (!path.resolve(root).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`))
        throw new Error("Test cleanup path escaped temporary directory");
      await rm(root, { recursive: true, force: true });
    }
  },
);
