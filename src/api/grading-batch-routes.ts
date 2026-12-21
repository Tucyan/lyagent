import { MultipartAttachmentBudget, rejectMultipartFile } from "./multipart-upload-budget.js";
import type { FastifyInstance } from "fastify";
import path from "node:path";
import { z } from "zod";
import type { ReviewReason } from "../schemas/grading.js";
import {
  GradingDraftConflictError,
  GradingResultService,
  GradingReviewRequiredError,
} from "../services/grading-result-service.js";
import { SubmissionAssetError } from "../services/grading-session-service.js";
import type { RubricService } from "../services/rubric-service.js";
import { GradingBatchService } from "../services/grading-batch-service.js";
import { GradingBatchUploadService } from "../services/grading-batch-upload-service.js";
import { confirmSchema } from "./grading-request-schemas.js";

const batchParams = z.object({ batchId: z.string().uuid() });
const batchJobParams = z.object({ batchId: z.string().uuid(), jobId: z.string().uuid() });
const batchListSchema = z
  .object({
    courseId: z.string().uuid().optional(),
    assignmentId: z.string().uuid().optional(),
    rubricVersion: z.coerce.number().int().positive().optional(),
  })
  .refine(
    (value) => !value.rubricVersion || Boolean(value.assignmentId),
    "assignmentId is required with rubricVersion",
  );
