import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiCourseQaTitleGenerator, sanitizeGeneratedQaTitle } from "../src/agents/course-qa/title-generator.js";
import { createServer, type CourseQaAgentFactory } from "../src/api/server.js";
import { MaterialService } from "../src/services/material-service.js";
import { SessionService } from "../src/services/session-service.js";
import { loadStudentServerConfig } from "../src/student/config.js";
import { createStudentServer } from "../src/student/server.js";
import { StudentSessionService } from "../src/student/services/student-session-service.js";

const roots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const fakeQaAgent: CourseQaAgentFactory = () => ({
  answer: async (_question, _onEvent, _signal, onUsage) => {
    onUsage?.({ promptTokens: 80, completionTokens: 20, totalTokens: 100 });
    return {
      answer: "进程是操作系统进行资源分配和调度的基本单位。",
      citations: [],
      insufficient: false,
    };
  },
});

async function seedPublishedCourse(workspaceRoot: string) {
  const materials = new MaterialService(workspaceRoot);
  const course = await materials.createCourse("操作系统");
  const imported = await materials.createImport(course.id, [
    { relativePath: "ch1.md", content: "# 进程\n进程是资源分配的基本单位。\n" },
  ]);
  const draft = await materials.renderPlan(course.id, imported.id, {
    documents: [{ path: "01-进程.md", title: "进程概念", sectionIds: ["ch1.md#0"] }],
  });
  const release = await materials.publish(course.id, imported.id, draft.version, draft.manifestHash);
  return { course, release };
}

