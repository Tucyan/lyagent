import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type CourseQaAgentFactory } from "../src/api/server.js";
import { WebEvidenceService } from "../src/services/web-evidence-service.js";
import { createWebEvidenceFactory } from "../src/services/web-evidence-factory.js";
import { AgentExecutionLimitError } from "../src/core/agent-execution-budget.js";
import { SessionService } from "../src/services/session-service.js";

const roots: string[] = [];

const fakeQaAgent: CourseQaAgentFactory = () => ({
  answer: async (_question, onEvent) => {
    onEvent?.({ type: "tool_start", id: "search-1", name: "search_knowledge", label: "搜索课程资料", summary: "搜索相关课程资料" });
    onEvent?.({ type: "tool_end", id: "search-1", name: "search_knowledge", label: "搜索课程资料", summary: "搜索相关课程资料", status: "completed" });
    onEvent?.({ type: "answer_delta", delta: "进程是正在执行的程序。" });
    return { answer: "进程是正在执行的程序。", citations: [{ type: "knowledge", path: "第一章/进程.md", startLine: 2, endLine: 2 }], insufficient: false };
  },
});

async function serverForTest(withAgent = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-api-"));
  roots.push(root);
  return createServer({
    workspaceRoot: root,
    materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
    ...(withAgent ? { courseQaAgentFactory: fakeQaAgent } : {}),
  });
}

async function publishedCourse(app: Awaited<ReturnType<typeof serverForTest>>) {
  const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "操作系统" } })).json() as { id: string };
  await publishQaContent(app, course.id, "进程是正在执行的程序。");
  return course;
}

