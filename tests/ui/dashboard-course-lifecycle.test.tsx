// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DashboardPage } from "../../web/src/pages/DashboardPage.js";
import type { DashboardSnapshot } from "../../web/src/pages/dashboard-model.js";

it("removes an archived course from the active list despite a runtime error and an older pending refresh", async () => {
  const at = "2026-11-28T00:00:00.000Z";
  const course = {
    id: "one", name: "合成课程", createdAt: at, lastActivityAt: at, knowledgeStatus: "unpublished" as const,
    activeRelease: null, releaseCount: 0, documentCount: 0, qaSessionCount: 0,
  };
  const snapshot: DashboardSnapshot = {
    generatedAt: at, courses: [course], recentActivity: [],
    model: { model: "test", provider: "test", configured: true },
    totals: { courses: 1, publishedCourses: 0, activeDocuments: 0, qaSessions: 0 },
  };
  let finishOlderRefresh!: (response: Response) => void;
  const olderRefresh = new Promise<Response>((resolve) => { finishOlderRefresh = resolve; });
  let reads = 0;
  let archived = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/system/runtime") return Response.json({ converter: { provider: "docling", status: "ready", device: "cpu" } }, { status: archived ? 503 : 200 });
    if (url === "/api/courses/one") {
      archived = true;
      return Response.json({ ...course, archived: true, archivedAt: at });
    }
    if (url === "/api/dashboard") {
      if (++reads === 2) return olderRefresh;
      return Response.json(archived ? { ...snapshot, courses: [{ ...course, archived: true, archivedAt: at }], totals: { ...snapshot.totals, courses: 0 } } : snapshot);
    }
    throw new Error(`Unexpected API request: ${url}`);
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
    expect(button).toBeDefined();
    await act(async () => button?.click());
  };
  try {
    await act(async () => root.render(createElement(DashboardPage)));
    await click("刷新");
    await click("管理课程：合成课程");
    await click("归档课程");
    await click("确认归档");
    expect(container.textContent).toContain("查看已归档课程（1）");
    await act(async () => finishOlderRefresh(Response.json(snapshot)));
    expect(container.textContent).toContain("查看已归档课程（1）");
    expect(container.querySelector(".dashboard-course-card")).toBeNull();
  } finally {
    finishOlderRefresh(Response.json(snapshot));
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});
