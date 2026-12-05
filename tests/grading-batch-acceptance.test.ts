import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { GradingBatchService, type BatchSessionSummary } from "../src/services/grading-batch-service.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("M5 deterministic batch acceptance", () => {
  it("produces exactly 120 JSON, 120 Markdown, and 120 CSV data rows at concurrency four", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grading-batch-120-"));
    roots.push(root);
    const members: BatchSessionSummary[] = Array.from({ length: 120 }, (_, index) => ({
      id: `session-${String(index + 1).padStart(3, "0")}`,
      assignmentId: "assignment-120",
      rubricVersion: 1,
      conversionStatus: "ready",
      gradingStatus: "not_started",
      studentName: `合成学生${index + 1}`,
      studentNumber: `2026${String(index + 1).padStart(4, "0")}`,
      submissionTitle: `合成研究报告${index + 1}`,
    }));
    const database = new Database(path.join(root, "grading.sqlite"));
    database.exec("CREATE TABLE grading_sessions (id TEXT PRIMARY KEY)");
    const insert = database.prepare("INSERT INTO grading_sessions (id) VALUES (?)");
    for (const member of members) insert.run(member.id);
    database.close();
    let active = 0;
    let maximum = 0;
    let modelCalls = 0;
    const service = new GradingBatchService(root, {
      getSession: async (id) => members.find((member) => member.id === id)!,
      async execute() {
        modelCalls += 1;
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return { status: "completed" };
      },
      async readResult(sessionId) {
        const index = Number(sessionId.slice(-3));
        return {
          reviewStatus: "needs_review",
          version: 1,
          result: {
            score: { earned: 70 + index % 21, possible: 100 },
            confidence: { overall: 0.85, minimum: 0.8, lowCount: 0 },
            review: { requiresReview: false, reasons: [] },
            decisions: { strengths: ["合成优点"], improvements: ["合成建议"] },
          },
          updatedAt: "2026-08-05T08:00:00.000Z",
        };
      },
    });
    const batch = await service.createBatch({ title: "120份确定性验收", assignmentId: "assignment-120", rubricVersion: 1, concurrency: 4, sessionIds: members.map(({ id }) => id) });
    await service.startBatch(batch.id);
    await service.waitForIdle(batch.id);
    const resultDirectory = path.join(root, "batch-grading", batch.id, "results");
    const names = await readdir(resultDirectory);
    expect(names.filter((name) => name.endsWith(".json"))).toHaveLength(120);
    expect(names.filter((name) => name.endsWith(".md"))).toHaveLength(120);
    const csv = await service.rebuildSummary(batch.id);
    expect(csv.split("\r\n").filter(Boolean)).toHaveLength(121);
    expect(modelCalls).toBe(120);
    expect(maximum).toBe(4);
    expect(await service.getBatch(batch.id)).toMatchObject({ status: "completed", counts: { needs_review: 120 } });
    service.close();
  }, 30_000);

  it("returns an atomic SQLite snapshot from getBatch even when a job settles during async result reads", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grading-batch-snapshot-"));
    roots.push(root);
    const database = new Database(path.join(root, "grading.sqlite"));
    database.exec("CREATE TABLE grading_sessions (id TEXT PRIMARY KEY)");
    database.prepare("INSERT INTO grading_sessions (id) VALUES (?)").run("s-snap-1");
    database.close();

    let signalExecute!: () => void;
    const executeStarted = new Promise<void>((resolve) => { signalExecute = resolve; });
    let finishExecute!: () => void;
    const executeGate = new Promise<void>((resolve) => { finishExecute = resolve; });
    let executeCompleted = false;
    let delayedOnce = false;

    const service = new GradingBatchService(root, {
      getSession: async (id) => ({
        id,
        assignmentId: "a-snap",
        rubricVersion: 1,
        conversionStatus: "ready",
        gradingStatus: "not_started",
        studentName: "测试生",
        studentNumber: "20260001",
        submissionTitle: "快照报告",
      }),
      async execute() {
        signalExecute();
        await executeGate;
        executeCompleted = true;
        return { status: "completed" };
      },
      async readResult() {
        if (!delayedOnce) {
          delayedOnce = true;
          finishExecute();
          await new Promise((resolve) => setTimeout(resolve, 25));
          return undefined;
        }
        if (!executeCompleted) return undefined;
        return {
          reviewStatus: "needs_review",
          version: 1,
          result: {
            score: { earned: 88, possible: 100 },
            confidence: { overall: 0.9, minimum: 0.85, lowCount: 0 },
            review: { requiresReview: false, reasons: [] },
            decisions: {},
          },
          updatedAt: "2026-11-30T10:00:00.000Z",
        };
      },
    });
    try {
      const batch = await service.createBatch({
        title: "快照一致性测试",
        assignmentId: "a-snap",
        rubricVersion: 1,
        concurrency: 1,
        sessionIds: ["s-snap-1"],
      });
      await service.startBatch(batch.id);
      await executeStarted;

      const detail = await service.getBatch(batch.id);
      expect(detail.status).toBe("running");
      expect(detail.jobs[0]!.status).toBe("running");

      await service.waitForIdle(batch.id);
      const completedDetail = await service.getBatch(batch.id);
      expect(completedDetail.status).toBe("completed");
      expect(completedDetail.jobs[0]!.status).toBe("needs_review");
    } finally {
      service.close();
    }
  });

  it("does not double-count confirmed jobs in batch summary counts when SQL already reflects confirmation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grading-batch-double-count-"));
    roots.push(root);
    const batchDatabase = new Database(path.join(root, "grading.sqlite"));
    batchDatabase.exec("CREATE TABLE grading_sessions (id TEXT PRIMARY KEY, grading_status TEXT, deletion_pending INTEGER NOT NULL DEFAULT 0)");
    batchDatabase.prepare("INSERT INTO grading_sessions (id, grading_status) VALUES (?, ?)").run("s-confirmed", "not_started");
    batchDatabase.prepare("INSERT INTO grading_sessions (id, grading_status) VALUES (?, ?)").run("s-review", "not_started");

    const service = new GradingBatchService(root, {
      getSession: async (id) => ({
        id,
        assignmentId: "a-counts",
        rubricVersion: 1,
        conversionStatus: "ready",
        gradingStatus: "not_started",
        studentName: id === "s-confirmed" ? "学生甲" : "学生乙",
        studentNumber: id === "s-confirmed" ? "20260001" : "20260002",
        submissionTitle: "统计核对",
      }),
      async execute() {
        return { status: "completed" };
      },
      async readResult(sessionId) {
        return {
          reviewStatus: sessionId === "s-confirmed" ? "confirmed" : "needs_review",
          version: 1,
          result: {
            score: { earned: 90, possible: 100 },
            confidence: { overall: 0.9, minimum: 0.85, lowCount: 0 },
            review: { requiresReview: sessionId !== "s-confirmed", reasons: [] },
            decisions: {},
          },
          updatedAt: "2026-11-30T10:00:00.000Z",
        };
      },
    });
    try {
      const batch = await service.createBatch({
        title: "计数校验批次",
        assignmentId: "a-counts",
        rubricVersion: 1,
        concurrency: 2,
        sessionIds: ["s-confirmed", "s-review"],
      });
      await service.startBatch(batch.id);
      await service.waitForIdle(batch.id);
      batchDatabase.prepare("UPDATE grading_sessions SET grading_status = ? WHERE id = ?").run("confirmed", "s-confirmed");
      batchDatabase.prepare("UPDATE grading_sessions SET grading_status = ? WHERE id = ?").run("needs_review", "s-review");

      const detail = await service.getBatch(batch.id);
      expect(detail.jobs.map((job) => job.status)).toEqual(["completed", "needs_review"]);
      expect(detail.counts.completed).toBe(1);
      expect(detail.counts.needs_review).toBe(1);
    } finally {
      batchDatabase.close();
      service.close();
    }
  });

  it("reports duplicate studentNumber within a batch with GRADING_BATCH_DUPLICATE_STUDENT instead of session ownership conflict", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grading-batch-dup-student-"));
    roots.push(root);
    const db = new Database(path.join(root, "grading.sqlite"));
    db.exec("CREATE TABLE grading_sessions (id TEXT PRIMARY KEY, grading_status TEXT, deletion_pending INTEGER NOT NULL DEFAULT 0)");
    for (const id of ["s1", "s2", "s3"]) {
      db.prepare("INSERT INTO grading_sessions (id, grading_status) VALUES (?, 'not_started')").run(id);
    }
    db.close();

    const service = new GradingBatchService(root, {
      getSession: async (id) => ({
        id,
        assignmentId: "a-dup",
        rubricVersion: 1,
        conversionStatus: "ready",
        gradingStatus: "not_started",
        studentName: id === "s2" ? "张明" : "张晓明",
        studentNumber: id === "s3" ? "20260002" : "20260001",
        submissionTitle: `报告-${id}`,
      }),
      execute: async () => ({ status: "completed" }),
      readResult: async () => undefined,
    });
    try {
      await expect(service.createBatch({
        title: "重复学号测试",
        assignmentId: "a-dup",
        rubricVersion: 1,
        concurrency: 2,
        sessionIds: ["s1", "s2"],
      })).rejects.toMatchObject({
        code: "GRADING_BATCH_DUPLICATE_STUDENT",
        message: expect.stringContaining("20260001"),
      });

      const validBatch = await service.createBatch({
        title: "正常批次",
        assignmentId: "a-dup",
        rubricVersion: 1,
        concurrency: 2,
        sessionIds: ["s1", "s3"],
      });
      expect(validBatch.totalJobs).toBe(2);

      await expect(service.createBatch({
        title: "跨批次占用测试",
        assignmentId: "a-dup",
        rubricVersion: 1,
        concurrency: 1,
        sessionIds: ["s1"],
      })).rejects.toMatchObject({
        code: "GRADING_BATCH_CONFLICT",
        message: "A grading session already belongs to another batch",
      });
    } finally {
      service.close();
    }
  });
});

