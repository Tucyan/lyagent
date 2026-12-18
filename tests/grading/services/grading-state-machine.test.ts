import { useTempDirs } from "../../support/workspace.js";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  GradingBatchConflictError,
  GradingBatchService,
  type BatchSessionSummary,
} from "../../../src/services/grading-batch-service.js";

const tempDir = useTempDirs();

function sessions(count = 30): BatchSessionSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `session-${index + 1}`,
    assignmentId: "assignment-1",
    rubricVersion: 1,
    conversionStatus: "ready",
    gradingStatus: "not_started",
    studentName: `学生${index + 1}`,
    studentNumber: `2026${String(index + 1).padStart(4, "0")}`,
    submissionTitle: `合成报告${index + 1}`,
  }));
}

async function setup(
  now = "2026-08-05T08:00:00.000Z",
  readResult: (sessionId: string) => Promise<{
    reviewStatus: "needs_review" | "confirmed";
    version: number;
    result: unknown;
    updatedAt: string;
  } | undefined> = async () => undefined,
) {
  const root = await tempDir("grading-batch-state-");
  let current = now;
  const known = new Map(sessions().map((session) => [session.id, session]));
  const database = new Database(path.join(root, "grading.sqlite"));
  database.exec("CREATE TABLE grading_sessions (id TEXT PRIMARY KEY, grading_status TEXT NOT NULL DEFAULT 'not_started', deletion_pending INTEGER NOT NULL DEFAULT 0)");
  const insert = database.prepare("INSERT INTO grading_sessions (id) VALUES (?)");
  for (const id of known.keys()) insert.run(id);
  database.close();
  const service = new GradingBatchService(root, {
    getSession: async (id) => known.get(id)!,
    execute: async () => ({ status: "failed", errorCode: "EXPECTED_TEST_FAILURE" }),
    readResult,
  }, {
    now: () => current,
    workerId: "worker-a",
    leaseMs: 1_000,
  });
  return {
    service,
    root,
    known,
    setNow(value: string) { current = value; },
  };
}

