// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { RubricPage } from "../web/src/pages/RubricPage.js";
import type { Rubric } from "../src/schemas/rubric.js";

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
});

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

it("expands and collapses every preview detail and clears invalid manual edits", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rubric: Rubric = {
    schemaVersion: "2.0", mode: "additive", totalScore: 100,
    criteria: ["analysis", "structure"].map((id) => ({
      id, name: id, description: id, maxScore: 50, scoringType: "levels", evidenceRequired: true,
      levels: [{ id: `${id}_fail`, score: 0, condition: "未达标" }, { id: `${id}_full`, score: 50, condition: "达标" }],
    })),
  };
  const assignment = { id: "rubric-1", courseId: "course-1", title: "评分标准", totalScore: 100, requirements: "评估质量", sources: [] };
  const assignmentUrl = "/api/rubrics/assignments/rubric-1";
  const responseByUrl = new Map<string, unknown>([
    ["/api/courses", [{ id: "course-1", name: "课程" }]],
    ["/api/rubrics/assignments?courseId=course-1", [assignment]],
    [assignmentUrl, assignment],
    [`${assignmentUrl}/draft`, { rubric, version: 1 }],
    [`${assignmentUrl}/session`, { assignmentId: "rubric-1", selectedMode: "additive", messages: [] }],
    [`${assignmentUrl}/versions`, []],
  ]);
  const fetchMock = vi.fn(async (url: string) => Response.json(responseByUrl.get(url) ?? null));
  vi.stubGlobal("fetch", fetchMock);
  const originalPath = window.location.pathname + window.location.search;
  window.history.replaceState(null, "", "/rubrics?course=course-1&assignment=rubric-1");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.trim() === label)!;
  const details = () => Array.from(container.querySelectorAll<HTMLElement>(".rubric-preview-levels"));
  try {
    await act(async () => root.render(createElement(RubricPage)));
    expect(details().map((item) => item.hidden)).toEqual([true, true]);
    await act(async () => container.querySelector<HTMLButtonElement>(".rubric-expand-all-btn")!.click());
    expect(details().map((item) => item.hidden)).toEqual([false, false]);
    await act(async () => container.querySelector<HTMLButtonElement>(".rubric-expand-all-btn")!.click());
    expect(details().map((item) => item.hidden)).toEqual([true, true]);

    await act(async () => button("人工编辑").click());
    expect(button("保存人工修改").disabled).toBe(false);
    const input = Array.from(container.querySelectorAll("label")).find((label) => label.textContent === "最高分")!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "52");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button("保存人工修改").disabled).toBe(true);
    expect(container.querySelector(".rubric-preview-actions")?.textContent).toContain("分值上限之和");
    await act(async () => button("取消修改").click());
    expect(container.querySelector(".rubric-validation.error")).toBeNull();
    expect(container.querySelector(".rubric-header-notice")?.classList.contains("error")).toBe(false);
    await act(async () => button("人工编辑").click());
    expect(button("保存人工修改").disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.history.replaceState(null, "", originalPath);
    vi.unstubAllGlobals();
  }
});

it.each(["preview", "picker"])("copies a frozen rubric from the %s to the selected course", async (entry) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rubric: Rubric = {
    schemaVersion: "2.0", mode: "deductive", totalScore: 100, overlapGroups: [],
    rules: [{ id: "late", name: "迟交", condition: "超出期限", evidenceRequired: true, policy: "fixed", amount: 5 }],
  };
  const source = { id: "original", title: "原标准", courseId: "course-b", latestFrozenVersion: 2, totalScore: 100, requirements: "评分", sources: [] };
  const cloned = { ...source, id: "cloned", title: "原标准（复用）", courseId: "course-a", latestFrozenVersion: null };
  let created = false;
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/courses") return Response.json([{ id: "course-a", name: "目标课程" }, { id: "course-b", name: "来源课程" }]);
    if (url === "/api/rubrics/assignments?frozenOnly=true" || url === "/api/rubrics/assignments?courseId=course-b") return Response.json([source]);
    if (url === "/api/rubrics/assignments?courseId=course-a") return Response.json(created ? [cloned] : []);
    if (url === "/api/rubrics/assignments/original/versions/2/clone") {
      expect(options?.method).toBe("POST");
      expect(JSON.parse(String(options?.body))).toEqual({ targetCourseId: "course-a" });
      created = true;
      return Response.json({ assignment: cloned, draft: { rubric, version: 1 } });
    }
    const [, assignmentId, leaf] = /\/api\/rubrics\/assignments\/([^/]+)(?:\/(.+))?$/.exec(url) ?? [];
    const isClone = assignmentId === cloned.id;
    if (!leaf) return Response.json(isClone ? cloned : source);
    if (leaf === "session") return Response.json({ assignmentId, selectedMode: "deductive", messages: [] });
    if (leaf === "draft") return Response.json(isClone ? { rubric, version: 1 } : null);
    if (leaf === "versions") return Response.json(isClone ? [] : [{ rubric, version: 2 }]);
    return Response.json(null);
  });
  vi.stubGlobal("fetch", fetchMock);
  const originalPath = window.location.pathname + window.location.search;
  window.history.replaceState(null, "", entry === "preview" ? "/rubrics?course=course-b&assignment=original" : "/rubrics?course=course-a");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = Array.from(document.body.querySelectorAll("button")).find((item) => item.textContent?.trim() === label)!;
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(createElement(RubricPage)));
    await click(entry === "preview" ? "复制到课程" : "从已有定稿标准复制");
    const dialog = document.querySelector('[role="dialog"]')!;
    const select = Array.from(dialog.querySelectorAll("label")).find((label) =>
      label.textContent?.startsWith(entry === "preview" ? "目标课程" : "来源评分标准"),
    )!.querySelector("select")!;
    await act(async () => {
      select.value = entry === "preview" ? "course-a" : "original";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("复制为草稿");
    expect(created).toBe(true);
    expect(window.location.search).toBe("?assignment=cloned&course=course-a");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector(".rubric-preview-toolbar")?.textContent).toContain("可编辑草稿 v1");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.history.replaceState(null, "", originalPath);
    vi.unstubAllGlobals();
  }
});
