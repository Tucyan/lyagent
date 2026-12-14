import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("ignores runtime files even in new Workspace directories, keeping only placeholders", () => {
  const privateFiles = [
    "workspace/student-sessions/user/course/session.json",
    "workspace/config/runtime.json",
    "workspace/config/model-settings.transaction.json.tmp",
    "workspace/state/db.sqlite-wal",
    "workspace/future-module/deep/example.txt",
    "workspace/logs/rotated.log.1",
    "playwright-report/index.html",
    "test-results/run/trace.zip",
    "evals/reports/offline.json",
    "evals/private/consensus.json",
    "release/candidate.zip",
    "tests/fixtures/batch-grading/generated/report.md",
    "tmp/batch-10/example.md",
    "backups/export.zip",
    ".env.local",
  ];
  const allowed = [
    "workspace/knowledge/.gitkeep",
    ".env.example",
    "config.example.json",
    "scripts/release/build-release.ps1",
    "tests/fixtures/release-acceptance/knowledge/course-guidance.md",
    "tests/fixtures/batch-grading/generated-mismatched-10/README.md",
  ];
  const result = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
    input: [...privateFiles, ...allowed].join("\n") + "\n",
    encoding: "utf8",
  });
  expect(result.trim().split(/\r?\n/)).toEqual(privateFiles);
});

it("checks the Git index including forced additions without printing names or credentials", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "course-index-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd });
  const check = () =>
    spawnSync(process.execPath, [path.resolve("scripts/checks/check-index.mjs")], { cwd, encoding: "utf8" });
  try {
    git("init", "-q");
    mkdirSync(path.join(cwd, "workspace"));
    writeFileSync(path.join(cwd, "workspace/.gitkeep"), "\n");
    git("add", "-f", "workspace/.gitkeep");
    writeFileSync(path.join(cwd, "example.ts"), "export const demo = true;");
    git("add", "example.ts");
    expect(check().status).toBe(0);
    mkdirSync(path.join(cwd, "workspace-m5-acceptance"));
    const privateName = "workspace-m5-acceptance/student-private.json";
    writeFileSync(path.join(cwd, privateName), "confidential");
    git("add", "-f", privateName);
    const blocked = check();
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("path");
    expect(blocked.stdout + blocked.stderr).not.toContain(privateName);
    git("rm", "--cached", privateName);
    const token = "sk-" + "x".repeat(40);
    writeFileSync(path.join(cwd, "example.ts"), token);
    git("add", "example.ts");
    writeFileSync(path.join(cwd, "example.ts"), "replaced in working tree");
    const secret = check();
    expect(secret.status).toBe(1);
    expect(secret.stderr).toContain("credential");
    expect(secret.stdout + secret.stderr).not.toContain(token);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);

it("uses repository fixtures instead of a developer's Downloads folder", () => {
  const script = readFileSync("scripts/fixtures/generate_single_grading_fixtures.py", "utf8");
  expect(script.match(/[a-z]:[\\/]Users[\\/]/i)).toBeNull();
});