describe("GradingBatchService state machine", () => {
  it("enriches batch jobs with the current score, confidence, and review reasons", async () => {
    const { service } = await setup("2026-08-05T08:00:00.000Z", async (sessionId) => sessionId === "session-1" ? {
      reviewStatus: "needs_review",
      version: 2,
      updatedAt: "2026-08-05T08:01:00.000Z",
      result: {
        score: { earned: 87, possible: 100 },
        confidence: { overall: 0.82, minimum: 0.64, lowCount: 1 },
        review: { requiresReview: true, reasons: ["LOW_CONFIDENCE"] },
      },
    } : undefined);
    const batch = await service.createBatch({
      title: "复核摘要",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 1,
      sessionIds: ["session-1"],
    });

    const job = (await service.getBatch(batch.id)).jobs[0];
    service.close();
    expect(job).toMatchObject({
      score: { earned: 87, possible: 100 },
      confidence: { overall: 0.82, minimum: 0.64, lowCount: 1 },
      reviewStatus: "needs_review",
      reviewReasons: ["LOW_CONFIDENCE"],
      resultVersion: 2,
    });
  });

  it("does not label a draft safe to list-confirm when review metadata is incomplete", async () => {
    const { service } = await setup("2026-08-05T08:00:00.000Z", async (sessionId) => sessionId === "session-1" ? {
      reviewStatus: "needs_review",
      version: 1,
      updatedAt: "2026-08-05T08:01:00.000Z",
      result: {
        score: { earned: 87, possible: 100 },
        confidence: { overall: 0.82, minimum: 0.64, lowCount: 1 },
        review: {},
      },
    } : undefined);
    const batch = await service.createBatch({
      title: "缺少复核标记",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 1,
      sessionIds: ["session-1"],
    });

    const job = (await service.getBatch(batch.id)).jobs[0]!;
    service.close();
    expect(job.requiresReview).toBeUndefined();
    expect(job.reviewReasons).toBeUndefined();
  });

  it("allows duplicate assignment titles but rejects duplicate student numbers", async () => {
    const first = await setup();
    first.known.get("session-2")!.submissionTitle = first.known.get("session-1")!.submissionTitle!;
    await expect(first.service.createBatch({
      title: "允许同名作业",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 2,
      sessionIds: ["session-1", "session-2"],
    })).resolves.toMatchObject({ totalJobs: 2 });
    first.service.close();

    const second = await setup();
    second.known.get("session-2")!.studentNumber = second.known.get("session-1")!.studentNumber;
    await expect(second.service.createBatch({
      title: "拒绝重复学号",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 2,
      sessionIds: ["session-1", "session-2"],
    })).rejects.toBeInstanceOf(GradingBatchConflictError);
    second.service.close();
  });

  it("accepts a ten-report batch", async () => {
    const { service } = await setup();
    await expect(service.createBatch({
      title: "十份报告",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 4,
      sessionIds: sessions(10).map(({ id }) => id),
    })).resolves.toMatchObject({ totalJobs: 10 });
    service.close();
  });

  it("creates a 30-report batch and rejects duplicate membership", async () => {
    const { service } = await setup();
    const created = await service.createBatch({
      title: "一班报告",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 4,
      sessionIds: sessions().map(({ id }) => id),
    });
    expect(created).toMatchObject({ status: "draft", totalJobs: 30, concurrency: 4 });
    expect((await service.getBatch(created.id)).jobs).toHaveLength(30);
    await expect(service.createBatch({
      title: "重复任务",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 4,
      sessionIds: [...sessions().slice(0, 29).map(({ id }) => id), "session-1"],
    })).rejects.toBeInstanceOf(GradingBatchConflictError);
    await expect(service.createBatch({
      title: "重复占用同一会话",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 2,
      sessionIds: sessions().map(({ id }) => id),
    })).rejects.toThrow(/another batch/i);
    service.close();
  });

  it("claims a job transactionally, renews only its lease owner, and requeues an expired lease", async () => {
    const { service, setNow } = await setup();
    const batch = await service.createBatch({
      title: "租约测试",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 4,
      sessionIds: sessions().map(({ id }) => id),
    });
    await service.startBatch(batch.id, { schedule: false });
    const first = await service.claimNext(batch.id, "worker-a");
    expect(first).toMatchObject({ status: "running", attemptCount: 1, leaseOwner: "worker-a" });
    await expect(service.renewLease(first!.id, "worker-b")).resolves.toBe(false);
    await expect(service.renewLease(first!.id, "worker-a")).resolves.toBe(true);

    setNow("2026-08-05T08:00:02.001Z");
    expect(await service.requeueExpiredLeases()).toBe(1);
    expect((await service.getJob(first!.id)).status).toBe("pending");
    service.close();
  });

  it("resumes a legacy waiting job at 3/3 after reopening without granting another technical retry", async () => {
    const { service, root } = await setup();
    const batch = await service.createBatch({ title: "旧批次", assignmentId: "assignment-1", rubricVersion: 1, concurrency: 1, sessionIds: ["session-1"] });
    const job = (await service.getBatch(batch.id)).jobs[0]!;
    service.close();
    const db = new Database(path.join(root, "grading.sqlite"));
    db.prepare("UPDATE grading_batch_jobs SET status = 'waiting_for_teacher', attempt_count = 3, question = '继续？' WHERE id = ?").run(job.id);
    db.prepare("UPDATE grading_batches SET status = 'completed' WHERE id = ?").run(batch.id);
    db.close();
    const reopened = new GradingBatchService(root, {
      getSession: async () => sessions(1)[0]!,
      execute: async () => ({ status: "failed", errorCode: "MODEL_UNAVAILABLE" }),
      readResult: async () => undefined,
    });
    try {
      await reopened.recover();
      await reopened.answerQuestion(job.id, "继续");
      await reopened.waitForIdle(batch.id);
      expect(await reopened.getJob(job.id)).toMatchObject({ status: "failed", attemptCount: 4, maxAttempts: 4 });
      await expect(reopened.retryJob(job.id)).rejects.toThrow(/retry limit/i);
    } finally {
      reopened.close();
    }
  });

  it("allows only failed jobs below the three-attempt limit to retry", async () => {
    const { service } = await setup();
    const batch = await service.createBatch({
      title: "重试测试",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 2,
      sessionIds: sessions().map(({ id }) => id),
    });
    await service.startBatch(batch.id, { schedule: false });
    const job = (await service.claimNext(batch.id, "worker-a"))!;
    await service.failJob(job.id, "SAFE_FAILURE");
    await expect(service.retryJob(job.id, { schedule: false })).resolves.toMatchObject({ status: "pending", attemptCount: 1 });
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      const claimed = (await service.claimNext(batch.id, "worker-a"))!;
      expect(claimed.attemptCount).toBe(attempt);
      await service.failJob(claimed.id, "SAFE_FAILURE");
      if (attempt < 3) await service.retryJob(claimed.id, { schedule: false });
    }
    await expect(service.retryJob(job.id)).rejects.toThrow(/retry limit/i);
    service.close();
  });

  it("requeues a needs-review job for a fresh bounded grading attempt", async () => {
    const { service, root } = await setup();
    const batch = await service.createBatch({
      title: "重新批改",
      assignmentId: "assignment-1",
      rubricVersion: 1,
      concurrency: 1,
      sessionIds: ["session-1"],
    });
    const job = (await service.getBatch(batch.id)).jobs[0]!;
    const database = new Database(path.join(root, "grading.sqlite"));
    database.prepare("UPDATE grading_batch_jobs SET status = 'needs_review', attempt_count = 1 WHERE id = ?").run(job.id);
    database.prepare("UPDATE grading_batches SET status = 'completed' WHERE id = ?").run(batch.id);
    database.close();

    await expect(service.retryJob(job.id, { schedule: false })).resolves.toMatchObject({
      status: "pending",
      attemptCount: 1,
    });
    expect((await service.getBatch(batch.id)).status).toBe("running");
    service.close();
  });

  it("completes a paused batch after its final claimed jobs settle", async () => {
    const { service } = await setup();
    const batch = await service.createBatch({ title: "暂停终态", assignmentId: "assignment-1", rubricVersion: 1, concurrency: 4, sessionIds: sessions().map(({ id }) => id) });
    await service.startBatch(batch.id, { schedule: false });
    const claimed = [];
    for (let index = 0; index < 30; index += 1) claimed.push((await service.claimNext(batch.id, "worker-a"))!);
    await service.pauseBatch(batch.id);
    for (const job of claimed) await service.failJob(job.id, "EXPECTED_TEST_FAILURE");
    expect(await service.getBatch(batch.id)).toMatchObject({ status: "completed", counts: { pending: 0, running: 0, failed: 30 } });
    service.close();
  });

  it("rejects a stale worker settlement after a lease is reclaimed", async () => {
    const { service, setNow } = await setup();
    const batch = await service.createBatch({ title: "租约隔离", assignmentId: "assignment-1", rubricVersion: 1, concurrency: 1, sessionIds: sessions().map(({ id }) => id) });
    await service.startBatch(batch.id, { schedule: false });
    const old = (await service.claimNext(batch.id, "worker-a"))!;
    setNow("2026-08-05T08:00:02.000Z");
    await service.requeueExpiredLeases();
    const current = (await service.claimNext(batch.id, "worker-b"))!;
    expect(current.attemptCount).toBe(2);
    await expect(service.failJob(old.id, "STALE_FAILURE", { leaseOwner: "worker-a", attemptCount: 1 })).rejects.toThrow(/lease/i);
    expect(await service.getJob(old.id)).toMatchObject({ status: "running", leaseOwner: "worker-b", attemptCount: 2 });
    service.close();
  });

  it("fails rather than strands a job whose third lease is lost", async () => {
    const { service, setNow } = await setup();
    const batch = await service.createBatch({ title: "耗尽租约", assignmentId: "assignment-1", rubricVersion: 1, concurrency: 1, sessionIds: sessions().map(({ id }) => id) });
    await service.startBatch(batch.id, { schedule: false });
    let job = (await service.claimNext(batch.id, "worker-a"))!;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      setNow(`2026-08-05T08:00:0${attempt * 2}.000Z`);
      await service.requeueExpiredLeases();
      job = await service.getJob(job.id);
      if (attempt < 3) {
        expect(job.status).toBe("pending");
        job = (await service.claimNext(batch.id, "worker-a"))!;
      }
    }
    expect(job).toMatchObject({ status: "failed", attemptCount: 3, lastErrorCode: "LEASE_EXPIRED" });
    service.close();
  });

  it("rechecks session ownership inside the reservation transaction", async () => {
    const { service, root } = await setup();
    const database = new Database(path.join(root, "grading.sqlite"));
    database.prepare("UPDATE grading_sessions SET grading_status = 'queued' WHERE id = 'session-1'").run();
    database.close();
    await expect(service.createBatch({ title: "并发预留", assignmentId: "assignment-1", rubricVersion: 1, concurrency: 2, sessionIds: sessions().map(({ id }) => id) }))
      .rejects.toThrow(/already being graded/i);
    service.close();
  });
});
