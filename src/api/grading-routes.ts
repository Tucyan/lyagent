import multipart from "@fastify/multipart";
import { MultipartAttachmentBudget, rejectMultipartFile } from "./multipart-upload-budget.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { PiAssignmentGrader } from "../agents/assignment-grader/agent.js";
import { sseFrame } from "./streaming/sse.js";
import type { GradingDraft, ReviewReason } from "../schemas/grading.js";
import { GradingDraftConflictError, GradingResultService, GradingReviewRequiredError } from "../services/grading-result-service.js";
import { GradingCsvExportService } from "../services/grading-csv-export-service.js";
import {
  GradingRunService,
  type GradingAgentFactory,
} from "../services/grading-run-service.js";
import {
  GradingConflictError,
  GradingSessionService,
  SubmissionAssetError,
} from "../services/grading-session-service.js";
import type { DocumentConversionClient } from "../services/document-conversion-client.js";
import type { SubmissionConversionOptions } from "../services/submission-conversion-service.js";
import { SubmissionConversionService } from "../services/submission-conversion-service.js";
import { SubmissionTitleService } from "../services/submission-title-service.js";
import {
  resolveStudentIdentity,
  type StudentIdentityClient,
} from "../services/student-identity-service.js";
import type { RubricService } from "../services/rubric-service.js";
import { GradingBatchConflictError, GradingBatchJobNotFoundError, GradingBatchService } from "../services/grading-batch-service.js";
import { CourseDeleteBlockedError } from "./course-write-barrier.js";
import { GradingBatchUploadService } from "../services/grading-batch-upload-service.js";

const sessionParams = z.object({ id: z.string().uuid() });
const runParams = z.object({ id: z.string().uuid(), runId: z.string().uuid() });
const editSubmissionSchema = z.object({
  expectedVersion: z.number().int().positive(),
  markdown: z.string().max(10 * 1024 * 1024),
});
const messageSchema = z.object({
  message: z.string().trim().min(1).max(8_000),
});
const draftSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  draft: z.unknown(),
  note: z.string().trim().max(2_000).optional(),
});
const confirmSchema = z.object({
  expectedVersion: z.number().int().positive(),
  reviewNote: z.string().max(4_000).default(""),
  acknowledgedReasons: z.array(z.string()).default([]),
});
const courseFilterSchema = z.object({ courseId: z.string().uuid().optional() });
const sessionListSchema = z
  .object({
    courseId: z.string().uuid().optional(),
    assignmentId: z.string().uuid().optional(),
    rubricVersion: z.coerce.number().int().positive().optional(),
  })
  .refine(
    (value) => !value.rubricVersion || Boolean(value.assignmentId),
    "assignmentId is required with rubricVersion",
  );
const sessionTitleSchema = z.object({
  title: z.string().trim().min(1).max(80),
});
const batchParams = z.object({ batchId: z.string().uuid() });
const batchJobParams = z.object({ batchId: z.string().uuid(), jobId: z.string().uuid() });
const batchConfirmSchema = z.object({
  items: z.array(z.object({
    jobId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
  })).min(1).max(120).refine((items) => new Set(items.map(({ jobId }) => jobId)).size === items.length, "每份作业只能确认一次"),
  reviewNote: z.string().trim().max(4_000).default(""),
});
const batchListSchema = z.object({
  courseId: z.string().uuid().optional(),
  assignmentId: z.string().uuid().optional(),
  rubricVersion: z.coerce.number().int().positive().optional(),
}).refine((value) => !value.rubricVersion || Boolean(value.assignmentId), "assignmentId is required with rubricVersion");
const createBatchSchema = z.object({
  title: z.string().trim().min(1).max(120),
  assignmentId: z.string().uuid(),
  rubricVersion: z.number().int().positive(),
  concurrency: z.number().int().min(1).max(8),
  autoConfirmHighConfidence: z.boolean().default(false),
  sessionIds: z.array(z.string().uuid()).min(1).max(120),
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
  items: z.array(z.object({ filename: z.string().trim().min(1).max(240) })).min(1).max(120),
});
const batchUploadIdentitySchema = z.object({
  studentName: z.string().trim().min(1).max(120),
  studentNumber: z.string().trim().min(1).max(80),
  submissionTitle: z.string().trim().min(1).max(200).optional(),
});
const csvExportSchema = z.object({
  scope: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("student"),
      courseId: z.string().uuid(),
      studentNumber: z.string().trim().min(1).max(80),
    }),
    z.object({
      kind: z.literal("rubric"),
      assignmentId: z.string().uuid(),
      rubricVersion: z.number().int().positive(),
    }),
    z.object({
      kind: z.literal("batch"),
      batchId: z.string().uuid(),
      includeUnconfirmed: z.boolean().default(false),
    }),
  ]),
  columns: z.object({
    studentName: z.boolean().default(false),
    studentNumber: z.boolean().default(false),
    submissionTitle: z.boolean().default(false),
    rubricName: z.boolean().default(false),
    itemDetails: z.boolean().default(false),
    itemConfidence: z.boolean().default(false),
    totalScore: z.boolean().default(false),
    possibleScore: z.boolean().default(false),
    scoreRate: z.boolean().default(false),
    overallConfidence: z.boolean().default(false),
    reviewStatus: z.boolean().default(false),
    aiSummary: z.boolean().default(false),
    teacherReviewNote: z.boolean().default(false),
    gradingSource: z.boolean().default(false),
    confirmedAt: z.boolean().default(false),
  }).refine((value) => Object.values(value).some(Boolean), "请至少选择一列导出字段"),
});

