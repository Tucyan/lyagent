import { describe, expect, it } from "vitest";
import {
  buildPublishSummary,
  findConflictingPaths,
  groupTreeEntries,
  numberReleases,
  previewRepeatsTitle,
  resolveDefaultImportStrategy,
  resolveInitialKnowledgeView,
  summarizeSlideImageDraft,
  validateDraftRenameFilename,
} from "../../web/src/pages/knowledge-library-model.js";

describe("knowledge library presentation model", () => {
  it("assigns readable version numbers to newest-first releases", () => {
    expect(numberReleases([
      { id: "new", createdAt: "2026-08-03T00:00:00.000Z" },
      { id: "old", createdAt: "2026-08-01T00:00:00.000Z" },
    ])).toEqual([
      { id: "new", createdAt: "2026-08-03T00:00:00.000Z", versionNumber: 2, versionLabel: "v2" },
      { id: "old", createdAt: "2026-08-01T00:00:00.000Z", versionNumber: 1, versionLabel: "v1" },
    ]);
  });

  it("retains API order when release timestamps are equal", () => {
    expect(numberReleases([
      { id: "first", createdAt: "2026-08-03T00:00:00.000Z" },
      { id: "second", createdAt: "2026-08-03T00:00:00.000Z" },
    ]).map((release) => release.id)).toEqual(["first", "second"]);
  });

  it("resolves the initial knowledge view according to course, release, and draft state", () => {
    expect(resolveInitialKnowledgeView({ hasCourse: false, hasActiveRelease: false, hasDraft: false })).toBe("no-course");
    expect(resolveInitialKnowledgeView({ hasCourse: true, hasActiveRelease: false, hasDraft: false })).toBe("onboarding");
    expect(resolveInitialKnowledgeView({ hasCourse: true, hasActiveRelease: false, hasDraft: true })).toBe("draft");
    expect(resolveInitialKnowledgeView({ hasCourse: true, hasActiveRelease: true, hasDraft: true })).toBe("draft");
    expect(resolveInitialKnowledgeView({ hasCourse: true, hasActiveRelease: true, hasDraft: false })).toBe("current");
    expect(resolveInitialKnowledgeView({ hasCourse: true, hasActiveRelease: true, hasDraft: true, requestedPath: "week1/intro.md" })).toBe("current");
  });

  it("groups tree entries into root items and sorted directory sections", () => {
    const groups = groupTreeEntries([
      { path: "chapters/week2/b.md", title: "第二周" },
      { path: "syllabus.md", title: "课程大纲" },
      { path: "chapters/week1/a.md", title: "第一周" },
      { path: "chapters/week1/c.md", title: "第一周补充" },
    ]);
    expect(groups).toEqual([
      { directory: "", label: "根目录", entries: [{ path: "syllabus.md", title: "课程大纲" }] },
      {
        directory: "chapters/week1",
        label: "chapters/week1",
        entries: [
          { path: "chapters/week1/a.md", title: "第一周" },
          { path: "chapters/week1/c.md", title: "第一周补充" },
        ],
      },
      {
        directory: "chapters/week2",
        label: "chapters/week2",
        entries: [{ path: "chapters/week2/b.md", title: "第二周" }],
      },
    ]);
  });

  it("detects case-insensitive path conflicts while normalizing slashes", () => {
    expect(findConflictingPaths(
      ["Lecture-01.md", "chapters/week1/Intro.md"],
      ["lecture-01.md", "chapters\\week1\\intro.md", "new-doc.md"],
    )).toEqual(["lecture-01.md", "chapters/week1/intro.md"]);
  });

  it("selects safe default import strategies so active releases are not silently overwritten", () => {
    expect(resolveDefaultImportStrategy({ hasActiveRelease: false, hasDraft: false }).mode).toBe("new");
    expect(resolveDefaultImportStrategy({ hasActiveRelease: true, hasDraft: true, activeVersionLabel: "v2" }).mode).toBe("append-draft");
    const revise = resolveDefaultImportStrategy({ hasActiveRelease: true, hasDraft: false, activeVersionLabel: "v2" });
    expect(revise.mode).toBe("revise-and-append");
    expect(revise.label).toContain("v2");
  });

  it("builds a clear publish confirmation summary", () => {
    const summary = buildPublishSummary({
      draftCount: 3,
      baseReleaseLabel: "v1",
      nextVersionNumber: 2,
      isDirty: true,
    });
    expect(summary.title).toContain("v2");
    expect(summary.details.some((line) => line.includes("3 篇"))).toBe(true);
    expect(summary.details.some((line) => line.includes("v1"))).toBe(true);
    expect(summary.details.some((line) => line.includes("自动保存"))).toBe(true);
  });
});

