import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PiAssignmentGrader } from "../src/agents/assignment-grader/agent.js";
import type { GradingAgentBuilder } from "../src/api/grading-routes.js";
import { createServer } from "../src/api/server.js";
import { SafeFilesystem } from "../src/core/safe-filesystem.js";
import type { Rubric } from "../src/schemas/rubric.js";
import {
  ConversionUnavailableError,
  type ConversionTaskStatus,
  type DocumentConversionClient,
} from "../src/services/document-conversion-client.js";
import { GradingBatchService } from "../src/services/grading-batch-service.js";
import { LocalDocumentConversionClient } from "../src/services/local-conversion-client.js";
import type { SubmissionConversionOptions } from "../src/services/submission-conversion-service.js";

const roots: string[] = [];
afterEach(async () =>
  Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  ),
);

const rubric: Rubric = {
  schemaVersion: "1.0",
  mode: "additive",
  totalScore: 10,
  partialCreditAllowed: true,
  criteria: [
    {
      id: "C1",
      name: "内容",
      maxScore: 10,
      description: "内容质量",
      scorePolicy: "range",
      evidenceRequired: true,
      levels: [
        { id: "L1", minScore: 5, maxScore: 10, condition: "完整" },
        { id: "L0", minScore: 0, maxScore: 4.99, condition: "缺失" },
      ],
    },
  ],
};

