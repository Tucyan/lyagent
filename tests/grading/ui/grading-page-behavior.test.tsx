// @vitest-environment happy-dom
import { act, createElement } from "react";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GradingPage } from "../../../web/src/pages/GradingPage.js";
import { useTestPage } from "../../support/react-page.js";
import { readPolishStyles } from "../../support/teacher-styles.js";

const page = useTestPage();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRubric() {
  return {
    schemaVersion: "1.0" as const,
    mode: "additive" as const,
    totalScore: 100,
    partialCreditAllowed: true,
    criteria: [
      {
        id: "c1",
        name: "论证质量",
        description: "论证充分",
        maxScore: 100,
        scorePolicy: "continuous" as const,
        evidenceRequired: false,
      },
    ],
  };
}

function makeSessionDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess-1",
    assignmentId: "a1",
    rubricVersion: 1,
    rubric: makeRubric(),
    studentName: "张三",
    studentNumber: "2026001",
    title: "张三 · 实验报告",
    submissionTitle: "实验报告一",
    submissionTitleStatus: "ready",
    conversionStatus: "ready",
    conversionAttemptCount: 1,
    gradingStatus: "not_started",
    submissionVersion: 1,
    originalFilename: "report.md",
    originalExtension: ".md",
    submission: { markdown: "# 初始正文", locked: false },
    conversation: { messages: [] },
    draft: null,
    confirmed: null,
    ...overrides,
  };
}

