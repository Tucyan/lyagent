import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type ServerOptions } from "../src/api/server.js";
import { GradingSessionService } from "../src/services/grading-session-service.js";
import { RubricService } from "../src/services/rubric-service.js";

type App = Awaited<ReturnType<typeof createServer>>;
const servers: Array<{ app: App; root: string }> = [];

async function setup(overrides: Partial<ServerOptions> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "course-lifecycle-"));
  const app = await createServer({ workspaceRoot: root, ...overrides });
  const fixture = { app, root };
  servers.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const { app, root } of servers.splice(0)) {
    await app.close();
    await rm(root, { force: true, recursive: true });
  }
});

async function createCourse(app: App, name: string): Promise<string> {
  const result = await app.inject({ method: "POST", url: "/api/courses", payload: { name } });
  expect(result.statusCode, result.body).toBe(201);
  return result.json().id;
}

async function importLecture(app: App, courseId: string) {
  const response = await app.inject({
    method: "POST", url: `/api/courses/${courseId}/imports`,
    payload: { files: [{ relativePath: "lecture.md", content: "# 第一讲\n\n课程内容" }] },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json();
}

describe("course lifecycle API", () => {
  it.each([false, true])("cleans up upload drafts after their rubric is deleted (legacy schema: %s)", async (legacy) => {
    const fixture = await setup();
    const { root } = fixture;
    let { app } = fixture;
    const courseId = await createCourse(app, "待删除课程");
    const otherCourseId = await createCourse(app, "保留课程");
    const rubrics = new RubricService(root);
    const createUpload = async (owner: string) => {
      const assignment = await rubrics.createAssignment({ courseId: owner, title: "实验", requirements: "核对报告", totalScore: 10, sources: [] });
      await rubrics.selectMode(assignment.id, "deductive");
      const draft = await rubrics.createDraft(assignment.id, {
        schemaVersion: "2.0", mode: "deductive", totalScore: 10, overlapGroups: [],
        rules: [{ id: "late", name: "迟交", condition: "超过期限", evidenceRequired: true, policy: "fixed", amount: 1 }],
      });
      await rubrics.freeze(assignment.id, draft.version, []);
      const upload = await app.inject({
        method: "POST", url: "/api/grading/batch-uploads",
        payload: { title: "上传草稿", assignmentId: assignment.id, rubricVersion: 1, concurrency: 1, items: [{ filename: "report.md" }] },
      });
      expect(upload.statusCode, upload.body).toBe(201);
      const id = upload.json().id as string;
      const directory = path.join(root, "batch-uploads", id);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "report.md"), "等待处理的学生作业");
      return { id, directory, assignmentId: assignment.id };
    };
    const toRemove = await createUpload(courseId);
    const toKeep = await createUpload(otherCourseId);
    const unresolvedDrafts = [randomUUID(), randomUUID()];
    if (legacy) {
      await app.close();
      const database = new Database(path.join(root, "grading.sqlite"));
      try {
        const columns = database.prepare("PRAGMA table_info(grading_batch_uploads)").pluck().all();
        if (columns.includes("course_id")) database.exec("ALTER TABLE grading_batch_uploads DROP COLUMN course_id");
        database.exec("DELETE FROM grading_batch_upload_schema_migrations WHERE version = 3");
        const insertUnresolved = database.prepare(
          `INSERT INTO grading_batch_uploads (id, title, assignment_id, rubric_version, concurrency, status, created_at, updated_at)
           SELECT ?, title, ?, rubric_version, concurrency, status, created_at, updated_at FROM grading_batch_uploads WHERE id = ?`,
        );
        insertUnresolved.run(unresolvedDrafts[0], randomUUID(), toRemove.id);
        insertUnresolved.run(unresolvedDrafts[1], "../unreadable-rubric", toRemove.id);
      } finally { database.close(); }
      app = await createServer({ workspaceRoot: root });
      fixture.app = app;
    }

    expect((await app.inject({ method: "DELETE", url: `/api/rubrics/assignments/${toRemove.assignmentId}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/courses/${courseId}` })).statusCode).toBe(204);
    expect((await app.inject(`/api/grading/batch-uploads/${toRemove.id}`)).statusCode).toBe(404);
    await expect(stat(toRemove.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await app.inject(`/api/grading/batch-uploads/${toKeep.id}`)).statusCode).toBe(200);
    await expect(stat(toKeep.directory)).resolves.toBeDefined();
    if (legacy) {
      for (const id of unresolvedDrafts) {
        expect((await app.inject(`/api/grading/batch-uploads/${id}`)).statusCode).toBe(200);
        const cancel = await app.inject({ method: "DELETE", url: `/api/grading/batch-uploads/${id}` });
        expect(cancel.statusCode, cancel.body).toBe(200);
        expect((await app.inject(`/api/grading/batch-uploads/${id}`)).statusCode).toBe(404);
      }
    }
  });

  it("opens a workspace with legacy uploads that reference malformed rubric metadata", async () => {
    const fixture = await setup();
    const { root } = fixture;
    const id = await createCourse(fixture.app, "正常课程");
    await createCourse(fixture.app, "另一门课程");
    await fixture.app.close();
    const database = new Database(path.join(root, "grading.sqlite"));
    const draftIds: string[] = [];
    try {
      const insertUpload = database.prepare(
        `INSERT INTO grading_batch_uploads (id, title, assignment_id, rubric_version, concurrency, status, created_at, updated_at)
         VALUES (?, '旧上传草稿', ?, 1, 1, 'draft', datetime('now'), datetime('now'))`,
      );
      for (const rawMetadata of ["{malformed JSON", "null"]) {
        const assignmentId = randomUUID();
        const uploadId = randomUUID();
        const directory = path.join(root, "assignments", assignmentId);
        await mkdir(directory, { recursive: true });
        await writeFile(path.join(directory, "assignment.json"), rawMetadata);
        insertUpload.run(uploadId, assignmentId);
        draftIds.push(uploadId);
      }

      fixture.app = await createServer({ workspaceRoot: root });
      expect((await fixture.app.inject("/api/courses")).json()).toContainEqual(expect.objectContaining({ id }));
      for (const uploadId of draftIds) {
        const ownership = database.prepare("SELECT course_id FROM grading_batch_uploads WHERE id = ?").get(uploadId);
        expect(ownership).toEqual({ course_id: null });
        const uploadDirectory = path.join(root, "batch-uploads", uploadId);
        await mkdir(uploadDirectory, { recursive: true });
        await writeFile(path.join(uploadDirectory, "report.md"), "Synthetic report");
        const cancel = await fixture.app.inject({ method: "DELETE", url: `/api/grading/batch-uploads/${uploadId}` });
        expect(cancel.statusCode, cancel.body).toBe(200);
        expect(cancel.json()).toEqual({ preservedSessionIds: [] });
        await expect(stat(uploadDirectory)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      database.close();
    }
  });

  it("renames, archives idempotently, includes archives on demand, and restores data", async () => {
    const { app } = await setup();
    const id = await createCourse(app, "原课程");
    const otherId = await createCourse(app, "另一门课程");
    const lecture = await importLecture(app, id);
    const url = `/api/courses/${id}`;
    const renamed = await app.inject({ method: "PATCH", url, payload: { name: " 新课程 " } });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({ id, name: "新课程" });
    expect((await app.inject({ method: "PATCH", url, payload: {} })).statusCode).toBe(400);
    const archived = await app.inject({ method: "PATCH", url, payload: { archived: true } });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json().archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const repeat = await app.inject({ method: "PATCH", url, payload: { archived: true } });
    expect(repeat.json().archivedAt).toBe(archived.json().archivedAt);
    expect((await app.inject("/api/courses")).json().map((course: { id: string }) => course.id)).toEqual([otherId]);
    expect((await app.inject("/api/courses?includeArchived=true")).json()).toContainEqual(expect.objectContaining({ id }));
    const dashboard = (await app.inject("/api/dashboard")).json();
    expect(dashboard.totals).toMatchObject({ courses: 1, archivedCourses: 1 });
    expect(dashboard.courses).toContainEqual(expect.objectContaining({ id, archived: true, archivedAt: archived.json().archivedAt }));
    expect(dashboard.recentActivity.map((activity: { courseId: string }) => activity.courseId)).not.toContain(id);
    const restored = await app.inject({ method: "PATCH", url, payload: { archived: false } });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).not.toHaveProperty("archivedAt");
    expect((await app.inject(`${url}/imports/${lecture.id}`)).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/courses/${otherId}` })).statusCode).toBe(204);
  });

  it("rejects deletion during an in-flight import, while an unrelated course can still be removed", async () => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const waitForRelease = new Promise<void>((resolve) => { release = resolve; });
    const { app } = await setup({
      materialPlanner: async (sections) => {
        markStarted();
        await waitForRelease;
        return { documents: [{ path: "lecture.md", title: "课程", sectionIds: sections.map((section) => section.id) }] };
      },
    });
    const id = await createCourse(app, "导入中的课程");
    const unrelated = await createCourse(app, "无关课程");
    const importing = importLecture(app, id);
    await started;
    try {
      const blocked = await app.inject({ method: "DELETE", url: `/api/courses/${id}` });
      expect(blocked.statusCode, blocked.body).toBe(409);
      expect(blocked.json().code).toBe("COURSE_DELETE_BLOCKED");
      expect((await app.inject({ method: "DELETE", url: `/api/courses/${unrelated}` })).statusCode).toBe(204);
    } finally {
      release();
      await importing;
    }
  });

  it("blocks queued runs and removes course files and controls without affecting another course", async () => {
    const { app, root } = await setup({ gradingAgentFactory: () => ({ async run() { return { kind: "reply", reply: "完成" }; } }) });
    const id = await createCourse(app, "有批改记录的课程");
    const otherId = await createCourse(app, "保留的课程");
    const lecture = await importLecture(app, id);
    const tombstoned = await importLecture(app, id);
    const removedMaterials = path.join(root, "inbox", "removed-materials");
    await mkdir(removedMaterials);
    await rename(path.join(root, "inbox", "materials", tombstoned.id), path.join(removedMaterials, tombstoned.id));
    const otherLecture = await importLecture(app, otherId);
    expect((await app.inject({
      method: "POST", url: `/api/courses/${id}/imports/${lecture.id}/publish`,
      payload: { expectedVersion: lecture.draftVersion, expectedManifestHash: lecture.manifestHash },
    })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/courses/${id}/qa/sessions` })).statusCode).toBe(201);

    const rubricService = new RubricService(root);
    const assignment = await rubricService.createAssignment({ courseId: id, title: "实验", requirements: "核对报告", totalScore: 10, sources: [] });
    await rubricService.selectMode(assignment.id, "additive");
    await rubricService.createDraft(assignment.id, {
      schemaVersion: "1.0", mode: "additive", totalScore: 10, partialCreditAllowed: true,
      criteria: [{
        id: "C1", name: "内容", maxScore: 10, description: "内容质量", scorePolicy: "range", evidenceRequired: true,
        levels: [{ id: "L1", minScore: 5, maxScore: 10, condition: "完整" }, { id: "L0", minScore: 0, maxScore: 4.99, condition: "缺失" }],
      }],
    });
    await rubricService.freeze(assignment.id, 1, []);
    const sessions = new GradingSessionService(root, rubricService);
    let sessionId: string;
    try {
      const filename = path.join(root, "lecture-fixture.md");
      await writeFile(filename, "# 作业\n正文");
      sessionId = (await sessions.createSession({
        assignmentId: assignment.id, rubricVersion: 1, studentName: "张三", studentNumber: "1001", submissionTitle: "实验一",
        originalFilename: "1001_张三_实验一.md", originalPath: filename, autoStartAfterConversion: false,
      })).id;
    } finally {
      sessions.close();
    }
    const upload = await app.inject({
      method: "POST", url: "/api/grading/batch-uploads",
      payload: { title: "上传草稿", assignmentId: assignment.id, rubricVersion: 1, concurrency: 1, items: [{ filename: "new.md" }] },
    });
    expect(upload.statusCode, upload.body).toBe(201);
    const batch = await app.inject({
      method: "POST", url: "/api/grading/batches",
      payload: { title: "批次", assignmentId: assignment.id, rubricVersion: 1, concurrency: 1, sessionIds: [sessionId] },
    });
    expect(batch.statusCode, batch.body).toBe(201);
    expect((await app.inject(`/api/grading/batches/${batch.json().id}/export.csv`)).statusCode).toBe(200);

    const archive = await app.inject({ method: "PATCH", url: `/api/courses/${id}`, payload: { archived: true } });
    expect(archive.statusCode, archive.body).toBe(200);
    for (const list of ["rubrics", "batches", "sessions", "exports/students"]) {
      expect((await app.inject(`/api/grading/${list}`)).json()).toEqual([]);
    }
    const database = new Database(path.join(root, "grading.sqlite"));
    database.pragma("foreign_keys = ON");
    try {
      database.prepare("UPDATE grading_sessions SET conversion_status = 'queued' WHERE id = ?").run(sessionId);
      const url = `/api/courses/${id}`;
      const blocked = await app.inject({ method: "DELETE", url });
      expect(blocked.statusCode, blocked.body).toBe(409);
      expect(blocked.json().code).toBe("COURSE_DELETE_BLOCKED");
      expect((await app.inject(`${url}/imports/${lecture.id}`)).statusCode).toBe(200);
      database.prepare("UPDATE grading_sessions SET conversion_status = 'ready' WHERE id = ?").run(sessionId);
      const batchDirectory = path.join(root, "batch-grading", batch.json().id);
      await rm(batchDirectory, { recursive: true });
      await writeFile(batchDirectory, "this file obstructs cleanup");
      const failed = await app.inject({ method: "DELETE", url });
      expect(failed.statusCode, failed.body).toBe(500);
      expect((await app.inject("/api/courses")).json()).toEqual([expect.objectContaining({ id: otherId })]);
      expect((await app.inject({ method: "PATCH", url, payload: { name: "禁止修改" } })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: `/api/grading/batches/${batch.json().id}/start` })).statusCode).toBe(409);
      for (const endpoint of ["preview", "csv"]) {
        for (const scope of [
          { kind: "student", courseId: id, studentNumber: "1001" },
          { kind: "rubric", assignmentId: assignment.id, rubricVersion: 1 },
          { kind: "batch", batchId: batch.json().id },
        ]) {
          const response = await app.inject({
            method: "POST", url: `/api/grading/exports/${endpoint}`,
            payload: { scope, columns: { totalScore: true } },
          });
          expect(response.statusCode, response.body).toBe(409);
          expect(response.json().code).toBe("COURSE_DELETE_BLOCKED");
        }
      }
      const blockedUpload = await app.inject({
        method: "POST", url: "/api/grading/batch-uploads",
        payload: { title: "不可创建", assignmentId: assignment.id, rubricVersion: 1, concurrency: 1, items: [{ filename: "new.md" }] },
      });
      expect(blockedUpload.statusCode, blockedUpload.body).toBe(409);
      await rm(batchDirectory);
      await mkdir(batchDirectory);
      const deleted = await app.inject({ method: "DELETE", url });
      expect(deleted.statusCode, deleted.body).toBe(204);
      for (const table of ["grading_sessions", "grading_batches", "grading_batch_jobs", "grading_batch_uploads", "grading_batch_upload_items"]) {
        expect(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
      }
      for (const relative of [`knowledge/${id}`, `inbox/materials/${lecture.id}`, `inbox/removed-materials/${tombstoned.id}`, `sessions/web/${id}`, `assignments/${assignment.id}`, `batch-grading/${batch.json().id}`]) {
        await expect(stat(path.join(root, relative))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect((await app.inject(`/api/courses/${otherId}/imports/${otherLecture.id}`)).statusCode).toBe(200);
    } finally {
      database.close();
    }
  });
});
