// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RubricPage } from "../../web/src/pages/RubricPage.js";
import { navigateWithinApp } from "../../web/src/lib/app-navigation.js";
import { useTestPage } from "../support/react-page.js";

const page = useTestPage();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRubric(maxScore = 100) {
  return {
    schemaVersion: "1.0" as const,
    mode: "additive" as const,
    totalScore: 100,
    partialCreditAllowed: true,
    criteria: [
      {
        id: "c1",
        name: "核心论证",
        description: "逻辑严谨",
        maxScore,
        scorePolicy: "continuous" as const,
        evidenceRequired: true,
      },
    ],
  };
}

async function enter(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("RubricPage behavioral contracts", () => {
  let matchMediaSpy: { mockRestore(): void };

  beforeEach(() => {
    matchMediaSpy = vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
  });

  afterEach(() => {
    matchMediaSpy.mockRestore();
  });

  it("ignores ?mockError query parameters and updates guided field states as Step 1 fields are filled", async () => {
    window.history.replaceState(null, "", "/rubrics?course=c1&mockError=1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
        if (url.startsWith("/api/rubrics/assignments")) return Response.json([]);
        throw new Error(`Unexpected rubric API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(RubricPage)));

    expect(page.container.querySelector(".rubric-validation.error")).toBeNull();
    expect(page.container.querySelector(".rubric-guided-field.is-missing")).not.toBeNull();
    expect(page.container.querySelector(".rubric-guided-field.is-optional")).not.toBeNull();

    const titleInput =
      page.container.querySelector<HTMLInputElement>('input[placeholder*="实验"]') ??
      page.container.querySelector<HTMLInputElement>(".rubric-create-form input");
    const reqTextarea = page.container.querySelector<HTMLTextAreaElement>(".rubric-panel-field textarea")!;
    expect(titleInput).not.toBeNull();
    await enter(titleInput!, "课程实验评分");
    await enter(reqTextarea, "要求给出对照组与结果分析");

    expect(page.container.querySelectorAll(".rubric-guided-field.is-ready").length).toBeGreaterThanOrEqual(2);
    expect(page.container.querySelector(".rubric-guided-field.is-missing")).toBeNull();
  });

  it("ignores stale assignment loads and surfaces premature SSE disconnection", async () => {
    window.history.replaceState(null, "", "/rubrics?course=c1&assignment=a1");
    const a1Detail = deferred<Response>();
    const assignmentA1 = {
      id: "a1",
      courseId: "c1",
      title: "旧作业甲",
      totalScore: 100,
      requirements: "旧要求",
      sources: [],
    };
    const assignmentA2 = {
      id: "a2",
      courseId: "c1",
      title: "新作业乙",
      totalScore: 100,
      requirements: "新要求",
      sources: [],
    };
    const streamController: { close?: () => void } = {};

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
        if (url.startsWith("/api/rubrics/assignments?")) return Response.json([assignmentA1, assignmentA2]);
        if (url === "/api/rubrics/assignments/a1") return a1Detail.promise;
        if (url === "/api/rubrics/assignments/a2") return Response.json(assignmentA2);
        if (url.endsWith("/draft")) return Response.json(null);
        if (url.endsWith("/versions")) return Response.json([]);
        if (url === "/api/rubrics/assignments/a1/session") return Response.json(null);
        if (url === "/api/rubrics/assignments/a2/session") {
          return Response.json({
            assignmentId: "a2",
            selectedMode: "additive",
            updatedAt: "2026-12-13T00:00:00Z",
            messages: [],
          });
        }
        if (url.endsWith("/recommendations")) return Response.json({ options: [] });
        if (url === "/api/rubrics/assignments/a2/messages/stream" && init?.method === "POST") {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `event: reply_delta\ndata: ${JSON.stringify({ type: "reply_delta", delta: "正在思考" })}\n\n`,
                ),
              );
              streamController.close = () => controller.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        throw new Error(`Unexpected rubric API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(RubricPage)));

    await act(async () => {
      navigateWithinApp("/rubrics?course=c1&assignment=a2");
      page.render(createElement(RubricPage));
    });

    await act(async () => {
      a1Detail.resolve(Response.json(assignmentA1));
    });

    expect(page.container.textContent).toContain("新作业乙");
    expect(page.container.querySelector(".rubric-chat-heading")?.textContent).not.toContain("旧作业甲");

    const chatBox = page.container.querySelector<HTMLTextAreaElement>(".rubric-composer textarea")!;
    await enter(chatBox, "请细化评分标准");
    const form = page.container.querySelector<HTMLFormElement>(".rubric-composer")!;
    let submitPromise!: Promise<void>;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      submitPromise = Promise.resolve();
    });
    expect(page.container.querySelector(".rubric-header-notice")?.textContent).toContain(
      "Agent 正在根据你的反馈更新评分表",
    );

    await act(async () => {
      streamController.close?.();
      await submitPromise;
    });

    expect(page.container.querySelector(".rubric-header-notice")?.textContent).toContain(
      "评分表设计连接已中断，请重试",
    );
  });

  it("blocks manual save on total score mismatch, clears validation on cancel, and links frozen rubrics to grading", async () => {
    window.history.replaceState(null, "", "/rubrics?course=c1&assignment=a1");
    const assignmentA1 = {
      id: "a1",
      courseId: "c1",
      title: "算法报告",
      totalScore: 100,
      requirements: "完整实验",
      sources: [],
    };
    let currentDraft: { version: number; updatedAt: string; rubric: ReturnType<typeof makeRubric> } | null = {
      version: 1,
      updatedAt: "2026-12-13T00:00:00Z",
      rubric: makeRubric(100),
    };
    const frozenList = [
      { version: 1, hash: "h".repeat(64), frozenAt: "2026-12-13T00:00:00Z", rubric: makeRubric(100) },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
        if (url.startsWith("/api/rubrics/assignments?")) return Response.json([assignmentA1]);
        if (url === "/api/rubrics/assignments/a1") return Response.json(assignmentA1);
        if (url === "/api/rubrics/assignments/a1/draft") return Response.json(currentDraft);
        if (url === "/api/rubrics/assignments/a1/versions") return Response.json(currentDraft ? [] : frozenList);
        if (url === "/api/rubrics/assignments/a1/session") {
          return Response.json({
            assignmentId: "a1",
            selectedMode: "additive",
            updatedAt: "2026-12-13T00:00:00Z",
            messages: [],
          });
        }
        if (url === "/api/rubrics/assignments/a1/recommendations") return Response.json({ options: [] });
        if (url === "/api/rubrics/assignments/a1/validate" && init?.method === "POST") {
          return Response.json({ errors: [{ code: "SUM_MISMATCH", message: "总分不一致" }], warnings: [] });
        }
        throw new Error(`Unexpected rubric API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(RubricPage)));

    const validateBtn = [...page.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("校验"),
    )!;
    await act(async () => validateBtn.click());
    expect(page.container.querySelector(".rubric-validation.error")).not.toBeNull();

    const editBtn = [...page.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("人工编辑"),
    )!;
    await act(async () => editBtn.click());

    const maxScoreInput = [
      ...page.container.querySelectorAll<HTMLInputElement>(".rubric-structured-editor input[type='number']"),
    ].find((input) => input.value === "100")!;
    await enter(maxScoreInput, "80");

    const saveBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("保存人工修改"),
    )!;
    expect(saveBtn.disabled).toBe(true);

    const cancelBtn = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("取消修改"),
    )!;
    await act(async () => cancelBtn.click());
    expect(page.container.querySelector(".rubric-validation.error")).toBeNull();

    // Switch to frozen-only state and confirm next-step grading links render
    currentDraft = null;
    await act(async () => {
      window.history.replaceState(null, "", "/rubrics?course=c1");
      page.render(createElement(RubricPage));
    });
    await act(async () => {
      window.history.replaceState(null, "", "/rubrics?course=c1&assignment=a1");
      page.render(createElement(RubricPage));
    });
    const links = [...page.container.querySelectorAll("a")];
    const singleLink = links.find((a) => a.textContent?.includes("前往单份批改"));
    const batchLink = links.find((a) => a.textContent?.includes("前往批量批改"));
    expect(singleLink?.getAttribute("href")).toContain("rubric=a1%3A1");
    expect(batchLink?.getAttribute("href")).toContain("rubric=a1%3A1");
  });

  it("submits Step 1 with the active courseId, isolates assignments by course, and uses client-side navigation", async () => {
    window.history.replaceState(null, "", "/rubrics?course=c1");
    const submittedBodies: Array<Record<string, unknown>> = [];
    const createdAssignment = {
      id: "a-new",
      courseId: "c1",
      title: "新课程实验",
      totalScore: 100,
      requirements: "完整实验步骤",
      sources: [],
    };
    const otherCourseAssignment = {
      id: "a-other",
      courseId: "c2",
      title: "其他课程作业",
      totalScore: 100,
      requirements: "跨课内容",
      sources: [],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") {
          return Response.json([
            { id: "c1", name: "软件工程" },
            { id: "c2", name: "计算机网络" },
          ]);
        }
        if (url.startsWith("/api/rubrics/assignments?")) {
          return Response.json([createdAssignment, otherCourseAssignment]);
        }
        if (url === "/api/rubrics/assignments" && init?.method === "POST") {
          submittedBodies.push(JSON.parse(String(init.body)));
          return Response.json(createdAssignment);
        }
        if (url === "/api/rubrics/assignments/a-new") return Response.json(createdAssignment);
        if (url.endsWith("/draft")) return Response.json(null);
        if (url.endsWith("/versions")) return Response.json([]);
        if (url.endsWith("/session")) return Response.json(null);
        if (url.endsWith("/recommendations")) return Response.json({ options: [] });
        throw new Error(`Unexpected rubric API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(RubricPage)));

    expect(page.container.textContent).toContain("新课程实验");
    expect(page.container.textContent).not.toContain("其他课程作业");
    expect(page.container.querySelector('input[aria-label="搜索评分会话"]')).not.toBeNull();

    const titleInput = page.container.querySelector<HTMLInputElement>(".rubric-create-form input")!;
    const reqTextarea = page.container.querySelector<HTMLTextAreaElement>(".rubric-panel-field textarea")!;
    await enter(titleInput, "新课程实验");
    await enter(reqTextarea, "完整实验步骤");

    const form = page.container.querySelector<HTMLFormElement>(".rubric-create-form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(submittedBodies).toHaveLength(1);
    expect(submittedBodies[0]).toMatchObject({ courseId: "c1", title: "新课程实验" });
    expect(window.location.search).toContain("assignment=a-new");
  });
});
