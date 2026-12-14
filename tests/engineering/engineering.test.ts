import { existsSync, readFileSync } from "node:fs";
import glob from "fast-glob";
import { expect, it } from "vitest";

it("keeps local and CI verification on the same offline gates", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  for (const command of [
    "env:check",
    "dev:all",
    "test:quick",
    "test:integration",
    "test:e2e",
    "docs:check",
    "verify",
    "eval:offline",
  ]) {
    expect(scripts[command], command).toBeTruthy();
  }
  expect(scripts.verify).toMatch(/npm run check && npm run build && npm run test:e2e/);
  expect(scripts.verify).toContain("npm run eval:offline");
  expect(scripts.verify).not.toContain("eval:real");
  expect(scripts.check).toContain("npm test -- --run");
  expect(scripts["test:integration"]).toContain("grading-recovery");
  expect(scripts["test:integration"]).toContain("student-quota");
  const suites = glob.sync("tests/**/*.test.{ts,tsx}");
  expect(suites.filter((file) => file.split("/").length < 3)).toHaveLength(0);
  for (const target of Object.values<string>(scripts).flatMap((command) => command.split(/\s+/))) {
    if (target.startsWith("tests/"))
      expect(
        suites.some((file) => file.startsWith(target)),
        target,
      ).toBe(true);
    if (target.startsWith("scripts/") && !target.includes("*")) expect(existsSync(target), target).toBe(true);
  }
  const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
  expect(workflow).toContain("windows-latest");
  expect(workflow).toContain("ubuntu-latest");
  expect(workflow).toContain("npm run verify");
  for (const portableGate of [
    "npm run config:check",
    "npm run format:check",
    "npm run lint",
    "npm run typecheck",
    "npm run eval:offline",
  ]) {
    expect(workflow, portableGate).toContain(portableGate);
  }
  expect(workflow).not.toMatch(/secrets\.|pull_request_target/);
});

it("uses the Node runtime that started npm for native tests", () => {
  if (process.env.npm_node_execpath) expect(process.execPath).toBe(process.env.npm_node_execpath);
});
