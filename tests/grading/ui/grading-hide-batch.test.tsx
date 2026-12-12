// @vitest-environment happy-dom
import { act, createElement } from "react";
import { useTestPage } from "../../support/react-page.js";
import { expect, it, vi } from "vitest";
import { GradingPage } from "../../../web/src/pages/GradingPage.js";

const page = useTestPage();

it("toggles hiding batch grading sessions in the sidebar and persists the preference", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  });
  window.history.replaceState(null, "", "/grading?session=single-1");

  const singleSession = {
    id: "single-1",
    courseId: "",
    assignmentId: "assignment",
    rubricVersion: 1,
    studentName: "单份学生",
    studentNumber: "20260001",
    title: "实验一",
    conversionStatus: "ready",
    gradingStatus: "not_started",
    submissionTitleStatus: "resolved",
    submissionTitle: "实验一",
    owningBatchId: null,
    submission: { markdown: "# 实验一", locked: false },
    rubric: {},
    draft: null,
    confirmed: null,
    conversation: { messages: [] },
  };
  const batchSession = {
    ...singleSession,
    id: "batch-1",
    studentName: "批量学生",
    studentNumber: "20260002",
    owningBatchId: "batch-job-1",
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/courses") return Response.json([]);
      if (url === "/api/grading/rubrics") {
        return Response.json([{ assignmentId: "assignment", title: "模拟评分表", version: 1 }]);
      }
      if (url.startsWith("/api/grading/sessions?")) {
        return Response.json([singleSession, batchSession]);
      }
      if (url === "/api/grading/sessions/single-1") {
        return Response.json(singleSession);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );

  await act(async () => page.render(createElement(GradingPage)));

  expect(page.container.querySelectorAll(".grading-sessions-list article")).toHaveLength(2);
  expect(page.container.textContent).toContain("批量学生");

  const checkbox = page.container.querySelector<HTMLInputElement>('input[aria-label="隐藏批量批改会话"]');
  expect(checkbox).toBeTruthy();
  expect(checkbox!.checked).toBe(false);

  await act(async () => {
    checkbox!.click();
  });

  expect(checkbox!.checked).toBe(true);
  expect(storage.get("grading-hide-batch-sessions")).toBe("true");
  expect(page.container.querySelectorAll(".grading-sessions-list article")).toHaveLength(1);
  expect(page.container.textContent).toContain("单份学生");
  expect(page.container.textContent).not.toContain("批量学生");
  expect(page.container.querySelector(".grading-sidebar-heading span")?.textContent).toBe("1");
});
