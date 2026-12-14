// @vitest-environment happy-dom
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { KnowledgeLibraryPage } from "../../web/src/pages/KnowledgeLibraryPage.js";
import { CourseQaPage } from "../../web/src/pages/CourseQaPage.js";
import { GradingPage } from "../../web/src/pages/GradingPage.js";
import { GradingBatchPage } from "../../web/src/pages/GradingBatchPage.js";
import { GradingBatchReviewPage } from "../../web/src/pages/GradingBatchReviewPage.js";
import { GradingExportPage } from "../../web/src/pages/GradingExportPage.js";
import * as courseContext from "../../web/src/lib/course-context.js";
import { useTestPage } from "../support/react-page.js";

const page = useTestPage();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("KnowledgeLibraryPage behavioral contracts", () => {
  it("stops reading the course route after the library is unmounted", async () => {
    window.history.replaceState(null, "", "/knowledge");
    vi.stubGlobal("fetch", async () => Response.json([]));
    const readRoute = vi.spyOn(courseContext, "readCourseFromUrl");
    try {
      await act(async () => page.render(createElement(KnowledgeLibraryPage)));
      await act(async () => page.render(null));
      readRoute.mockClear();
      window.dispatchEvent(new Event(courseContext.COURSE_CHANGED_EVENT));
      expect(readRoute).not.toHaveBeenCalled();
    } finally {
      readRoute.mockRestore();
    }
  });

  it("ignores stale course responses after switching courses via route event", async () => {
    window.history.replaceState(null, "", "/knowledge?course=c1");
    const staleReleaseContent = deferred<Response>();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") {
          return Response.json([
            { id: "c1", name: "课程甲" },
            { id: "c2", name: "课程乙" },
          ]);
        }
        if (url === "/api/system/student-sync") return Response.json({ configured: false });
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url === "/api/courses/c1/releases")
          return Response.json([{ id: "r1", createdAt: "2026-12-01T00:00:00Z" }]);
        if (url === "/api/courses/c1/active")
          return Response.json({ id: "r1", createdAt: "2026-12-01T00:00:00Z" });
        if (url === "/api/courses/c1/drafts") return Response.json([]);
        if (url === "/api/courses/c1/releases/r1/tree") return Response.json([{ path: "a.md", title: "甲讲义" }]);
        if (url === "/api/courses/c1/releases/r1/content?path=a.md") return staleReleaseContent.promise;

        if (url === "/api/courses/c2/releases")
          return Response.json([{ id: "r2", createdAt: "2026-12-02T00:00:00Z" }]);
        if (url === "/api/courses/c2/active")
          return Response.json({ id: "r2", createdAt: "2026-12-02T00:00:00Z" });
        if (url === "/api/courses/c2/drafts") return Response.json([]);
        if (url === "/api/courses/c2/releases/r2/tree") return Response.json([{ path: "b.md", title: "乙讲义" }]);
        if (url === "/api/courses/c2/releases/r2/content?path=b.md")
          return Response.json({ content: "# 课程乙正文" });
        throw new Error(`Unexpected API request: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(KnowledgeLibraryPage)));

    await act(async () => {
      window.history.replaceState(null, "", "/knowledge?course=c2");
      window.dispatchEvent(new Event(courseContext.COURSE_CHANGED_EVENT));
    });

    await act(async () => {
      staleReleaseContent.resolve(Response.json({ content: "# 过期课程甲正文" }));
    });

    expect(page.container.textContent).toContain("课程乙正文");
    expect(page.container.textContent).not.toContain("过期课程甲正文");
  });

  it("loads releases and drafts even when /active fails and shows guidance without claiming ready", async () => {
    window.history.replaceState(null, "", "/knowledge?course=c1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "数据结构" }]);
        if (url === "/api/system/student-sync") return Response.json({ configured: false });
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url === "/api/courses/c1/releases")
          return Response.json([{ id: "r1", createdAt: "2026-12-01T00:00:00Z" }]);
        if (url === "/api/courses/c1/active") return Response.json({ message: "校验失败" }, { status: 422 });
        if (url === "/api/courses/c1/drafts")
          return Response.json([{ id: "d1", draftVersion: 1, manifestHash: "h1", status: "ready" }]);
        if (url === "/api/courses/c1/releases/r1/tree")
          return Response.json([{ path: "ch1.md", title: "第一章" }]);
        if (url === "/api/courses/c1/releases/r1/content?path=ch1.md")
          return Response.json({ content: "# 第一章" });
        if (url === "/api/courses/c1/imports/d1/tree") {
          return Response.json({
            version: 1,
            manifestHash: "h1",
            tree: [
              { path: "ch1.md", title: "草稿一" },
              { path: "ch2.md", title: "草稿二" },
            ],
          });
        }
        if (url === "/api/courses/c1/imports/d1/content?path=ch1.md")
          return Response.json({ content: "# 草稿正文" });
        if (url === "/api/courses/c1/imports/d1/content?path=ch2.md")
          return Response.json({ content: "# 草稿二正文" });
        throw new Error(`Unexpected API request: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(KnowledgeLibraryPage)));

    expect(page.container.textContent).toContain("未通过校验");
    expect(page.container.textContent).toContain("草稿一");
    const manageBtn = page.container.querySelector<HTMLButtonElement>('button[aria-label="管理 草稿二"]');
    expect(manageBtn).not.toBeNull();
    expect(page.container.querySelector("details > summary")).toBeNull();

    await act(async () => manageBtn?.click());
    const deleteItem = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("删除文件"));
    expect(deleteItem).not.toBeNull();
    await act(async () => deleteItem?.click());

    expect(document.querySelector(".modal-backdrop")).not.toBeNull();
    expect(document.querySelector(".confirm-backdrop")).toBeNull();
  });

  it("shows empty-release state, supports new document flow, and preserves course query on dashboard link", async () => {
    window.history.replaceState(null, "", "/knowledge?course=c1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "数据结构" }]);
        if (url === "/api/system/student-sync") return Response.json({ configured: false });
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url === "/api/courses/c1/releases") return Response.json([]);
        if (url === "/api/courses/c1/active") return Response.json(null);
        if (url === "/api/courses/c1/drafts") return Response.json([]);
        throw new Error(`Unexpected API request: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(KnowledgeLibraryPage)));

    expect(page.container.textContent).toContain("尚未发布课程资料");
    expect(page.container.textContent).toContain("新建文档");
    const moreBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-haspopup") === "menu" || b.textContent?.includes("更多"),
    )!;
    await act(async () => moreBtn.click());
    const links = [...page.container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links.some((href) => href?.includes("/?course=c1"))).toBe(true);
    const syncBtn = [...page.container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')].find((b) =>
      b.getAttribute("title")?.includes("请先导入并发布课程资料"),
    );
    expect(syncBtn?.disabled).toBe(true);
    const fileInput = page.container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput?.hasAttribute("webkitdirectory")).toBe(false);
  });

  it("never renders nested <main> landmarks inside AdminShell child pages", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/system/model") return Response.json({ configured: true });
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url === "/api/system/student-sync") return Response.json({ configured: false });
        return Response.json([]);
      }),
    );

    for (const [name, Component] of [
      ["CourseQaPage", CourseQaPage],
      ["GradingPage", GradingPage],
      ["GradingBatchPage", GradingBatchPage],
      ["GradingBatchReviewPage", GradingBatchReviewPage],
      ["GradingExportPage", GradingExportPage],
    ] as const) {
      await act(async () => page.render(createElement(Component)));
      expect(page.container.querySelector("main"), `${name} should not render a nested <main>`).toBeNull();
    }
  });
});
