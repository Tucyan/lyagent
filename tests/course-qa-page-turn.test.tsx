// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { CourseQaPage } from "../web/src/pages/CourseQaPage.js";
import { userErrorMessage } from "../src/schemas/user-feedback.js";

const sessionUrl = "/api/courses/course-one/qa/sessions/session-one";
const streamUrl = `${sessionUrl}/messages/stream`;
const previousTurn = [
  { role: "user", content: "已有问题" },
  { role: "assistant", content: "已有答案" },
];
let root: Root;
let container: HTMLDivElement;

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function sse(runId: string) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; } });
  return {
    response: new Response(body, { headers: { "x-agent-run-id": runId } }),
    send(type: string, payload: Record<string, unknown> = {}) {
      stream.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`));
    },
    close() {
      stream.close();
    },
    finish(type: string, payload: Record<string, unknown> = {}) {
      stream.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`));
      stream.close();
    },
  };
}

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>((complete) => { resolve = complete; });
  return { response, resolve };
}

async function mount(options: {
  getStream(): Promise<Response> | Response;
  modelStatus?: Promise<Response>;
  onCancel?: (init: RequestInit) => Promise<Response> | Response;
  refreshSessions?: () => Promise<Response>;
  readFirstSession?: () => Promise<Response> | Response;
  courses?: Array<{ id: string; name: string }>;
  sourceText?: string;
  readSource?: () => Promise<Response> | Response;
}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  window.history.replaceState(null, "", "/qa?course=course-one&session=session-one");
  let sessionListRequests = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json(options.courses ?? [{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/model") return options.modelStatus ?? Response.json({ configured: true });
    if (url === "/api/courses/course-one/qa/active") return Response.json({ releaseId: "active", documents: [] });
    if (url.startsWith("/api/courses/course-one/qa/active/content?")) return options.readSource?.() ?? Response.json({ content: options.sourceText });
    if (url === "/api/courses/course-one/qa/sessions") {
      if (sessionListRequests++ > 0 && options.refreshSessions) return options.refreshSessions();
      return Response.json([{ id: "session-one", summary: "已有会话" }, { id: "session-two", summary: "另一会话" }]);
    }
    if (url === sessionUrl) return options.readFirstSession?.() ?? Response.json({ id: "session-one", releaseId: "active", messages: previousTurn });
    if (url === "/api/courses/course-one/qa/sessions/session-two") return Response.json({ id: "session-two", releaseId: "active", messages: [] });
    if (url === streamUrl && init?.method === "POST") return options.getStream();
    if (url.startsWith("/api/agent-runs/") && init?.method === "POST" && options.onCancel) return options.onCancel(init);
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(CourseQaPage)));
  return fetchMock;
}

const input = () => container.querySelector<HTMLTextAreaElement>("textarea[aria-label='课程问题']")!;
const notice = () => container.querySelector(".qa-header small")?.textContent;
const conversation = () => container.querySelector(".message-list")?.textContent;

it.each([false, true])("waits for confirmed search capability before showing it to teachers (available=%s)", async (available) => {
  const model = pendingResponse();
  await mount({ modelStatus: model.response, getStream: () => { throw new Error("No new turn requested"); } });
  const toggle = container.querySelector<HTMLInputElement>(".web-search-toggle input")!;
  expect(toggle.parentElement?.textContent).toContain("联网不可用");
  await act(async () => model.resolve(Response.json({ configured: true, webSearchEnabled: available })));
  expect(toggle.disabled).toBe(!available);
  expect(toggle.checked).toBe(false);
  expect(toggle.parentElement?.textContent).toContain(available ? "联网搜索" : "联网不可用");
  expect(input().disabled).toBe(false);
});

it("clears a bookmarked course and session when no active courses are listed", async () => {
  await mount({ courses: [], getStream: () => { throw new Error("No course available"); } });
  expect(window.location.search).toBe("");
  expect(input().disabled).toBe(true);
});

it("shows cited Markdown text without embedding external images or misrouting relative links", async () => {
  const fetchMock = await mount({
    getStream: () => { throw new Error("No new turn requested"); },
    sourceText: "**已发布** ![资料图片](https://example.invalid/image.png) [其他讲义](related.md)",
    readFirstSession: () => Response.json({
      id: "session-one", releaseId: "active", messages: [previousTurn[0], {
        ...previousTurn[1], citations: [{ type: "knowledge", path: "lesson.md", startLine: 1, endLine: 1 }],
      }],
    }),
  });
  await button("lesson.md · L1–L1");
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toContainEqual(expect.stringContaining("sessionId=session-one"));
  const source = container.querySelector('[aria-label="引用原文"]');
  expect(source?.querySelector("strong")?.textContent).toBe("已发布");
  expect(source?.querySelector("img, a")).toBeNull();
  expect(source?.textContent).toContain("资料图片");
  expect(source?.textContent).toContain("其他讲义");
});

it("shows a stale citation notice and closes the previous source drawer", async () => {
  let sourceRequests = 0;
  await mount({
    getStream: () => { throw new Error("No new turn requested"); },
    readSource: () => ++sourceRequests === 1
      ? Response.json({ content: "原课程引用" })
      : Response.json({ code: "CITATION_RELEASE_CHANGED" }, { status: 409 }),
    readFirstSession: () => Response.json({
      id: "session-one", releaseId: "former", messages: [{ ...previousTurn[1], citations: [{ type: "knowledge", path: "lesson.md", startLine: 1, endLine: 1 }] }],
    }),
  });
  await button("lesson.md · L1–L1");
  expect(container.querySelector('[aria-label="引用原文"]')?.textContent).toContain("原课程引用");
  await button("lesson.md · L1–L1");
  expect(container.querySelector('[aria-label="引用原文"]')).toBeNull();
  expect(notice()).toBe(userErrorMessage("CITATION_RELEASE_CHANGED"));
});

async function typeQuestion(question: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), question);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function button(text: string) {
  const target = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  expect(target).toBeDefined();
  await act(async () => target!.click());
}

