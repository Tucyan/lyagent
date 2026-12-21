import { stat } from "node:fs/promises";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { GradingAgentBuilder } from "../../../src/api/grading-routes.js";
import { createServer } from "../../../src/api/server.js";
import { GradingBatchService } from "../../../src/services/grading-batch-service.js";
import { setup, uploadReport, multipartWithAssets } from "../../support/grading-api.js";

describe("grading API", () => {
  it("persists, resumes, and idempotently commits a batch upload draft", async () => {
    const grader: GradingAgentBuilder = () => ({
      async run() { return { kind: "reply", reply: "ready" }; },
    });
    const { app, assignmentId, root } = await setup(grader);
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/batch-uploads",
      payload: {
        title: "可恢复批次",
        assignmentId,
        rubricVersion: 1,
        concurrency: 2,
        items: [{ filename: "20260001_张晓明_校园AI报告.md" }],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json();
    const uploaded = await app.inject({
      method: "PUT",
      url: `/api/grading/batch-uploads/${draft.id}/items/${draft.items[0].id}/file`,
      headers: { "content-type": "multipart/form-data; boundary=draft" },
      payload: multipartWithAssets("draft", {
        assetManifest: "[]",
      }, {
        filename: "20260001_张晓明_校园AI报告.md",
        bytes: Buffer.from("# 校园 AI 报告\n\n正文"),
      }, []),
    });
    expect(uploaded.statusCode, uploaded.body).toBe(202);
    let detail: any;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      detail = (await app.inject({ method: "GET", url: `/api/grading/batch-uploads/${draft.id}` })).json();
      if (detail.items[0].status === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(detail.items[0]).toMatchObject({ status: "ready", studentNumber: "20260001" });
    const committed = await app.inject({ method: "POST", url: `/api/grading/batch-uploads/${draft.id}/commit` });
    expect(committed.statusCode, committed.body).toBe(201);
    const repeated = await app.inject({ method: "POST", url: `/api/grading/batch-uploads/${draft.id}/commit` });
    expect(repeated.statusCode, repeated.body).toBe(201);
    expect(repeated.json().id).toBe(committed.json().id);
    await app.close();

    const recover = vi.spyOn(GradingBatchService.prototype, "recover");
    try {
      const reopened = await createServer({ workspaceRoot: root });
      try {
        // Startup recovery rebuilds the existing batch's summary on disk.
        await recover.mock.results[0]?.value;
        const restored = await reopened.inject({ method: "GET", url: `/api/grading/batch-uploads/${draft.id}` });
        expect(restored.statusCode, restored.body).toBe(200);
        expect(restored.json()).toMatchObject({ status: "committed", committedBatchId: committed.json().id });
      } finally {
        await reopened.close();
      }
    } finally {
      recover.mockRestore();
    }
  });

  it("returns 409 GRADING_BATCH_DUPLICATE_STUDENT when committing a batch upload with duplicate studentNumber", async () => {
    const grader: GradingAgentBuilder = () => ({
      async run() { return { kind: "reply", reply: "ready" }; },
    });
    const { app, assignmentId } = await setup(grader);
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/batch-uploads",
      payload: {
        title: "重复学号批次",
        assignmentId,
        rubricVersion: 1,
        concurrency: 2,
        items: [
          { filename: "20260001_张晓明_a.md" },
          { filename: "20260001_张明_b.md" },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json();
    for (const item of draft.items) {
      const up = await app.inject({
        method: "PUT",
        url: `/api/grading/batch-uploads/${draft.id}/items/${item.id}/file`,
        headers: { "content-type": "multipart/form-data; boundary=dup" },
        payload: multipartWithAssets("dup", { assetManifest: "[]" }, {
          filename: item.filename,
          bytes: Buffer.from("# 报告正文\n"),
        }, []),
      });
      expect(up.statusCode, up.body).toBe(202);
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = (await app.inject({ method: "GET", url: `/api/grading/batch-uploads/${draft.id}` })).json();
      if (current.items.every((item: any) => item.status === "ready")) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/grading/batch-uploads/${draft.id}/commit`,
    });
    expect(commitRes.statusCode, commitRes.body).toBe(409);
    expect(commitRes.json()).toMatchObject({
      code: "GRADING_BATCH_DUPLICATE_STUDENT",
      message: expect.stringContaining("20260001"),
    });
  });

  it("creates a one-report batch through the public API", async () => {
    const grader: GradingAgentBuilder = () => ({
      async run() { return { kind: "reply", reply: "ready" }; },
    });
    const { app, assignmentId } = await setup(grader);
    const session = await uploadReport(app, assignmentId, "20260001_张晓明_同名报告.md", "# 报告", { submissionTitle: "同名报告" });
    expect(session.statusCode, session.body).toBe(201);

    const created = await app.inject({
      method: "POST",
      url: "/api/grading/batches",
      payload: {
        title: "单份批次",
        assignmentId,
        rubricVersion: 1,
        concurrency: 1,
        sessionIds: [session.json().id],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ totalJobs: 1 });

    const invalid = await app.inject({
      method: "POST",
      url: "/api/grading/batches",
      payload: {
        title: "空批次",
        assignmentId,
        rubricVersion: 1,
        concurrency: 1,
        sessionIds: [],
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      code: "VALIDATION_ERROR",
      message: "请求参数无效，请检查标出的字段",
      issues: [{ path: "sessionIds" }],
    });
  });

  it("creates, runs, inspects, and exports a 30-report batch", async () => {
    let asked = false;
    const grader: GradingAgentBuilder = (sessionId, runId, services) => ({
      async run() {
        if (!asked) {
          asked = true;
          return { kind: "question", question: { question: "附件是否为必交项？", options: ["是", "否"] } };
        }
        const currentDraft = await services.results.readDraft(sessionId);
        const stored = await services.results.submitDraft(sessionId, currentDraft?.version ?? 0, {
          schemaVersion: "1.0",
          mode: "additive",
          criteria: [{
            criterionId: "C1",
            selectedLevelId: "L1",
            score: 8,
            reason: "内容达到主要要求",
            evidence: [{ kind: "analysis", observation: "报告有完整正文", rubricBasis: "对应内容质量标准", scoreJustification: "达到良好但仍可完善" }],
            confidence: 0.9,
          }],
          strengths: ["结构清楚"],
          improvements: ["增加细节"],
          warnings: [],
        }, { type: "agent", id: runId });
        return { kind: "draft", draft: stored };
      },
    });
    const { app, assignmentId, root } = await setup(grader);
    const sessionIds: string[] = [];
    for (let index = 1; index <= 30; index += 1) {
      const response = await uploadReport(app, assignmentId, `2026${String(index).padStart(4, "0")}_学生${index}.md`, `# 批量报告${index}\n\n合成正文`, { studentName: `学生${index}`, studentNumber: `2026${String(index).padStart(4, "0")}`, submissionTitle: `批量报告${index}` });
      expect(response.statusCode, response.body).toBe(201);
      sessionIds.push(response.json().id);
    }
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/batches",
      payload: { title: "一班批量报告", assignmentId, rubricVersion: 1, concurrency: 4, sessionIds },
    });
    expect(created.statusCode, created.body).toBe(201);
    const batch = created.json();
    expect(batch).toMatchObject({ status: "draft", totalJobs: 30, concurrency: 4 });
    const reservedDelete = await app.inject({ method: "DELETE", url: `/api/grading/sessions/${sessionIds[0]}` });
    expect(reservedDelete.statusCode, reservedDelete.body).toBe(409);
    const preserved = await app.inject({ method: "GET", url: `/api/grading/sessions/${sessionIds[0]}` });
    expect(preserved.statusCode, preserved.body).toBe(200);
    expect(preserved.json().owningBatchId).toBe(batch.id);
    const listedWithBatch = await app.inject({ method: "GET", url: `/api/grading/sessions?assignmentId=${assignmentId}&rubricVersion=1` });
    expect(listedWithBatch.statusCode).toBe(200);
    expect(listedWithBatch.json().find((item: { id: string }) => item.id === sessionIds[0])?.owningBatchId).toBe(batch.id);
    expect(preserved.json().submission.markdown).toContain("合成正文");
    const reservationDb = new Database(path.join(root, "grading.sqlite"));
    reservationDb.prepare("UPDATE grading_batch_jobs SET status = 'cancelled' WHERE session_id = ?").run(sessionIds[0]);
    reservationDb.close();
    const cancelledReservedDelete = await app.inject({ method: "DELETE", url: `/api/grading/sessions/${sessionIds[0]}` });
    expect(cancelledReservedDelete.statusCode, cancelledReservedDelete.body).toBe(409);
    const cancelledPreserved = await app.inject({ method: "GET", url: `/api/grading/sessions/${sessionIds[0]}` });
    expect(cancelledPreserved.json().submission.markdown).toContain("合成正文");
    const restoreDb = new Database(path.join(root, "grading.sqlite"));
    restoreDb.prepare("UPDATE grading_batch_jobs SET status = 'pending' WHERE session_id = ?").run(sessionIds[0]);
    restoreDb.close();
    const reservedDirectRun = await app.inject({ method: "POST", url: `/api/grading/sessions/${sessionIds[0]}/runs`, payload: { message: "绕过批次直接开始" } });
    expect(reservedDirectRun.statusCode, reservedDirectRun.body).toBe(409);
    expect(reservedDirectRun.json().message).toMatch(/reserved by a batch/i);
    expect((await app.inject({ method: "POST", url: `/api/grading/batches/${batch.id}/start` })).statusCode).toBe(202);
    let detail: Record<string, any> = {};
    for (let attempt = 0; attempt < 400; attempt += 1) {
      detail = (await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}` })).json();
      if (detail.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(detail).toMatchObject({ status: "completed", counts: { waiting_for_teacher: 1, needs_review: 29, failed: 0 } });
    const waitingJob = detail.jobs.find((job: { status: string }) => job.status === "waiting_for_teacher");
    const answered = await app.inject({ method: "POST", url: `/api/grading/batches/${batch.id}/jobs/${waitingJob.id}/answer`, payload: { answer: "否，附件不是必交项" } });
    expect(answered.statusCode, answered.body).toBe(202);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      detail = (await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}` })).json();
      if (detail.counts.needs_review === 30) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(detail).toMatchObject({ status: "completed", counts: { waiting_for_teacher: 0, needs_review: 30, failed: 0 } });
    const confirmJob = detail.jobs.find((job: { status: string }) => job.status === "needs_review");
    expect(confirmJob).toMatchObject({
      score: { earned: 8, possible: 10 },
      confidence: { overall: 0.9 },
      reviewStatus: "needs_review",
      requiresReview: false,
      reviewReasons: [],
      resultVersion: 1,
    });
    const wrongBatchId = `${batch.id.slice(0, -1)}${batch.id.endsWith("0") ? "1" : "0"}`;
    const mismatchedConfirm = await app.inject({
      method: "POST",
      url: `/api/grading/batches/${wrongBatchId}/jobs/${confirmJob.id}/confirm`,
      payload: { expectedVersion: confirmJob.resultVersion, reviewNote: "批次复核确认", acknowledgedReasons: confirmJob.reviewReasons },
    });
    expect(mismatchedConfirm.statusCode).toBe(404);
    const confirmed = await app.inject({
      method: "POST",
      url: `/api/grading/batches/${batch.id}/jobs/${confirmJob.id}/confirm`,
      payload: { expectedVersion: confirmJob.resultVersion, reviewNote: "批次复核确认", acknowledgedReasons: confirmJob.reviewReasons },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    for (const format of ["json", "md"]) {
      const file = await app.inject({ method: "GET", url: `/api/grading/sessions/${confirmJob.sessionId}/export.${format}` });
      expect(file.statusCode, file.body).toBe(200);
      expect(file.headers["content-disposition"]).toBe(`attachment; filename="grading-result-${confirmJob.sessionId}.${format}"`);
      if (format === "json") expect(file.json().result.score).toEqual({ earned: 8, possible: 10 });
      else expect(file.body).toContain("8/10");
    }
    detail = (await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}` })).json();
    expect(detail.counts).toMatchObject({ needs_review: 29, completed: 1 });
    const exported = await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}/export.csv` });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers["content-disposition"]).toContain("batch-grading-summary.csv");
    expect(exported.body.split("\r\n").filter(Boolean)).toHaveLength(31);
    const official = await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}/export.csv?scope=confirmed` });
    expect(official.statusCode, official.body).toBe(200);
    expect(official.headers["content-disposition"]).toContain("batch-grading-confirmed.csv");
    expect(official.body.split("\r\n").filter(Boolean)).toHaveLength(2);
    expect(official.body).toContain("已确认");
    expect(official.body).not.toContain("待复核");
    const summaryAgain = await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}/export.csv` });
    expect(summaryAgain.body).toBe(exported.body);
    const batchConfirmedPreview = await app.inject({
      method: "POST",
      url: "/api/grading/exports/preview",
      payload: {
        scope: { kind: "batch", batchId: batch.id, includeUnconfirmed: false },
        columns: { studentName: true, studentNumber: true, rubricName: true, totalScore: true, possibleScore: true, reviewStatus: true },
      },
    });
    expect(batchConfirmedPreview.statusCode, batchConfirmedPreview.body).toBe(200);
    expect(batchConfirmedPreview.json().headers).toEqual(["学生姓名", "学号", "评分标准", "总分", "满分", "复核状态"]);
    expect(batchConfirmedPreview.json().summary).toMatchObject({
      totalCount: 1,
      confirmedCount: 1,
      needsReviewCount: 0,
      averageScore: 8,
    });
    const batchSummaryPreview = await app.inject({
      method: "POST",
      url: "/api/grading/exports/preview",
      payload: {
        scope: { kind: "batch", batchId: batch.id, includeUnconfirmed: true },
        columns: { studentName: true, studentNumber: true, totalScore: true, possibleScore: true, reviewStatus: true },
      },
    });
    expect(batchSummaryPreview.statusCode, batchSummaryPreview.body).toBe(200);
    const mixed = await app.inject({
      method: "POST",
      url: "/api/grading/exports/csv",
      payload: {
        scope: { kind: "batch", batchId: batch.id, includeUnconfirmed: true },
        columns: { studentNumber: true, reviewStatus: false },
      },
    });
    expect(mixed.statusCode).toBe(200);
    expect(mixed.headers["content-disposition"]).toContain(encodeURIComponent("含未确认成绩"));
    expect(mixed.body).toContain("学号,复核状态");
    expect(mixed.body).toContain(",待复核");
    expect(batchSummaryPreview.json().summary).toMatchObject({
      totalCount: 30,
      confirmedCount: 1,
      needsReviewCount: 29,
      averageScore: 8,
    });
    const studentsList = await app.inject({
      method: "GET",
      url: `/api/grading/exports/students?courseId=${detail.courseId}`,
    });
    expect(studentsList.statusCode, studentsList.body).toBe(200);
    expect(studentsList.json()).toHaveLength(30);
    expect(studentsList.json()[0]).toMatchObject({ confirmedCount: 1, totalCount: 1 });

    // Confirm another job via direct single-session confirm endpoint and verify batch counts stay synced
    const extraReviewJob = detail.jobs.find((j: any) => j.sessionId !== confirmJob.sessionId && j.reviewStatus === "needs_review");
    const extraConfirmRes = await app.inject({
      method: "POST",
      url: `/api/grading/sessions/${extraReviewJob.sessionId}/confirm`,
      payload: { expectedVersion: extraReviewJob.resultVersion, reviewNote: "已通过单份复核确认", acknowledgedReasons: [] },
    });
    expect(extraConfirmRes.statusCode, extraConfirmRes.body).toBe(200);
    const syncedBatchDetail = (await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}` })).json();
    expect(syncedBatchDetail.counts).toMatchObject({ completed: 2, needs_review: 28 });

    const rubricsWithCounts = (await app.inject({ method: "GET", url: `/api/grading/rubrics?courseId=${detail.courseId}` })).json();
    expect(rubricsWithCounts[0]).toMatchObject({ sessionCount: 30, confirmedCount: 2 });
  }, 30_000);

  it("downloads the original uploaded submission and supports batch-confirm for eligible jobs", async () => {
    const grader: GradingAgentBuilder = (_sessionId, _runId, services) => ({
      async run() {
        const stored = await services.results.submitDraft(_sessionId, 0, {
          schemaVersion: "1.0",
          mode: "additive",
          criteria: [{
            criterionId: "C1",
            selectedLevelId: "L1",
            score: 8,
            confidence: 0.95,
            reason: "清晰",
            evidence: [{ kind: "analysis", observation: "完整需求分析", rubricBasis: "对应C1标准", scoreJustification: "达到L1" }],
          }],
          strengths: ["结构清楚"],
          improvements: [],
          warnings: [],
        }, { type: "agent", id: _runId });
        return { kind: "draft", draft: stored };
      },
    });
    const { app, assignmentId, root, courseId } = await setup(grader);
    const createdSession = await uploadReport(app, assignmentId, "20230105_陈七_需求分析报告.md", "# 需求分析\n内容完整", { studentName: "陈七", studentNumber: "20230105", submissionTitle: "需求分析报告" });
    expect(createdSession.statusCode).toBe(201);
    const session = createdSession.json() as { id: string };

    const original = await app.inject({ method: "GET", url: `/api/grading/sessions/${session.id}/original` });
    expect(original.statusCode).toBe(200);
    expect(original.headers["content-disposition"]).toContain("attachment;");
    expect(original.body).toContain("# 需求分析");

    const batchRes = await app.inject({
      method: "POST",
      url: "/api/grading/batches",
      payload: { title: "批量确认测试", assignmentId, rubricVersion: 1, concurrency: 1, sessionIds: [session.id] },
    });
    expect(batchRes.statusCode).toBe(201);
    const batch = batchRes.json() as { id: string };

    await app.inject({ method: "POST", url: `/api/grading/batches/${batch.id}/start`, payload: {} });
    let detail: { status: string; jobs: Array<{ id: string; resultVersion: number; reviewStatus?: string }> } = { status: "running", jobs: [] };
    for (let i = 0; i < 40; i += 1) {
      detail = (await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}` })).json();
      if (detail.status === "completed") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(detail.jobs[0]?.reviewStatus).toBe("needs_review");

    const { id: jobId, resultVersion } = detail.jobs[0]!;
    const staleConfirm = await app.inject({
      method: "POST",
      url: `/api/grading/batches/${batch.id}/jobs/batch-confirm`,
      payload: { jobs: [{ jobId, expectedVersion: resultVersion + 1 }] },
    });
    expect(staleConfirm.statusCode, staleConfirm.body).toBe(200);
    expect(staleConfirm.json()).toMatchObject({ confirmedCount: 0, skipped: [{ jobId, reason: "RESULT_CHANGED" }] });

    const batchConfirm = await app.inject({
      method: "POST",
      url: `/api/grading/batches/${batch.id}/jobs/batch-confirm`,
      payload: { jobs: [{ jobId, expectedVersion: resultVersion }], reviewNote: "教师在批次列表批量确认" },
    });
    expect(batchConfirm.statusCode, batchConfirm.body).toBe(200);
    expect(batchConfirm.json()).toMatchObject({ confirmedCount: 1, skippedCount: 0 });

    const confirmedDetail = (await app.inject({ method: "GET", url: `/api/grading/batches/${batch.id}` })).json() as {
      jobs: Array<{ reviewStatus?: string }>;
    };
    expect(confirmedDetail.jobs[0]?.reviewStatus).toBe("confirmed");
    const summaryDir = path.join(root, "batch-grading", batch.id);
    expect((await stat(path.join(summaryDir, "summary.csv"))).isFile()).toBe(true);
    expect((await app.inject({ method: "DELETE", url: `/api/courses/${courseId}` })).statusCode).toBe(204);
    await expect(stat(summaryDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