const createBatchSchema = z.object({
  title: z.string().trim().min(1).max(120),
  assignmentId: z.string().uuid(),
  rubricVersion: z.number().int().positive(),
  concurrency: z.number().int().min(1).max(8),
  autoConfirmHighConfidence: z.boolean().default(false),
  autoConfirmOverallThreshold: z.number().min(0).max(1).optional(),
  autoConfirmMinimumThreshold: z.number().min(0).max(1).optional(),
  sessionIds: z.array(z.string().uuid()).min(1).max(120),
});
const batchConfirmSchema = z.object({
  jobs: z
    .array(z.object({ jobId: z.string().uuid(), expectedVersion: z.number().int().positive() }))
    .min(1)
    .max(120)
    .refine((jobs) => new Set(jobs.map((job) => job.jobId)).size === jobs.length),
  reviewNote: z.string().max(4_000).default("教师在批次列表批量确认成绩"),
});
const batchAnswerSchema = z.object({ answer: z.string().trim().min(1).max(8_000) });
const renameBatchSchema = z.object({ title: z.string().trim().min(1).max(120) });
const batchUploadParams = z.object({ id: z.string().uuid() });
const batchUploadItemParams = z.object({ id: z.string().uuid(), itemId: z.string().uuid() });
const createBatchUploadSchema = z.object({
  title: z.string().trim().min(1).max(120),
  assignmentId: z.string().uuid(),
  rubricVersion: z.number().int().positive(),
  concurrency: z.number().int().min(1).max(8),
  autoConfirmHighConfidence: z.boolean().default(false),
  autoConfirmOverallThreshold: z.number().min(0).max(1).optional(),
  autoConfirmMinimumThreshold: z.number().min(0).max(1).optional(),
  items: z
    .array(z.object({ filename: z.string().trim().min(1).max(240) }))
    .min(1)
    .max(120),
});
const batchUploadIdentitySchema = z.object({
  studentName: z.string().trim().min(1).max(120),
  studentNumber: z.string().trim().min(1).max(80),
});
export function registerGradingBatchRoutes(
  scoped: FastifyInstance,
  {
    batches,
    uploads,
    results,
    rubrics,
    gradingEnabled,
  }: {
    batches: GradingBatchService;
    uploads: GradingBatchUploadService;
    results: GradingResultService;
    rubrics: RubricService;
    gradingEnabled: boolean;
  },
) {
  scoped.get("/api/grading/batch-uploads", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.query);
    const assignments = await rubrics.listAssignments({ courseId });
    return uploads.listDrafts(assignments.map(({ id }) => id));
  });
  scoped.post("/api/grading/batch-uploads", async (request, reply) => {
    const input = createBatchUploadSchema.parse(request.body);
    await rubrics.getVersion(input.assignmentId, input.rubricVersion);
    return reply.code(201).send(await uploads.createUpload(input));
  });
  scoped.get("/api/grading/batch-uploads/:id", async (request) =>
    uploads.getUpload(batchUploadParams.parse(request.params).id),
  );
  scoped.put("/api/grading/batch-uploads/:id/items/:itemId/file", async (request, reply) => {
    const { id, itemId } = batchUploadItemParams.parse(request.params);
    let report: { filename: string; bytes: Buffer } | undefined;
    const uploadedAssets: Array<{ filename: string; bytes: Buffer }> = [];
    const fields: Record<string, string> = {};
    const attachmentBudget = new MultipartAttachmentBudget();
    for await (const part of request.parts()) {
      if (part.type === "file") {
        if (part.fieldname === "file") {
          if (report)
            rejectMultipartFile(
              part.file,
              new SubmissionAssetError("SUBMISSION_ASSET_MANIFEST_INVALID", "只能上传一个主报告文件", "file"),
            );
          const bytes = await part.toBuffer();
          if (part.file.truncated)
            throw new SubmissionAssetError("SUBMISSION_ASSET_TOO_LARGE", "单个文件不能超过 10 MiB", part.filename);
          report = { filename: part.filename, bytes };
        } else if (part.fieldname === "asset") {
          if (uploadedAssets.length >= 100)
            rejectMultipartFile(
              part.file,
              new SubmissionAssetError(
                "SUBMISSION_ASSET_COUNT_EXCEEDED",
                "附件数量不能超过 100 个",
                part.filename,
              ),
            );
          const bytes = await attachmentBudget.read(part.file);
          if (part.file.truncated)
            throw new SubmissionAssetError("SUBMISSION_ASSET_TOO_LARGE", "单个附件不能超过 10 MiB", part.filename);
          uploadedAssets.push({ filename: part.filename, bytes });
        } else {
          rejectMultipartFile(
            part.file,
            new SubmissionAssetError(
              "SUBMISSION_ASSET_MANIFEST_INVALID",
              "文件字段必须是 file 或 asset",
              part.fieldname,
            ),
          );
        }
      } else fields[part.fieldname] = String(part.value ?? "");
    }
    if (!report)
      return reply
        .code(400)
        .send({
          code: "VALIDATION_ERROR",
          message: "A submission file is required",
          issues: [{ path: "file", message: "A submission file is required" }],
        });
    let manifest: string[];
    try {
      manifest = z
        .array(z.string().min(1).max(240))
        .max(100)
        .parse(JSON.parse(fields.assetManifest || "[]"));
    } catch {
      throw new SubmissionAssetError(
        "SUBMISSION_ASSET_MANIFEST_INVALID",
        "附件清单必须是有效的 JSON 路径数组",
        "assetManifest",
      );
    }
    if (manifest.length !== uploadedAssets.length)
      throw new SubmissionAssetError(
        "SUBMISSION_ASSET_MANIFEST_INVALID",
        "附件清单与上传的 asset 文件数量不一致",
        "assetManifest",
      );
    const item = await uploads.storeItemFile(id, itemId, {
      filename: report.filename,
      bytes: report.bytes,
      assets: uploadedAssets.map((asset, index) => ({ path: manifest[index]!, bytes: asset.bytes })),
    });
    if (item.status === "pending") uploads.startProcessing(id, itemId);
    return reply.code(202).send(item);
  });
  scoped.patch("/api/grading/batch-uploads/:id/items/:itemId/identity", async (request, reply) => {
    const { id, itemId } = batchUploadItemParams.parse(request.params);
    const item = await uploads.patchIdentity(id, itemId, batchUploadIdentitySchema.parse(request.body));
    uploads.startProcessing(id, itemId);
    return reply.code(202).send(item);
  });
  scoped.post("/api/grading/batch-uploads/:id/items/:itemId/retry", async (request, reply) => {
    const { id, itemId } = batchUploadItemParams.parse(request.params);
    return reply.code(202).send(await uploads.retryItem(id, itemId));
  });
  scoped.delete("/api/grading/batch-uploads/:id/items/:itemId", async (request) => {
    const { id, itemId } = batchUploadItemParams.parse(request.params);
    return uploads.removeItem(id, itemId);
  });
  scoped.post("/api/grading/batch-uploads/:id/commit", async (request, reply) => {
    if (!gradingEnabled)
      return reply
        .code(503)
        .send({
          code: "GRADING_MODEL_NOT_CONFIGURED",
          message: "Configure the grading model before creating a batch",
        });
    return reply.code(201).send(await uploads.commitUpload(batchUploadParams.parse(request.params).id));
  });
  scoped.delete("/api/grading/batch-uploads/:id", async (request) =>
    uploads.cancelUpload(batchUploadParams.parse(request.params).id),
  );

  scoped.get("/api/grading/batches", async (request) => {
    const query = batchListSchema.parse(request.query);
    return batches.listBatches({
      ...(query.courseId ? { courseId: query.courseId } : {}),
      ...(query.assignmentId ? { assignmentId: query.assignmentId } : {}),
      ...(query.rubricVersion ? { rubricVersion: query.rubricVersion } : {}),
    });
  });
  scoped.post("/api/grading/batches", async (request, reply) => {
    if (!gradingEnabled)
      return reply
        .code(503)
        .send({
          code: "GRADING_MODEL_NOT_CONFIGURED",
          message: "Configure the grading model before creating a batch",
        });
    return reply.code(201).send(await batches.createBatch(createBatchSchema.parse(request.body)));
  });
  scoped.get("/api/grading/batches/:batchId", async (request) =>
    batches.getBatch(batchParams.parse(request.params).batchId),
  );
  scoped.patch("/api/grading/batches/:batchId", async (request) =>
    batches.renameBatch(batchParams.parse(request.params).batchId, renameBatchSchema.parse(request.body).title),
  );
  scoped.post("/api/grading/batches/:batchId/start", async (request, reply) =>
    reply.code(202).send(await batches.startBatch(batchParams.parse(request.params).batchId)),
  );
  scoped.post("/api/grading/batches/:batchId/pause", async (request) =>
    batches.pauseBatch(batchParams.parse(request.params).batchId),
  );
  scoped.post("/api/grading/batches/:batchId/resume", async (request, reply) =>
    reply.code(202).send(await batches.resumeBatch(batchParams.parse(request.params).batchId)),
  );
  scoped.post("/api/grading/batches/:batchId/jobs/:jobId/retry", async (request, reply) => {
    const { batchId, jobId } = batchJobParams.parse(request.params);
    const job = await batches.getJob(jobId);
    if (job.batchId !== batchId) return reply.code(404).send({ code: "BATCH_JOB_NOT_FOUND" });
    return reply.code(202).send(await batches.retryJob(jobId));
  });
  scoped.post("/api/grading/batches/:batchId/jobs/:jobId/confirm", async (request, reply) => {
    const { batchId, jobId } = batchJobParams.parse(request.params);
    const job = await batches.getJob(jobId);
    if (job.batchId !== batchId) return reply.code(404).send({ code: "BATCH_JOB_NOT_FOUND" });
    const payload = confirmSchema.parse(request.body);
    const confirmed = await results.confirm(job.sessionId, {
      expectedVersion: payload.expectedVersion,
      reviewNote: payload.reviewNote,
      acknowledgedReasons: payload.acknowledgedReasons as ReviewReason[],
      confirmationMode: "manual",
    });
    await batches.refreshResultsAndRebuildSummary(batchId);
    return confirmed;
  });
  scoped.post("/api/grading/batches/:batchId/jobs/batch-confirm", async (request) => {
    const { batchId } = batchParams.parse(request.params);
    const payload = batchConfirmSchema.parse(request.body);
    const detail = await batches.getBatch(batchId);
    const jobMap = new Map(detail.jobs.map((job) => [job.id, job]));
    const confirmedJobIds: string[] = [];
    const skipped: Array<{ jobId: string; reason: string }> = [];
    let needsSummaryRefresh = false;

    for (const { jobId, expectedVersion } of payload.jobs) {
      const job = jobMap.get(jobId);
      if (!job) {
        skipped.push({ jobId, reason: "JOB_NOT_FOUND" });
        continue;
      }
      if (job.reviewStatus === "confirmed") {
        needsSummaryRefresh = true;
        skipped.push({ jobId, reason: "ALREADY_CONFIRMED" });
        continue;
      }
      if (job.resultVersion !== expectedVersion) {
        skipped.push({ jobId, reason: "RESULT_CHANGED" });
        continue;
      }
      if (job.status !== "needs_review" || job.requiresReview !== false || (job.reviewReasons?.length ?? 0) > 0) {
        skipped.push({ jobId, reason: "NOT_ELIGIBLE" });
        continue;
      }
      try {
        await results.confirm(job.sessionId, {
          expectedVersion,
          reviewNote: payload.reviewNote,
          acknowledgedReasons: [],
          confirmationMode: "manual",
        });
        confirmedJobIds.push(jobId);
        needsSummaryRefresh = true;
      } catch (error) {
        const reason =
          error instanceof GradingDraftConflictError
            ? "RESULT_CHANGED"
            : error instanceof GradingReviewRequiredError
              ? "NOT_ELIGIBLE"
              : "CONFIRM_FAILED";
        skipped.push({ jobId, reason });
      }
    }

    if (needsSummaryRefresh) {
      await batches.refreshResultsAndRebuildSummary(batchId);
    }
    return {
      confirmedCount: confirmedJobIds.length,
      skippedCount: skipped.length,
      confirmedJobIds,
      skipped,
    };
  });
  scoped.post("/api/grading/batches/:batchId/jobs/:jobId/answer", async (request, reply) => {
    const { batchId, jobId } = batchJobParams.parse(request.params);
    const job = await batches.getJob(jobId);
    if (job.batchId !== batchId) return reply.code(404).send({ code: "BATCH_JOB_NOT_FOUND" });
    return reply.code(202).send(await batches.answerQuestion(jobId, batchAnswerSchema.parse(request.body).answer));
  });
  scoped.get("/api/grading/batches/:batchId/export.csv", async (request, reply) => {
    const batchId = batchParams.parse(request.params).batchId;
    const { scope } = z
      .object({ scope: z.enum(["summary", "confirmed"]).default("summary") })
      .parse(request.query);
    await batches.getBatch(batchId);
    const csv =
      scope === "confirmed"
        ? await batches.exportConfirmedResults(batchId)
        : await batches.refreshResultsAndRebuildSummary(batchId);
    return reply
      .header("content-disposition", `attachment; filename="batch-grading-${scope}.csv"`)
      .type("text/csv; charset=utf-8")
      .send(csv);
  });
}