describe("grading API", () => {
  it("preserves the rubric and submission while a grading session references a frozen version", async () => {
    const { app, assignmentId } = await setup();
    const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
    try {
      const created = await uploadForRubricDeletionTest(app, assignmentId);
      expect(created.statusCode, created.body).toBe(201);
      const sessionUrl = `/api/grading/sessions/${created.json().id}`;
      const frozen = await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` });
      expect(frozen.statusCode, frozen.body).toBe(200);

      await expectRubricDeletionConflict(app, rubricUrl);
      const preserved = await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` });
      expect(preserved.body).toBe(frozen.body);
      const detail = await app.inject({ method: "GET", url: sessionUrl });
      expect(detail.json().submission.markdown).toContain("合成报告");

      expect((await app.inject({ method: "DELETE", url: sessionUrl })).statusCode).toBe(204);
      expect((await app.inject({ method: "DELETE", url: rubricUrl })).statusCode).toBe(204);
    } finally {
      await app.close();
    }
  });

  it("preserves a rubric that is referenced by a batch with no remaining member rows", async () => {
    const { app, assignmentId, courseId, root } = await setup();
    const db = new Database(path.join(root, "grading.sqlite"));
    try {
      const batchId = randomUUID();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO grading_batches
         (id, course_id, title, assignment_id, rubric_version, status, concurrency, created_at, updated_at)
         VALUES (?, ?, '历史批次', ?, 1, 'completed', 1, ?, ?)`,
      ).run(batchId, courseId, assignmentId, now, now);

      const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
      await expectRubricDeletionConflict(app, rubricUrl);
      expect((await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: `/api/courses/${courseId}` })).statusCode).toBe(204);
      expect((await app.inject({ method: "GET", url: rubricUrl })).statusCode).toBe(404);
      expect(db.prepare("SELECT id FROM grading_batches WHERE id = ?").get(batchId)).toBeUndefined();
    } finally {
      db.close();
      await app.close();
    }
  });

  it("preserves the rubric while an unsubmitted batch upload draft references it", async () => {
    const { app, assignmentId } = await setup();
    const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
    try {
      const upload = await createUploadForRubricDeletionTest(app, assignmentId);
      expect(upload.statusCode, upload.body).toBe(201);

      await expectRubricDeletionConflict(app, rubricUrl);
      expect((await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: `/api/grading/batch-uploads/${upload.json().id}` })).statusCode).toBe(200);
      expect((await app.inject({ method: "DELETE", url: rubricUrl })).statusCode).toBe(204);
    } finally {
      await app.close();
    }
  });

  it("rejects rubric deletion while a first grading session is writing its submission", async () => {
    const { app, assignmentId } = await setup();
    const { reachedCopy, resumeCopy, copy } = pauseSubmissionCopy();
    const upload = uploadForRubricDeletionTest(app, assignmentId);
    try {
      await Promise.race([reachedCopy.promise, upload.then((response) => { throw new Error(response.body); })]);
      const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
      const deleted = await app.inject({ method: "DELETE", url: rubricUrl });
      expect(deleted.statusCode, deleted.body).toBe(409);
      resumeCopy.resolve();
      const created = await upload;
      expect(created.statusCode, created.body).toBe(201);
      expect((await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` })).statusCode).toBe(200);
    } finally {
      resumeCopy.resolve();
      await upload;
      copy.mockRestore();
      await app.close();
    }
  });

  it("preserves the rubric while a revision finishes after its source session is deleted", async () => {
    const { app, assignmentId } = await setup(() => ({
      async run() { return { kind: "reply", reply: "合成回复" }; },
    }));
    try {
      const source = await uploadForRubricDeletionTest(app, assignmentId);
      expect(source.statusCode, source.body).toBe(201);
      const sessionUrl = `/api/grading/sessions/${source.json().id}`;
      const run = await app.inject({ method: "POST", url: `${sessionUrl}/runs`, payload: { message: "开始" } });
      expect(run.statusCode, run.body).toBe(202);
      await app.inject({ method: "GET", url: `${sessionUrl}/runs/${run.json().id}/events?follow=true` });

      const { reachedCopy, resumeCopy, copy } = pauseSubmissionCopy();
      const revision = Promise.resolve(app.inject({ method: "POST", url: `${sessionUrl}/revisions` }));
      try {
        await Promise.race([reachedCopy.promise, revision.then((response) => { throw new Error(response.body); })]);
        const removedSource = await app.inject({ method: "DELETE", url: sessionUrl });
        expect(removedSource.statusCode, removedSource.body).toBe(204);
        const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
        const removedRubric = await app.inject({ method: "DELETE", url: rubricUrl });
        expect(removedRubric.statusCode, removedRubric.body).toBe(409);
        resumeCopy.resolve();
        const created = await revision;
        expect(created.statusCode, created.body).toBe(201);
        expect((await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` })).statusCode).toBe(200);
      } finally {
        resumeCopy.resolve();
        await revision;
        copy.mockRestore();
      }
    } finally {
      await app.close();
    }
  });

  it("rejects a batch upload draft while its rubric is being deleted and after deletion", async () => {
    const { app, assignmentId } = await setup();
    const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
    const reachedRemoval = createGate();
    const resumeRemoval = createGate();
    const removeDirectory = SafeFilesystem.prototype.removeDirectory;
    const removal = vi.spyOn(SafeFilesystem.prototype, "removeDirectory").mockImplementationOnce(async function (this: SafeFilesystem, ...args) {
      reachedRemoval.resolve();
      await resumeRemoval.promise;
      return removeDirectory.apply(this, args);
    });
    const deletion = Promise.resolve(app.inject({ method: "DELETE", url: rubricUrl }));
    try {
      await Promise.race([reachedRemoval.promise, deletion.then((response) => { throw new Error(response.body); })]);
      const concurrentUpload = await createUploadForRubricDeletionTest(app, assignmentId);
      expect(concurrentUpload.statusCode, concurrentUpload.body).toBe(409);
      resumeRemoval.resolve();
      expect((await deletion).statusCode).toBe(204);
      const staleUpload = await createUploadForRubricDeletionTest(app, assignmentId);
      expect(staleUpload.statusCode, staleUpload.body).toBe(404);
    } finally {
      resumeRemoval.resolve();
      await deletion;
      removal.mockRestore();
      await app.close();
    }
  });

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
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=title-retry" },
      payload: multipart("title-retry", {
        assignmentId,
        rubricVersion: "1",
        studentName: "张晓明",
        studentNumber: "20260001",
      }, "report.md", "# 报告"),
    });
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
    await app.close();
  });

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
    try {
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
    } finally {
      await app.close();
    }
  });

  it("uploads a Markdown report with nested image assets and a manifest", async () => {
    const { app, assignmentId } = await setup();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=assets" },
      payload: multipartWithAssets("assets", {
        assignmentId,
        rubricVersion: "1",
        studentName: "",
        studentNumber: "",
        submissionTitle: "共享图片报告",
        assetManifest: JSON.stringify(["assets/charts/chart.png"]),
      }, {
        filename: "20260001_张晓明_共享图片报告.md",
        bytes: Buffer.from("# 报告\n\n![图表](assets/charts/chart.png)\n"),
      }, [{ filename: "chart.png", bytes: png }]),
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({ studentName: "张晓明", studentNumber: "20260001" });
    const asset = await app.inject({
      method: "GET",
      url: `/api/grading/sessions/${response.json().id}/assets/charts/chart.png`,
    });
    expect(asset.statusCode, asset.body).toBe(200);
    expect(asset.rawPayload).toEqual(png);
    await app.close();
  });

  it("rejects a batch multipart upload as soon as report and assets exceed 50 MiB total", async () => {
    const { app, assignmentId } = await setup();
    const draft = await app.inject({
      method: "POST",
      url: "/api/grading/batch-uploads",
      payload: {
        title: "超限批次",
        assignmentId,
        rubricVersion: 1,
        concurrency: 1,
        items: [{ filename: "report.md" }],
      },
    });
    const fullFile = Buffer.alloc(10 * 1024 * 1024, 0x61);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fullFile);
    const response = await app.inject({
      method: "PUT",
      url: `/api/grading/batch-uploads/${draft.json().id}/items/${draft.json().items[0].id}/file`,
      headers: { "content-type": "multipart/form-data; boundary=over-limit-batch" },
      payload: multipartWithAssets("over-limit-batch", {
        assetManifest: JSON.stringify(Array.from({ length: 6 }, (_, index) => `assets/${index}.png`)),
      }, {
        filename: "report.md",
        bytes: fullFile,
      }, [
        ...Array.from({ length: 5 }, (_, index) => ({ filename: `${index}.png`, bytes: fullFile })),
        { filename: "last.png", bytes: Buffer.from([0x61]) },
      ]),
    });

    await app.close();
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({ code: "SUBMISSION_ASSET_TOTAL_TOO_LARGE" });
  });

  it("rejects a session multipart upload as soon as report and assets exceed 50 MiB total", async () => {
    const { app, assignmentId } = await setup();
    const fullFile = Buffer.alloc(10 * 1024 * 1024, 0x61);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fullFile);
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=over-limit-session" },
      payload: multipartWithAssets("over-limit-session", {
        assignmentId,
        rubricVersion: "1",
        studentName: "测试学生",
        studentNumber: "20260001",
        submissionTitle: "超限报告",
        assetManifest: JSON.stringify(Array.from({ length: 6 }, (_, index) => `assets/${index}.png`)),
      }, {
        filename: "report.md",
        bytes: fullFile,
      }, [
        ...Array.from({ length: 5 }, (_, index) => ({ filename: `${index}.png`, bytes: fullFile })),
        { filename: "last.png", bytes: Buffer.from([0x61]) },
      ]),
    });

    await app.close();
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({ code: "SUBMISSION_ASSET_TOTAL_TOO_LARGE" });
  });

  // The inject harness does not destroy the caller-owned payload Readable when
  // the server stops parsing. Counting generated body chunks therefore measures
  // parser consumption; multipart-upload-budget.test.ts separately asserts the
  // rejected part's generator is finalized when its stream is destroyed.
  it("stops consuming a chunked session request shortly after the attachment cap is crossed", async () => {
    const { app, assignmentId } = await setup();
    let chunksProduced = 0;
    const boundary = "counted-stream-session";
    const payload = streamingOversizedMultipart(boundary, {
      assignmentId,
      rubricVersion: "1",
      studentName: "张晓明",
      studentNumber: "20260001",
      submissionTitle: "流式超限报告",
      assetManifest: JSON.stringify(Array.from({ length: 6 }, (_, index) => `assets/${index}.png`)),
    }, (count) => { chunksProduced = count; });
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    await app.close();
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({ code: "SUBMISSION_ASSET_TOTAL_TOO_LARGE" });
    expect(chunksProduced).toBeLessThanOrEqual(820);
  });

  it("stops consuming a chunked batch item request shortly after the attachment cap is crossed", async () => {
    const { app, assignmentId } = await setup();
    const draft = await app.inject({
      method: "POST",
      url: "/api/grading/batch-uploads",
      payload: {
        title: "流式超限批次",
        assignmentId,
        rubricVersion: 1,
        concurrency: 1,
        items: [{ filename: "20260001_张晓明_报告.md" }],
      },
    });
    let chunksProduced = 0;
    const boundary = "counted-stream-batch";
    const payload = streamingOversizedMultipart(boundary, {
      assetManifest: JSON.stringify(Array.from({ length: 6 }, (_, index) => `assets/${index}.png`)),
    }, (count) => { chunksProduced = count; });
    const response = await app.inject({
      method: "PUT",
      url: `/api/grading/batch-uploads/${draft.json().id}/items/${draft.json().items[0].id}/file`,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    await app.close();
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({ code: "SUBMISSION_ASSET_TOTAL_TOO_LARGE" });
    expect(chunksProduced).toBeLessThanOrEqual(820);
  });

  it("accepts the existing 10 MiB report plus 50 MiB attachment limit", async () => {
    const { app, assignmentId } = await setup();
    const draft = await app.inject({
      method: "POST",
      url: "/api/grading/batch-uploads",
      payload: {
        title: "兼容边界",
        assignmentId,
        rubricVersion: 1,
        concurrency: 1,
        items: [{ filename: "20260001_张晓明_报告.md" }],
      },
    });
    const report = Buffer.alloc(10 * 1024 * 1024, 0x20);
    Buffer.from("# 报告\n\n" + Array.from({ length: 5 }, (_, index) => `![${index}](assets/${index}.png)`).join("\n")).copy(report);
    const image = Buffer.alloc(10 * 1024 * 1024, 0x61);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(image);
    const response = await app.inject({
      method: "PUT",
      url: `/api/grading/batch-uploads/${draft.json().id}/items/${draft.json().items[0].id}/file`,
      headers: { "content-type": "multipart/form-data; boundary=legacy-limits" },
      payload: multipartWithAssets("legacy-limits", {
        assetManifest: JSON.stringify(Array.from({ length: 5 }, (_, index) => `assets/${index}.png`)),
      }, {
        filename: "20260001_张晓明_报告.md",
        bytes: report,
      }, Array.from({ length: 5 }, (_, index) => ({ filename: `${index}.png`, bytes: image }))),
    });

    await app.close();
    expect(response.statusCode, response.body).toBe(202);
  });

  it("accepts the same 10 MiB report plus 50 MiB attachment limit for a single session", async () => {
    const { app, assignmentId } = await setup();
    const report = Buffer.alloc(10 * 1024 * 1024, 0x20);
    Buffer.from("# 报告\n\n" + Array.from({ length: 5 }, (_, index) => `![${index}](assets/${index}.png)`).join("\n")).copy(report);
    const image = Buffer.alloc(10 * 1024 * 1024, 0x61);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(image);
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=legacy-limits-session" },
      payload: multipartWithAssets("legacy-limits-session", {
        assignmentId,
        rubricVersion: "1",
        studentName: "张晓明",
        studentNumber: "20260001",
        submissionTitle: "兼容边界",
        assetManifest: JSON.stringify(Array.from({ length: 5 }, (_, index) => `assets/${index}.png`)),
      }, {
        filename: "20260001_张晓明_报告.md",
        bytes: report,
      }, Array.from({ length: 5 }, (_, index) => ({ filename: `${index}.png`, bytes: image }))),
    });

    await app.close();
    expect(response.statusCode, response.body).toBe(201);
  });

  it("creates a one-report batch through the public API", async () => {
    const grader: GradingAgentBuilder = () => ({
      async run() { return { kind: "reply", reply: "ready" }; },
    });
    const { app, assignmentId } = await setup(grader);
    const session = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart("x", {
        assignmentId,
        rubricVersion: "1",
        studentName: "张晓明",
        studentNumber: "20260001",
        submissionTitle: "同名报告",
      }, "20260001_张晓明_同名报告.md", "# 报告"),
    });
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
    await app.close();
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
      const response = await app.inject({
        method: "POST",
        url: "/api/grading/sessions",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        payload: multipart("x", {
          assignmentId,
          rubricVersion: "1",
          studentName: `学生${index}`,
          studentNumber: `2026${String(index).padStart(4, "0")}`,
          submissionTitle: `批量报告${index}`,
        }, `2026${String(index).padStart(4, "0")}_学生${index}.md`, `# 批量报告${index}\n\n合成正文`),
      });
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
    await app.close();
  }, 30_000);

  it("creates a course-bound Markdown session and supports versioned editing", async () => {
    const { app, assignmentId } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "张晓明",
          studentNumber: "20260001",
          autoStartAfterConversion: "false",
        },
        "20260001_张晓明.md",
        "# AI 与生活\n\n正文",
      ),
    });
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
    await app.close();
  });

  it("rejects legacy .doc with an actionable 415 response", async () => {
    const { app, assignmentId } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "张晓明",
          studentNumber: "20260001",
        },
        "report.doc",
        "legacy",
      ),
    });
    expect(response.statusCode, response.body).toBe(415);
    expect(response.json()).toMatchObject({
      code: "UNSUPPORTED_SUBMISSION_TYPE",
    });
    expect(response.json().message).toContain(".docx");
    await app.close();
  });

  it.each(["pdf", "docx"])("rejects a %s upload without persisting a session when no converter is configured", async (extension) => {
    const { app, assignmentId, root } = await setup();
    try {
      const bytes = extension === "pdf" ? Buffer.from("%PDF-1.7 synthetic") : await readFile(new URL(
        "./fixtures/single-grading/ai-life-report/20260001_张晓明_生成式AI生活助手报告.docx", import.meta.url,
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
    } finally { await app.close(); }
  });

  it("returns 422 for incomplete student identity instead of an internal error", async () => {
    const { app, assignmentId } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "张晓明",
          studentNumber: "",
        },
        "report.md",
        "# 报告",
      ),
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      code: "STUDENT_IDENTITY_FIELDS_REQUIRED",
      issues: [
        { path: "studentName" },
        { path: "studentNumber" },
      ],
    });
    await app.close();
  });

  it("returns 503 before locking the submission when no grading model is configured", async () => {
    const { app, assignmentId } = await setup();
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "张晓明",
          studentNumber: "20260001",
        },
        "report.md",
        "# 报告",
      ),
    });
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
    const autoStart = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "李华",
          studentNumber: "20260002",
          autoStartAfterConversion: "true",
        },
        "report.md",
        "# 报告",
      ),
    });
    expect(autoStart.statusCode).toBe(503);
    expect(
      (
        await app.inject({ method: "GET", url: "/api/grading/sessions" })
      ).json(),
    ).toHaveLength(1);
    await app.close();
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
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "张晓明",
          studentNumber: "20260001",
        },
        "report.md",
        "# 报告",
      ),
    });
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
    await app.close();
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
      await app.inject({
        method: "POST",
        url: "/api/grading/sessions",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        payload: multipart(
          "x",
          {
            assignmentId,
            rubricVersion: "1",
            studentName: "张晓明",
            studentNumber: "20260001",
          },
          "report.md",
          "# 报告",
        ),
      })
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
    await app.close();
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
    const created = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId,
          rubricVersion: "1",
          studentName: "张晓明",
          studentNumber: "20260001",
        },
        "report.md",
        "# 报告",
      ),
    });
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
    await app.close();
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
    const unavailableCreated = await unavailableSetup.app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: multipart(
        "x",
        {
          assignmentId: unavailableSetup.assignmentId,
          rubricVersion: "1",
          studentName: "Student",
          studentNumber: "20260020",
          submissionTitle: "Report",
        },
        "report.pdf",
        "%PDF-1.7 synthetic",
      ),
    });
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
    const failedCreated = await failedSetup.app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=y" },
      payload: multipart(
        "y",
        {
          assignmentId: failedSetup.assignmentId,
          rubricVersion: "1",
          studentName: "Student",
          studentNumber: "20260021",
          submissionTitle: "Report",
        },
        "report.pdf",
        "%PDF-1.7 synthetic",
      ),
    });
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
    await failedSetup.app.close();
  });

  it("filters exact rubrics and renames and deletes grading sessions", async () => {
    const { app, assignmentId } = await setup();
    const session = (
      await app.inject({
        method: "POST",
        url: "/api/grading/sessions",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        payload: multipart(
          "x",
          {
            assignmentId,
            rubricVersion: "1",
            studentName: "张晓明",
            studentNumber: "20260001",
            submissionTitle: "手填选题",
          },
          "report.md",
          "# 报告",
        ),
      })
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
    await app.close();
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
    await app.close();
  });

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
    const createdSession = await app.inject({
      method: "POST",
      url: "/api/grading/sessions",
      headers: { "content-type": "multipart/form-data; boundary=orig-dl" },
      payload: multipart("orig-dl", {
        assignmentId,
        rubricVersion: "1",
        studentName: "陈七",
        studentNumber: "20230105",
        submissionTitle: "需求分析报告",
      }, "20230105_陈七_需求分析报告.md", "# 需求分析\n内容完整"),
    });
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
    await app.close();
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

    await app.close();
  });
});