export interface GradingApiOptions {
  workspaceRoot: string;
  rubrics: RubricService;
  listActiveCourseIds?(): Promise<Set<string>>;
  withAssignmentWrite?<T>(assignmentId: string, action: () => Promise<T>): Promise<T>;
  withBackgroundCourseWrite?<T>(courseId: string, action: () => Promise<T>): Promise<T>;
  identityClient?: StudentIdentityClient;
  conversionClient?: DocumentConversionClient;
  conversionOptions?: SubmissionConversionOptions;
  gradingAgentFactory?: GradingAgentBuilder;
  submissionTitleAgentFactory?: GradingAgentBuilder;
}

export type GradingAgentBuilder = (
  sessionId: string,
  runId: string,
  services: {
    sessions: GradingSessionService;
    results: GradingResultService;
    rubrics: RubricService;
  },
) => PiAssignmentGrader;

export interface GradingApiControl {
  backfillBatchUploadCourses(resolveAssignmentCourse: (assignmentId: string) => Promise<string | undefined>): Promise<void>;
  courseIdForResource(resource: string, id: string, allowUnresolvedUpload?: boolean): Promise<string | undefined>;
  deleteCourseData(courseId: string, assignmentIds: string[], beginDeletion: () => Promise<void>): Promise<void>;
  cancel(runId: string): Promise<boolean | undefined>;
  summarizeByCourse(): Record<string, { sessionCount: number; confirmedCount: number; pendingReviewCount: number; batchCount: number }>;
  close(): void;
}