it("suppresses a separate preview title only when the Markdown opens with the same heading", () => {
  expect(previewRepeatsTitle("\uFEFF\n# 预约指南\n\n第一段", "预约指南")).toBe(true);
  expect(previewRepeatsTitle("## 工作流程 ##\n\n第一段", "工作流程")).toBe(true);
  expect(previewRepeatsTitle("第一段\n\n# 预约指南", "预约指南")).toBe(false);
  expect(previewRepeatsTitle("# 原来的名字\n\n第一段", "新的名字")).toBe(false);
});

it("validates draft rename filenames for empty, path-like, and non-markdown names", () => {
  expect(validateDraftRenameFilename("lecture-01.md")).toBeUndefined();
  expect(validateDraftRenameFilename("  NOTES.MARKDOWN  ")).toBeUndefined();
  expect(validateDraftRenameFilename("  ")).toBe("请输入新文件名。");
  expect(validateDraftRenameFilename("sub/lecture-01.md")).toContain("移动");
  expect(validateDraftRenameFilename("sub\\lecture-01.md")).toContain("移动");
  expect(validateDraftRenameFilename("c:lecture-01.md")).toContain("移动");
  expect(validateDraftRenameFilename(".")).toContain("移动");
  expect(validateDraftRenameFilename("..")).toContain("移动");
  expect(validateDraftRenameFilename("lecture-01")).toContain(".md");
  expect(validateDraftRenameFilename("lecture-01.txt")).toContain(".md");
  expect(validateDraftRenameFilename(".md")).toContain(".md");
  expect(validateDraftRenameFilename(".markdown")).toContain(".md");
});

it("summarizes slide images in draft markdown and flags image-only or low-text PPTX drafts", () => {
  const key = "e".repeat(64) + ".png";
  expect(summarizeSlideImageDraft("# 普通讲义\n\n纯文字正文内容")).toEqual({
    slideImageCount: 0,
    textChars: 11,
    lowText: false,
  });

  const imageOnly = summarizeSlideImageDraft(`## 第 1 页\n\n![幻灯片附图](#slide-${key})\n\n## 第 2 页\n\n![幻灯片附图 2](#slide-${key})\n`);
  expect(imageOnly.slideImageCount).toBe(2);
  expect(imageOnly.textChars).toBe(0);
  expect(imageOnly.lowText).toBe(true);

  const richText = summarizeSlideImageDraft(
    `## 第 1 页\n\n本节课系统介绍操作系统进程调度、内存分页、文件系统与死锁避免等核心知识点，并结合课后实验说明评分标准。\n\n![系统架构图](#slide-${key})\n`,
  );
  expect(richText.slideImageCount).toBe(1);
  expect(richText.lowText).toBe(false);

  const titledAndAngled = summarizeSlideImageDraft(
    `## 第 1 页\n\n![带标题](#slide-${key} "说明文字")\n\n![尖括号]( <#slide-${key}> )\n`,
  );
  expect(titledAndAngled.slideImageCount).toBe(2);
  expect(titledAndAngled.textChars).toBe(0);
  expect(titledAndAngled.lowText).toBe(true);

  const twentySlideDeck = [
    "## 第 1 页\n\n计算机操作系统导论课程讲义：主讲教师张教授，秋季学期第一周课堂展示材料，欢迎同学预习并参与课堂讨论。",
    ...Array.from({ length: 19 }, (_, idx) => `## 第 ${idx + 2} 页\n\n![幻灯片附图](#slide-${key})`),
  ].join("\n\n");
  const deckSummary = summarizeSlideImageDraft(twentySlideDeck);
  expect(deckSummary.slideImageCount).toBe(19);
  expect(deckSummary.lowText).toBe(true);
});
