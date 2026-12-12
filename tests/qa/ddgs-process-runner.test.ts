import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDdgsRunner, probeDdgs, type DdgsProcessExecutor } from "../../src/services/ddgs-process-runner.js";

describe("DDGS startup probe", () => {
  it("skips Python when the package has no search helper", async () => {
    const execute = vi.fn<DdgsProcessExecutor>(async () => "ddgs-ready");
    const appRoot = path.resolve("release", "synthetic-package", "app");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(appRoot);
    try {
      await expect(probeDdgs("python", execute)).resolves.toBe(false);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      cwd.mockRestore();
    }
  });

  it("only accepts the local import check and never passes a query", async () => {
    const execute = vi.fn<DdgsProcessExecutor>(async () => "ddgs-ready\r\n");
    await expect(probeDdgs("python-test", execute)).resolves.toBe(true);
    expect(execute).toHaveBeenCalledWith("python-test", [path.resolve("scripts", "ddgs_search.py"), "--probe"], "", 3_000);
    await expect(probeDdgs("python-test", async () => "")).resolves.toBe(false);
  });

  it("disables search if Python or the library is missing", async () => {
    await expect(probeDdgs(path.resolve("nonexistent-python"))).resolves.toBe(false);
    await expect(probeDdgs("python-test", async () => {
      throw new Error("ModuleNotFoundError: ddgs");
    })).resolves.toBe(false);
  });

  it("does not pass server credentials to the local helper", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-ddgs-"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.stubEnv("STUDENT_MODEL_API_KEY", "synthetic");
    vi.stubEnv("COURSE_AGENT_CSRF_TOKEN", "synthetic");
    try {
      await mkdir(path.join(root, "scripts"));
      // Run Node as a stand-in so this test needs no Python installation.
      await writeFile(path.join(root, "scripts/ddgs_search.py"), `
        if (!process.env.STUDENT_MODEL_API_KEY && !process.env.COURSE_AGENT_CSRF_TOKEN) {
          console.log("ddgs-ready");
        }
      `);
      await expect(probeDdgs(process.execPath)).resolves.toBe(true);
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("DDGS process runner", () => {
  it("passes structured input over stdin and parses structured results", async () => {
    const execute = vi.fn<DdgsProcessExecutor>(async () => JSON.stringify([{ title: "Result", href: "https://example.edu", body: "Summary" }]));
    const runner = createDdgsRunner(execute, "python-test");

    await expect(runner({ query: "process", count: 5, region: "zh-cn", safeSearch: "moderate" })).resolves.toEqual([
      { title: "Result", href: "https://example.edu", body: "Summary" },
    ]);
    expect(execute).toHaveBeenCalledWith("python-test", expect.arrayContaining([expect.stringContaining("ddgs_search.py")]), JSON.stringify({ query: "process", count: 5, region: "zh-cn", safeSearch: "moderate" }), 30_000);
  });

  it("rejects invalid JSON from the helper instead of treating it as a search result", async () => {
    const runner = createDdgsRunner(async () => "not-json");

    await expect(runner({ query: "process", count: 5, region: "zh-cn", safeSearch: "moderate" })).rejects.toThrow("DDGS helper returned invalid JSON");
  });
});