export function registerGradingApi(
  app: FastifyInstance,
  options: GradingApiOptions,
): GradingApiControl {
  const sessions = new GradingSessionService(
    options.workspaceRoot,
    options.rubrics,
  );
  const results = new GradingResultService(
    options.workspaceRoot,
    sessions,
    options.rubrics,
  );

  const fallback: PiAssignmentGrader = {
    async run() {
      return { kind: "reply", reply: "批改模型尚未配置。" };
    },
  };
  const runs = new GradingRunService(
    options.workspaceRoot,
    sessions,
    options.gradingAgentFactory
      ? (sessionId, runId) =>
          options.gradingAgentFactory!(sessionId, runId, {
            sessions,
            results,
            rubrics: options.rubrics,
          })
      : () => fallback,
    {
      concurrency: 8,
      onDraftOutcome: async (sessionId, draftVersion) => {
        const session = await sessions.getSession(sessionId);
        const enabled = batches.autoConfirmHighConfidenceForSession(sessionId) ?? session.autoConfirmHighConfidence;
        if (enabled) await results.tryAutoConfirm(sessionId, draftVersion);
      },
    },
  );
  const batches = new GradingBatchService(options.workspaceRoot, {
    getSession: (sessionId) => sessions.getSession(sessionId),
    async execute(sessionId, input) {
      const started = input.kind === "grade"
        ? await startGrade(sessionId, input.message, true)
        : await runs.start(sessionId, input);
      const terminal = await runs.waitForTerminal(started.id, 10 * 60_000);
      if (!["completed", "waiting_for_teacher", "failed", "cancelled"].includes(terminal.status))
        throw new Error("Grading run did not reach a terminal state");
      let question: string | undefined;
      if (terminal.status === "waiting_for_teacher") {
        const conversation = await runs.getConversation(sessionId);
        const last = conversation.messages.at(-1);
        if (last?.role === "assistant") question = last.content;
      }
      return {
        status: terminal.status as "completed" | "waiting_for_teacher" | "failed" | "cancelled",
        runId: terminal.id,
        ...(terminal.errorCode ? { errorCode: terminal.errorCode } : {}),
        ...(question ? { question } : {}),
      };
    },
    async readResult(sessionId) {
      const confirmed = await results.readConfirmedResult(sessionId);
      if (confirmed) return {
        reviewStatus: "confirmed" as const,
        confirmationMode: confirmed.confirmationMode ?? ("manual" as const),
        version: confirmed.version,
        result: confirmed.result,
        updatedAt: confirmed.confirmedAt,
      };
      const draft = await results.readDraft(sessionId);
      return draft ? {
        reviewStatus: "needs_review" as const,
        version: draft.version,
        result: draft.result,
        updatedAt: draft.updatedAt,
      } : undefined;
    },
  });
  const csv = new GradingCsvExportService(sessions, results, options.rubrics, batches);
  const conversions = options.conversionClient
    ? new SubmissionConversionService(
        sessions,
        options.conversionClient,
        options.conversionOptions,
      )
    : undefined;
  const titles = options.submissionTitleAgentFactory
    ? new SubmissionTitleService(sessions, (sessionId, runId) =>
        options.submissionTitleAgentFactory!(sessionId, runId, {
          sessions,
          results,
          rubrics: options.rubrics,
        }),
      )
    : undefined;
  const uploads = new GradingBatchUploadService(options.workspaceRoot, {
    resolveIdentity: (input) => resolveStudentIdentity({
      ...input,
      ...(options.identityClient ? { client: options.identityClient } : {}),
    }),
    createSession: (input) => sessions.createSession(input),
    getSession: (id) => sessions.getSession(id),
    updatePreGradingIdentity: (id, identity, item) => sessions.updatePreGradingIdentity(id, identity, item),
    deleteSession: (id) => sessions.deleteSession(id),
    async processConversion(id) {
      if (!conversions) throw new GradingConflictError("报告转换服务尚未配置");
      return conversions.process(id);
    },
    retryConversion: (id) => sessions.retryConversion(id),
    async resolveTitle(id) {
      if (!titles)
        throw new GradingConflictError("请填写作业名称或配置名称识别模型");
      return titles.resolve(id);
    },
    createBatch: (input) => batches.createBatch(input),
    getBatch: (id) => batches.getBatch(id),
  });

  async function visibleByCourse<T extends { courseId?: string | undefined }>(rows: T[], explicitCourse?: string): Promise<T[]> {
    if (explicitCourse || !options.listActiveCourseIds) return rows;
    const active = await options.listActiveCourseIds();
    return rows.filter(({ courseId }) => !courseId || active.has(courseId));
  }

  app.register(async (scoped) => {
    await scoped.register(multipart, {
      limits: {
        files: 101,
        fileSize: 10 * 1024 * 1024,
        fields: 12,
        parts: 113,
      },
    });

    scoped.get("/api/grading/rubrics", async (request) => {
      const query = courseFilterSchema.parse(request.query);
      const assignments = await visibleByCourse(await options.rubrics.listAssignments(query.courseId ? { courseId: query.courseId } : {}), query.courseId);
      const countsByRubric = sessions.countByRubric(query.courseId);
      const available = [];
      for (const assignment of assignments) {
        for (const version of await options.rubrics.listVersions(assignment.id))
          available.push({
            assignmentId: assignment.id,
            title: assignment.title,
            courseId: assignment.courseId,
            version: version.version,
            hash: version.hash,
            rubric: version.rubric,
            ...(countsByRubric.get(`${assignment.id}:${version.version}`) ?? { sessionCount: 0, confirmedCount: 0 }),
          });
      }
      return available;
    });

    scoped.post("/api/grading/batch-uploads", async (request, reply) => {
      const input = createBatchUploadSchema.parse(request.body);
      const { courseId } = await options.rubrics.getAssignment(input.assignmentId);
      await options.rubrics.getVersion(input.assignmentId, input.rubricVersion);
      return reply.code(201).send(await uploads.createUpload({ ...input, ...(courseId ? { courseId } : {}) }));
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
              rejectMultipartFile(part.file, new SubmissionAssetError("SUBMISSION_ASSET_MANIFEST_INVALID", "只能上传一个主报告文件", "file"));
            const bytes = await part.toBuffer();
            if (part.file.truncated)
              throw new SubmissionAssetError("SUBMISSION_ASSET_TOO_LARGE", "单个文件不能超过 10 MiB", part.filename);
            report = { filename: part.filename, bytes };
          } else if (part.fieldname === "asset") {
            if (uploadedAssets.length >= 100)
              rejectMultipartFile(part.file, new SubmissionAssetError("SUBMISSION_ASSET_COUNT_EXCEEDED", "附件数量不能超过 100 个", part.filename));
            const bytes = await attachmentBudget.read(part.file);
            if (part.file.truncated)
              throw new SubmissionAssetError("SUBMISSION_ASSET_TOO_LARGE", "单个附件不能超过 10 MiB", part.filename);
            uploadedAssets.push({ filename: part.filename, bytes });
          } else {
            rejectMultipartFile(part.file, new SubmissionAssetError("SUBMISSION_ASSET_MANIFEST_INVALID", "文件字段必须是 file 或 asset", part.fieldname));
          }
        } else fields[part.fieldname] = String(part.value ?? "");
      }
      if (!report)
        return reply.code(400).send({ code: "VALIDATION_ERROR", message: "A submission file is required", issues: [{ path: "file", message: "A submission file is required" }] });
      let manifest: string[];
      try {
        manifest = z.array(z.string().min(1).max(240)).max(100).parse(JSON.parse(fields.assetManifest || "[]"));
      } catch {
        throw new SubmissionAssetError("SUBMISSION_ASSET_MANIFEST_INVALID", "附件清单必须是有效的 JSON 路径数组", "assetManifest");
      }
      if (manifest.length !== uploadedAssets.length)
        throw new SubmissionAssetError("SUBMISSION_ASSET_MANIFEST_INVALID", "附件清单与上传的 asset 文件数量不一致", "assetManifest");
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
      const identity = batchUploadIdentitySchema.parse(request.body);
      const item = await uploads.patchIdentity(id, itemId, {
        studentName: identity.studentName,
        studentNumber: identity.studentNumber,
        ...(identity.submissionTitle === undefined ? {} : { submissionTitle: identity.submissionTitle }),
      });
      if (item.status === "ready") return reply.code(200).send(item);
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
      if (!options.gradingAgentFactory)
        return reply.code(503).send({ code: "GRADING_MODEL_NOT_CONFIGURED", message: "Configure the grading model before creating a batch" });
      return reply.code(201).send(await uploads.commitUpload(batchUploadParams.parse(request.params).id));
    });
    scoped.delete("/api/grading/batch-uploads/:id", async (request) =>
      uploads.cancelUpload(batchUploadParams.parse(request.params).id),
    );

    scoped.get("/api/grading/batches", async (request) => {
      const query = batchListSchema.parse(request.query);
      const list = await batches.listBatches({
        ...(query.courseId ? { courseId: query.courseId } : {}),
        ...(query.assignmentId ? { assignmentId: query.assignmentId } : {}),
        ...(query.rubricVersion ? { rubricVersion: query.rubricVersion } : {}),
      });
      return visibleByCourse(list, query.courseId);
    });
    scoped.post("/api/grading/batches", async (request, reply) => {
      if (!options.gradingAgentFactory)
        return reply.code(503).send({ code: "GRADING_MODEL_NOT_CONFIGURED", message: "Configure the grading model before creating a batch" });
      return reply.code(201).send(await batches.createBatch(createBatchSchema.parse(request.body)));
    });
    scoped.get("/api/grading/batches/:batchId", async (request) =>
      batches.getBatch(batchParams.parse(request.params).batchId),
    );
    scoped.patch("/api/grading/batches/:batchId", async (request) =>
      batches.renameBatch(
        batchParams.parse(request.params).batchId,
        renameBatchSchema.parse(request.body).title,
      ),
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
    scoped.post("/api/grading/batches/:batchId/jobs/batch-confirm", async (request) => {
      const { batchId } = batchParams.parse(request.params);
      const { items, reviewNote } = batchConfirmSchema.parse(request.body);
      await batches.getBatchSummary(batchId);
      const confirmedIds: string[] = [];
      const skipped: Array<{ jobId: string; code: string }> = [];
      for (const { jobId, expectedVersion } of items) {
        try {
          await batches.confirmJob(batchId, jobId, (job) => results.confirm(job.sessionId, {
            expectedVersion,
            reviewNote: reviewNote || "教师在批次列表正式确认成绩",
            acknowledgedReasons: [],
            confirmationMode: "manual",
            requireNoReview: true,
          }));
          confirmedIds.push(jobId);
        } catch (error) {
          if (error instanceof GradingBatchJobNotFoundError) skipped.push({ jobId, code: "BATCH_JOB_NOT_FOUND" });
          else if (error instanceof GradingReviewRequiredError) skipped.push({ jobId, code: "GRADING_REVIEW_REQUIRED" });
          else if (error instanceof GradingDraftConflictError || error instanceof GradingBatchConflictError)
            skipped.push({ jobId, code: "GRADING_CONFLICT" });
          else throw error;
        }
      }
      await batches.refreshResultsAndRebuildSummary(batchId);
      return { confirmedIds, skipped };
    });
    scoped.post("/api/grading/batches/:batchId/jobs/:jobId/confirm", async (request, reply) => {
      const { batchId, jobId } = batchJobParams.parse(request.params);
      const payload = confirmSchema.parse(request.body);
      try {
        return await confirmBatchJob(batchId, jobId, payload);
      } catch (error) {
        if (error instanceof GradingBatchJobNotFoundError) return reply.code(404).send({ code: "BATCH_JOB_NOT_FOUND" });
        throw error;
      }
    });
    scoped.post("/api/grading/batches/:batchId/jobs/:jobId/answer", async (request, reply) => {
      const { batchId, jobId } = batchJobParams.parse(request.params);
      const job = await batches.getJob(jobId);
      if (job.batchId !== batchId) return reply.code(404).send({ code: "BATCH_JOB_NOT_FOUND" });
      return reply.code(202).send(await batches.answerQuestion(jobId, batchAnswerSchema.parse(request.body).answer));
    });
    scoped.get("/api/grading/batches/:batchId/export.csv", async (request, reply) => {
      const batchId = batchParams.parse(request.params).batchId;
      const { scope } = z.object({ scope: z.enum(["summary", "confirmed"]).default("summary") }).parse(request.query);
      await batches.getBatch(batchId);
      const csv = scope === "confirmed" ? await batches.exportConfirmedResults(batchId) : await batches.refreshResultsAndRebuildSummary(batchId);
      return reply.header("content-disposition", `attachment; filename="batch-grading-${scope}.csv"`)
        .type("text/csv; charset=utf-8").send(csv);
    });

    scoped.post("/api/grading/sessions", async (request, reply) => {
      const parts = request.parts();
      const fields: Record<string, string> = {};
      let upload: { filename: string; bytes: Buffer } | undefined;
      const assetUploads: Array<{ filename: string; bytes: Buffer }> = [];
      const attachmentBudget = new MultipartAttachmentBudget();
      for await (const part of parts) {
        if (part.type === "file") {
          if (part.fieldname === "file") {
            if (upload)
              rejectMultipartFile(part.file, new SubmissionAssetError(
                "SUBMISSION_ASSET_MANIFEST_INVALID",
                "只能上传一个主报告文件",
                "file",
              ));
            const bytes = await part.toBuffer();
            if (part.file.truncated)
              throw new SubmissionAssetError(
                "SUBMISSION_ASSET_TOO_LARGE",
                "单个文件不能超过 10 MiB",
                part.filename,
              );
            upload = { filename: part.filename, bytes };
          } else if (part.fieldname === "asset") {
            if (assetUploads.length >= 100)
              rejectMultipartFile(part.file, new SubmissionAssetError(
                "SUBMISSION_ASSET_COUNT_EXCEEDED",
                "附件数量不能超过 100 个",
                part.filename,
              ));
            const bytes = await attachmentBudget.read(part.file);
            if (part.file.truncated)
              throw new SubmissionAssetError(
                "SUBMISSION_ASSET_TOO_LARGE",
                "单个附件不能超过 10 MiB",
                part.filename,
              );
            assetUploads.push({ filename: part.filename, bytes });
          } else {
            rejectMultipartFile(part.file, new SubmissionAssetError(
              "SUBMISSION_ASSET_MANIFEST_INVALID",
              "文件字段必须是 file 或 asset",
              part.fieldname,
            ));
          }
        } else fields[part.fieldname] = String(part.value ?? "");
      }
      if (!upload)
        return reply
          .code(400)
          .send({
            code: "VALIDATION_ERROR",
            message: "A submission file is required",
          });
      const values = z
        .object({
          assignmentId: z.string().uuid(),
          rubricVersion: z.coerce.number().int().positive(),
          studentName: z.string().default(""),
          studentNumber: z.string().default(""),
          submissionTitle: z.string().trim().max(200).default(""),
          autoStartAfterConversion: z.enum(["true", "false"]).default("false"),
          autoConfirmHighConfidence: z.enum(["true", "false"]).default("false"),
        })
        .parse(fields);
      let assetManifest: string[] = [];
      try {
        const decoded = fields.assetManifest ? JSON.parse(fields.assetManifest) : [];
        assetManifest = z.array(z.string().min(1).max(240)).max(100).parse(decoded);
      } catch {
        throw new SubmissionAssetError(
          "SUBMISSION_ASSET_MANIFEST_INVALID",
          "附件清单必须是有效的 JSON 路径数组",
          "assetManifest",
        );
      }
      if (assetManifest.length !== assetUploads.length)
        throw new SubmissionAssetError(
          "SUBMISSION_ASSET_MANIFEST_INVALID",
          "附件清单与上传的 asset 文件数量不一致",
          "assetManifest",
        );
      if (!values.submissionTitle && !titles)
        return reply
          .code(503)
          .send({
            code: "SUBMISSION_TITLE_MODEL_NOT_CONFIGURED",
            message:
              "Fill in the assignment title or configure the naming model",
          });
      if (
        values.autoStartAfterConversion === "true" &&
        !options.gradingAgentFactory
      )
        return reply
          .code(503)
          .send({
            code: "GRADING_MODEL_NOT_CONFIGURED",
            message:
              "Configure the grading model before enabling automatic grading",
          });
      const create = async () => {
        const identity = await resolveStudentIdentity({
          studentName: values.studentName,
          studentNumber: values.studentNumber,
          filename: upload.filename,
          ...(options.identityClient ? { client: options.identityClient } : {}),
        });
        const temp = await mkdtemp(
          path.join(os.tmpdir(), "course-agent-upload-"),
        );
        const tempPath = path.join(
          temp,
          "submission" + path.extname(upload.filename),
        );
        try {
          await writeFile(tempPath, upload.bytes);
          const session = await sessions.createSession({
            assignmentId: values.assignmentId,
            rubricVersion: values.rubricVersion,
            ...identity,
            ...(values.submissionTitle
              ? { submissionTitle: values.submissionTitle }
              : {}),
            originalPath: tempPath,
            originalFilename: upload.filename,
            autoStartAfterConversion: values.autoStartAfterConversion === "true",
            autoConfirmHighConfidence: values.autoConfirmHighConfidence === "true",
            converterAvailable: Boolean(conversions),
            revisionAssets: assetUploads.map((asset, index) => ({
              path: assetManifest[index]!,
              bytes: asset.bytes,
            })),
          });
          if (session.conversionStatus !== "ready") {
            void conversions?.process(session.id)
              .then(() => finishReadySessionInBackground(session.id))
              .catch(() => undefined);
          } else await finishReadySession(session.id);
          return reply.code(201).send(await sessions.getSession(session.id));
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      };
      return options.withAssignmentWrite ? options.withAssignmentWrite(values.assignmentId, create) : create();
    });

    scoped.get("/api/grading/sessions", async (request) => {
      const query = sessionListSchema.parse(request.query);
      const list = await sessions.listSessions({
        ...(query.courseId ? { courseId: query.courseId } : {}),
        ...(query.assignmentId ? { assignmentId: query.assignmentId } : {}),
        ...(query.rubricVersion ? { rubricVersion: query.rubricVersion } : {}),
      });
      return Promise.all(
        (await visibleByCourse(list, query.courseId)).map(async (session) => {
          if (session.gradingStatus !== "confirmed") return session;
          const confirmed = await results.readConfirmedResult(session.id, { repair: false }).catch(() => undefined);
          return confirmed
            ? { ...session, confirmationMode: confirmed.confirmationMode ?? ("manual" as const) }
            : session;
        }),
      );
    });

    scoped.post("/api/grading/exports/preview", async (request) => {
      const body = csvExportSchema.parse(request.body);
      return csv.preview(body);
    });
    scoped.get("/api/grading/exports/students", async (request) => {
      const query = courseFilterSchema.parse(request.query);
      const list = await sessions.listSessions(query.courseId ? { courseId: query.courseId } : {});
      const grouped = new Map<string, {
        studentNumber: string;
        studentName: string;
        confirmedCount: number;
        totalCount: number;
        confirmedRubrics: Set<string>;
      }>();
      for (const session of await visibleByCourse(list, query.courseId)) {
        const existing = grouped.get(session.studentNumber);
        const confirmedDelta = session.gradingStatus === "confirmed" ? 1 : 0;
        const rubricKey = `${session.assignmentId}:${session.rubricVersion}`;
        if (existing) {
          existing.totalCount += 1;
          existing.confirmedCount += confirmedDelta;
          if (session.gradingStatus === "confirmed") existing.confirmedRubrics.add(rubricKey);
          if (!existing.studentName && session.studentName) existing.studentName = session.studentName;
        } else {
          grouped.set(session.studentNumber, {
            studentNumber: session.studentNumber,
            studentName: session.studentName,
            confirmedCount: confirmedDelta,
            totalCount: 1,
            confirmedRubrics: new Set(session.gradingStatus === "confirmed" ? [rubricKey] : []),
          });
        }
      }
      return Array.from(grouped.values())
        .map(({ confirmedRubrics, ...student }) => ({
          ...student,
          rubricCount: confirmedRubrics.size,
        }))
        .sort((left, right) => {
          const leftHasConfirmed = left.confirmedCount > 0 ? 1 : 0;
          const rightHasConfirmed = right.confirmedCount > 0 ? 1 : 0;
          if (leftHasConfirmed !== rightHasConfirmed) return rightHasConfirmed - leftHasConfirmed;
          return left.studentNumber.localeCompare(right.studentNumber, "zh-CN");
        });
    });
    scoped.post("/api/grading/exports/csv", async (request, reply) => {
      const body = csvExportSchema.parse(request.body);
      const content = await csv.export(body);
      return reply
        .header(
          "content-disposition",
          'attachment; filename="grading-results.csv"',
        )
        .type("text/csv; charset=utf-8")
        .send(content);
    });
    scoped.patch("/api/grading/sessions/:id", async (request) =>
      sessions.renameSession(
        sessionParams.parse(request.params).id,
        sessionTitleSchema.parse(request.body).title,
      ),
    );
    scoped.delete("/api/grading/sessions/:id", async (request, reply) => {
      await sessions.deleteSession(sessionParams.parse(request.params).id);
      return reply.code(204).send();
    });
    scoped.get("/api/grading/sessions/:id", async (request) => {
      const { id } = sessionParams.parse(request.params);
      const session = await sessions.getSession(id);
      return {
        ...session,
        owningBatchId: batches.owningBatchId(id) ?? null,
        rubric: (await options.rubrics.getVersion(session.assignmentId, session.rubricVersion)).rubric,
        submission:
          session.conversionStatus === "ready"
            ? {
                markdown: await sessions.readSubmission(id),
                locked: session.gradingStatus !== "not_started",
              }
            : null,
        draft: (await results.readDraft(id)) ?? null,
        confirmed: (await results.readConfirmedResult(id)) ?? null,
        conversation: await runs.getConversation(id),
      };
    });
    scoped.get("/api/grading/sessions/:id/assets/*", async (request, reply) => {
      const { id } = sessionParams.parse(request.params);
      const assetPath = `assets/${(request.params as { "*": string })["*"]}`;
      return reply
        .type(contentType(assetPath))
        .send(Buffer.from(await sessions.readSubmissionAsset(id, assetPath)));
    });
    scoped.put("/api/grading/sessions/:id/submission", async (request) => {
      const { id } = sessionParams.parse(request.params);
      const payload = editSubmissionSchema.parse(request.body);
      return sessions.saveSubmission(
        id,
        payload.expectedVersion,
        payload.markdown,
      );
    });
    scoped.post(
      "/api/grading/sessions/:id/revisions",
      async (request, reply) => {
        const { id } = sessionParams.parse(request.params);
        const source = await sessions.getSession(id);
        if (
          source.conversionStatus !== "ready" ||
          source.gradingStatus === "not_started"
        )
          throw new GradingConflictError(
            "A revision can only be created after grading has started",
          );
        const temp = await mkdtemp(
          path.join(os.tmpdir(), "course-agent-revision-"),
        );
        const tempPath = path.join(temp, "submission.md");
        try {
          await writeFile(tempPath, await sessions.readSubmission(id), "utf8");
          const locked = await sessions.getLockedSubmission(id);
          const revisionAssets = await Promise.all(
            (locked.assetPaths ?? []).map(async (assetPath) => ({
              path: assetPath,
              bytes: await sessions.readSubmissionAsset(id, assetPath),
            })),
          );
          const revision = await sessions.createSession({
            assignmentId: source.assignmentId,
            rubricVersion: source.rubricVersion,
            studentName: source.studentName,
            studentNumber: source.studentNumber,
            ...(source.submissionTitle
              ? { submissionTitle: source.submissionTitle }
              : {}),
            originalPath: tempPath,
            originalFilename: "submission-revision.md",
            autoStartAfterConversion: false,
            revisionAssets,
          });
          return reply.code(201).send(revision);
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      },
    );
    scoped.post(
      "/api/grading/sessions/:id/conversion/retry",
      async (request, reply) => {
        const { id } = sessionParams.parse(request.params);
        if (!conversions)
          return reply
            .code(503)
            .send({
              code: "CONVERTER_NOT_CONFIGURED",
              message: "The document converter is not configured",
            });
        await sessions.retryConversion(id);
        void conversions
          .process(id)
          .then(() => finishReadySessionInBackground(id))
          .catch(() => undefined);
        return reply.code(202).send(await sessions.getSession(id));
      },
    );
    scoped.post(
      "/api/grading/sessions/:id/title/retry",
      async (request, reply) => {
        if (!titles)
          return reply
            .code(503)
            .send({
              code: "SUBMISSION_TITLE_MODEL_NOT_CONFIGURED",
              message: "The naming model is not configured",
            });
        const { id } = sessionParams.parse(request.params);
        const session = await titles.start(id);
        return reply.code(202).send(session);
      },
    );
    scoped.post("/api/grading/sessions/:id/runs", async (request, reply) => {
      if (!options.gradingAgentFactory)
        return reply
          .code(503)
          .send({
            code: "GRADING_MODEL_NOT_CONFIGURED",
            message: "The grading model is not configured",
          });
      const { id } = sessionParams.parse(request.params);
      const message = z
        .object({
          message: z
            .string()
            .trim()
            .min(1)
            .max(8_000)
            .default("请开始批改当前作业。"),
        })
        .parse(request.body ?? {}).message;
      return reply.code(202).send(await startGrade(id, message));
    });
    scoped.post(
      "/api/grading/sessions/:id/messages",
      async (request, reply) => {
        if (!options.gradingAgentFactory)
          return reply
            .code(503)
            .send({
              code: "GRADING_MODEL_NOT_CONFIGURED",
              message: "The grading model is not configured",
            });
        const { id } = sessionParams.parse(request.params);
        batches.assertDirectRunAllowed(id);
        return reply
          .code(202)
          .send(
            await runs.start(id, {
              kind: "chat",
              message: messageSchema.parse(request.body).message,
            }),
          );
      },
    );
    scoped.get(
      "/api/grading/sessions/:id/runs/:runId/events",
      async (request, reply) => {
        const { id, runId } = runParams.parse(request.params);
        const run = await runs.getRun(runId);
        if (run.sessionId !== id)
          return reply.code(404).send({ code: "RUN_NOT_FOUND" });
        const query = z
          .object({
            after: z.coerce.number().int().nonnegative().default(0),
            follow: z.enum(["true", "false"]).default("true"),
          })
          .parse(request.query);
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        let after = query.after;
        while (true) {
          for (const event of await runs.listEvents(runId, after)) {
            after = event.sequence;
            reply.raw.write(
              `id: ${event.sequence}\n${sseFrame(event.type, event)}`,
            );
          }
          const current = await runs.getRun(runId);
          if (
            query.follow === "false" ||
            [
              "completed",
              "waiting_for_teacher",
              "failed",
              "cancelled",
            ].includes(current.status) ||
            request.raw.destroyed
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        reply.raw.end();
        return reply;
      },
    );
    scoped.put("/api/grading/sessions/:id/draft", async (request) => {
      const { id } = sessionParams.parse(request.params);
      const payload = draftSchema.parse(request.body);
      const saved = await results.submitDraft(
        id,
        payload.expectedVersion,
        payload.draft as GradingDraft,
        {
          type: "teacher",
          id: "local-teacher",
          ...(payload.note ? { note: payload.note } : {}),
        },
      );
      await batches.syncSessionResult(id);
      return saved;
    });
    scoped.post("/api/grading/sessions/:id/validate", async (request) => {
      const { id } = sessionParams.parse(request.params);
      const draft = await results.readDraft(id);
      return { valid: Boolean(draft), draft: draft ?? null };
    });
    scoped.post("/api/grading/sessions/:id/confirm", async (request) => {
      const { id } = sessionParams.parse(request.params);
      const payload = confirmSchema.parse(request.body);
      const job = batches.findSessionJob(id);
      if (job) return confirmBatchJob(job.batchId, job.id, payload);
      return results.confirm(id, {
        ...payload,
        acknowledgedReasons: payload.acknowledgedReasons as ReviewReason[],
        confirmationMode: "manual",
      });
    });
    scoped.get(
      "/api/grading/sessions/:id/export.json",
      async (request, reply) =>
        exportResult(
          results,
          sessionParams.parse(request.params).id,
          "json",
          reply,
        ),
    );
    scoped.get("/api/grading/sessions/:id/export.md", async (request, reply) =>
      exportResult(
        results,
        sessionParams.parse(request.params).id,
        "md",
        reply,
      ),
    );
  });

  async function confirmBatchJob(batchId: string, jobId: string, payload: z.infer<typeof confirmSchema>) {
    const confirmed = await batches.confirmJob(batchId, jobId, (job) => results.confirm(job.sessionId, {
      ...payload,
      acknowledgedReasons: payload.acknowledgedReasons as ReviewReason[],
      confirmationMode: "manual",
      requireReadyDraft: true,
    }));
    await batches.refreshResultsAndRebuildSummary(batchId);
    return confirmed;
  }

  async function startGrade(
    sessionId: string,
    message = "请开始批改当前作业。",
    fromBatch = false,
  ): Promise<Awaited<ReturnType<GradingRunService["start"]>>> {
    if (!fromBatch) batches.assertDirectRunAllowed(sessionId);
    const session = await sessions.getSession(sessionId);
    if (
      !session.submissionTitle ||
      !["provided", "resolved"].includes(session.submissionTitleStatus)
    )
      throw new GradingConflictError(
        "Submission title must be resolved before grading starts",
      );
    await sessions.lockSubmissionForGrading(sessionId, fromBatch ? { allowBatchReservation: true, resumeWaitingForTeacher: true } : {});
    return runs.start(sessionId, { kind: "grade", message }, fromBatch ? { allowBatchReservation: true } : {});
  }

  async function finishReadySession(sessionId: string): Promise<void> {
    let session = await sessions.getSession(sessionId);
    if (session.conversionStatus !== "ready") return;
    if (
      session.submissionTitleStatus === "pending" ||
      session.submissionTitleStatus === "resolving" ||
      session.submissionTitleStatus === "failed"
    ) {
      if (!titles) return;
      try {
        session = await titles.resolve(sessionId);
      } catch {
        return;
      }
    }
    if (session.autoStartAfterConversion && options.gradingAgentFactory)
      await startGrade(session.id);
  }

  async function finishReadySessionInBackground(sessionId: string): Promise<void> {
    if (!options.withBackgroundCourseWrite) return finishReadySession(sessionId);
    const { courseId } = await sessions.getSession(sessionId);
    return options.withBackgroundCourseWrite(courseId, () => finishReadySession(sessionId));
  }

  // Wait only for recovery to admit background work, not for the work itself.
  const recoveringConversions = conversions ? sessions.listPendingConversions().then((pending) => {
    for (const session of pending) void conversions.process(session.id).then(() => finishReadySessionInBackground(session.id)).catch(() => undefined);
  }).catch(() => undefined) : undefined;
  if (titles) {
    void (async () => {
      const all = await sessions.listSessions();
      const pending = all.filter(
        (session) =>
          session.conversionStatus === "ready" &&
          session.submissionTitleStatus === "pending",
      );
      for (const session of pending) await finishReadySessionInBackground(session.id).catch(() => undefined);
    })().catch(() => undefined);
  }
  const recovery = Promise.all([
    recoveringConversions,
    sessions.recoverIdentityMetadata().catch(() => undefined),
    batches.recover().catch(() => undefined),
    uploads.recover().catch(() => undefined),
  ]);

  return {
    backfillBatchUploadCourses: (resolveAssignmentCourse) => uploads.backfillCourseBindings(resolveAssignmentCourse),
    async courseIdForResource(resource, id, allowUnresolvedUpload = false) {
      const binding = sessions.gradingResourceBinding(resource, id);
      if (!binding) return undefined;
      if (binding.courseId) return binding.courseId;
      if (allowUnresolvedUpload) {
        if (!z.uuid().safeParse(binding.assignmentId).success) return undefined;
        const courseId = await options.rubrics.findCourseForLegacyUpload(binding.assignmentId);
        return z.uuid().safeParse(courseId).success ? courseId : undefined;
      }
      return (await options.rubrics.getAssignment(binding.assignmentId)).courseId;
    },
    async deleteCourseData(courseId, assignmentIds, beginDeletion) {
      await recovery;
      const idleTargets = () => {
        const targets = sessions.courseDeletionTargets(courseId, assignmentIds);
        if (targets.active
          || targets.batchIds.some((id) => batches.isBatchExecuting(id))
          || targets.uploadIds.some((id) => uploads.isUploadProcessing(id))
          || targets.sessionIds.some((id) => conversions?.isProcessing(id) || titles?.isProcessing(id) || runs.isSessionExecuting(id)))
          throw new CourseDeleteBlockedError();
        return targets;
      };
      idleTargets();
      await beginDeletion();
      const targets = idleTargets();
      for (const id of targets.batchIds) batches.discardIdleQueue(id);
      await sessions.deleteCourseData(courseId, targets);
    },
    async cancel(runId) {
      try {
        return await runs.cancel(runId);
      } catch {
        return undefined;
      }
    },
    summarizeByCourse() {
      const sessionSummary = sessions.summarizeByCourse();
      const batchCounts = batches.countBatchesByCourse();
      const courseIds = new Set([...Object.keys(sessionSummary), ...Object.keys(batchCounts)]);
      const result: Record<string, { sessionCount: number; confirmedCount: number; pendingReviewCount: number; batchCount: number }> = {};
      for (const courseId of courseIds) {
        const s = sessionSummary[courseId];
        result[courseId] = {
          sessionCount: s?.sessionCount ?? 0,
          confirmedCount: s?.confirmedCount ?? 0,
          pendingReviewCount: s?.pendingReviewCount ?? 0,
          batchCount: batchCounts[courseId] ?? 0,
        };
      }
      return result;
    },
    close() {
      uploads.close();
      batches.close();
      runs.close();
      sessions.close();
    },
  };
}

async function exportResult(
  results: GradingResultService,
  sessionId: string,
  format: "json" | "md",
  reply: FastifyReply,
) {
  const confirmed = await results.readConfirmedResult(sessionId);
  if (!confirmed)
    return reply
      .code(409)
      .send({
        code: "RESULT_NOT_CONFIRMED",
        message: "Only confirmed results can be exported",
      });
  reply.header("content-disposition", `attachment; filename="grading-result-${sessionId}.${format}"`);
  if (format === "json")
    return reply.type("application/json; charset=utf-8").send(confirmed);
  return reply
    .type("text/markdown; charset=utf-8")
    .send(await results.readConfirmedMarkdown(sessionId));
}

function contentType(assetPath: string): string {
  const extension = path.extname(assetPath).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  return "application/octet-stream";
}
