import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
const text = (file: string) => readFileSync(file, "utf8");
it("defers heavy routes and DOCX until needed and keeps timeline styles together", () => {
  for (const [file, page] of [
    ["web/src/App.tsx", "GradingPage"],
    ["web-student/src/App.tsx", "StudentQaPage"],
  ] as const)
    expect(text(file)).toContain('import("./pages/' + page + '.js")');
  expect(text("web/src/components/grading/OriginalDocumentPreview.tsx")).toContain('import("docx-preview")');
  expect(text("web/src/styles/grading-conversation.css")).toContain(".grading-timeline-card");
  expect(text("web/src/pages/GradingPage.tsx")).not.toContain("function GradingRunTimeline");
});
it("uses one version source in runtime and release builds", async () => {
  const { appVersion } = await import("../../src/core/versions.js");
  expect(appVersion).toBe(JSON.parse(text("package.json")).version);
  for (const file of ["src/main.ts", "src/api/server.ts", "scripts/legacy/refresh-release-candidate.ps1"])
    expect(text(file)).not.toContain("0.1.0");
  expect(text("scripts/release/build-release.ps1")).toContain("build-info.json");
  const scripts = JSON.parse(text("package.json")).scripts;
  expect(scripts.build).toContain("build:info");
  expect(scripts.benchmark).toContain("benchmark");
});

it("removes only compiler output belonging to deleted sources before fingerprinting", () => {
  const root = mkdtempSync(path.join(tmpdir(), "course-build-"));
  try {
    const out = path.join(root, "dist/src/services");
    mkdirSync(out, { recursive: true });
    mkdirSync(path.join(root, "src/services"), { recursive: true });
    writeFileSync(path.join(root, "src/services/active.ts"), "export {}");
    for (const name of ["active", "obsolete", "unrelated"]) {
      writeFileSync(path.join(out, name + ".js"), "//# sourceMappingURL=" + name + ".js.map\n");
      writeFileSync(path.join(out, name + ".d.ts"), "export {}");
      writeFileSync(
        path.join(out, name + ".js.map"),
        JSON.stringify({
          file: name + ".js",
          sources: [name === "unrelated" ? "../../../external.ts" : "../../../src/services/" + name + ".ts"],
        }),
      );
    }
    const url = pathToFileURL(path.resolve("scripts/build/prune-build.mjs")).href;
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import {pruneBuild} from " + JSON.stringify(url) + "; pruneBuild(); pruneBuild();",
      ],
      { cwd: root },
    );
    for (const ext of [".js", ".js.map", ".d.ts"]) {
      expect(existsSync(path.join(out, "obsolete" + ext))).toBe(false);
      expect(existsSync(path.join(out, "active" + ext))).toBe(true);
      expect(existsSync(path.join(out, "unrelated" + ext))).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