it("stops the backend after its run ID arrives and restores the unsubmitted question without a disconnection error", async () => {
  const headers = pendingResponse();
  const stream = sse("run-one");
  const fetchMock = await mount({
    getStream: () => headers.response,
    onCancel: () => {
      stream.finish("cancelled");
      return Response.json({ cancelled: true });
    },
  });
  await typeQuestion("需要停止的问题");
  await button("发送");
  await button("停止生成");
  const request = fetchMock.mock.calls.find(([url]) => url === streamUrl)?.[1];
  expect(request?.signal?.aborted).toBe(false);
  expect(fetchMock).not.toHaveBeenCalledWith("/api/agent-runs/run-one/cancel", expect.anything());

  await act(async () => headers.resolve(stream.response));
  expect(fetchMock).toHaveBeenCalledWith("/api/agent-runs/run-one/cancel", expect.objectContaining({ method: "POST" }));
  expect(notice()).toContain("已停止，未保存本轮回答");
  expect(notice()).not.toContain("连接已中断");
  expect(input().value).toBe("需要停止的问题");
  expect(conversation()).toContain("已有答案");
  expect(conversation()).not.toContain("需要停止的问题");
});

it("restores the question after a real service error and preserves existing conversation history", async () => {
  const stream = sse("run-one");
  await mount({ getStream: () => stream.response });
  await typeQuestion("需要重試的問題");
  await button("发送");
  await act(async () => stream.finish("error", { code: "AGENT_TIMEOUT", message: "local provider private detail" }));

  expect(notice()).toBe(userErrorMessage("AGENT_TIMEOUT"));
  expect(input().value).toBe("需要重試的問題");
  expect(conversation()).toContain("已有问题");
  expect(conversation()).toContain("已有答案");
  expect(conversation()).not.toContain("需要重試的問題");
});

it("disconnects the old browser stream on session switch without sending a backend stop or changing the new input", async () => {
  const headers = pendingResponse();
  const stream = sse("run-one");
  const fetchMock = await mount({ getStream: () => headers.response });
  await typeQuestion("旧会话的问题");
  await button("发送");
  await button("另一会话");
  await typeQuestion("新会话中编辑的内容");
  await act(async () => {
    headers.resolve(stream.response);
    stream.finish("error", { code: "QA_FAILED" });
  });

  const request = fetchMock.mock.calls.find(([url]) => url === streamUrl)?.[1];
  expect(request?.signal?.aborted).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/cancel"))).toBe(false);
  expect(input().value).toBe("新会话中编辑的内容");
  expect(conversation()).not.toContain("旧会话的问题");
});

