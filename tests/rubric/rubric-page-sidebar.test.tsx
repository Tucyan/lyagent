// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RubricPage } from "../../web/src/pages/RubricPage.js";

it("can open and close scoring history at narrow widths", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]")));
  const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(RubricPage)));
    const opener = container.querySelector<HTMLButtonElement>(".rubric-session-toggle");
    expect(opener?.textContent).toBe("展开会话");
    const list = container.querySelector(`#${opener?.getAttribute("aria-controls")}`);
    expect(list?.hasAttribute("inert")).toBe(true);

    await act(async () => opener?.click());
    expect(list?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector(".rubric-workspace")?.classList.contains("sidebar-collapsed")).toBe(false);
    await act(async () => container.querySelector<HTMLButtonElement>(".rubric-pane-collapse")?.click());
    expect(list?.hasAttribute("inert")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    matchMedia.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("collapses sidebar in fullscreen preview, keeps fullscreen on manual edit, restores sidebar on exit, and supports Step 2 back edit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/rubrics?course=c1&assignment=a1");
  const assignmentDetail = {
    id: "a1",
    courseId: "c1",
    title: "实验报告",
    totalScore: 100,
    requirements: "按模块评分",
    sources: [{ id: "s1", role: "note", name: "要求.md", sizeBytes: 12 }],
    state: "created",
  };
  const draftPayload = {
    version: 1,
    updatedAt: "2026-11-30T10:00:00Z",
    rubric: {
      schemaVersion: "1.0",
      mode: "additive",
      totalScore: 100,
      partialCreditAllowed: true,
      criteria: [{ id: "c1", name: "结构", description: "结构完整", maxScore: 100, scorePolicy: "continuous", evidenceRequired: true }],
    },
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
    if (url === "/api/rubrics/assignments" || url.startsWith("/api/rubrics/assignments?")) return Response.json([assignmentDetail]);
    if (url === "/api/rubrics/assignments/a1") return init?.method === "PUT" ? Response.json({ ...assignmentDetail, title: "实验报告修订" }) : Response.json(assignmentDetail);
    if (url === "/api/rubrics/assignments/a1/sources/s1") return Response.json({ id: "s1", role: "note", name: "要求.md", content: "原文内容" });
    if (url === "/api/rubrics/assignments/a1/session") return Response.json({ selectedMode: "additive", state: "manual", messages: [] });
    if (url === "/api/rubrics/assignments/a1/draft") return Response.json(draftPayload);
    if (url === "/api/rubrics/assignments/a1/releases") return Response.json([]);
    if (url === "/api/rubrics/assignments/a1/recommendations") return Response.json({ source: "static", options: [] });
    throw new Error(`Unexpected rubric API: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(RubricPage)));
    expect(container.querySelector(".rubric-workspace")?.classList.contains("sidebar-collapsed")).toBe(false);

    const enterFullBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("全屏预览"))!;
    await act(async () => enterFullBtn.click());
    expect(container.querySelector(".rubric-preview-panel")?.classList.contains("fullscreen")).toBe(true);
    expect(container.querySelector(".rubric-workspace")?.classList.contains("sidebar-collapsed")).toBe(true);

    const editBtn = [...container.querySelectorAll<HTMLButtonElement>(".rubric-preview-panel button")].find((btn) => btn.textContent?.includes("人工编辑"))!;
    await act(async () => editBtn.click());
    expect(container.querySelector(".rubric-preview-panel")?.classList.contains("fullscreen")).toBe(true);
    expect(container.querySelector(".rubric-fullscreen-edit-split")).not.toBeNull();

    const exitFullBtn = [...container.querySelectorAll<HTMLButtonElement>(".rubric-preview-panel button")].find((btn) => btn.textContent?.includes("退出全屏"))!;
    await act(async () => exitFullBtn.click());
    expect(container.querySelector(".rubric-preview-panel")?.classList.contains("fullscreen")).toBe(false);
    expect(container.querySelector(".rubric-workspace")?.classList.contains("sidebar-collapsed")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    matchMedia.mockRestore();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});

it("preserves all assignment sources when returning to Step 1 and saving changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/rubrics?course=c1&assignment=a-multi");
  const assignmentDetail = {
    id: "a-multi",
    courseId: "c1",
    title: "多资料作业",
    totalScore: 100,
    requirements: "初始要求",
    sources: [
      { id: "s1", role: "rubric_draft", name: "主草稿.md", sizeBytes: 12 },
      { id: "s2", role: "note", name: "补充细则.md", sizeBytes: 12 },
    ],
    state: "created",
  };
  let putBody: { title?: string; sources?: Array<{ name: string; content: string }> } | undefined;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "c1", name: "软件工程" }]);
    if (url === "/api/rubrics/assignments" || url.startsWith("/api/rubrics/assignments?")) return Response.json([assignmentDetail]);
    if (url === "/api/rubrics/assignments/a-multi" && init?.method === "PUT") {
      putBody = JSON.parse(String(init.body)) as typeof putBody;
      return Response.json({ ...assignmentDetail, title: putBody?.title ?? assignmentDetail.title });
    }
    if (url === "/api/rubrics/assignments/a-multi") return Response.json(assignmentDetail);
    if (url === "/api/rubrics/assignments/a-multi/sources/s1") return Response.json({ id: "s1", role: "rubric_draft", name: "主草稿.md", content: "内容一" });
    if (url === "/api/rubrics/assignments/a-multi/sources/s2") return Response.json({ id: "s2", role: "note", name: "补充细则.md", content: "内容二" });
    if (url === "/api/rubrics/assignments/a-multi/session") return Response.json(null);
    if (url === "/api/rubrics/assignments/a-multi/draft") return Response.json(null);
    if (url === "/api/rubrics/assignments/a-multi/releases") return Response.json([]);
    if (url === "/api/rubrics/assignments/a-multi/recommendations") return Response.json({ source: "static", options: [] });
    throw new Error(`Unexpected rubric API: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as MediaQueryList);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(RubricPage)));
    const backBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("返回上一步"))!;
    await act(async () => backBtn.click());
    expect(container.textContent).toContain("补充细则.md");

    const titleInput = container.querySelector<HTMLInputElement>('.rubric-create-form input[required]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(titleInput, "修改后多资料作业");
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(putBody?.title).toBe("修改后多资料作业");
    expect(putBody?.sources).toEqual([
      { role: "rubric_draft", name: "主草稿.md", content: "内容一" },
      { role: "note", name: "补充细则.md", content: "内容二" },
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    matchMedia.mockRestore();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});
