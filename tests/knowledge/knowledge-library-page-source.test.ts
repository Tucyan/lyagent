import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function readKnowledgeFeatureSource(): string {
  const pageSource = readFileSync(new URL("../../web/src/pages/KnowledgeLibraryPage.tsx", import.meta.url), "utf8");
  const componentDir = path.resolve("web/src/components/knowledge");
  const componentSources = readdirSync(componentDir)
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .map((name) => readFileSync(path.join(componentDir, name), "utf8"));
  return [pageSource, ...componentSources].join("\n");
}

describe("knowledge library page state synchronization", () => {
  it("synchronizes the course URL and rejects stale workspace and file responses", () => {
    const source = readFileSync(new URL("../../web/src/pages/KnowledgeLibraryPage.tsx", import.meta.url), "utf8");

    expect(source).toContain("navigateWithinApp");
    expect(source).toContain("LatestRequestGate");
    expect(source).toContain("workspaceGate");
    expect(source).toContain("releaseGate");
    expect(source).toContain("releaseContentGate");
    expect(source).toContain("draftGate");
    expect(source).toContain("draftContentGate");
    expect(source).toContain("courseIdRef");
    expect(source).toContain("lease.isCurrent()");
    expect(source).toMatch(/useEffect\(\(\) => \{[\s\S]*resetCourseState\(queryCourseId\)[\s\S]*\}, \[queryCourseId\]\)/);
  });

  it("loads releases and drafts even when /active fails and does not claim ready without an active release", () => {
    const source = readKnowledgeFeatureSource();
    expect(source).toContain("Promise.allSettled");
    expect(source).toContain("尚未发布课程资料");
  });

  it("mounts modals inside modal-backdrop and provides draft file delete with controlled menu", () => {
    const source = readKnowledgeFeatureSource();
    expect(source).not.toContain("confirm-backdrop");
    expect(source).toContain("modal-backdrop");
    expect(source).toContain('type: "delete"');
    expect(source).toContain("删除文件");
    expect(source).not.toContain("<details><summary");
  });

  it("preserves course query in dashboard link, adds tooltips for disabled controls, and supports drag-drop or new markdown creation", () => {
    const source = readKnowledgeFeatureSource();
    expect(source).toContain('withCourseQuery("/", courseId)');
    expect(source).toContain("请先导入并发布课程资料");
    expect(source).toContain("onDrop");
    expect(source).toContain("新建文档");
  });

  it("avoids nested <main> landmarks inside AdminShell child pages", () => {
    for (const file of ["CourseQaPage.tsx", "GradingPage.tsx", "GradingBatchPage.tsx", "GradingBatchReviewPage.tsx", "GradingExportPage.tsx"]) {
      const source = readFileSync(new URL(`../../web/src/pages/${file}`, import.meta.url), "utf8");
      expect(source).not.toMatch(/<main[\s>]/);
    }
  });
});