type GradingTestServer = Awaited<ReturnType<typeof createServer>>;

function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function pauseSubmissionCopy() {
  const reachedCopy = createGate();
  const resumeCopy = createGate();
  const copyInto = SafeFilesystem.prototype.copyInto;
  const copy = vi.spyOn(SafeFilesystem.prototype, "copyInto").mockImplementationOnce(async function (this: SafeFilesystem, ...args) {
    reachedCopy.resolve();
    await resumeCopy.promise;
    return copyInto.apply(this, args);
  });
  return { reachedCopy, resumeCopy, copy };
}

async function expectRubricDeletionConflict(app: GradingTestServer, rubricUrl: string) {
  const deleted = await app.inject({ method: "DELETE", url: rubricUrl });
  expect(deleted.statusCode, deleted.body).toBe(409);
  expect(deleted.json()).toMatchObject({ code: "RUBRIC_IN_USE", message: expect.stringContaining("批改") });
}

async function uploadForRubricDeletionTest(app: GradingTestServer, assignmentId: string) {
  return app.inject({
    method: "POST",
    url: "/api/grading/sessions",
    headers: { "content-type": "multipart/form-data; boundary=rubric-in-use" },
    payload: multipart("rubric-in-use", {
      assignmentId,
      rubricVersion: "1",
      studentName: "测试学生",
      studentNumber: "20260001",
      submissionTitle: "测试作业",
    }, "report.md", "# 合成报告"),
  });
}

