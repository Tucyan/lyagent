// @vitest-environment happy-dom
import { act, createElement } from "react";
import { useTestPage } from "../../support/react-page.js";
import { describe, expect, it, vi } from "vitest";
import { GradingBatchReviewPage } from "../../../web/src/pages/GradingBatchReviewPage.js";

function makeBatch() {
  return {
    id: "batch-1",
    assignmentId: "assignment-1",
    rubricVersion: 1,
    title: "实验报告批次",
    status: "completed",
    counts: { total: 2, pending: 0, running: 0, waitingForTeacher: 0, completed: 2, failed: 0, cancelled: 0, needsReview: 1, confirmed: 0 },
    jobs: [
      {
        id: "job-1",
        sessionId: "session-1",
        studentName: "张三",
        studentNumber: "2026001",
        submissionTitle: "报告一",
        status: "completed",
        attemptCount: 1,
        maxAttempts: 3,
        resultVersion: 1,
        score: { earned: 16, possible: 20 },
        confidence: { overall: 0.82, minimum: 0.65, lowCount: 1 },
        reviewStatus: "needs_review" as const,
        reviewReasons: ["LOW_CONFIDENCE"],
      },
      {
        id: "job-2",
        sessionId: "session-2",
        studentName: "李四",
        studentNumber: "2026002",
        submissionTitle: "报告二",
        status: "completed",
        attemptCount: 1,
        maxAttempts: 3,
        resultVersion: 1,
        score: { earned: 19, possible: 20 },
        confidence: { overall: 0.96, minimum: 0.94, lowCount: 0 },
        reviewStatus: "needs_review" as const,
        reviewReasons: [],
      },
    ],
  };
}

function makeSession1() {
  return {
    id: "session-1",
    studentName: "张三",
    studentNumber: "2026001",
    submissionTitle: "报告一",
    submission: { markdown: "# 张三报告正文\n实现了核心流程。", locked: true },
    rubric: {
      schemaVersion: "1.0",
      mode: "additive",
      totalScore: 20,
      partialCreditAllowed: true,
      criteria: [
        { id: "c1", name: "实验过程", description: "步骤完整", maxScore: 10, scorePolicy: "continuous", evidenceRequired: true },
        { id: "c2", name: "结论分析", description: "分析深刻", maxScore: 10, scorePolicy: "continuous", evidenceRequired: false },
      ],
    },
    confirmed: null,
    draft: {
      version: 1,
      result: {
        score: { earned: 16, possible: 20 },
        confidence: { overall: 0.82, minimum: 0.65, lowCount: 1 },
        review: { requiresReview: true, reasons: ["LOW_CONFIDENCE"] },
        decisions: {
          criteria: [
            {
              criterionId: "c1",
              score: 9,
              confidence: 0.95,
              reason: "实验步骤完整且可复现",
              evidence: [
                { kind: "text", path: "submission.md", heading: "正文", startLine: 2, endLine: 2, quote: "实现了核心流程。" },
                { kind: "analysis", observation: "步骤清晰", rubricBasis: "满足实验过程要求", scoreJustification: "给出 9 分" },
              ],
            },
            {
              criterionId: "c2",
              score: 7,
              confidence: 0.65,
              reason: "结论部分分析偏简略",
              evidence: [
                { kind: "analysis", observation: "仅两句总结", rubricBasis: "缺少对比讨论", scoreJustification: "酌情给 7 分" },
              ],
            },
          ],
          strengths: [],
          improvements: [],
          warnings: [],
        },
      },
    },
  };
}

function makeSession2() {
  return {
    id: "session-2",
    studentName: "李四",
    studentNumber: "2026002",
    submissionTitle: "报告二",
    submission: { markdown: "# 李四报告正文", locked: true },
    rubric: makeSession1().rubric,
    confirmed: null,
    draft: {
      version: 1,
      result: {
        score: { earned: 19, possible: 20 },
        confidence: { overall: 0.96, minimum: 0.94, lowCount: 0 },
        review: { requiresReview: false, reasons: [] },
        decisions: {
          criteria: [
            { criterionId: "c1", score: 10, confidence: 0.98, reason: "满分过程", evidence: [] },
            { criterionId: "c2", score: 9, confidence: 0.94, reason: "分析全面", evidence: [] },
          ],
          strengths: [],
          improvements: [],
          warnings: [],
        },
      },
    },
  };
}

const page = useTestPage();