async function publishQaContent(app: Awaited<ReturnType<typeof serverForTest>>, courseId: string, text: string) {
  const imported = (await app.inject({ method: "POST", url: `/api/courses/${courseId}/imports`, payload: { files: [{ relativePath: "source.md", content: `# 进程\n${text}\n` }] } })).json() as { id: string; draftVersion: number; manifestHash: string };
  const published = await app.inject({ method: "POST", url: `/api/courses/${courseId}/imports/${imported.id}/publish`, payload: { expectedVersion: imported.draftVersion, expectedManifestHash: imported.manifestHash } });
  expect(published.statusCode).toBe(201);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("course QA API", () => {
  it("previews the saved citation only while its session release is active", async () => {
    const app = await serverForTest();
    try {
      const course = await publishedCourse(app);
      const qa = `/api/courses/${course.id}/qa`;
      const session = (await app.inject({ method: "POST", url: `${qa}/sessions` })).json() as { id: string };
      const answer = await app.inject({ method: "POST", url: `${qa}/sessions/${session.id}/messages/stream`, payload: { question: "什么是进程？" } });
      expect(answer.body).toContain("event: final");
      const rawUrl = `${qa}/active/content?${new URLSearchParams({ path: "第一章/进程.md", startLine: "2", endLine: "2" })}`;
      const citationUrl = `${rawUrl}&sessionId=${session.id}`;
      expect((await app.inject(citationUrl)).json()).toMatchObject({ content: "进程是正在执行的程序。\n" });

      await publishQaContent(app, course.id, "这是新版同一行的文字。");
      const stale = await app.inject(citationUrl);
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: "CITATION_RELEASE_CHANGED" });
      expect(stale.json()).not.toHaveProperty("content");
      expect((await app.inject(rawUrl)).json()).toMatchObject({ content: "这是新版同一行的文字。\n" });
    } finally { await app.close(); }
  });

  it("does not persist a teacher answer if its release changes during generation", async () => {
    let started!: () => void;
    const start = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-api-"));
    roots.push(root);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
      courseQaAgentFactory: () => ({ answer: async () => {
        started();
        await ready;
        return { answer: "旧版回答", citations: [], insufficient: false };
      } }),
    });
    try {
      const course = await publishedCourse(app);
      const qa = `/api/courses/${course.id}/qa`;
      const session = (await app.inject({ method: "POST", url: `${qa}/sessions` })).json() as { id: string };
      const answerPromise = app.inject({ method: "POST", url: `${qa}/sessions/${session.id}/messages/stream`, payload: { question: "什么是进程？" } });
      await start;
      await publishQaContent(app, course.id, "这是新版同一行的文字。");
      finish();

      const answer = await answerPromise;
      expect(answer.body).toContain('"code":"SESSION_RELEASE_CHANGED"');
      expect(answer.body).not.toContain("event: final");
      expect((await app.inject(`${qa}/sessions/${session.id}`)).json().messages).toEqual([]);
    } finally {
      finish();
      await app.close();
    }
  });

  it("reports a model timeout without saving an unfinished answer", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-api-"));
    roots.push(root);
    const app = await createServer({ workspaceRoot: root, materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }), courseQaAgentFactory: () => ({ answer: async () => { throw new AgentExecutionLimitError("AGENT_TIMEOUT"); } }) });
    try {
      const course = await publishedCourse(app);
      const session = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json();
      const response = await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`, payload: { question: "Explain" } });
      expect(response.body).toContain('"code":"AGENT_TIMEOUT"');
      expect((await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions/${session.id}` })).json().messages).toEqual([]);
    } finally { await app.close(); }
  });

  it("continues and persists an answer after the page stream disconnects", async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    let observedSignal: AbortSignal | undefined;
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-api-"));
    roots.push(root);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
      courseQaAgentFactory: () => ({ answer: async (_question, _onEvent, signal) => {
        observedSignal = signal;
        await ready;
        return { answer: "切换页面后仍然完成。", citations: [], insufficient: false };
      } }),
    });
    try {
      const course = await publishedCourse(app);
      const session = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${address}/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "页面切换测试" }),
      });
      const detailUrl = `/api/courses/${course.id}/qa/sessions/${session.id}`;
      const pending = (await app.inject({ method: "GET", url: detailUrl })).json();

      expect(pending).toMatchObject({ answerInProgress: true, messages: [] });
      await response.body!.cancel();
      finish();
      await vi.waitFor(async () => {
        const saved = (await app.inject({ method: "GET", url: detailUrl })).json();
        expect(saved).toMatchObject({
          answerInProgress: false,
          messages: [
            { role: "user", content: "页面切换测试" },
            { role: "assistant", content: "切换页面后仍然完成。" },
          ],
        });
      }, { timeout: 3_000 });
      expect(observedSignal?.aborted).toBe(false);
    } finally {
      finish();
      await app.close();
    }
  });

  it("cancels a running answer only through the explicit stop endpoint", async () => {
    let observedSignal: AbortSignal | undefined;
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-api-"));
    roots.push(root);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
      courseQaAgentFactory: () => ({ answer: async (_question, _onEvent, signal) => {
        observedSignal = signal;
        await new Promise<void>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true }));
        throw new Error("unreachable");
      } }),
    });
    try {
      const course = await publishedCourse(app);
      const session = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${address}/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "停止测试" }),
      });
      const runId = response.headers.get("x-agent-run-id");

      expect(runId).toBeTruthy();
      const stopped = await fetch(`${address}/api/agent-runs/${runId}/cancel`, { method: "POST" });
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toEqual({ cancelled: true });
      expect(await response.text()).toContain('event: cancelled\ndata: {"type":"cancelled"}');
      expect(observedSignal?.aborted).toBe(true);
      expect((await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions/${session.id}` })).json().messages).toEqual([]);
    } finally { await app.close(); }
  });

  it("finishes the answer when an explicit stop arrives after persistence has begun", async () => {
    const app = await serverForTest();
    let markPersisting!: () => void;
    let releasePersistence!: () => void;
    const persisting = new Promise<void>((resolve) => { markPersisting = resolve; });
    const persist = new Promise<void>((resolve) => { releasePersistence = resolve; });
    const append = SessionService.prototype.appendCompletedTurn;
    const barrier = vi.spyOn(SessionService.prototype, "appendCompletedTurn").mockImplementationOnce(async function (this: SessionService, ...args) {
      markPersisting();
      await persist;
      return append.call(this, ...args);
    });
    try {
      const course = await publishedCourse(app);
      const sessionUrl = `/api/courses/${course.id}/qa/sessions`;
      const session = (await app.inject({ method: "POST", url: sessionUrl })).json() as { id: string };
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${address}${sessionUrl}/${session.id}/messages/stream`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "保存边界" }),
      });
      await persisting;
      expect((await app.inject({ method: "GET", url: `${sessionUrl}/${session.id}` })).json()).toMatchObject({ answerInProgress: true, messages: [] });
      const stopped = await app.inject({ method: "POST", url: `/api/agent-runs/${response.headers.get("x-agent-run-id")}/cancel` });
      expect(stopped.json()).toEqual({ cancelled: false });
      releasePersistence();
      expect(await response.text()).toContain("event: final");
      expect((await app.inject({ method: "GET", url: `${sessionUrl}/${session.id}` })).json().messages).toHaveLength(2);
    } finally {
      releasePersistence();
      barrier.mockRestore();
      await app.close();
    }
  });

  it("renames and deletes a course-bound QA session", async () => {
    const app = await serverForTest();
    const course = await publishedCourse(app);
    const created = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };

    const renamed = await app.inject({ method: "PATCH", url: `/api/courses/${course.id}/qa/sessions/${created.id}`, payload: { title: "复习重点" } });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ id: created.id, title: "复习重点" });

    const summaries = await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions` });
    expect(summaries.json()).toEqual([expect.objectContaining({ id: created.id, summary: "复习重点" })]);

    const deleted = await app.inject({ method: "DELETE", url: `/api/courses/${course.id}/qa/sessions/${created.id}` });
    expect(deleted.statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions/${created.id}` })).statusCode).toBe(404);
    await app.close();
  });

  it("reports an empty declared JSON body as a client error", async () => {
    const app = await serverForTest();
    const course = await publishedCourse(app);

    const created = await app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/qa/sessions`,
      headers: { "content-type": "application/json", "content-length": "0" },
      payload: "",
    });

    expect(created.statusCode).toBe(400);
    expect(created.json()).toMatchObject({ code: "FST_ERR_CTP_EMPTY_JSON_BODY" });
    await app.close();
  });

  it("still imports material and answers from the published course when DDGS is unavailable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-offline-"));
    roots.push(root);
    const webEvidenceFactory = await createWebEvidenceFactory({ enabled: true, maxResults: 5 }, async () => {
      throw new Error("No module named ddgs");
    });
    const factory = vi.fn(fakeQaAgent);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
      courseQaAgentFactory: factory,
      ...(webEvidenceFactory ? { webEvidenceFactory } : {}),
    });
    try {
      expect((await app.inject("/api/system/model")).json().webSearchEnabled).toBe(false);
      const course = await publishedCourse(app);
      const url = `/api/courses/${course.id}/qa/sessions`;
      const session = (await app.inject({ method: "POST", url })).json() as { id: string };
      const answer = await app.inject({ method: "POST", url: `${url}/${session.id}/messages/stream`, payload: { question: "什么是进程？", allowWebSearch: true } });
      expect(answer.body).toContain("event: final");
      expect(factory).toHaveBeenCalledWith(expect.anything(), undefined);
    } finally { await app.close(); }
  });

  it("passes a fresh web evidence context only when network search is requested", async () => {
    const web = new WebEvidenceService({ search: async () => [] }, async (url) => ({ url, title: "", content: "" }));
    const factory = vi.fn<CourseQaAgentFactory>(() => ({ answer: async () => ({ answer: "Not enough information.", citations: [], insufficient: true }) }));
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-api-"));
    roots.push(root);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
      courseQaAgentFactory: factory,
      webEvidenceFactory: () => web,
    });
    const course = await publishedCourse(app);
    const session = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };

    await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`, payload: { question: "What is current?", allowWebSearch: true } });

    expect(factory).toHaveBeenCalledWith(expect.anything(), web);
    await app.close();
  });

  it("streams tool activity and persists a verified answer only after final", async () => {
    const app = await serverForTest();
    const course = await publishedCourse(app);
    const active = await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/active` });
    expect(active.json()).toMatchObject({ documents: [{ path: "第一章/进程.md", title: "进程" }] });
    const created = await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` });
    expect(created.statusCode).toBe(201);
    const session = created.json() as { id: string };

    const streamed = await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`, payload: { question: "什么是进程？" } });

    expect(streamed.statusCode).toBe(200);
    expect(streamed.headers["content-type"]).toContain("text/event-stream");
    expect(streamed.body).toContain("event: tool_start");
    expect(streamed.body).toContain("event: answer_delta");
    expect(streamed.body).toContain("event: final");
    expect(streamed.body).not.toContain("course-agent-qa-api-");
    const saved = await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions/${session.id}` });
    expect(saved.json()).toMatchObject({ messages: [{ role: "user" }, { role: "assistant", citations: [{ type: "knowledge", path: "第一章/进程.md" }] }] });
    const summaries = await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions` });
    expect(summaries.json()).toEqual([expect.objectContaining({ id: session.id, summary: "什么是进程？" })]);
    await app.close();
  });

  it("rejects a stream without an active release or configured model", async () => {
    const app = await serverForTest(false);
    const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "空课程" } })).json() as { id: string };
    const noRelease = await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` });
    expect(noRelease.statusCode).toBe(409);

    const readyCourse = await publishedCourse(app);
    const session = (await app.inject({ method: "POST", url: `/api/courses/${readyCourse.id}/qa/sessions` })).json() as { id: string };
    const noModel = await app.inject({ method: "POST", url: `/api/courses/${readyCourse.id}/qa/sessions/${session.id}/messages/stream`, payload: { question: "什么是进程？" } });
    expect(noModel.statusCode).toBe(503);
    await app.close();
  });

  it("keeps second turn answerInProgress active when first turn title generation finishes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-qa-turn-race-"));
    roots.push(root);
    let signalTitleGen!: () => void;
    const titleGenStarted = new Promise<void>((resolve) => { signalTitleGen = resolve; });
    let releaseTitleGen!: () => void;
    const titleGenGate = new Promise<void>((resolve) => { releaseTitleGen = resolve; });
    let signalTurn2!: () => void;
    const turn2Started = new Promise<void>((resolve) => { signalTurn2 = resolve; });
    let releaseTurn2!: () => void;
    const turn2Gate = new Promise<void>((resolve) => { releaseTurn2 = resolve; });
    let callCount = 0;

    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({ documents: [{ path: "第一章/进程.md", title: "进程", sectionIds: sections.map((section) => section.id) }] }),
      courseQaAgentFactory: () => ({
        answer: async () => {
          callCount += 1;
          if (callCount === 1) {
            return { answer: "首轮回答", citations: [], insufficient: false };
          }
          signalTurn2();
          await turn2Gate;
          return { answer: "次轮回答", citations: [], insufficient: false };
        },
      }),
      qaSessionTitleGenerator: async () => {
        signalTitleGen();
        await titleGenGate;
        return "首轮命名";
      },
    });
    const course = await publishedCourse(app);
    const session = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };

    const turn1Promise = app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`,
      payload: { question: "第一轮问题" },
    });
    await titleGenStarted;

    const turn2Promise = app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/qa/sessions/${session.id}/messages/stream`,
      payload: { question: "第二轮问题" },
    });
    await turn2Started;

    releaseTitleGen();
    await turn1Promise;

    const sessionState = (await app.inject({
      method: "GET",
      url: `/api/courses/${course.id}/qa/sessions/${session.id}`,
    })).json() as { answerInProgress: boolean };
    expect(sessionState.answerInProgress).toBe(true);

    releaseTurn2();
    await turn2Promise;
    await app.close();
  });
});