async function createUploadForRubricDeletionTest(app: GradingTestServer, assignmentId: string) {
  return app.inject({
    method: "POST",
    url: "/api/grading/batch-uploads",
    payload: {
      title: "待上传批次",
      assignmentId,
      rubricVersion: 1,
      concurrency: 1,
      items: [{ filename: "report.md" }],
    },
  });
}

async function setup(
  graderFactory?: GradingAgentBuilder,
  conversionClient?: DocumentConversionClient,
  conversionOptions?: SubmissionConversionOptions,
  titleFactory?: GradingAgentBuilder,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "grading-api-"));
  roots.push(root);
  const submissionTitleAgentFactory: GradingAgentBuilder = (
    sessionId,
    _runId,
    services,
  ) => ({
    async run() {
      await services.sessions.resolveSubmissionTitle(sessionId, "自动识别作业");
      return { kind: "title", title: "自动识别作业" };
    },
  });
  const app = await createServer({
    workspaceRoot: root,
    submissionTitleAgentFactory: titleFactory ?? submissionTitleAgentFactory,
    ...(graderFactory ? { gradingAgentFactory: graderFactory } : {}),
    ...(conversionClient ? { conversionClient } : {}),
    ...(conversionOptions
      ? { submissionConversionOptions: conversionOptions }
      : {}),
  });
  const course = (
    await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "唯一课程" },
    })
  ).json();
  expect(course.id).toBeTruthy();
  const assignmentResponse = await app.inject({
    method: "POST",
    url: "/api/rubrics/assignments",
    payload: {
      title: "评分表",
      totalScore: 10,
      requirements: "评价报告。",
      sources: [],
    },
  });
  expect(assignmentResponse.statusCode, assignmentResponse.body).toBe(201);
  const assignment = assignmentResponse.json();
  const modeResponse = await app.inject({
    method: "PUT",
    url: `/api/rubrics/assignments/${assignment.id}/mode`,
    payload: { mode: "additive" },
  });
  expect(modeResponse.statusCode, modeResponse.body).toBe(200);
  const draftResponse = await app.inject({
    method: "PUT",
    url: `/api/rubrics/assignments/${assignment.id}/draft`,
    payload: { expectedVersion: 0, rubric },
  });
  expect(draftResponse.statusCode, draftResponse.body).toBe(200);
  const freezeResponse = await app.inject({
    method: "POST",
    url: `/api/rubrics/assignments/${assignment.id}/freeze`,
    payload: { expectedVersion: 1, acknowledgedWarningCodes: [] },
  });
  expect(freezeResponse.statusCode, freezeResponse.body).toBe(201);
  return { app, assignmentId: assignment.id, courseId: course.id, root };
}