it("allows another stop attempt after a bounded cancellation timeout without interrupting the answer stream", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = sse("run-one");
  let cancelAttempts = 0;
  const fetchMock = await mount({
    getStream: () => stream.response,
    onCancel: (init) => {
      if (++cancelAttempts === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError")), { once: true });
        });
      }
      stream.finish("cancelled");
      return Response.json({ cancelled: true });
    },
  });
  await typeQuestion("等待停止的原问题");
  await button("发送");
  await button("停止生成");
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

  expect(notice()).toContain("停止请求超时");
  expect(fetchMock.mock.calls.find(([url]) => url === streamUrl)?.[1]?.signal?.aborted).toBe(false);
  await button("停止生成");
  expect(cancelAttempts).toBe(2);
  expect(notice()).toContain("已停止，未保存本轮回答");
  expect(input().value).toBe("等待停止的原问题");
});

it.each([404, 503])("ignores a late cancel response %s after the final answer while the sidebar is pending", async (status) => {
  const stream = sse("run-one");
  const cancelling = pendingResponse();
  const sidebar = pendingResponse();
  await mount({ getStream: () => stream.response, onCancel: () => cancelling.response, refreshSessions: () => sidebar.response });
  await typeQuestion("即将完成的问题");
  await button("发送");
  await button("停止生成");
  await act(async () => stream.finish("final", { answer: "已正常完成的回答" }));
  const finalNotice = notice();
  expect(conversation()).toContain("已正常完成的回答");

  await act(async () => cancelling.resolve(Response.json({ cancelled: false }, { status })));
  expect(notice()).toBe(finalNotice);
  expect(input().value).toBe("");
  await act(async () => sidebar.resolve(Response.json([])));
});

it("recovers a running answer after returning to its conversation and stops polling once the full turn is saved", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const firstStream = pendingResponse();
  let answerInProgress = false;
  const completedTurn = [{ role: "user", content: "后台继续的问题" }, { role: "assistant", content: "后台已保存回答" }];
  let savedMessages = previousTurn;
  const fetchMock = await mount({
    getStream: () => firstStream.response,
    readFirstSession: () => Response.json({ id: "session-one", releaseId: "active", answerInProgress, messages: savedMessages }),
  });
  await typeQuestion("后台继续的问题");
  await button("发送");
  answerInProgress = true;
  await button("另一会话");
  await typeQuestion("未提交的新问题草稿");
  await button("已有会话");
  expect(notice()).toContain("后台仍在生成");
  expect(input().disabled).toBe(true);
  await button("发送");
  expect(fetchMock.mock.calls.filter(([url]) => url === streamUrl)).toHaveLength(1);

  savedMessages = [...previousTurn, ...completedTurn];
  answerInProgress = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(conversation()).toContain("已有答案");
  expect(conversation()).toContain("后台已保存回答");
  expect(input().disabled).toBe(false);
  expect(input().value).toBe("未提交的新问题草稿");
  const reads = fetchMock.mock.calls.filter(([url]) => url === sessionUrl).length;
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(fetchMock.mock.calls.filter(([url]) => url === sessionUrl)).toHaveLength(reads);
});

it("ignores a pending recovery response when the learner switches conversations", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const recovering = pendingResponse();
  let reads = 0;
  await mount({
    getStream: () => { throw new Error("Recovery must not send a question"); },
    readFirstSession: () => ++reads === 1
      ? Response.json({ id: "session-one", releaseId: "active", answerInProgress: true, messages: previousTurn })
      : recovering.response,
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(reads).toBe(2);
  await button("另一会话");
  await typeQuestion("新会话的草稿");
  await act(async () => recovering.resolve(Response.json({
    id: "session-one", releaseId: "active", answerInProgress: true, messages: previousTurn,
  })));

  expect(input().disabled).toBe(false);
  expect(input().value).toBe("新会话的草稿");
  expect(conversation()).not.toContain("已有答案");
  expect(notice()).not.toContain("后台仍在生成");
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(reads).toBe(2);
});

it("stops recovery and exits a conversation deleted elsewhere", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let reads = 0;
  await mount({
    getStream: () => { throw new Error("Recovery must not send a question"); },
    readFirstSession: () => ++reads === 1
      ? Response.json({ id: "session-one", releaseId: "active", answerInProgress: true, messages: previousTurn })
      : Response.json({ code: "SESSION_NOT_FOUND" }, { status: 404 }),
  });
  expect(notice()).toContain("后台仍在生成");
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

  expect(notice()).toContain("答疑会话已不存在");
  expect(input().disabled).toBe(false);
  expect(new URLSearchParams(window.location.search).get("session")).toBeNull();
  expect(conversation()).not.toContain("已有答案");
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(reads).toBe(2);
});

