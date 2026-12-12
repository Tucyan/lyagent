import { readFileSync } from "node:fs";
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
  ]) {
    expect(scripts[command], command).toBeTruthy();
  }
  expect(scripts.verify).toMatch(/npm run check && npm run build && npm run test:e2e/);
  expect(scripts.check).toContain("npm test -- --run");
  expect(scripts["test:integration"]).toContain("grading-recovery");
  expect(scripts["test:integration"]).toContain("student-quota");
  const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
  expect(workflow).toContain("windows-latest");
  expect(workflow).toContain("ubuntu-latest");
  expect(workflow).toContain("npm run verify");
  expect(workflow).not.toMatch(/secrets\.|pull_request_target/);
});

it("uses the Node runtime that started npm for native tests", () => {
  if (process.env.npm_node_execpath) expect(process.execPath).toBe(process.env.npm_node_execpath);
});
