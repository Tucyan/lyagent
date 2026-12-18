import { useTempDirs } from "../../support/workspace.js";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { GradingBatchService, type BatchSessionSummary } from "../../../src/services/grading-batch-service.js";

const tempDir = useTempDirs();

async function fixture(execute: ConstructorParameters<typeof GradingBatchService>[1]["execute"], count = 30) {
  const root = await tempDir("grading-batch-concurrency-");
  const members: BatchSessionSummary[] = Array.from({ length: count }, (_, index) => ({
    id: `session-${index + 1}`,
    assignmentId: "assignment-1",
    rubricVersion: 1,
    conversionStatus: "ready",
    gradingStatus: "not_started",
    studentName: `学生${index + 1}`,
    studentNumber: `2026${String(index + 1).padStart(4, "0")}`,
    submissionTitle: `并发报告${index + 1}`,
  }));
  const database = new Database(path.join(root, "grading.sqlite"));
  database.exec("CREATE TABLE grading_sessions (id TEXT PRIMARY KEY)");
  const insert = database.prepare("INSERT INTO grading_sessions (id) VALUES (?)");
  for (const member of members) insert.run(member.id);
  database.close();
  const service = new GradingBatchService(root, {
    getSession: async (id) => members.find((member) => member.id === id)!,
    execute,
    readResult: async () => ({
      reviewStatus: "needs_review",
      version: 1,
      result: { score: { earned: 80, possible: 100 }, review: { requiresReview: false, reasons: [] } },
      updatedAt: "2026-08-05T08:00:00.000Z",
    }),
  });
  const batch = await service.createBatch({
    title: "并发验收",
    assignmentId: "assignment-1",
    rubricVersion: 1,
    concurrency: 4,
    sessionIds: members.map(({ id }) => id),
  });
  return { service, batch };
}

describe("GradingBatchService scheduling", () => {
  it("schedules a teacher reply received while the previous attempt is still updating the summary", async () => {
    let calls = 0;
    const { service, batch } = await fixture(async () => {
      if (++calls === 1) return { status: "waiting_for_teacher", question: "继续？" };
      return { status: "completed" };
    }, 1);
    try {
      const jobId = (await service.getBatch(batch.id)).jobs[0]!.id;
      vi.spyOn(service, "rebuildSummary").mockImplementationOnce(async () => {
        await service.answerQuestion(jobId, "继续");
        return "";
      });
      await service.startBatch(batch.id);
      await service.waitForIdle(batch.id);
      expect(await service.getJob(jobId)).toMatchObject({ status: "needs_review", attemptCount: 2 });
      expect(calls).toBe(2);
    } finally {
      service.close();
    }
  });

  it("lets teachers answer the third question without spending technical retries or accepting a duplicate", async () => {
    const messages: string[] = [];
    const { service, batch } = await fixture(async (_id, input) => {
      messages.push(input.message);
      if (messages.length <= 3) return { status: "waiting_for_teacher", question: "问题" + messages.length };
      return { status: "failed", errorCode: "MODEL_UNAVAILABLE" };
    }, 1);
    try {
      await service.startBatch(batch.id);
      await service.waitForIdle(batch.id);
      const jobId = (await service.getBatch(batch.id)).jobs[0]!.id;
      for (let round = 1; round <= 3; round++) {
        expect(await service.getJob(jobId)).toMatchObject({ status: "waiting_for_teacher", attemptCount: round });
        const answers = await Promise.allSettled([
          service.answerQuestion(jobId, "答复" + round), service.answerQuestion(jobId, "答复" + round),
        ]);
        await service.waitForIdle(batch.id);
        expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
        expect(messages[round]).toContain("答复" + round);
      }
      expect(await service.getJob(jobId)).toMatchObject({ status: "failed", attemptCount: 4, maxAttempts: 6 });
      for (let i = 0; i < 2; i++) {
        await service.retryJob(jobId);
        await service.waitForIdle(batch.id);
      }
      await expect(service.retryJob(jobId)).rejects.toThrow(/retry limit/i);
      expect(messages).toHaveLength(6);
    } finally {
      service.close();
    }
  });

  it("runs at configured concurrency and pause lets running jobs finish without new claims", async () => {
    let active = 0;
    let maximum = 0;
    let calls = 0;
    const releases: Array<() => void> = [];
    const { service, batch } = await fixture(async () => {
      calls += 1;
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { status: "completed" };
    });

    await service.startBatch(batch.id);
    await vi.waitFor(() => expect(active).toBe(4));
    await service.pauseBatch(batch.id);
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(async () => expect((await service.getBatch(batch.id)).counts.running).toBe(0));
    expect(calls).toBe(4);
    expect((await service.getBatch(batch.id)).counts.pending).toBe(26);

    const drain = setInterval(() => releases.splice(0).forEach((release) => release()), 1);
    await service.resumeBatch(batch.id);
    await service.waitForIdle(batch.id);
    clearInterval(drain);
    expect(maximum).toBe(4);
    expect(calls).toBe(30);
    expect(await service.getBatch(batch.id)).toMatchObject({
      status: "completed",
      counts: { needs_review: 30, pending: 0, running: 0 },
    });
    service.close();
  });

  it("releases slots for a teacher question and an isolated failure", async () => {
    const called: string[] = [];
    let asked = false;
    const { service, batch } = await fixture(async (sessionId, input) => {
      called.push(`${sessionId}:${input.kind}`);
      if (sessionId === "session-1" && !asked) {
        asked = true;
        return { status: "waiting_for_teacher", question: "附件是否为必交？" };
      }
      if (sessionId === "session-2") return { status: "failed", errorCode: "MODEL_UNAVAILABLE" };
      return { status: "completed" };
    });
    await service.startBatch(batch.id);
    await service.waitForIdle(batch.id);
    expect(called).toHaveLength(30);
    expect(await service.getBatch(batch.id)).toMatchObject({
      status: "completed",
      counts: { waiting_for_teacher: 1, failed: 1, needs_review: 28 },
    });
    const waiting = (await service.getBatch(batch.id)).jobs.find((job) => job.status === "waiting_for_teacher")!;
    await service.answerQuestion(waiting.id, "附件不是必交项");
    await service.waitForIdle(batch.id);
    expect(called).toContain("session-1:grade");
    expect(await service.getJob(waiting.id)).toMatchObject({ status: "needs_review", attemptCount: 2 });
    service.close();
  });
});
