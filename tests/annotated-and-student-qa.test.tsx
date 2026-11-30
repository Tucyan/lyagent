// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnnotatedSubmissionViewer } from "../web/src/components/grading/AnnotatedSubmissionViewer.js";
import { StudentQaPage } from "../web-student/src/pages/StudentQaPage.js";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
});

describe("AnnotatedSubmissionViewer and StudentQaPage regressions", () => {
  it("renders headings, lists, code blocks, blockquotes, tables, and evidence highlights without grid collapse", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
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

    const doc = container.querySelector(".annotated-markdown-body")!;
    expect(doc.querySelector("h1.annotated-md-block")?.textContent).toBe("实验一报告");
    const pre = doc.querySelector("pre.annotated-md-block")!;
    expect(pre).not.toBeNull();
    expect(pre.classList.contains("is-highlighted")).toBe(true);
    expect(pre.textContent).toContain("import pandas as pd");
    expect(doc.querySelector("blockquote.annotated-md-block")?.textContent).toContain("引用说明");
    expect(doc.querySelector("table.annotated-md-block th")?.textContent).toBe("城市");
    expect(doc.querySelectorAll("li.annotated-md-block")).toHaveLength(2);

    const polishCss = readFileSync(path.resolve("web", "src", "styles", "ux-polish.css"), "utf8");
    expect(polishCss).toMatch(/\.annotated-markdown-body\s*\{[^}]*display:\s*block/s);
    expect(polishCss).toMatch(/\.annotated-markdown-body pre\.annotated-md-block\s*\{[^}]*overflow-x:\s*auto;\s*overflow-y:\s*hidden/s);
  });

  it("upserts a brand-new student QA session into the sidebar on final and session_title even if list refresh returns 500", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(StudentQaPage, { courseId: "c-1", courseName: "操作系统" }));
    });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "请解释进程和线程的区别");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "发送")!;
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

    const sidebarTexts = [...container.querySelectorAll(".chat-sidebar .session-link-text")].map((el) => el.textContent);
    expect(sidebarTexts).toContain("进程与线程对比");
  });
});