it("recovers from a temporary history read error without retaining the retry error after success", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let reads = 0;
  await mount({
    getStream: () => { throw new Error("Recovery must not send a question"); },
    readFirstSession: () => {
      reads += 1;
      if (reads === 2) return Response.json({}, { status: 503 });
      return Response.json({ id: "session-one", releaseId: "active", answerInProgress: reads === 1, messages: previousTurn });
    },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(notice()).toContain("后台仍在生成");
  expect(input().disabled).toBe(true);

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(reads).toBe(3);
  expect(notice()).toContain("仅依据已发布课程资料回答");
  expect(conversation()).toContain("已有答案");
  expect(input().disabled).toBe(false);
});

it("updates the sidebar title immediately when final includes an AI-generated title", async () => {
  const stream = sse("run-rename");
  await mount({
    getStream: () => stream.response,
    refreshSessions: async () => Response.json([
      { id: "session-one", summary: "进程概念解析", updatedAt: "2026-11-30T10:00:00Z" },
      { id: "session-two", summary: "另一会话", updatedAt: "2026-11-30T09:00:00Z" },
    ]),
  });
  await typeQuestion("什么是进程？");
  await button("发送");
  await act(async () => stream.finish("final", { answer: "进程是正在执行的程序。", title: "进程概念解析" }));

  const sidebarTexts = [...container.querySelectorAll(".chat-sidebar .session-link-text")].map((el) => el.textContent);
  expect(sidebarTexts).toContain("进程概念解析");
});

it("upserts a brand-new conversation into the sidebar on final/session_title even when list refresh returns 500", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  window.history.replaceState(null, "", "/qa?course=course-one");
  const stream = sse("run-new");
  let listCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/model") return Response.json({ configured: true });
    if (url === "/api/courses/course-one/qa/active") return Response.json({ releaseId: "active", documents: [] });
    if (url === "/api/courses/course-one/qa/sessions" && (!init?.method || init.method === "GET")) {
      listCount += 1;
      if (listCount === 1) return Response.json([]);
      return Response.json({ message: "server error" }, { status: 500 });
    }
    if (url === "/api/courses/course-one/qa/sessions" && init?.method === "POST") {
      return Response.json({ id: "session-brand-new", releaseId: "active", messages: [] }, { status: 201 });
    }
    if (url === "/api/courses/course-one/qa/sessions/session-brand-new/messages/stream" && init?.method === "POST") {
      return stream.response;
    }
    if (url === "/api/courses/course-one/qa/sessions/session-brand-new") {
      return Response.json({
        id: "session-brand-new",
        releaseId: "active",
        title: "新对话自动标题",
        messages: [{ role: "user", content: "全新问题" }, { role: "assistant", content: "全新答案" }],
      });
    }
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(CourseQaPage)));

  await typeQuestion("全新问题");
  await button("发送");
  await act(async () => stream.finish("final", { answer: "全新答案", title: "新对话自动标题" }));

  expect(conversation()).toContain("全新答案");
  const sidebarTexts = [...container.querySelectorAll(".chat-sidebar .session-link-text")].map((el) => el.textContent);
  expect(sidebarTexts).toContain("新对话自动标题");
});

it("does not revert a manual rename when an older session detail request resolves afterwards", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  window.history.replaceState(null, "", "/qa?course=course-one&session=session-one");
  const delayedDetail = pendingResponse();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/model") return Response.json({ configured: true });
    if (url === "/api/courses/course-one/qa/active") return Response.json({ releaseId: "active", documents: [] });
    if (url === "/api/courses/course-one/qa/sessions") {
      return Response.json([{ id: "session-one", summary: "旧标题", updatedAt: "2026-11-30T09:00:00Z" }]);
    }
    if (url === sessionUrl && (!init?.method || init.method === "GET")) {
      return delayedDetail.response;
    }
    if (url === sessionUrl && init?.method === "PATCH") {
      return Response.json({ id: "session-one", title: "教师手动新标题", updatedAt: "2026-11-30T10:00:00Z" });
    }
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(CourseQaPage)));

  // Rename while initial session detail fetch is still pending
  const renameBtn = container.querySelector<HTMLButtonElement>('button[title="重命名"]')!;
  await act(async () => renameBtn.click());
  const renameInput = container.querySelector<HTMLInputElement>(".session-modal input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(renameInput, "教师手动新标题");
    renameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await button("保存");
  expect(container.querySelector(".chat-sidebar .session-link-text")?.textContent).toBe("教师手动新标题");

  // Resolve the delayed detail request carrying the old title
  await act(async () => delayedDetail.resolve(Response.json({
    id: "session-one",
    releaseId: "active",
    title: "旧标题",
    updatedAt: "2026-11-30T09:00:00Z",
    messages: previousTurn,
  })));

  expect(container.querySelector(".chat-sidebar .session-link-text")?.textContent).toBe("教师手动新标题");
});