describe("Course QA AI auto-rename", () => {
  it("sanitizes generated titles by stripping quotes, prefixes, punctuation, and extra lines", () => {
    expect(sanitizeGeneratedQaTitle("标题：《进程与线程的核心区别》。\n补充说明")).toBe("进程与线程的核心区别");
    expect(sanitizeGeneratedQaTitle("  “虚拟内存分页机制”  ")).toBe("虚拟内存分页机制");
    expect(sanitizeGeneratedQaTitle("1. Title: Deadlock Prevention!")).toBe("Deadlock Prevention");
    expect(sanitizeGeneratedQaTitle("2) 进程调度算法")).toBe("进程调度算法");
    expect(sanitizeGeneratedQaTitle("3、虚拟内存与分页")).toBe("虚拟内存与分页");
    expect(sanitizeGeneratedQaTitle("3D 打印概论")).toBe("3D 打印概论");
    expect(sanitizeGeneratedQaTitle("5G 网络原理")).toBe("5G 网络原理");
    expect(sanitizeGeneratedQaTitle("2026年课程安排")).toBe("2026年课程安排");
    expect(sanitizeGeneratedQaTitle("3.14 数值积分方法")).toBe("3.14 数值积分方法");
    expect(sanitizeGeneratedQaTitle("   \n  ")).toBeUndefined();
    expect(sanitizeGeneratedQaTitle("甲".repeat(80))).toHaveLength(48);
  });

  it("generates a concise title and reports token usage via Pi model", async () => {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxText("《进程与资源分配》")], {
        stopReason: "stop",
      }),
    ]);

    const generator = createPiCourseQaTitleGenerator({ models, model: faux.getModel() });
    let recordedUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;
    const title = await generator({
      question: "请详细解释操作系统中进程的概念以及它和资源分配之间的关系？",
      answer: "进程是操作系统进行资源分配的基本单位。",
      onUsage: (usage) => {
        recordedUsage = usage;
      },
    });

    expect(title).toBe("进程与资源分配");
    expect(recordedUsage).toBeDefined();
    expect(recordedUsage!.promptTokens).toBeGreaterThan(0);
    expect(recordedUsage!.completionTokens).toBeGreaterThan(0);
    expect(recordedUsage!.totalTokens).toBe(recordedUsage!.promptTokens + recordedUsage!.completionTokens);
  });

  it("does not overwrite existing titles in teacher or student session services", async () => {
    const root = await makeTempDir("course-qa-rename-service-");
    const teacherSessions = new SessionService(root);
    const s1 = await teacherSessions.create("course-1", "release-1");
    await teacherSessions.renameIfUntitled("course-1", s1.id, "AI 标题");
    expect((await teacherSessions.get("course-1", s1.id)).title).toBe("AI 标题");

    await teacherSessions.rename("course-1", s1.id, "手动标题");
    await teacherSessions.renameIfUntitled("course-1", s1.id, "另一个 AI 标题");
    expect((await teacherSessions.get("course-1", s1.id)).title).toBe("手动标题");

    const studentSessions = new StudentSessionService(root);
    const s2 = await studentSessions.create("user-1", "course-1", "release-1");
    await studentSessions.renameIfUntitled("user-1", "course-1", s2.id, "学生 AI 标题");
    expect((await studentSessions.get("user-1", "course-1", s2.id)).title).toBe("学生 AI 标题");

    await studentSessions.rename("user-1", "course-1", s2.id, "学生手动标题");
    await studentSessions.renameIfUntitled("user-1", "course-1", s2.id, "覆盖尝试");
    expect((await studentSessions.get("user-1", "course-1", s2.id)).title).toBe("学生手动标题");
  });

  it("auto-renames untitled teacher QA sessions once and ignores title failures", async () => {
    const root = await makeTempDir("course-qa-teacher-auto-rename-");
    const { course } = await seedPublishedCourse(root);
    const titleGenerator = vi.fn<NonNullable<Parameters<typeof createServer>[0]["qaSessionTitleGenerator"]>>()
      .mockResolvedValueOnce("进程核心概念解析")
      .mockRejectedValueOnce(new Error("title model unavailable"));

    const app = await createServer({
      workspaceRoot: root,
      courseQaAgentFactory: fakeQaAgent,
      qaSessionTitleGenerator: titleGenerator,
    });

    try {
      const s1 = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };
      const firstStream = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/qa/sessions/${s1.id}/messages/stream`,
        payload: { question: "请详细介绍一下操作系统中的进程概念" },
      });
      expect(firstStream.statusCode).toBe(200);
      expect(firstStream.body).toContain("event: final");
      expect(firstStream.body).toContain("event: session_title");
      expect(firstStream.body).toContain('"title":"进程核心概念解析"');

      // Second turn on the already-titled session must not invoke the title generator again
      const secondStream = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/qa/sessions/${s1.id}/messages/stream`,
        payload: { question: "那线程呢？" },
      });
      expect(secondStream.statusCode).toBe(200);
      expect(titleGenerator).toHaveBeenCalledTimes(1);

      const list1 = (await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions` })).json() as Array<{ id: string; summary: string }>;
      expect(list1.find((item) => item.id === s1.id)?.summary).toBe("进程核心概念解析");

      // Failure in title generator on turn 1 must still save the QA turn cleanly and NOT retry on turn 2
      const s2 = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };
      const fallbackStream = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/qa/sessions/${s2.id}/messages/stream`,
        payload: { question: "什么是死锁？" },
      });
      expect(fallbackStream.statusCode).toBe(200);
      expect(fallbackStream.body).toContain("event: final");
      const s2SecondTurn = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/qa/sessions/${s2.id}/messages/stream`,
        payload: { question: "死锁怎么预防？" },
      });
      expect(s2SecondTurn.statusCode).toBe(200);
      expect(titleGenerator).toHaveBeenCalledTimes(2);
      const list2 = (await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions` })).json() as Array<{ id: string; summary: string }>;
      expect(list2.find((item) => item.id === s2.id)?.summary).toBe("什么是死锁？");

      // Manually named session is never overwritten
      const s3 = (await app.inject({ method: "POST", url: `/api/courses/${course.id}/qa/sessions` })).json() as { id: string };
      await app.inject({ method: "PATCH", url: `/api/courses/${course.id}/qa/sessions/${s3.id}`, payload: { title: "期中复习" } });
      await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/qa/sessions/${s3.id}/messages/stream`,
        payload: { question: "什么是进程？" },
      });
      expect(titleGenerator).toHaveBeenCalledTimes(2);
      const list3 = (await app.inject({ method: "GET", url: `/api/courses/${course.id}/qa/sessions` })).json() as Array<{ id: string; summary: string }>;
      expect(list3.find((item) => item.id === s3.id)?.summary).toBe("期中复习");
    } finally {
      await app.close();
    }
  });

  it("auto-renames student QA sessions, tracks title token usage, and preserves manual titles", async () => {
    const root = await makeTempDir("course-qa-student-auto-rename-");
    const { course } = await seedPublishedCourse(root);
    const titleGenerator = vi.fn<NonNullable<Parameters<typeof createStudentServer>[0]["qaSessionTitleGenerator"]>>(
      async ({ onUsage }) => {
        onUsage?.({ promptTokens: 25, completionTokens: 10, totalTokens: 35 });
        return "进程定义与资源分配";
      },
    );

    const server = await createStudentServer({
      config: loadStudentServerConfig({ STUDENT_WORKSPACE_ROOT: root }),
      courseQaAgentFactory: fakeQaAgent,
      qaSessionTitleGenerator: titleGenerator,
    });

    try {
      const teacher = await server.auth.createInitialTeacher({
        username: "admin",
        password: "Password123",
        displayName: "张老师",
      });
      const stu = await server.accounts.createStudent({
        username: "stu01",
        displayName: "李华",
        password: "Password123",
        courseIds: [course.id],
        grantedBy: teacher.user.id,
      });
      const login = await server.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "stu01", password: "Password123" },
      });
      const cookie = login.headers["set-cookie"] as string;

      const created = await server.app.inject({
        method: "POST",
        url: `/api/student/courses/${course.id}/sessions`,
        headers: { cookie },
      });
      const sessionId = created.json().id as string;

      const askRes = await server.app.inject({
        method: "POST",
        url: `/api/student/courses/${course.id}/sessions/${sessionId}/ask`,
        headers: { cookie },
        payload: { question: "什么是进程？请结合课程资料说明。" },
      });
      expect(askRes.statusCode).toBe(200);
      expect(askRes.body).toContain("进程定义与资源分配");

      const sessionsRes = await server.app.inject({
        method: "GET",
        url: `/api/student/courses/${course.id}/sessions`,
        headers: { cookie },
      });
      expect(sessionsRes.json().sessions).toEqual([
        expect.objectContaining({ id: sessionId, summary: "进程定义与资源分配", title: "进程定义与资源分配" }),
      ]);

      // Second turn must not re-trigger title generator
      await server.app.inject({
        method: "POST",
        url: `/api/student/courses/${course.id}/sessions/${sessionId}/ask`,
        headers: { cookie },
        payload: { question: "再解释一下调度单位" },
      });
      expect(titleGenerator).toHaveBeenCalledTimes(1);

      // Token usage ledger includes QA tokens (100) + title generation tokens (35) on first turn + 100 on second turn
      const dashboard = server.quotas.getAdminDashboard([course.id]);
      const studentRow = dashboard.studentUsage.find((row) => row.userId === stu.user.id);
      expect(studentRow?.totalTokens).toBe(235);
    } finally {
      await server.close();
    }
  });

  it("emits final without waiting for title generation and rejects student cancel once committed", async () => {
    const root = await makeTempDir("course-qa-student-cancel-boundary-");
    const { course } = await seedPublishedCourse(root);
    let titleStarted!: () => void;
    const titleStartedPromise = new Promise<void>((resolve) => { titleStarted = resolve; });
    let releaseTitle!: (title: string) => void;
    const titlePending = new Promise<string>((resolve) => { releaseTitle = resolve; });

    const server = await createStudentServer({
      config: loadStudentServerConfig({ STUDENT_WORKSPACE_ROOT: root }),
      courseQaAgentFactory: fakeQaAgent,
      qaSessionTitleGenerator: async () => {
        titleStarted();
        return titlePending;
      },
    });

    try {
      const teacher = await server.auth.createInitialTeacher({
        username: "admin",
        password: "Password123",
        displayName: "张老师",
      });
      const stu = await server.accounts.createStudent({
        username: "stu02",
        displayName: "王强",
        password: "Password123",
        courseIds: [course.id],
        grantedBy: teacher.user.id,
      });
      const login = await server.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "stu02", password: "Password123" },
      });
      const cookie = login.headers["set-cookie"] as string;
      const address = await server.app.listen({ host: "127.0.0.1", port: 0 });

      const created = await server.app.inject({
        method: "POST",
        url: `/api/student/courses/${course.id}/sessions`,
        headers: { cookie },
      });
      const sessionId = created.json().id as string;

      const askRes = await fetch(`${address}/api/student/courses/${course.id}/sessions/${sessionId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ question: "什么是进程？" }),
      });
      const runId = askRes.headers.get("x-agent-run-id");
      expect(runId).toBeTruthy();

      const reader = askRes.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      await titleStartedPromise;
      while (!received.includes("event: final")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
      // Final answer arrived immediately before title generation completed
      expect(received).toContain("event: final");
      expect(received).not.toContain("event: session_title");

      // Cancelling during post-commit title generation must report cancelled: false
      const cancelRes = await fetch(`${address}/api/student/agent-runs/${runId}/cancel`, {
        method: "POST",
        headers: { cookie },
      });
      expect(cancelRes.status).toBe(404);
      expect(await cancelRes.json()).toEqual({ cancelled: false });

      releaseTitle("进程概念说明");
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
      expect(received).toContain("event: session_title");
      expect(received).toContain("进程概念说明");
      expect(server.quotas.getStudentQuotaSummary(stu.user.id, course.id).dailyUsed).toBe(1);
    } finally {
      releaseTitle("进程概念说明");
      await server.close();
    }
  });

  it("refunds student quota and skips title/persistence when cancelled before answer completes", async () => {
    const root = await makeTempDir("course-qa-student-cancel-before-");
    const { course } = await seedPublishedCourse(root);
    let answerStarted!: () => void;
    const answerStartedPromise = new Promise<void>((resolve) => { answerStarted = resolve; });
    const titleGenerator = vi.fn(async () => "不应生成");

    const server = await createStudentServer({
      config: loadStudentServerConfig({ STUDENT_WORKSPACE_ROOT: root }),
      courseQaAgentFactory: () => ({
        answer: async (_q, _onEvent, signal) => {
          answerStarted();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
          throw new Error("unreachable");
        },
      }),
      qaSessionTitleGenerator: titleGenerator,
    });

    try {
      const teacher = await server.auth.createInitialTeacher({
        username: "admin",
        password: "Password123",
        displayName: "张老师",
      });
      const stu = await server.accounts.createStudent({
        username: "stu03",
        displayName: "赵敏",
        password: "Password123",
        courseIds: [course.id],
        grantedBy: teacher.user.id,
      });
      const login = await server.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "stu03", password: "Password123" },
      });
      const cookie = login.headers["set-cookie"] as string;
      const address = await server.app.listen({ host: "127.0.0.1", port: 0 });
      const created = await server.app.inject({
        method: "POST",
        url: `/api/student/courses/${course.id}/sessions`,
        headers: { cookie },
      });
      const sessionId = created.json().id as string;

      const askPromise = fetch(`${address}/api/student/courses/${course.id}/sessions/${sessionId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ question: "取消测试" }),
      });
      await answerStartedPromise;
      const askRes = await askPromise;
      const runId = askRes.headers.get("x-agent-run-id")!;
      const cancelRes = await fetch(`${address}/api/student/agent-runs/${runId}/cancel`, {
        method: "POST",
        headers: { cookie },
      });
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ cancelled: true });

      const bodyText = await askRes.text();
      expect(bodyText).not.toContain("event: final");
      expect(titleGenerator).not.toHaveBeenCalled();
      expect(server.quotas.getStudentQuotaSummary(stu.user.id, course.id).dailyUsed).toBe(0);
    } finally {
      await server.close();
    }
  });
});
