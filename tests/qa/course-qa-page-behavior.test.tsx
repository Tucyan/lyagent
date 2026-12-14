// @vitest-environment happy-dom
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { CourseQaPage } from "../../web/src/pages/CourseQaPage.js";
import { navigateWithinApp } from "../../web/src/lib/app-navigation.js";
import { useTestPage } from "../support/react-page.js";
import { readPolishStyles } from "../support/teacher-styles.js";

const page = useTestPage();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("CourseQaPage behavioral contracts", () => {
  it("retains the desktop citation column and non-translated sidebar CSS rules", () => {
    const styles = readPolishStyles();
    expect(styles).toMatch(
      /@media \(min-width: 961px\) and \(max-width: 1280px\)\s*\{\s*\.admin-main \.qa-shell\s*\{\s*grid-template-columns: 200px minmax\(0, 1fr\) auto;/,
    );
    expect(styles).not.toMatch(/\.admin-main \.chat-sidebar\s*\{[^}]*transform: translateX\(0\)/u);
  });

  it("ignores stale session/citation loads after switching sessions and surfaces broken SSE streams", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    window.history.replaceState(null, "", "/qa?course=c1&session=s1");
    const staleSession = deferred<Response>();
    let closeStream: (() => void) | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([{ id: "c1", name: "编译原理" }]);
        if (url === "/api/system/model") return Response.json({ configured: true, webSearchEnabled: true });
        if (url === "/api/courses/c1/qa/active") {
          return Response.json({
            releaseId: "r1",
            versionLabel: "v2",
            documents: [{ path: "ch1.md", title: "第一章" }],
          });
        }
        if (url === "/api/courses/c1/qa/sessions") {
          return Response.json([
            { id: "s1", summary: "旧会话" },
            { id: "s2", summary: "新会话" },
          ]);
        }
        if (url === "/api/courses/c1/qa/sessions/s1") return staleSession.promise;
        if (url === "/api/courses/c1/qa/sessions/s2") {
          return Response.json({
            id: "s2",
            releaseId: "r1",
            messages: [{ role: "assistant", content: "当前会话二的内容" }],
          });
        }
        if (url === "/api/courses/c1/qa/sessions/s2/messages/stream" && init?.method === "POST") {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              closeStream = () => controller.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        throw new Error(`Unexpected QA API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(CourseQaPage)));

    await act(async () => {
      navigateWithinApp("/qa?course=c1&session=s2");
      page.render(createElement(CourseQaPage));
    });

    await act(async () => {
      staleSession.resolve(
        Response.json({
          id: "s1",
          releaseId: "r1",
          messages: [{ role: "assistant", content: "过期会话一内容" }],
        }),
      );
    });

    expect(page.container.textContent).toContain("当前会话二的内容");
    expect(page.container.textContent).not.toContain("过期会话一内容");
    expect(page.container.textContent).toContain("教师调试预览");
    expect(page.container.textContent).toContain("v2");
    expect(page.container.querySelector<HTMLInputElement>(".web-search-toggle input")?.checked).toBe(false);

    const textarea = page.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="课程问题"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "什么是语法树？",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = page.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => sendBtn.click());
    await act(async () => closeStream?.());

    expect(page.container.textContent).toContain("答疑连接已中断，请重试");
  });

  it("preserves Q&A session history and links to knowledge library when /qa/active fails with 409", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    window.history.replaceState(null, "", "/qa?course=c1");
    const coursesPending = deferred<Response>();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/courses") return coursesPending.promise;
        if (url === "/api/system/model") return Response.json({ configured: true, webSearchEnabled: false });
        if (url === "/api/courses/c1/qa/active")
          return Response.json({ code: "KNOWLEDGE_NOT_PUBLISHED" }, { status: 409 });
        if (url === "/api/courses/c1/qa/sessions") {
          return Response.json([{ id: "s-old", summary: "保留的历史问答" }]);
        }
        throw new Error(`Unexpected QA API: ${url}`);
      }),
    );

    await act(async () => page.render(createElement(CourseQaPage)));
    // Before /api/courses resolves, do not flash "还没有课程"
    expect(page.container.textContent).not.toContain("还没有可用课程");

    await act(async () => {
      coursesPending.resolve(Response.json([{ id: "c1", name: "数据结构" }]));
    });

    expect(page.container.textContent).toContain("保留的历史问答");
    const recoveryLink = [...page.container.querySelectorAll("a")].find((a) =>
      a.textContent?.includes("前往整理课程资料"),
    );
    expect(recoveryLink?.getAttribute("href")).toContain("/knowledge?course=c1");
  });
});