it("hides stop button immediately on final and applies session_title even if server timestamp precedes client clock", async () => {
  const stream = sse("run-clock");
  const sidebar = pendingResponse();
  await mount({ getStream: () => stream.response, refreshSessions: () => sidebar.response });
  await typeQuestion("第一轮自动命名测试");
  await button("发送");
  expect([...container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "停止生成")).toBe(true);

  await act(async () => {
    stream.send("final", { answer: "已完成回答", updatedAt: "2099-01-01T00:00:00Z" });
  });
  expect([...container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "停止生成")).toBe(false);

  await act(async () => {
    stream.send("session_title", { sessionId: "session-one", title: "服务端生成标题", updatedAt: "2026-11-30T08:00:00Z" });
    stream.close();
  });
  expect(container.querySelector(".chat-sidebar .session-link-text")?.textContent).toBe("服务端生成标题");
  await act(async () => sidebar.resolve(Response.json([])));
});

it("re-enables the composer immediately after a streamed follow-up turn completes so the user can ask again without refreshing", async () => {
  let turn = 0;
  const firstStream = sse("run-follow-1");
  const secondStream = sse("run-follow-2");
  const fetchMock = await mount({
    getStream: () => (++turn === 1 ? firstStream.response : secondStream.response),
  });

  await typeQuestion("第一轮追问");
  await button("发送");
  expect(input().disabled).toBe(true);

  await act(async () => firstStream.finish("final", { answer: "第一轮追问回答" }));
  expect(conversation()).toContain("第一轮追问回答");
  expect(input().disabled).toBe(false);
  expect(input().placeholder).toBe("输入你的课程问题");

  await typeQuestion("第二轮追问");
  await button("发送");
  await act(async () => secondStream.finish("final", { answer: "第二轮追问回答" }));
  expect(conversation()).toContain("第二轮追问回答");
  expect(input().disabled).toBe(false);
  expect(fetchMock.mock.calls.filter(([url]) => url === streamUrl)).toHaveLength(2);
});

it("keeps the composer enabled after creating a brand-new conversation and receiving its first final answer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  window.history.replaceState(null, "", "/qa?course=course-one");
  const firstStream = sse("run-new-1");
  const secondStream = sse("run-new-2");
  let streamTurn = 0;
  const fetchMock = vi.fn(async (inputArg: RequestInfo | URL, init?: RequestInit) => {
    const url = String(inputArg);
    if (url === "/api/courses") return Response.json([{ id: "course-one", name: "合成课程" }]);
    if (url === "/api/system/model") return Response.json({ configured: true });
    if (url === "/api/courses/course-one/qa/active") return Response.json({ releaseId: "active", documents: [] });
    if (url === "/api/courses/course-one/qa/sessions" && (!init?.method || init.method === "GET")) {
      return Response.json([]);
    }
    if (url === "/api/courses/course-one/qa/sessions" && init?.method === "POST") {
      return Response.json({ id: "session-new-chat", releaseId: "active", messages: [] }, { status: 201 });
    }
    if (url === "/api/courses/course-one/qa/sessions/session-new-chat/messages/stream" && init?.method === "POST") {
      return ++streamTurn === 1 ? firstStream.response : secondStream.response;
    }
    throw new Error(`Unexpected API request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(CourseQaPage)));

  await typeQuestion("新对话首轮问题");
  await button("发送");
  await act(async () => firstStream.finish("final", { answer: "新对话首轮回答", title: "新对话标题" }));

  expect(conversation()).toContain("新对话首轮回答");
  expect(input().disabled).toBe(false);
  expect(input().placeholder).toBe("输入你的课程问题");

  await typeQuestion("紧接着追问");
  await button("发送");
  await act(async () => secondStream.finish("final", { answer: "紧接着的回答" }));
  expect(conversation()).toContain("紧接着的回答");
  expect(input().disabled).toBe(false);
  expect(streamTurn).toBe(2);
});