async function mountBatchReview(saveFirst?: Promise<Response>) {
  window.history.replaceState(null, "", "/grading/batches/review?batch=batch-1&session=session-1");
  const batch = makeBatch();
  const s1 = makeSession1();
  const s2 = makeSession2();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/grading/batches/batch-1") return Response.json(batch);
    if (url === "/api/grading/sessions/session-1") return Response.json(s1);
    if (url === "/api/grading/sessions/session-2") return Response.json(s2);
    if (url === "/api/grading/sessions/session-1/draft" && init?.method === "PUT" && saveFirst) {
      const response = await saveFirst;
      if (response.ok) s1.draft.version += 1;
      return response;
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => page.render(createElement(GradingBatchReviewPage)));
  return { fetchMock };
}

async function enterFullscreenReview() {
  const enterBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "进入复核");
  expect(enterBtn).toBeDefined();
  await act(async () => enterBtn!.click());
  expect(page.container.querySelector(".batch-review-main")?.classList.contains("is-fullscreen")).toBe(true);
}

describe("GradingBatchReviewPage progressive disclosure", () => {
  it("routes the batch navigation shortcut through the unsaved edit confirmation", async () => {
    await mountBatchReview();
    await enterFullscreenReview();
    const edit = [...page.container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "修改评分结果")!;
    await act(async () => edit.click());
    const shortcut = new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, cancelable: true });
    await act(async () => window.dispatchEvent(shortcut));
    expect(shortcut.defaultPrevented).toBe(true);
    expect(page.container.querySelector('[role="dialog"]')?.textContent).toContain("放弃并切换");
    expect(new URLSearchParams(window.location.search).get("session")).toBe("session-1");
  });

  it("keeps the batch editor in place while a draft save is pending", async () => {
    let finishSave!: (response: Response) => void;
    const saveFirst = new Promise<Response>((resolve) => { finishSave = resolve; });
    const { fetchMock } = await mountBatchReview(saveFirst);
    await enterFullscreenReview();
    const button = (label: string) => [...page.container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
    await act(async () => button("修改评分结果").click());
    const note = page.container.querySelector<HTMLTextAreaElement>(".batch-review-edit-actions textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "人工修订备注");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("保存修改").click());
    try {
      expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/grading/sessions/session-1/draft" && init?.method === "PUT")).toBe(true);
      expect(button("退出全屏").disabled).toBe(true);
      expect(button("下一份").disabled).toBe(true);
      expect(page.container.querySelector<HTMLFieldSetElement>(".grading-edit-section fieldset")?.disabled).toBe(true);
      await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      expect(page.container.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await act(async () => finishSave(Response.json({})));
    }
    expect(page.container.querySelector(".decision-editor")).toBeNull();
    expect(button("退出全屏").disabled).toBe(false);
  });

  it("shows overview strip and full-width report before entering fullscreen review", async () => {
    await mountBatchReview();

    expect(page.container.querySelector(".batch-review-main")?.classList.contains("is-fullscreen")).toBe(false);
    expect(page.container.querySelector(".batch-review-result")).toBeNull();

    const overview = page.container.querySelector(".grading-overview-strip");
    expect(overview).toBeTruthy();
    expect(overview!.textContent).toContain("16/20");
    expect(overview!.textContent).toContain("得分率 80%");
    expect(overview!.textContent).toContain("82%");
    expect(overview!.textContent).toContain("进入复核");

    const originalLink = page.container.querySelector<HTMLAnchorElement>('.batch-review-report a[href="/api/grading/sessions/session-1/original"]');
    expect(originalLink?.textContent).toContain("下载原始文件");
  });

  it("shows summary, review checklist, required note, confirm actions, and all-expanded breakdown by default with one-click collapse", async () => {
    await mountBatchReview();
    await enterFullscreenReview();

    const resultPane = page.container.querySelector(".batch-review-result");
    expect(resultPane).toBeTruthy();
    expect(resultPane!.textContent).toContain("16/20");
    expect(resultPane!.textContent).toContain("82%");
    expect(resultPane!.textContent).toContain("需要教师复核并逐项确认");
    expect(resultPane!.textContent).toContain("修改评分结果");
    expect(resultPane!.textContent).toContain("确认并继续下一份");

    // Required note appears immediately inside review action block before breakdown
    const noteField = resultPane!.querySelector<HTMLTextAreaElement>(".batch-review-note textarea");
    expect(noteField).toBeTruthy();

    // Breakdown and all item/sub-details are expanded by default
    const breakdown = resultPane!.querySelector<HTMLDetailsElement>("details.grading-breakdown-disclosure");
    expect(breakdown).toBeTruthy();
    expect(breakdown!.open).toBe(true);
    expect(resultPane!.querySelector(".grading-breakdown-badges")?.textContent).toContain("1 项需关注");
    const toggleBtn = resultPane!.querySelector<HTMLButtonElement>("button.grading-breakdown-toggle-btn");
    expect(toggleBtn?.textContent?.trim()).toBe("一键折叠详细信息");

    const articles = [...breakdown!.querySelectorAll(".decision-list article")];
    expect(articles).toHaveLength(2);
    expect(articles[0]!.textContent).toContain("实验过程");
    expect(articles[0]!.textContent).toContain("9 分");

    const itemDetails = articles[0]!.querySelector<HTMLDetailsElement>("details.decision-item-details");
    expect(itemDetails).toBeTruthy();
    expect(itemDetails!.open).toBe(true);
    expect(itemDetails!.textContent).toContain("当前评分理由：实验步骤完整且可复现");

    const subDisclosures = [...itemDetails!.querySelectorAll<HTMLDetailsElement>("details.decision-sub-details")];
    expect(subDisclosures).toHaveLength(2);
    expect(subDisclosures[0]!.open).toBe(true);
    expect(subDisclosures[1]!.open).toBe(true);
    expect(subDisclosures[0]!.querySelector("summary")!.textContent).toContain("引用证据");
    expect(subDisclosures[1]!.querySelector("summary")!.textContent).toContain("Agent 分析");
    expect(subDisclosures[0]!.textContent).toContain("实现了核心流程。");
    expect(subDisclosures[1]!.textContent).toContain("满足实验过程要求");

    // One-click collapse collapses item/sub-details while keeping breakdown open
    await act(async () => toggleBtn!.click());
    expect(breakdown!.open).toBe(true);
    expect(toggleBtn!.textContent?.trim()).toBe("一键展开详细信息");
    const collapsedItem = breakdown!.querySelector<HTMLDetailsElement>("details.decision-item-details")!;
    expect(collapsedItem.open).toBe(false);
    expect([...collapsedItem.querySelectorAll<HTMLDetailsElement>("details.decision-sub-details")].every((el) => !el.open)).toBe(true);

    // One-click expand restores all details
    await act(async () => toggleBtn!.click());
    expect(breakdown!.open).toBe(true);
    expect(toggleBtn!.textContent?.trim()).toBe("一键折叠详细信息");
    expect(breakdown!.querySelector<HTMLDetailsElement>("details.decision-item-details")!.open).toBe(true);
  });

  it("opens DecisionEditor when editing and resets disclosure state when switching students", async () => {
    await mountBatchReview();
    await enterFullscreenReview();

    const breakdown = page.container.querySelector<HTMLDetailsElement>("details.grading-breakdown-disclosure")!;
    expect(breakdown.open).toBe(true);
    const collapseBtn = page.container.querySelector<HTMLButtonElement>(".batch-review-result button.grading-breakdown-toggle-btn")!;
    await act(async () => collapseBtn.click());
    expect(breakdown.querySelector<HTMLDetailsElement>("details.decision-item-details")!.open).toBe(false);

    // Click 修改评分结果 -> enters edit mode with DecisionEditor visible
    const editBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "修改评分结果");
    expect(editBtn).toBeDefined();
    await act(async () => editBtn!.click());
    expect(page.container.querySelector(".decision-editor")).toBeTruthy();

    // Cancel edit -> returns cleanly
    const cancelBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "取消修改");
    await act(async () => cancelBtn!.click());
    expect(page.container.querySelector(".decision-editor")).toBeNull();

    // Switch to session-2 (requiresReview: false) -> optional note collapsed, breakdown reset to expanded by default
    const secondStudentBtn = [...page.container.querySelectorAll<HTMLButtonElement>(".batch-review-sidebar nav button")].find((btn) => btn.textContent?.includes("李四"));
    expect(secondStudentBtn).toBeDefined();
    await act(async () => secondStudentBtn!.click());

    const resultPane = page.container.querySelector(".batch-review-result")!;
    expect(resultPane.textContent).toContain("19/20");
    expect(resultPane.textContent).toContain("96%");
    expect(resultPane.querySelector(".batch-review-note textarea")).toBeNull();
    expect(resultPane.textContent).toContain("添加复核备注（可选）");

    const nextBreakdown = resultPane.querySelector<HTMLDetailsElement>("details.grading-breakdown-disclosure");
    expect(nextBreakdown?.open).toBe(true);
    expect(nextBreakdown?.querySelector<HTMLDetailsElement>("details.decision-item-details")?.open).toBe(true);
    expect(resultPane.querySelector("button.grading-breakdown-toggle-btn")?.textContent?.trim()).toBe("一键折叠详细信息");
  });

  it("switches left report to annotation mode and highlights cited line when clicking evidence", async () => {
    await mountBatchReview();
    await enterFullscreenReview();

    const modeBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "批注模式");
    expect(modeBtn).toBeDefined();
    await act(async () => modeBtn!.click());

    const viewer = page.container.querySelector(".annotated-submission");
    expect(viewer).toBeTruthy();
    expect(viewer!.querySelector("h1")?.textContent).toBe("张三报告正文");
    const targetLine = viewer!.querySelector<HTMLElement>("[data-line='2']");
    expect(targetLine).toBeTruthy();
    const scrollSpy = vi.fn();
    targetLine!.scrollIntoView = scrollSpy;

    const evidenceBtn = page.container.querySelector<HTMLButtonElement>("button.grading-evidence.is-clickable");
    expect(evidenceBtn).toBeTruthy();
    await act(async () => evidenceBtn!.click());

    expect(targetLine!.classList.contains("is-highlighted")).toBe(true);
    expect(viewer!.querySelector("[data-line='1']")?.classList.contains("is-highlighted")).toBe(false);
    expect(scrollSpy).toHaveBeenCalled();

    // Stepping control is visible in annotation banner
    expect(page.container.querySelector(".annotated-jump-banner")?.textContent).toContain("1/1");
  });

  it("shows batch review progress summary and supports quick-fill review note chips", async () => {
    await mountBatchReview();
    await enterFullscreenReview();

    expect(page.container.querySelector(".batch-review-progress")?.textContent).toContain("已确认 0/2");
    const chip = page.container.querySelector<HTMLButtonElement>(".grading-quick-note-chips button");
    expect(chip).toBeTruthy();
    await act(async () => chip!.click());
    expect(page.container.querySelector<HTMLTextAreaElement>(".batch-review-note textarea")?.value.trim().length).toBeGreaterThan(0);
  });

  it("displays distinct auto-confirmed pill, compact confirmed row, and collapsed review checklist for auto-confirmed batch jobs", async () => {
    window.history.replaceState(null, "", "/grading/batches/review?batch=batch-1&session=session-2");
    const baseBatch = makeBatch();
    const batch = {
      ...baseBatch,
      jobs: baseBatch.jobs.map((job, index) =>
        index === 1
          ? {
              ...job,
              reviewStatus: "confirmed" as const,
              confirmationMode: "auto" as const,
            }
          : job,
      ),
    };
    const s1 = makeSession1();
    const s2 = {
      ...makeSession2(),
      confirmed: {
        ...makeSession2().draft,
        resultHash: "auto-hash-123",
        confirmationMode: "auto" as const,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/grading/batches/batch-1") return Response.json(batch);
        if (url === "/api/grading/sessions/session-1") return Response.json(s1);
        if (url === "/api/grading/sessions/session-2") return Response.json(s2);
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    await act(async () => page.render(createElement(GradingBatchReviewPage)));

    const sidebarAutoBadge = page.container.querySelector(".batch-review-mini-badge.is-auto-confirmed");
    expect(sidebarAutoBadge?.textContent).toBe("已自动确认");
    expect(page.container.querySelector(".grading-overview-strip .grading-status-pill.is-auto-confirmed")?.textContent).toBe("已自动确认");
    expect(page.container.querySelector<HTMLAnchorElement>('.grading-overview-strip a[href="/api/grading/sessions/session-2/export.json"]')?.textContent).toContain("导出 JSON");

    await enterFullscreenReview();
    expect(page.container.querySelector(".grading-status-pill.is-auto-confirmed")?.textContent).toBe("已自动确认");
    expect(page.container.querySelector(".confirmed-badge.is-auto-confirmed")?.textContent).toContain("成绩已自动确认");
    expect(page.container.querySelector<HTMLAnchorElement>('.batch-review-result a[href="/api/grading/sessions/session-2/export.json"]')?.textContent).toContain("导出 JSON");
    expect(page.container.querySelector<HTMLAnchorElement>('.batch-review-result a[href="/api/grading/sessions/session-2/export.md"]')?.textContent).toContain("导出 Markdown");
    expect(page.container.querySelector(".confirmed-badge p")?.getAttribute("title")).toContain("auto-hash-123");
    // Confirmed state omits the duplicate green next-step banner
    expect(page.container.querySelector(".grading-next-step.is-confirmed")).toBeNull();
  });

  it("supports collapsible sidebar, Escape exit from fullscreen, and safe edit state", async () => {
    await mountBatchReview();

    // Header has export grades link and compact layout
    const exportLink = page.container.querySelector<HTMLAnchorElement>("header.batch-review-header a.grading-export-header-button");
    expect(exportLink?.getAttribute("href")).toContain("/grading/exports?");
    expect(exportLink?.getAttribute("href")).toContain("batch=batch-1");

    // Sidebar can collapse and re-expand like single grading
    const collapseBtn = page.container.querySelector<HTMLButtonElement>('button[aria-label="收起本批次会话列表"]');
    expect(collapseBtn).toBeTruthy();
    await act(async () => collapseBtn!.click());
    expect(page.container.querySelector(".batch-review-layout")?.classList.contains("sidebar-collapsed")).toBe(true);
    const expandBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "展开会话");
    expect(expandBtn).toBeTruthy();
    await act(async () => expandBtn!.click());
    expect(page.container.querySelector(".batch-review-layout")?.classList.contains("sidebar-collapsed")).toBe(false);

    // Enter fullscreen review and exit with Escape
    await enterFullscreenReview();
    const resultPane = page.container.querySelector(".batch-review-result")!;
    expect(resultPane.querySelector(".grading-overview-header")).toBeTruthy();
    expect(resultPane.textContent).toContain("得分率 80%");
    expect(resultPane.textContent).toContain("评分标准 v1");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(page.container.querySelector(".batch-review-main")?.classList.contains("is-fullscreen")).toBe(false);

    // Re-enter fullscreen, start editing -> hides confirm footer, cancelling resets unsaved edits
    await enterFullscreenReview();
    const resultPane2 = page.container.querySelector(".batch-review-result")!;
    const editBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "修改评分结果");
    await act(async () => editBtn!.click());
    expect(resultPane2.querySelector("footer")).toBeNull();
    const noteInput = resultPane2.querySelector<HTMLTextAreaElement>(".batch-review-edit-actions textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(noteInput, "临时草稿备注");
      noteInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const cancelBtn = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "取消修改")!;
    await act(async () => cancelBtn.click());
    expect(resultPane2.querySelector("footer")).toBeTruthy();
    await act(async () => {
      const editBtnAgain = [...page.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "修改评分结果")!;
      editBtnAgain.click();
    });
    expect(resultPane2.querySelector<HTMLTextAreaElement>(".batch-review-edit-actions textarea")?.value).toBe("");
  });

  it("supports keyboard split resizing, busy action labels, and discards stale session responses on switch", async () => {
    let resolveSession1!: (response: Response) => void;
    const session1Pending = new Promise<Response>((resolve) => {
      resolveSession1 = resolve;
    });
    let resolveConfirm!: (response: Response) => void;
    const confirmPending = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });

    window.history.replaceState(null, "", "/grading/batches/review?batch=batch-1&session=session-1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/grading/batches/batch-1") return Response.json(makeBatch());
        if (url === "/api/grading/sessions/session-1") return session1Pending;
        if (url === "/api/grading/sessions/session-2") return Response.json(makeSession2());
        if (url === "/api/grading/batches/batch-1/jobs/job-2/confirm" && init?.method === "POST") {
          return confirmPending;
        }
        throw new Error(`Unexpected batch review API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(GradingBatchReviewPage)));

    // Switch to session-2 while session-1 is still loading, then resolve session-1 late
    const student2Btn = [...page.container.querySelectorAll<HTMLButtonElement>(".batch-review-sidebar nav button")].find(
      (btn) => btn.textContent?.includes("李四"),
    )!;
    await act(async () => student2Btn.click());
    await act(async () => resolveSession1(Response.json(makeSession1())));

    expect(page.container.querySelector(".batch-review-student h2")?.textContent).toContain("李四");
    expect(page.container.textContent).toContain("李四报告正文");
    expect(page.container.textContent).not.toContain("张三报告正文");

    // Enter fullscreen, resize split pane with keyboard on separator
    await enterFullscreenReview();
    const separator = page.container.querySelector<HTMLElement>('[role="separator"]')!;
    expect(separator).not.toBeNull();
    const beforeNow = Number(separator.getAttribute("aria-valuenow"));
    await act(async () => {
      separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(Number(separator.getAttribute("aria-valuenow"))).toBeGreaterThan(beforeNow);

    // Confirm shows busy label while request is pending
    const confirmBtn = [...page.container.querySelectorAll<HTMLButtonElement>(".batch-review-result footer button")].find(
      (btn) => btn.textContent?.trim() === "确认",
    )!;
    await act(async () => confirmBtn.click());
    expect(confirmBtn.textContent?.trim()).toBe("确认中…");
    await act(async () => resolveConfirm(Response.json({ ok: true })));
  });
});
