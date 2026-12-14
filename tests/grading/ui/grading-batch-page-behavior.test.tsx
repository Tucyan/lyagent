// @vitest-environment happy-dom
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { GradingBatchPage } from "../../../web/src/pages/GradingBatchPage.js";
import { useTestPage } from "../../support/react-page.js";

const page = useTestPage();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeBatch(id: string, title: string, jobs: Array<Record<string, unknown>>) {
  return {
    id,
    title,
    assignmentId: "a1",
    rubricVersion: 1,
    status: "completed",
    concurrency: 4,
    totalJobs: jobs.length,
    counts: {
      pending: 0,
      running: 0,
      waiting_for_teacher: 0,
      needs_review: jobs.filter((j) => j.reviewStatus === "needs_review").length,
      completed: jobs.filter((j) => j.reviewStatus === "confirmed").length,
      failed: jobs.filter((j) => j.status === "failed").length,
      cancelled: 0,
    },
    jobs,
  };
}

describe("GradingBatchPage behavioral contracts", () => {
  it("supports .txt uploads and shows Step 2 naming guidance in guided creation", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    window.history.replaceState(null, "", "/grading/batches?course=c1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url.startsWith("/api/grading/rubrics")) {
          return Response.json([{ assignmentId: "a1", courseId: "c1", title: "需求分析评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/batches")) return Response.json([]);
        throw new Error(`Unexpected batch API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingBatchPage)));

    const fileInput = page.container.querySelector<HTMLInputElement>('input[aria-label="选择学生报告"]')!;
    expect(fileInput.accept).toContain(".txt");
    expect(page.container.textContent).toContain("20230105_陈七_需求分析报告.docx");
  });

  it("renders score/confidence columns, review/export links, retry busy state, single confirm, and multi-select batch confirm", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    window.history.replaceState(null, "", "/grading/batches?course=c1");

    const retryPending = deferred<Response>();
    const confirmCalls: string[] = [];
    const batch1 = makeBatch("batch-1", "实验班第一批", [
      {
        id: "job-1",
        sessionId: "sess-1",
        studentName: "张三",
        studentNumber: "2026001",
        submissionTitle: "需求报告一",
        status: "needs_review",
        attemptCount: 1,
        maxAttempts: 3,
        resultVersion: 2,
        score: { earned: 92, possible: 100 },
        confidence: { overall: 0.94, minimum: 0.9, lowCount: 0 },
        reviewStatus: "needs_review",
        requiresReview: false,
        reviewReasons: [],
      },
      {
        id: "job-2",
        sessionId: "sess-2",
        studentName: "李四",
        studentNumber: "2026002",
        submissionTitle: "需求报告二",
        status: "failed",
        attemptCount: 1,
        maxAttempts: 3,
        lastErrorCode: "MODEL_TIMEOUT",
      },
      {
        id: "job-3",
        sessionId: "sess-3",
        studentName: "王五",
        studentNumber: "2026003",
        submissionTitle: "需求报告三",
        status: "completed",
        attemptCount: 1,
        maxAttempts: 3,
        resultVersion: 1,
        score: { earned: 88, possible: 100 },
        confidence: { overall: 0.96, minimum: 0.92, lowCount: 0 },
        reviewStatus: "confirmed",
        confirmationMode: "manual",
      },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url.startsWith("/api/grading/rubrics")) {
          return Response.json([{ assignmentId: "a1", courseId: "c1", title: "需求分析评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/batches?")) return Response.json([batch1]);
        if (url === "/api/grading/batches/batch-1") return Response.json(batch1);
        if (url === "/api/grading/batches/batch-1/jobs/job-2/retry" && init?.method === "POST") {
          return retryPending.promise;
        }
        if (url === "/api/grading/batches/batch-1/jobs/job-1/confirm" && init?.method === "POST") {
          confirmCalls.push(url);
          return Response.json({ ok: true });
        }
        if (url === "/api/grading/batches/batch-1/jobs/batch-confirm" && init?.method === "POST") {
          confirmCalls.push(url);
          return Response.json({ confirmedCount: 1, skippedCount: 0 });
        }
        throw new Error(`Unexpected batch API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingBatchPage)));

    const headers = [...page.container.querySelectorAll("thead th")].map((th) => th.textContent?.trim());
    expect(headers).toContain("分数");
    expect(headers).toContain("置信度");

    const reviewLink = [...page.container.querySelectorAll("a")].find((a) => a.textContent?.trim() === "进入复核");
    const exportLink = [...page.container.querySelectorAll("a")].find((a) => a.textContent?.trim() === "导出成绩");
    expect(reviewLink?.getAttribute("href")).toContain("/grading/batches/review");
    expect(exportLink?.getAttribute("href")).toContain("/grading/exports");
    expect(exportLink?.getAttribute("href")).not.toContain("/export.csv");

    // Retry failed job (job-2 / 李四) shows busy label immediately
    const lisiRow = [...page.container.querySelectorAll("tbody tr")].find((tr) =>
      tr.textContent?.includes("李四"),
    )!;
    const retryBtn = [...lisiRow.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "重试",
    )!;
    await act(async () => retryBtn.click());
    expect(retryBtn.textContent?.trim()).toBe("重试中…");
    await act(async () => retryPending.resolve(Response.json({ ok: true })));

    // Single-row confirm opens confirmation dialog and calls /confirm
    const confirmBtn = [...page.container.querySelectorAll<HTMLButtonElement>("tbody button")].find(
      (b) => b.textContent?.trim() === "确认",
    )!;
    await act(async () => confirmBtn.click());
    const dialogConfirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) =>
      b.textContent?.includes("正式确认"),
    )!;
    await act(async () => dialogConfirm.click());
    expect(confirmCalls).toContain("/api/grading/batches/batch-1/jobs/job-1/confirm");

    // Multi-select batch confirm triggers /jobs/batch-confirm
    const selectCheckbox = page.container.querySelector<HTMLInputElement>('input[aria-label="选择 张三"]')!;
    await act(async () => selectCheckbox.click());
    const bulkBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("批量确认所选"),
    )!;
    expect(bulkBtn.disabled).toBe(false);
    await act(async () => bulkBtn.click());
    const dialogBulkConfirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (b) => b.textContent?.includes("确认入库"),
    )!;
    await act(async () => dialogBulkConfirm.click());
    expect(confirmCalls).toContain("/api/grading/batches/batch-1/jobs/batch-confirm");
  });

  it("ignores stale batch detail responses after switching batches", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    window.history.replaceState(null, "", "/grading/batches?course=c1");

    const staleBatch1 = deferred<Response>();
    const batch1 = makeBatch("batch-1", "旧批次甲", []);
    const batch2 = makeBatch("batch-2", "新批次乙", []);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
        if (url === "/api/system/runtime") return Response.json({ converter: { status: "ready" } });
        if (url.startsWith("/api/grading/rubrics")) {
          return Response.json([{ assignmentId: "a1", courseId: "c1", title: "需求分析评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/batches?")) return Response.json([batch1, batch2]);
        if (url === "/api/grading/batches/batch-1") return staleBatch1.promise;
        if (url === "/api/grading/batches/batch-2") return Response.json(batch2);
        throw new Error(`Unexpected batch API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingBatchPage)));

    const batch2Btn = [...page.container.querySelectorAll<HTMLButtonElement>(".batch-history-select")].find((b) =>
      b.textContent?.includes("新批次乙"),
    )!;
    await act(async () => batch2Btn.click());

    await act(async () => {
      staleBatch1.resolve(Response.json({ ...batch1, title: "过期旧批次甲" }));
    });

    expect(page.container.querySelector(".batch-detail h2")?.textContent).toBe("新批次乙");
  });
});