describe("GradingPage behavioral contracts", () => {
  it("preserves active markdown edits during background polling and ignores stale session detail responses", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    window.history.replaceState(null, "", "/grading?rubric=a1%3A1&session=sess-1");

    let pollCount = 0;
    const staleSess1Detail = deferred<Response>();
    const s1 = makeSessionDetail({
      id: "sess-1",
      submissionTitleStatus: "resolving",
      submission: { markdown: "# 初始正文", locked: false },
    });
    const s2 = makeSessionDetail({
      id: "sess-2",
      studentName: "李四",
      studentNumber: "2026002",
      title: "李四 · 第二份报告",
      submission: { markdown: "# 李四报告正文", locked: false },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([]);
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url.startsWith("/api/grading/rubrics")) {
          return Response.json([{ assignmentId: "a1", title: "实验评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/sessions?")) {
          return Response.json([s1, s2]);
        }
        if (url === "/api/grading/sessions/sess-1") {
          pollCount += 1;
          if (pollCount === 1) return Response.json(s1);
          if (pollCount === 2) {
            return Response.json({
              ...s1,
              submission: { markdown: "# 后台轮询返回的正文", locked: false },
            });
          }
          return staleSess1Detail.promise;
        }
        if (url === "/api/grading/sessions/sess-2") return Response.json(s2);
        throw new Error(`Unexpected grading API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingPage)));

    const editBtn = [...page.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("编辑 Markdown"),
    )!;
    await act(async () => editBtn.click());

    const editor = page.container.querySelector<HTMLTextAreaElement>(".submission-document textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        editor,
        "# 教师正在编辑的正文",
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Advance polling timer so background poll returns new markdown while editing
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(page.container.querySelector<HTMLTextAreaElement>(".submission-document textarea")?.value).toBe(
      "# 教师正在编辑的正文",
    );

    // Trigger another poll and switch to sess-2 before it resolves
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    const sess2Link = [...page.container.querySelectorAll("a")].find((a) => a.textContent?.includes("李四"))!;
    await act(async () => sess2Link.click());

    await act(async () => {
      staleSess1Detail.resolve(Response.json({ ...s1, title: "过期张三标题" }));
    });
    expect(page.container.querySelector("h1")?.textContent).toContain("李四");
    expect(page.container.querySelector("h1")?.textContent).not.toContain("过期张三标题");
  });

  it("disables title retry immediately while in-flight and surfaces broken SSE grading streams", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    window.history.replaceState(null, "", "/grading?rubric=a1%3A1&session=sess-1");

    const titleRetry = deferred<Response>();
    let closeStream: (() => void) | undefined;
    const detail = makeSessionDetail({
      submissionTitle: undefined,
      submissionTitleStatus: "failed",
      submissionTitleError: { code: "TITLE_FAILED", message: "识别失败" },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([]);
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url.startsWith("/api/grading/rubrics")) {
          return Response.json([{ assignmentId: "a1", title: "实验评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/sessions?")) return Response.json([detail]);
        if (url === "/api/grading/sessions/sess-1") return Response.json(detail);
        if (url === "/api/grading/sessions/sess-1/title/retry" && init?.method === "POST") {
          return titleRetry.promise;
        }
        if (url === "/api/grading/sessions/sess-1/runs" && init?.method === "POST") {
          return Response.json({ id: "run-1" });
        }
        if (url.startsWith("/api/grading/sessions/sess-1/runs/run-1/events")) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              closeStream = () => controller.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        throw new Error(`Unexpected grading API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingPage)));

    const retryTitleBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("重试名称识别"),
    )!;
    expect(retryTitleBtn.disabled).toBe(false);
    await act(async () => retryTitleBtn.click());
    expect(retryTitleBtn.disabled).toBe(true);
    expect(retryTitleBtn.textContent).toContain("正在重试");

    await act(async () => {
      titleRetry.resolve(Response.json({ message: "识别服务不可用" }, { status: 503 }));
    });
    expect(page.container.querySelector(".grading-header-notice")?.textContent).toBeTruthy();

    const startBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("开始批改"),
    )!;
    await act(async () => startBtn.click());
    await act(async () => closeStream?.());

    expect(page.container.querySelector(".grading-header-notice")?.textContent).toContain(
      "批改连接已中断，请重试",
    );
  });

  it("renders review guidance above confirm, confirmed copy-based revision labels, original download, and export link", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    window.history.replaceState(null, "", "/grading?rubric=a1%3A1&session=sess-review");

    const draftResult = {
      version: 1,
      result: {
        score: { earned: 80, possible: 100 },
        confidence: { overall: 0.72, minimum: 0.62, lowCount: 1 },
        review: { requiresReview: true, reasons: ["LOW_CONFIDENCE"] },
        decisions: {
          criteria: [{ criterionId: "c1", score: 80, confidence: 0.62, reason: "一般", evidence: [] }],
          strengths: [],
          improvements: [],
          warnings: [],
        },
      },
    };
    const reviewSession = makeSessionDetail({
      id: "sess-review",
      gradingStatus: "needs_review",
      submission: { markdown: "# 报告正文", locked: true },
      draft: draftResult,
      confirmed: null,
    });
    const confirmedSession = makeSessionDetail({
      id: "sess-confirmed",
      gradingStatus: "confirmed",
      submission: { markdown: "# 已确认报告正文", locked: true },
      draft: null,
      confirmed: { ...draftResult, resultHash: "h".repeat(64), confirmationMode: "manual" },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([]);
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url.startsWith("/api/grading/rubrics")) {
          return Response.json([{ assignmentId: "a1", title: "实验评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/sessions?")) return Response.json([reviewSession, confirmedSession]);
        if (url === "/api/grading/sessions/sess-review") return Response.json(reviewSession);
        if (url === "/api/grading/sessions/sess-confirmed") return Response.json(confirmedSession);
        throw new Error(`Unexpected grading API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingPage)));

    const enterReviewBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("进入复核"),
    )!;
    await act(async () => enterReviewBtn.click());

    expect(page.container.textContent).toContain("请先勾选上方全部复核原因");
    expect(page.container.textContent).not.toContain("请先勾选下方全部复核原因");
    expect(page.container.querySelector(".grading-header-notice")?.textContent ?? "").not.toContain(
      "会话状态已恢复；不会自动重新调用模型。",
    );
    expect(page.container.querySelector("a.grading-export-header-button")?.getAttribute("href")).toContain(
      "/grading/exports",
    );

    const exitFullBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("退出全屏"),
    )!;
    await act(async () => exitFullBtn.click());

    // Switch to confirmed session
    const confirmedLink = [...page.container.querySelectorAll("a")].find((a) =>
      a.getAttribute("href")?.includes("sess-confirmed"),
    )!;
    await act(async () => confirmedLink.click());

    expect(page.container.querySelector(".grading-send-help")).toBeNull();
    expect(page.container.textContent).toContain("下载原始文件");
    expect(page.container.querySelector('a[href*="/original"]')).not.toBeNull();
    expect(page.container.textContent).toContain("创建副本以编辑");
    expect(page.container.textContent).not.toContain("创建提交修订");

    const enterConfirmedReviewBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("进入复核"),
    )!;
    await act(async () => enterConfirmedReviewBtn.click());
    expect(page.container.textContent).toContain("创建副本重批");
    expect(page.container.textContent).not.toContain("创建结果修订");

    const exitConfirmedFullBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("退出全屏"),
    )!;
    await act(async () => exitConfirmedFullBtn.click());

    // Upload dialog accepts .txt
    const uploadBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("上传作业"),
    )!;
    await act(async () => uploadBtn.click());
    expect(page.container.querySelector<HTMLInputElement>('input[name="file"]')?.accept).toContain(".txt");
  });

  it("retains fullscreen toolbar vertical alignment CSS rules", async () => {
    const styles = await readFile(path.resolve("web/src/styles/legacy/grading.css"), "utf8");
    const polish = readPolishStyles();
    expect(styles).toMatch(/\.grading-preview-toolbar\s*\{[^}]*align-items:\s*center/s);
    expect(styles).toMatch(/\.grading-preview-toolbar button\s*\{[^}]*margin:\s*0/s);
    expect(polish).toMatch(/\.grading-fullscreen-title\s*\{[^}]*align-items:\s*center/s);
  });
});