async function waitForConversionStatus(
  app: Awaited<ReturnType<typeof createServer>>,
  sessionId: string,
  status: string,
): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const detail = (
      await app.inject({
        method: "GET",
        url: `/api/grading/sessions/${sessionId}`,
      })
    ).json<Record<string, any>>();
    if (detail.conversionStatus === status) return detail;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Conversion did not reach ${status}`);
}

function multipart(
  boundary: string,
  fields: Record<string, string>,
  filename: string,
  content: string,
): Buffer {
  const chunks: string[] = [];
  for (const [name, value] of Object.entries(fields))
    chunks.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    );
  chunks.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n--${boundary}--\r\n`,
  );
  return Buffer.from(chunks.join(""), "utf8");
}

function multipartWithAssets(
  boundary: string,
  fields: Record<string, string>,
  report: { filename: string; bytes: Buffer },
  assets: Array<{ filename: string; bytes: Buffer }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields))
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  const file = (fieldname: string, item: { filename: string; bytes: Buffer }) => {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldname}"; filename="${item.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    chunks.push(item.bytes, Buffer.from("\r\n"));
  };
  file("file", report);
  for (const asset of assets) file("asset", asset);
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function streamingOversizedMultipart(
  boundary: string,
  fields: Record<string, string>,
  onAttachmentChunk: (count: number) => void,
): Readable {
  const chunkSize = 64 * 1024;
  const chunksPerAttachment = (10 * 1024 * 1024) / chunkSize;
  const attachmentChunk = Buffer.alloc(chunkSize, 0x61);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(attachmentChunk);
  let attachmentChunks = 0;
  async function* body(): AsyncGenerator<Buffer> {
    for (const [name, value] of Object.entries(fields))
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="20260001_张晓明_报告.md"\r\nContent-Type: application/octet-stream\r\n\r\n# report\n\r\n`);
    for (let index = 0; index < 6; index += 1) {
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="asset"; filename="${index}.png"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      for (let chunk = 0; chunk < chunksPerAttachment; chunk += 1) {
        attachmentChunks += 1;
        onAttachmentChunk(attachmentChunks);
        yield attachmentChunk;
      }
      yield Buffer.from("\r\n");
    }
    yield Buffer.from(`--${boundary}--\r\n`);
  }
  return Readable.from(body());
}
