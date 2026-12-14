// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { readPolishStyles } from "../support/teacher-styles.js";
import path from "node:path";
import { act, createElement } from "react";
import { useTestPage } from "../support/react-page.js";
import { describe, expect, it, vi } from "vitest";
import { AnnotatedSubmissionViewer } from "../../web/src/components/grading/AnnotatedSubmissionViewer.js";
import { RichMarkdown } from "../../web/src/components/RichMarkdown.js";
import { StudentMaterialsPage } from "../../web-student/src/pages/StudentMaterialsPage.js";
import { StudentQaPage } from "../../web-student/src/pages/StudentQaPage.js";

const page = useTestPage();

describe("AnnotatedSubmissionViewer and StudentQaPage regressions", () => {
  it("renders headings, lists, code blocks, blockquotes, tables, and evidence highlights without grid collapse", async () => {
    const markdown = [
      "# 实验一报告",
      "",
      "使用 `df.dropna()` 处理缺失值。",
      "",
      "```python",
      "import pandas as pd",
      "df = pd.read_csv('air_quality.csv')",
      "df = df.dropna()",
      "```",
      "",
      "> 引用说明：保留了城市分组结果。",
      "",
      "| 城市 | 均值 | 中位数 |",
      "| --- | --- | --- |",
      "| 北京 | 79.1 | 67.0 |",
      "",
      "- 第一项分析",
      "- 第二项分析",
    ].join("\n");

    await act(async () => {
      page.render(
        createElement(AnnotatedSubmissionViewer, {
          sessionId: "s-1",
          markdown,
          activeTarget: {
            key: "text-1",
            kind: "text",
            path: "submission-v1.md",
            startLine: 5,
            endLine: 9,
            quote: "df = df.dropna()",
            itemLabel: "数据清洗",
            nonce: 1,
          },
        }),
      );
    });

    const doc = page.container.querySelector(".annotated-markdown-body")!;
    expect(doc.querySelector("h1.annotated-md-block")?.textContent).toBe("实验一报告");
    const pre = doc.querySelector("pre.annotated-md-block")!;
    expect(pre).not.toBeNull();
    expect(pre.classList.contains("is-highlighted")).toBe(true);
    expect(pre.textContent).toContain("import pandas as pd");
    expect(doc.querySelector("blockquote.annotated-md-block")?.textContent).toContain("引用说明");
    expect(doc.querySelector("table.annotated-md-block th")?.textContent).toBe("城市");
    expect(doc.querySelectorAll("li.annotated-md-block")).toHaveLength(2);

    const polishCss = readPolishStyles();
    expect(polishCss).toMatch(/\.annotated-markdown-body\s*\{[^}]*display:\s*block/s);
    expect(polishCss).toMatch(/\.annotated-markdown-body pre\.annotated-md-block\s*\{[^}]*overflow-x:\s*auto;\s*overflow-y:\s*hidden/s);
  });

  it("keeps student search unavailable until confirmed by the current course", async () => {
    let confirm!: (response: Response) => void;
    const quota = new Promise<Response>((resolve) => { confirm = resolve; });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/quota")) return quota;
      if (String(input).endsWith("/tree")) return Response.json({ documents: [] });
      return Response.json({ sessions: [] });
    });
    await act(async () => page.render(createElement(StudentQaPage, { courseId: "c-1", courseName: "合成课程" })));
    const toggle = page.container.querySelector<HTMLInputElement>(".web-search-toggle input")!;
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
    expect(page.container.textContent).not.toContain("可使用网络补充");
    await act(async () => confirm(Response.json({ role: "teacher", modelConfigured: true, webSearchAvailable: true, quota: {} })));
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(true);
  });

  it("upserts a brand-new student QA session into the sidebar on final and session_title even if list refresh returns 500", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => { streamController = controller; } });
    let listCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/student/courses/c-1/quota") {
          return Response.json({
            role: "student",
            modelConfigured: true,
            webSearchAvailable: false,
            quota: {
              emergencyQaPaused: false,
              dailyLimit: 20,
              dailyUsed: 0,
              dailyRemaining: 20,
              totalLimit: null,
              totalUsed: 0,
              totalRemaining: null,
              perMinuteLimit: 5,
            },
          });
        }
        if (url === "/api/student/courses/c-1/tree") return Response.json({ documents: [] });
        if (url === "/api/student/courses/c-1/sessions" && (!init?.method || init.method === "GET")) {
          listCalls += 1;
          if (listCalls === 1) return Response.json({ sessions: [] });
          return Response.json({ message: "db error" }, { status: 500 });
        }
        if (url === "/api/student/courses/c-1/sessions" && init?.method === "POST") {
          return Response.json({ id: "stu-new-1", releaseId: "r-1", messages: [] }, { status: 201 });
        }
        if (url === "/api/student/courses/c-1/sessions/stu-new-1/ask" && init?.method === "POST") {
          return new Response(body, { headers: { "x-agent-run-id": "run-s1" } });
        }
        throw new Error(`Unexpected student API call: ${url}`);
      }),
    );

    await act(async () => {
      page.render(createElement(StudentQaPage, { courseId: "c-1", courseName: "操作系统" }));
    });

    const textarea = page.container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(page.container.querySelector(".web-search-toggle")?.textContent).toContain("联网不可用");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "请解释进程和线程的区别");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "发送")!;
    await act(async () => sendBtn.click());

    await act(async () => {
      const enc = new TextEncoder();
      streamController.enqueue(
        enc.encode(
          `event: final\ndata: ${JSON.stringify({
            answer: { answer: "进程是资源分配的基本单位。", citations: [], insufficient: false },
            session: { id: "stu-new-1", releaseId: "r-1", updatedAt: "2026-11-30T11:00:00Z" },
          })}\n\n`,
        ),
      );
      streamController.enqueue(
        enc.encode(
          `event: session_title\ndata: ${JSON.stringify({
            sessionId: "stu-new-1",
            title: "进程与线程对比",
            updatedAt: "2026-11-30T11:00:01Z",
          })}\n\n`,
        ),
      );
      streamController.close();
    });

    const sidebarTexts = [...page.container.querySelectorAll(".chat-sidebar .session-link-text")].map((el) => el.textContent);
    expect(sidebarTexts).toContain("进程与线程对比");
  });

  it("renders inline and block LaTeX formulas via KaTeX in AnnotatedSubmissionViewer", async () => {
    await act(async () => {
      page.render(
        createElement(AnnotatedSubmissionViewer, {
          sessionId: "s-latex",
          markdown: "内联公式 $x^2 + y^2 = z^2$ 与块级公式：\n\n$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$\n",
        }),
      );
    });
    expect(page.container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2);
    expect(page.container.querySelector(".katex-display")).not.toBeNull();
  });

  it("preserves line numbers and highlights standalone display equations as grading evidence", async () => {
    await act(async () => {
      page.render(
        createElement(AnnotatedSubmissionViewer, {
          sessionId: "s-latex-jump",
          markdown: [
            "# 公式推导",
            "",
            "$$",
            "E = mc^2",
            "$$",
            "",
            "结论部分。",
          ].join("\n"),
          activeTarget: {
            key: "math-1",
            kind: "text",
            path: "submission-v1.md",
            startLine: 3,
            endLine: 5,
            quote: "E = mc^2",
            itemLabel: "质能公式",
            nonce: 1,
          },
        }),
      );
    });
    const highlighted = page.container.querySelector<HTMLElement>(".math-block-wrapper.annotated-md-block.is-highlighted");
    expect(highlighted).not.toBeNull();
    expect(highlighted?.getAttribute("data-line")).toBe("3");
    expect(highlighted?.getAttribute("data-end-line")).toBe("5");
    expect(highlighted?.querySelector(".katex-display")).not.toBeNull();
  });

  it("ignores stale course session refreshes when switching courses in StudentQaPage", async () => {
    let resolveCourseASessions!: (res: Response) => void;
    const courseASessionsPending = new Promise<Response>((resolve) => { resolveCourseASessions = resolve; });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/student/courses/c-a/quota") {
          return Response.json({ role: "student", modelConfigured: true, webSearchAvailable: false, quota: { emergencyQaPaused: false, dailyUsed: 0, dailyRemaining: 10, totalUsed: 0, totalRemaining: 10, perMinuteLimit: 10 } });
        }
        if (url === "/api/student/courses/c-a/sessions") return courseASessionsPending;
        if (url === "/api/student/courses/c-a/tree") return Response.json({ documents: [] });
        if (url === "/api/student/courses/c-b/quota") {
          return Response.json({ role: "student", modelConfigured: true, webSearchAvailable: false, quota: { emergencyQaPaused: false, dailyUsed: 0, dailyRemaining: 10, totalUsed: 0, totalRemaining: 10, perMinuteLimit: 10 } });
        }
        if (url === "/api/student/courses/c-b/sessions") {
          return Response.json({ sessions: [{ id: "sb-1", releaseId: "rb-1", summary: "课程B专属会话", updatedAt: "2026-11-30T10:00:00Z" }] });
        }
        if (url === "/api/student/courses/c-b/tree") return Response.json({ documents: [] });
        if (url === "/api/student/courses/c-b/sessions/sb-1") {
          return Response.json({ id: "sb-1", releaseId: "rb-1", messages: [] });
        }
        throw new Error(`Unexpected student API call: ${url}`);
      }),
    );

    await act(async () => {
      page.render(createElement(StudentQaPage, { courseId: "c-a", courseName: "课程A" }));
    });
    await act(async () => {
      page.render(createElement(StudentQaPage, { courseId: "c-b", courseName: "课程B" }));
    });
    await act(async () => {
      resolveCourseASessions(Response.json({ sessions: [{ id: "sa-stale", releaseId: "ra-1", summary: "课程A陈旧会话", updatedAt: "2026-11-30T12:00:00Z" }] }));
    });

    const sidebarTexts = [...page.container.querySelectorAll(".chat-sidebar .session-link-text")].map((el) => el.textContent);
    expect(sidebarTexts).toContain("课程B专属会话");
    expect(sidebarTexts).not.toContain("课程A陈旧会话");
  });

  it("scopes student citations to saved evidence, rejects legacy preview and drops a switched session's response", async () => {
    let resolveSource!: (response: Response) => void;
    const pendingSource = new Promise<Response>((resolve) => { resolveSource = resolve; });
    const base = "/api/student/courses/citations";
    const citation = { type: "knowledge", path: "lesson.md", startLine: 2, endLine: 2 };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${base}/quota`) return Response.json({ role: "teacher", modelConfigured: true, webSearchAvailable: false, quota: {} });
      if (url === `${base}/tree`) return Response.json({ documents: [] });
      if (url === `${base}/sessions`) return Response.json({ sessions: [{ id: "verified", releaseId: "r-1", summary: "已校验会话" }, { id: "legacy", releaseId: "r-1", summary: "旧会话" }, { id: "missing", releaseId: "r-1", summary: "已删除会话" }] });
      if (url === `${base}/sessions/verified`) return Response.json({ id: "verified", releaseId: "r-1", messages: [{ role: "assistant", content: "资料解释", citations: [citation], citationSourceId: "source-123" }] });
      if (url === `${base}/sessions/legacy`) return Response.json({ id: "legacy", releaseId: "r-1", messages: [{ role: "assistant", content: "旧资料解释", citations: [citation] }] });
      if (url === `${base}/sessions/missing`) return Response.json({ code: "SESSION_NOT_FOUND", message: "答疑会话不存在" }, { status: 404 });
      if (url.startsWith(`${base}/qa/content?`)) {
        const query = new URL(url, location.origin).searchParams;
        if (query.get("sessionId") === "verified" && query.get("citationSourceId") === "source-123") return pendingSource;
        if (query.get("sessionId") === "legacy" && !query.has("citationSourceId")) {
          return Response.json({ code: "CITATION_RELEASE_UNVERIFIED", message: "旧引用的资料版本无法核实" }, { status: 409 });
        }
      }
      throw new Error(`Unexpected student API call: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => page.render(createElement(StudentQaPage, { courseId: "citations", courseName: "课程" })));
    await act(async () => page.container.querySelector<HTMLButtonElement>(".citation")!.click());
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContainEqual(expect.stringContaining("citationSourceId=source-123"));
    await act(async () => page.container.querySelector<HTMLButtonElement>('button[title="旧会话"]')!.click());
    await act(async () => resolveSource(Response.json({ content: "晚到旧会话原文" })));
    expect(page.container.querySelector(".source-drawer")).toBeNull();
    await act(async () => page.container.querySelector<HTMLButtonElement>('button[title="已删除会话"]')!.click());
    expect(page.container.querySelector(".student-error-banner")?.textContent).toBe("答疑会话不存在");
    await act(async () => page.container.querySelector<HTMLButtonElement>(".citation")!.click());
    expect(page.container.querySelector('.student-error-banner[role="status"]')?.textContent).toBe("旧引用的资料版本无法核实");
    expect(page.container.querySelector(".source-drawer")).toBeNull();
  });

  it("renders teacher slide-image placeholders as readable text in student materials and QA markdown", async () => {
    const slideKey = "c".repeat(64) + ".png";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/student/courses/course-slide/tree") {
          return Response.json({
            course: { id: "course-slide", name: "课件课程" },
            release: { id: "rel-1", createdAt: "2026-12-14T00:00:00.000Z" },
            documents: [{ path: "slides.md", title: "第 1 讲" }],
          });
        }
        if (url === "/api/student/courses/course-slide/document?path=slides.md&releaseId=rel-1") {
          return Response.json({
            content: [
              "## 第 1 页",
              "",
              `![幻灯片附图](#slide-${slideKey})`,
              "",
              "![随文图表](assets/chart.png)",
            ].join("\n"),
          });
        }
        throw new Error(`Unexpected student materials API call: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(StudentMaterialsPage, { courseId: "course-slide" })));
    const imgs = [...page.container.querySelectorAll("img")];
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toBe("/api/student/courses/course-slide/releases/rel-1/assets/assets/chart.png");
    expect(page.container.textContent).toContain("[附图：幻灯片附图]");

    await act(async () =>
      page.render(
        createElement(RichMarkdown, {
          cjkStrong: true,
          children: `正文引用 ![架构图](#slide-${slideKey})\n\n![残缺引用](#slide-123.png)\n\n![空图]()\n\n![非法协议](javascript:alert(1))`,
        }),
      ),
    );
    expect(page.container.querySelector("img")).toBeNull();
    expect(page.container.textContent).toContain("[附图：架构图]");
    expect(page.container.textContent).toContain("[附图不可用：残缺引用]");
    expect(page.container.textContent).toContain("[附图不可用：空图]");
    expect(page.container.textContent).toContain("[附图不可用：非法协议]");

    const studentCss = readFileSync(path.resolve("web-student/src/student.css"), "utf8");
    expect(studentCss).toMatch(/\.st-reader-prose\s+img\s*\{[^}]*max-width:\s*100%/s);
  });
});
