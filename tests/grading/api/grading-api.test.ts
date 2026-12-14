import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PiAssignmentGrader } from "../../../src/agents/assignment-grader/agent.js";
import type { GradingAgentBuilder } from "../../../src/api/grading-routes.js";
import {
  ConversionUnavailableError,
  type ConversionTaskStatus,
  type DocumentConversionClient,
} from "../../../src/services/document-conversion-client.js";
import { LocalDocumentConversionClient } from "../../../src/services/local-conversion-client.js";
import { setup, rubric, uploadReport, multipartWithAssets, waitForConversionStatus } from "../../support/grading-api.js";

describe("grading API", () => {
  it("returns the active title retry state before the naming model finishes", async () => {
    let attempt = 0;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const titleFactory: GradingAgentBuilder = (sessionId, _runId, services) => ({
      async run() {
        attempt += 1;
        if (attempt === 1) throw new Error("synthetic first failure");
        await waiting;
        await services.sessions.resolveSubmissionTitle(sessionId, "重试成功作业");
        return { kind: "title" as const, title: "重试成功作业" };
      },
    });
    const { app, assignmentId } = await setup(undefined, undefined, undefined, titleFactory);
    const created = await uploadReport(app, assignmentId, "report.md", "# 报告");
    expect(created.json()).toMatchObject({ submissionTitleStatus: "failed" });

    const retry = app.inject({
      method: "POST",
      url: `/api/grading/sessions/${created.json().id}/title/retry`,
    });
    const response = await Promise.race([
      retry,
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);

    expect(response).not.toBe("blocked");
    if (response === "blocked") throw new Error("retry response remained blocked");
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json()).toMatchObject({ submissionTitleStatus: "resolving" });

    release();
    for (let index = 0; index < 20; index += 1) {
      const detail = (await app.inject({ method: "GET", url: `/api/grading/sessions/${created.json().id}` })).json();
      if (detail.submissionTitleStatus === "resolved") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });

  it("creates a course-bound Markdown session and supports versioned editing", async () => {
    const { app, assignmentId } = await setup();
    const created = await uploadReport(app, assignmentId, "20260001_张晓明.md", "# AI 与生活\n\n正文", { autoStartAfterConversion: "false" });
    expect(created.statusCode, created.body).toBe(201);
    const session = created.json();
    expect(session).toMatchObject({
      courseId: expect.any(String),
      conversionStatus: "ready",
      gradingStatus: "not_started",
      submissionVersion: 1,
      submissionTitle: "自动识别作业",
      submissionTitleStatus: "resolved",
    });

    const read = await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${session.id}`,
    });
    expect(read.json().submission.markdown).toContain("AI 与生活");
    expect(read.json().rubric).toEqual(rubric);
    const edited = await app.inject({
      method: "PUT",
      url: `/api/grading/sessions/${session.id}/submission`,
      payload: { expectedVersion: 1, markdown: "# 已修订\n\n正文" },
    });
    expect(edited.json().submissionVersion).toBe(2);
    expect(
      (await app.inject({ method: "GET", url: "/api/grading/rubrics" })).json(),
    ).toHaveLength(1);
  });

  it("rejects legacy .doc with an actionable 415 response", async () => {
    const { app, assignmentId } = await setup();
    const response = await uploadReport(app, assignmentId, "report.doc", "legacy");
    expect(response.statusCode, response.body).toBe(415);
    expect(response.json()).toMatchObject({
      code: "UNSUPPORTED_SUBMISSION_TYPE",
    });
    expect(response.json().message).toContain(".docx");
  });

  it.each(["pdf", "docx"])("rejects a %s upload without persisting a session when no converter is configured", async (extension) => {
    const { app, assignmentId, root } = await setup();
    const bytes = extension === "pdf" ? Buffer.from("%PDF-1.7 synthetic") : await readFile(new URL(
      "../../fixtures/single-grading/ai-life-report/20260001_张晓明_生成式AI生活助手报告.docx", import.meta.url,
    ));
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipartWithAssets("x", {
        assignmentId,
        rubricVersion: "1",
        studentName: "Student",
        studentNumber: "20260003",
        submissionTitle: "Report",
      }, { filename: `report.${extension}`, bytes }, []),
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toMatchObject({ code: "CONVERTER_NOT_CONFIGURED" });
    expect(response.body).not.toMatch(/mineru/i);

    const listed = await app.inject({ method: "GET", url: `/api/grading/sessions?assignmentId=${assignmentId}&rubricVersion=1` });
    expect(listed.json()).toEqual([]);
    await expect(stat(path.join(root, "assignments", assignmentId, "submissions"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns 422 for incomplete student identity instead of an internal error", async () => {
    const { app, assignmentId } = await setup();
    const response = await uploadReport(app, assignmentId, "report.md", "# 报告", { studentNumber: "" });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      code: "STUDENT_IDENTITY_FIELDS_REQUIRED",
      issues: [
        { path: "studentName" },
        { path: "studentNumber" },
      ],
    });
  });

  it("returns 503 before locking the submission when no grading model is configured", async () => {
    const { app, assignmentId } = await setup();
    const created = await uploadReport(app, assignmentId, "report.md", "# 报告");
    const session = created.json();
    const response = await app.inject({
      method: "POST",
      url: `/api/grading/sessions/${session.id}/runs`,
      payload: { message: "开始" },
    });
    expect(response.statusCode).toBe(503);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/grading/sessions/${session.id}`,
        })
      ).json().gradingStatus,
    ).toBe("not_started");
    const autoStart = await uploadReport(app, assignmentId, "report.md", "# 报告", { studentName: "李华", studentNumber: "20260002", autoStartAfterConversion: "true" });
    expect(autoStart.statusCode).toBe(503);
    expect(
      (
        await app.inject({ method: "GET", url: "/api/grading/sessions" })
      ).json(),
    ).toHaveLength(1);
  });

  it("streams replayable grading events and exposes the persisted conversation", async () => {
    const grader: PiAssignmentGrader = {
      async run(_request, emit) {
        emit?.({ type: "process_delta", delta: "正在核对评分证据。" });
        emit?.({ type: "model_switch", model: "vision-model", capability: "vision" });
        emit?.({ type: "reply_delta", delta: "已完成核对。" });
        return { kind: "reply", reply: "已完成核对。" };
      },
    };
    const { app, assignmentId } = await setup(() => grader);
    const created = await uploadReport(app, assignmentId, "report.md", "# 报告");
    const session = created.json();
    const runResponse = await app.inject({
      method: "POST",
      url: `/api/grading/sessions/${session.id}/messages`,
      payload: { message: "解释评分" },
    });
    const run = runResponse.json();
    const events = await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${session.id}/runs/${run.id}/events?after=0&follow=true`,
    });
    expect(events.statusCode).toBe(200);
    expect(events.body).toContain("event: process_delta");
    expect(events.body).toContain("event: model_switch");
    expect(events.body).toContain('"capability":"vision"');
    expect(events.body).toContain("event: final");
    const detail = (
      await app.inject({
        method: "GET",
        url: `/api/grading/sessions/${session.id}`,
      })
    ).json();
    expect(detail.conversation.messages.at(-1)).toMatchObject({
      role: "assistant",
      processCollapsed: true,
    });
  });

  it("maps program-owned grading validation failures to 422", async () => {
    const grader: PiAssignmentGrader = {
      async run() {
        return {
          kind: "question",
          question: { question: "请确认", options: ["确认"] },
        };
      },
    };
    const { app, assignmentId } = await setup(() => grader);
    const session = (
      await uploadReport(app, assignmentId, "report.md", "# 报告")
    ).json();
    const run = (
      await app.inject({
        method: "POST",
        url: `/api/grading/sessions/${session.id}/runs`,
        payload: { message: "开始" },
      })
    ).json();
    await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${session.id}/runs/${run.id}/events?after=0&follow=true`,
    });
    const response = await app.inject({
      method: "PUT",
      url: `/api/grading/sessions/${session.id}/draft`,
      payload: {
        expectedVersion: 0,
        note: "人工修订",
        draft: {
          schemaVersion: "1.0",
          mode: "additive",
          criteria: [
            {
              criterionId: "C1",
              score: 25,
              reason: "超出最高分",
              evidence: [
                {
                  kind: "text",
                  path: "submission-v1.md",
                  heading: "报告",
                  startLine: 1,
                  endLine: 1,
                  quote: "# 报告",
                },
              ],
              confidence: 0.9,
            },
          ],
          strengths: [],
          improvements: [],
          warnings: [],
        },
      },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: "GRADING_RESULT_INVALID" });
  });

  it("cancels an active grading run through the public API", async () => {
    const grader: PiAssignmentGrader = {
      async run(_request, _emit, signal) {
        await new Promise<void>((_resolve, reject) =>
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          ),
        );
        return { kind: "reply", reply: "unreachable" };
      },
    };
    const { app, assignmentId } = await setup(() => grader);
    const created = await uploadReport(app, assignmentId, "report.md", "# 报告");
    const session = created.json();
    const run = (
      await app.inject({
        method: "POST",
        url: `/api/grading/sessions/${session.id}/runs`,
        payload: { message: "开始批改" },
      })
    ).json();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const cancelled = await app.inject({
      method: "POST",
      url: `/api/agent-runs/${run.id}/cancel`,
    });

    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ cancelled: true });
    const events = await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${session.id}/runs/${run.id}/events?after=0&follow=false`,
    });
    expect(events.body).toContain("event: cancelled");
    const retry = await app.inject({
      method: "POST",
      url: `/api/grading/sessions/${session.id}/runs`,
      payload: { message: "重试批改" },
    });
    expect(retry.statusCode, retry.body).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await app.inject({
      method: "POST",
      url: `/api/agent-runs/${retry.json().id}/cancel`,
    });
    const revision = await app.inject({
      method: "POST",
      url: `/api/grading/sessions/${session.id}/revisions`,
    });
    expect(revision.statusCode, revision.body).toBe(201);
    expect(revision.json()).toMatchObject({
      gradingStatus: "not_started",
      studentNumber: "20260001",
    });
  });

  it("exposes safe retryable converter outages and rejects retry for terminal parse failures", async () => {
    const unavailableClient: DocumentConversionClient = {
      health: async () => ({}),
      submit: async () => {
        throw new ConversionUnavailableError("private socket detail");
      },
      status: async (): Promise<ConversionTaskStatus> => ({ status: "running" }),
      result: async () => ({ kind: "archive", bytes: new Uint8Array() }),
    };
    const unavailableSetup = await setup(undefined, unavailableClient, {
      maxAttempts: 1,
      retryDelaysMs: [],
    });
    const unavailableCreated = await uploadReport(unavailableSetup.app, unavailableSetup.assignmentId, "report.pdf", "%PDF-1.7 synthetic", { studentName: "Student", studentNumber: "20260020", submissionTitle: "Report" });
    const unavailable = await waitForConversionStatus(
      unavailableSetup.app,
      unavailableCreated.json().id,
      "conversion_failed",
    );
    expect(unavailable).toMatchObject({
      conversionAttemptCount: 1,
      conversionError: { code: "CONVERTER_UNAVAILABLE", retryable: true },
    });
    expect(JSON.stringify(unavailable)).not.toContain("private socket detail");
    expect(
      (
        await unavailableSetup.app.inject({
          method: "POST",
          url: `/api/grading/sessions/${unavailable.id}/conversion/retry`,
        })
      ).statusCode,
    ).toBe(202);
    await waitForConversionStatus(unavailableSetup.app, unavailable.id, "conversion_failed");
    expect((await unavailableSetup.app.inject({ method: "DELETE", url: `/api/grading/sessions/${unavailable.id}` })).statusCode).toBe(204);
    await unavailableSetup.app.close();

    const failedClient: DocumentConversionClient = {
      health: async () => ({}),
      submit: async () => ({ taskId: "failed-task" }),
      status: async (): Promise<ConversionTaskStatus> => ({
        status: "failed",
        error: "private parser detail",
      }),
      result: async () => ({ kind: "archive", bytes: new Uint8Array() }),
    };
    const failedSetup = await setup(undefined, failedClient);
    const failedCreated = await uploadReport(failedSetup.app, failedSetup.assignmentId, "report.pdf", "%PDF-1.7 synthetic", { studentName: "Student", studentNumber: "20260021", submissionTitle: "Report" });
    const failed = await waitForConversionStatus(
      failedSetup.app,
      failedCreated.json().id,
      "conversion_failed",
    );
    expect(failed.conversionError).toMatchObject({
      code: "CONVERSION_FAILED",
      retryable: false,
    });
    expect(JSON.stringify(failed)).not.toContain("private parser detail");
    expect(
      (
        await failedSetup.app.inject({
          method: "POST",
          url: `/api/grading/sessions/${failed.id}/conversion/retry`,
        })
      ).statusCode,
    ).toBe(409);
  });

  it("filters exact rubrics and renames and deletes grading sessions", async () => {
    const { app, assignmentId } = await setup();
    const session = (
      await uploadReport(app, assignmentId, "report.md", "# 报告", { submissionTitle: "手填选题" })
    ).json();
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/grading/sessions?assignmentId=${assignmentId}&rubricVersion=1`,
        })
      ).json(),
    ).toHaveLength(1);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/grading/sessions?assignmentId=${assignmentId}&rubricVersion=2`,
        })
      ).json(),
    ).toHaveLength(0);
    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/grading/sessions/${session.id}`,
      payload: { title: "选题报告批改" },
    });
    expect(renamed.json()).toMatchObject({
      title: "选题报告批改",
      submissionTitle: "手填选题",
    });
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/grading/sessions/${session.id}`,
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/grading/sessions/${session.id}`,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("serves a configurable CSV export for an exact frozen rubric and rejects empty columns cleanly", async () => {
    const { app, assignmentId } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/exports/csv",
      payload: {
        scope: { kind: "rubric", assignmentId, rubricVersion: 1 },
        columns: { studentName: true, totalScore: true },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toContain("text/csv");
    expect(response.headers["content-disposition"]).toContain(
      "grading-results.csv",
    );
    expect(response.body).toBe("\ufeff学生姓名,总分\r\n");

    const invalid = await app.inject({
      method: "POST",
      url: "/api/grading/exports/preview",
      payload: {
        scope: { kind: "rubric", assignmentId, rubricVersion: 1 },
        columns: {},
      },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("exposes originalExtension on session detail and serves inline PDF preview with sandbox CSP while keeping attachment download default", async () => {
    const { app, assignmentId } = await setup(undefined, new LocalDocumentConversionClient());
    const pdfBytes = await readFile(
      path.resolve("tests/fixtures/single-grading/ai-life-report/20260001_张晓明_生成式AI生活助手报告.pdf"),
    );
    const boundary = "----vitest-inline-original";
    const body = multipartWithAssets(
      boundary,
      {
        assignmentId,
        rubricVersion: "1",
        studentName: "张晓明",
        studentNumber: "20260001",
        submissionTitle: "PDF 原件测试",
        autoStartAfterConversion: "false",
      },
      { filename: "20260001_张晓明_报告.pdf", bytes: pdfBytes },
      [],
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(created.statusCode, created.body).toBe(201);
    const session = created.json() as { id: string };
    const ready = await waitForConversionStatus(app, session.id, "ready");
    expect(ready).toMatchObject({
      originalFilename: "20260001_张晓明_报告.pdf",
      originalExtension: ".pdf",
    });

    const download = await app.inject({ method: "GET", url: `/api/grading/sessions/${session.id}/original` });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-disposition"]).toContain("attachment;");
    expect(download.headers["content-type"]).toContain("application/octet-stream");

    const inline = await app.inject({ method: "GET", url: `/api/grading/sessions/${session.id}/original?inline=1` });
    expect(inline.statusCode).toBe(200);
    expect(inline.headers["content-disposition"]).toContain("inline;");
    expect(inline.headers["content-type"]).toContain("application/pdf");
    expect(inline.headers["x-content-type-options"]).toBe("nosniff");
    expect(inline.headers["content-security-policy"]).toBe("sandbox");

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const mdBoundary = "----asset-nosniff";
    const mdSessionRes = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": `multipart/form-data; boundary=${mdBoundary}` },
      payload: multipartWithAssets(
        mdBoundary,
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "李四",
          studentNumber: "20260002",
          submissionTitle: "带图报告",
          autoStartAfterConversion: "false",
          assetManifest: JSON.stringify(["assets/diagram.png"]),
        },
        { filename: "report.md", bytes: Buffer.from("# 报告\n\n![图](assets/diagram.png)\n") },
        [{ filename: "diagram.png", bytes: pngBytes }],
      ),
    });
    expect(mdSessionRes.statusCode, mdSessionRes.body).toBe(201);
    const mdSession = mdSessionRes.json() as { id: string };
    const assetRes = await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${mdSession.id}/assets/diagram.png`,
    });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.headers["x-content-type-options"]).toBe("nosniff");

  });
});
