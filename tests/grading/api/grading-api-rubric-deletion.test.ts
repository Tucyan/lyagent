import { randomUUID } from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { SafeFilesystem } from "../../../src/core/safe-filesystem.js";
import { setup, type GradingTestServer, uploadReport } from "../../support/grading-api.js";

describe("grading API", () => {
  it("preserves the rubric and submission while a grading session references a frozen version", async () => {
    const { app, assignmentId } = await setup();
    const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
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
    }
  });

  it("preserves the rubric while an unsubmitted batch upload draft references it", async () => {
    const { app, assignmentId } = await setup();
    const rubricUrl = `/api/rubrics/assignments/${assignmentId}`;
    const upload = await createUploadForRubricDeletionTest(app, assignmentId);
    expect(upload.statusCode, upload.body).toBe(201);

    await expectRubricDeletionConflict(app, rubricUrl);
    expect((await app.inject({ method: "GET", url: `${rubricUrl}/versions/1` })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/grading/batch-uploads/${upload.json().id}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: rubricUrl })).statusCode).toBe(204);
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
    }
  });

  it("preserves the rubric while a revision finishes after its source session is deleted", async () => {
    const { app, assignmentId } = await setup(() => ({
      async run() { return { kind: "reply", reply: "合成回复" }; },
    }));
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
    }
  });
});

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
  return uploadReport(app, assignmentId, "report.md", "# 合成报告", { studentName: "测试学生", submissionTitle: "测试作业" });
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
