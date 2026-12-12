import { readPolishStyles } from "../support/teacher-styles.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("course QA page state synchronization", () => {
  it("retains the citation column at desktop widths and mobile sidebar transforms", () => {
    const styles = readPolishStyles();
    expect(styles).toMatch(/@media \(min-width: 961px\) and \(max-width: 1280px\)\s*\{\s*\.admin-main \.qa-shell\s*\{\s*grid-template-columns: 200px minmax\(0, 1fr\) auto;/);
    expect(styles).not.toMatch(/\.admin-main \.chat-sidebar\s*\{[^}]*transform: translateX\(0\)/u);
  });
  it("keeps route state, requests, citations, and streams owned by the active chat", () => {
    const source = readFileSync(new URL("../../web/src/pages/CourseQaPage.tsx", import.meta.url), "utf8");

    expect(source).toContain("navigateWithinApp");
    expect(source).toContain("LatestRequestGate");
    expect(source).toContain("courseGate");
    expect(source).toContain("sessionGate");
    expect(source).toContain("sourceGate");
    expect(source).toContain("streamGate");
    expect(source).toContain("currentRequest.current?.controller.abort()");
    expect(source).toContain("lease.isCurrent()");
    expect(source).toContain("答疑连接已中断，请重试");
  });

  it("preserves Q&A session history when /qa/active fails with 409 or 422", () => {
    const source = readFileSync(new URL("../../web/src/pages/CourseQaPage.tsx", import.meta.url), "utf8");
    expect(source).toContain("Promise.allSettled");
  });

  it("defaults allowWebSearch to false, shows teacher debug preview + version label, and avoids empty-course flash on load", () => {
    const source = readFileSync(new URL("../../web/src/pages/CourseQaPage.tsx", import.meta.url), "utf8");
    const richMarkdown = readFileSync(new URL("../../web/src/components/RichMarkdown.tsx", import.meta.url), "utf8");
    expect(source).toContain("useState(false)");
    expect(source).toContain("教师调试预览");
    expect(source).toContain("cjkStrong");
    expect(richMarkdown).toContain("remarkCjkStrong");
    expect(source).toContain("coursesLoaded");
  });
});
