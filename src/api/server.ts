import { appVersion } from "../core/versions.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { AgentExecutionLimitError } from "../core/agent-execution-budget.js";
import { ZodError, z } from "zod";
import { sseComment, sseFrame } from "./streaming/sse.js";
import type { PiCourseQaAgent } from "../agents/course-qa/agent.js";
import type { CourseQaTitleGenerator } from "../agents/course-qa/title-generator.js";
import { matchesKnowledgeCitation, type CourseQaEvent } from "../schemas/qa-stream.js";
import { lineContentQuerySchema } from "../schemas/knowledge.js";
import { userErrorMessage } from "../schemas/user-feedback.js";
import { KnowledgeAccessError, KnowledgeService } from "../services/knowledge-service.js";
import { DashboardService } from "../services/dashboard-service.js";
import { SessionNotFoundError, SessionService } from "../services/session-service.js";
import type { WebEvidenceService } from "../services/web-evidence-service.js";
import {
  KnowledgeReleaseError,
  MaterialService,
  type KnowledgePlan,
  type SourceSection,
} from "../services/material-service.js";
import type { PiRubricDesigner, RubricDesignEvent, RubricDesignerOutcome } from "../agents/rubric-designer/agent.js";
import { rubricSchema, validateRubric, type Rubric } from "../schemas/rubric.js";
import { RUBRIC_SAFE_PROCESS_SUMMARY, RubricConflictError, RubricService, RubricServiceError, RubricRequestError, RubricValidationError, type RubricConversationTool } from "../services/rubric-service.js";
import { summarizeRubricDraftUpdate } from "../services/rubric-diff-summary.js";
import { registerGradingApi } from "./grading-routes.js";
import { StudentIdentityError, type StudentIdentityClient } from "../services/student-identity-service.js";
import {
  ConversionError,
  ConversionTaskFailedError,
  ConversionUnavailableError,
  type DocumentConversionClient,
} from "../services/document-conversion-client.js";
import {
  convertBinaryDocumentToMarkdownWithMeta,
  sanitizeKnowledgeConvertedMarkdown,
} from "../services/document-markdown-converter.js";
import type { SubmissionConversionOptions } from "../services/submission-conversion-service.js";
import type { GradingAgentBuilder } from "./grading-routes.js";
import { GradingConflictError, GradingSessionError, GradingSessionNotFoundError, SubmissionAssetError, SubmissionContentMismatchError, SubmissionConverterNotConfiguredError, UnsupportedSubmissionTypeError, validateFileSignature } from "../services/grading-session-service.js";
import { GradingDraftConflictError, GradingResultServiceError, GradingReviewRequiredError } from "../services/grading-result-service.js";
import { GradingResultValidationError } from "../schemas/grading.js";
import { GradingBatchConflictError, GradingBatchError } from "../services/grading-batch-service.js";
import { SubmissionTitleError } from "../services/submission-title-service.js";
import { GradingBatchUploadError } from "../services/grading-batch-upload-service.js";
import { ModelConfigService, ModelConfigurationError } from "../services/model-config-service.js";
import { modelBaseUrlSchema } from "../config/model-base-url.js";
import { modelProviderIdSchema } from "../config/app-config.js";
import { pushActiveCourseRelease, StudentSyncClientError } from "../services/student-sync-client.js";

export type MaterialPlanner = (sections: SourceSection[]) => Promise<KnowledgePlan>;
export type CourseQaAgentFactory = (knowledge: Awaited<ReturnType<KnowledgeService["forCourse"]>>, web?: WebEvidenceService) => PiCourseQaAgent;
export type RubricDesignerFactory = (assignmentId: string, rubricService: RubricService) => PiRubricDesigner;

class RubricCourseBindingError extends Error {
  constructor(message = "请选择要绑定的课程") {
    super(message);
    this.name = "RubricCourseBindingError";
  }
}

export interface ServerOptions {
  workspaceRoot: string;
  materialPlanner?: MaterialPlanner;
  courseQaAgentFactory?: CourseQaAgentFactory;
  qaSessionTitleGenerator?: CourseQaTitleGenerator;
  webEvidenceFactory?: () => WebEvidenceService;
  rubricDesignerFactory?: RubricDesignerFactory;
  studentIdentityClient?: StudentIdentityClient;
  conversionClient?: DocumentConversionClient;
  submissionConversionOptions?: SubmissionConversionOptions;
  gradingAgentFactory?: GradingAgentBuilder;
  submissionTitleAgentFactory?: GradingAgentBuilder;
  modelStatus?: { provider: string; model: string; configured: boolean };
  modelConfigService?: ModelConfigService;
  modelApiSecurity?: {
    csrfToken: string;
    allowedOrigin: string;
    isLoopback(request: FastifyRequest): boolean;
  };
  runtimeStatus?: {
    appVersion: string; appPort: number; workspaceConfigured: boolean;
    converter: { provider: "local" | "docling"; status: "starting" | "ready" | "unavailable"; version: string; device: "in-process" | "auto" | "cpu"; port: number };
  };
  requestRestart?: () => void;
  scheduleRestart?: (restart: () => void) => void;
  runtimeOwnerToken?: string;
}

const modelEndpointInputSchema = z.object({
  providerId: modelProviderIdSchema,
  modelId: z.string().trim().min(1).max(160),
  baseUrl: modelBaseUrlSchema,
  apiKey: z.string().trim().min(1).max(20_000).optional(),
}).strict();
const modelSettingsInputSchema = z.object({ primary: modelEndpointInputSchema, vision: modelEndpointInputSchema.optional() }).strict();
const studentSyncInputSchema = z.object({
  serverUrl: modelBaseUrlSchema,
  syncToken: z.string().trim().min(1).max(1_000).optional(),
}).strict();

const createCourseSchema = z.object({ name: z.string().trim().min(1).max(100) });
const updateCourseSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  archived: z.boolean().optional(),
}).refine((value) => value.name !== undefined || value.archived !== undefined, "请提供要更新的课程字段");
const importSchema = z.object({
  files: z.array(z.object({
    relativePath: z.string().min(1).max(240),
    content: z.string().max(10 * 1024 * 1024),
  })).min(1).max(200),
});
const addDraftFilesSchema = z.object({
  expectedVersion: z.number().int().positive(),
  files: importSchema.shape.files,
});
const publishSchema = z.object({ expectedVersion: z.number().int().nonnegative(), expectedManifestHash: z.string().regex(/^[a-f0-9]{64}$/) });
const activateSchema = z.object({ releaseId: z.string().uuid() });
const questionSchema = z.object({ question: z.string().trim().min(1).max(4_000), allowWebSearch: z.boolean().optional().default(false) });
const sessionTitleSchema = z.object({ title: z.string().trim().min(1).max(80) });
const editSchema = z.object({
  expectedVersion: z.number().int().positive(),
  operations: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("rename"), path: z.string().min(1), name: z.string().min(1).max(160) }),
    z.object({ type: z.literal("move"), path: z.string().min(1), directory: z.string().min(1).max(200) }),
    z.object({ type: z.literal("delete"), path: z.string().min(1) }),
  ])).min(1).max(20),
});
const contentEditSchema = z.object({
  expectedVersion: z.number().int().positive(),
  path: z.string().min(1).max(240),
  content: z.string().max(10 * 1024 * 1024),
});
const rubricAssignmentSchema = z.object({
  courseId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(120),
  totalScore: z.number().positive(),
  requirements: z.string().trim().max(100_000).default(""),
  sources: z.array(z.object({ role: z.enum(["rubric_draft", "note"]), name: z.string().trim().min(1).max(160), content: z.string().max(1024 * 1024) })).max(10).default([]),
});
const rubricAssignmentIdSchema = z.object({ assignmentId: z.string().uuid() });
const rubricVersionParamsSchema = z.object({ assignmentId: z.string().uuid(), version: z.coerce.number().int().positive() });
const rubricModeSchema = z.object({ mode: z.enum(["additive", "deductive", "hybrid"]) });
const rubricDraftSchema = z.object({ expectedVersion: z.number().int().nonnegative(), rubric: z.unknown() });
const rubricValueSchema = z.object({ rubric: z.unknown() });
const rubricFreezeSchema = z.object({ expectedVersion: z.number().int().positive(), acknowledgedWarningCodes: z.array(z.string().min(1).max(120)).max(100) });
const rubricChatSchema = z.object({ message: z.string().trim().min(1).max(8_000) });
const rubricTitleSchema = z.object({ title: z.string().trim().min(1).max(120) });

export async function createServer(options: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const setupRequired = options.modelConfigService ? !(await options.modelConfigService.status()).primary.configured : false;
  const materials = new MaterialService(options.workspaceRoot);
  const knowledge = new KnowledgeService(options.workspaceRoot);
  const sessions = new SessionService(options.workspaceRoot);
  const rubrics = new RubricService(options.workspaceRoot);
  const modelStatus = options.modelStatus ?? { provider: "deepseek", model: "deepseek-v4-flash", configured: false };
  const courseRoute = "/api/courses/:courseId";
  const rubricAssignmentRoute = "/api/rubrics/assignments/:assignmentId";
  let courseDeletionInProgress = false;
  let activeWorkspaceRequests = 0;
  let rubricDeletionInProgress = false;
  let activeRubricReferenceRequests = 0;
  app.addHook("onRoute", (route) => {
    const isGrading = route.url.startsWith("/api/grading/");
    const isCourseOrRubric = route.url.startsWith(`${courseRoute}/`) || route.url === courseRoute
      || route.url.startsWith("/api/rubrics/");
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const writesWorkspace = methods.some((method) => /^(POST|PUT|PATCH|DELETE)$/.test(method));
    if (!isGrading && !(isCourseOrRubric && writesWorkspace)) return;
    const deletesCourse = route.url === courseRoute && route.method === "DELETE";
    const deletesRubric = route.url === rubricAssignmentRoute && route.method === "DELETE";
    // These routes can persist a rubric reference after reading the frozen
    // version, even if no previous reference remains when the write happens.
    const createsRubricReference = route.method === "POST" && (
      route.url === "/api/grading/sessions" || route.url === "/api/grading/sessions/:id/revisions"
      || route.url === "/api/grading/batch-uploads"
    );
    const handle = route.handler;
    // Some grading reads repair derived files. Keep those and write handlers
    // out of the cleanup window, including streams that continue after disconnect.
    route.handler = async function (request, reply) {
      if (courseDeletionInProgress || (deletesCourse && activeWorkspaceRequests > 0)) {
        throw new GradingConflictError("工作台正在处理课程、评分或批改请求，请稍后重试");
      }
      if ((deletesRubric && (rubricDeletionInProgress || activeRubricReferenceRequests > 0))
        || (createsRubricReference && rubricDeletionInProgress)) {
        throw new GradingConflictError("正在删除评分标准或新建批改记录，请稍后重试");
      }
      if (deletesCourse) courseDeletionInProgress = true;
      else activeWorkspaceRequests += 1;
      if (deletesRubric) rubricDeletionInProgress = true;
      if (createsRubricReference) activeRubricReferenceRequests += 1;
      try {
        return await handle.call(this, request, reply);
      } finally {
        if (deletesCourse) courseDeletionInProgress = false;
        else activeWorkspaceRequests -= 1;
        if (deletesRubric) rubricDeletionInProgress = false;
        if (createsRubricReference) activeRubricReferenceRequests -= 1;
      }
    };
  });
  const gradingApi = registerGradingApi(app, {
    workspaceRoot: options.workspaceRoot,
    rubrics,
    ...(options.studentIdentityClient ? { identityClient: options.studentIdentityClient } : {}),
    ...(options.conversionClient ? { conversionClient: options.conversionClient } : {}),
    ...(options.submissionConversionOptions ? { conversionOptions: options.submissionConversionOptions } : {}),
    ...(options.gradingAgentFactory ? { gradingAgentFactory: options.gradingAgentFactory } : {}),
    ...(options.submissionTitleAgentFactory ? { submissionTitleAgentFactory: options.submissionTitleAgentFactory } : {}),
  });
  const dashboard = new DashboardService(options.workspaceRoot, modelStatus, {
    rubrics,
    summarizeGradingByCourse: () => gradingApi.summarizeByCourse(),
  });
  const planner = options.materialPlanner ?? defaultPlanner;
  const activeAgentRuns = new Map<string, AbortController>();
  const activeQaTurns = new Map<string, Set<string>>();
  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/api/")) {
      const origin = request.headers.origin;
      if (!isLoopbackHost(request.headers.host)
        || (origin !== undefined && (!isLoopbackOrigin(origin) || (options.modelApiSecurity && origin !== options.modelApiSecurity.allowedOrigin))))
        return reply.code(403).send({ code: "FORBIDDEN", message: "API requests are allowed only from the local application" });
    }
    if (!options.modelConfigService || !request.url.startsWith("/api/") || request.url === "/api/health" || request.url.startsWith("/api/system/model") || request.url === "/api/system/runtime") return;
    if (setupRequired) return reply.code(503).send({ code: "SETUP_REQUIRED", message: "请先完成主模型设置" });
  });
  const startupCourses = await materials.listCourses({ includeArchived: true });
  if (startupCourses.length === 1) await rubrics.bindUnboundAssignments(startupCourses[0]!.id);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ code: "VALIDATION_ERROR", message: "请求参数无效，请检查标出的字段", issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) });
    if (error instanceof KnowledgeAccessError) return reply.code(error.code === "ACTIVE_RELEASE_NOT_FOUND" ? 409 : 422).send({ code: error.code, message: error.message });
    if (error instanceof SessionNotFoundError) return reply.code(404).send({ code: "SESSION_NOT_FOUND", message: error.message });
    if (error instanceof KnowledgeReleaseError) {
      return reply.code(error.code === "CONFLICT" ? 409 : 422).send({ code: error.code, message: error.message });
    }
    if (error instanceof RubricConflictError) return reply.code(409).send({ code: "RUBRIC_CONFLICT", message: "The rubric draft has changed; refresh and try again" });
    if (error instanceof RubricCourseBindingError) return reply.code(422).send({ code: "RUBRIC_COURSE_BINDING_ERROR", message: error.message });
    if (error instanceof RubricValidationError) return reply.code(422).send({ code: "RUBRIC_VALIDATION_FAILED", errors: error.validation.errors, warnings: error.validation.warnings });
    if (error instanceof RubricRequestError) return reply.code(422).send({ code: error.code, message: error.message });
    if (error instanceof RubricServiceError) {
      if (error.message.includes("was not found")) return reply.code(404).send({ code: "RUBRIC_NOT_FOUND", message: "The requested rubric session does not exist" });
      return reply.code(422).send({ code: "RUBRIC_STATE_ERROR", message: "The rubric request is not valid for the current session state" });
    }
    if (error instanceof UnsupportedSubmissionTypeError) return reply.code(415).send({ code: error.code, message: error.message });
    if (error instanceof SubmissionContentMismatchError) return reply.code(422).send({ code: error.code });
    if (error instanceof SubmissionConverterNotConfiguredError) return reply.code(503).send({ code: error.code, message: error.message });
    if (error instanceof ConversionUnavailableError) return reply.code(503).send({ code: "CONVERTER_UNAVAILABLE", message: "文档转换服务（Docling）当前不可用，请确认服务已启动后重试" });
    if (error instanceof ConversionTaskFailedError || error instanceof ConversionError) return reply.code(422).send({ code: "CONVERSION_FAILED", message: "文档转换失败，请检查文件是否损坏、加密或不受支持" });
    if (error instanceof StudentIdentityError) return reply.code(422).send({
      code: error.code,
      message: error.message,
      issues: [
        { path: "studentName", message: "请同时填写学生姓名与学号" },
        { path: "studentNumber", message: "请同时填写学生姓名与学号" },
      ],
    });
    if (error instanceof SubmissionAssetError) return reply.code(422).send({
      code: error.code,
      message: error.message,
      issues: [{ path: error.assetPath, message: error.message }],
    });
    if (error instanceof SubmissionTitleError) return reply.code(422).send({
      code: error.code,
      message: error.message,
    });
    if (error instanceof GradingSessionNotFoundError) return reply.code(404).send({ code: "GRADING_SESSION_NOT_FOUND", message: error.message });
    if (error instanceof GradingConflictError || error instanceof GradingDraftConflictError) return reply.code(409).send({ code: "GRADING_CONFLICT", message: error.message });
    if (error instanceof GradingBatchConflictError) return reply.code(409).send({ code: error.code, message: error.message });
    if (error instanceof GradingBatchError) return reply.code(422).send({ code: "GRADING_BATCH_ERROR", message: error.message });
    if (error instanceof GradingBatchUploadError) {
      const status = error.code.endsWith("NOT_FOUND") ? 404
        : ["BATCH_UPLOAD_COMMITTED", "BATCH_UPLOAD_NOT_READY", "GRADING_BATCH_DUPLICATE_STUDENT"].includes(error.code) ? 409
          : 422;
      return reply.code(status).send({ code: error.code, message: error.message });
    }
    if (error instanceof GradingResultValidationError) return reply.code(422).send({ code: "GRADING_RESULT_INVALID", message: error.message });
    if (error instanceof ModelConfigurationError) return reply.code(422).send({ code: "MODEL_CONFIGURATION_FAILED", reason: error.reason, message: "The model configuration could not be verified" });
    if (error instanceof StudentSyncClientError) return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    if (error instanceof GradingReviewRequiredError || error instanceof GradingResultServiceError || error instanceof GradingSessionError) return reply.code(422).send({ code: "GRADING_ERROR", message: error.message });
    const requestError = error as NodeJS.ErrnoException & { statusCode?: unknown };
    const multipartErrors: Record<string, { code: string; message: string; path: string }> = {
      FST_REQ_FILE_TOO_LARGE: { code: "MULTIPART_FILE_TOO_LARGE", message: "上传文件超过允许大小", path: "file" },
      FST_FILES_LIMIT: { code: "MULTIPART_FILE_COUNT_EXCEEDED", message: "上传文件数量超过允许上限", path: "file" },
      FST_FIELDS_LIMIT: { code: "MULTIPART_FIELD_COUNT_EXCEEDED", message: "上传字段数量超过允许上限", path: "request" },
      FST_PARTS_LIMIT: { code: "MULTIPART_PART_COUNT_EXCEEDED", message: "上传内容数量超过允许上限", path: "request" },
    };
    const multipartError = requestError.code ? multipartErrors[requestError.code] : undefined;
    if (multipartError)
      return reply.code(typeof requestError.statusCode === "number" ? requestError.statusCode : 400).send({
        code: multipartError.code,
        message: multipartError.message,
        issues: [{ path: multipartError.path, message: multipartError.message }],
      });
    if (typeof requestError.statusCode === "number" && requestError.statusCode >= 400 && requestError.statusCode < 500) {
      return reply.code(requestError.statusCode).send({ code: requestError.code ?? "REQUEST_ERROR", message: "请求内容无效，请检查上传字段与文件" });
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ code: "NOT_FOUND", message: "The requested resource does not exist" });
    return reply.code(500).send({ code: "INTERNAL_ERROR", message: "Unexpected server error" });
  });

  const defaultRuntimeStatus = {
    appVersion,
    appPort: 0,
    converter: { provider: "local" as const, status: "unavailable" as const, version: "local-mupdf-fflate", device: "in-process" as const, port: 0 },
    workspaceConfigured: false,
  };
  let inflightConverterCheck: Promise<{ version?: string } | undefined> | undefined;
  const resolveRuntimeStatus = async () => {
    const base = options.runtimeStatus ?? defaultRuntimeStatus;
    if (!options.conversionClient) return base;
    if (!inflightConverterCheck) {
      inflightConverterCheck = options.conversionClient
        .health(AbortSignal.timeout(1_500))
        .catch(() => undefined)
        .finally(() => { inflightConverterCheck = undefined; });
    }
    const health = await inflightConverterCheck;
    return {
      ...base,
      converter: {
        ...base.converter,
        status: health ? "ready" as const : "unavailable" as const,
        ...(health?.version ? { version: health.version } : {}),
      },
    };
  };

  app.get("/api/health", async (_request, reply) => {
    if (options.runtimeOwnerToken) reply.header("x-course-agent-owner", options.runtimeOwnerToken);
    const runtime = options.runtimeStatus ? await resolveRuntimeStatus() : undefined;
    return { ok: true, ...(runtime ? { ready: runtime.converter.status === "ready" } : {}), ...(options.runtimeOwnerToken ? { instanceId: options.runtimeOwnerToken } : {}) };
  });
  app.get("/api/system/runtime", async () => resolveRuntimeStatus());
  app.post("/api/agent-runs/:runId/cancel", async (request, reply) => {
    const { runId } = z.object({ runId: z.string().uuid() }).parse(request.params);
    const controller = activeAgentRuns.get(runId);
    if (!controller) {
      const cancelled = await gradingApi.cancel(runId);
      return cancelled === undefined ? reply.code(404).send({ cancelled: false }) : { cancelled };
    }
    controller.abort();
    return { cancelled: true };
  });
  app.get("/api/system/models", async (_request, reply) => {
    if (options.modelApiSecurity) {
      reply.header("cache-control", "no-store");
      reply.header("x-csrf-token", options.modelApiSecurity.csrfToken);
    }
    return options.modelConfigService ? options.modelConfigService.status() : ({ primary: { providerId: modelStatus.provider, modelId: modelStatus.model, baseUrl: "https://api.deepseek.com", configured: modelStatus.configured } });
  });
  app.post("/api/system/models/test", async (request, reply) => {
    if (!authorizeModelWrite(request, options.modelApiSecurity)) return reply.code(403).send({ code: "FORBIDDEN", message: "Model settings writes are allowed only from the local application" });
    if (!options.modelConfigService) return reply.code(503).send({ code: "MODEL_SETTINGS_UNAVAILABLE", message: "Model settings are unavailable" });
    return options.modelConfigService.test(modelSettingsInputSchema.parse(request.body));
  });
  app.put("/api/system/models", async (request, reply) => {
    if (!authorizeModelWrite(request, options.modelApiSecurity)) return reply.code(403).send({ code: "FORBIDDEN", message: "Model settings writes are allowed only from the local application" });
    if (!options.modelConfigService) return reply.code(503).send({ code: "MODEL_SETTINGS_UNAVAILABLE", message: "Model settings are unavailable" });
    const saved = await options.modelConfigService.save(modelSettingsInputSchema.parse(request.body));
    const response = { ...saved, restartScheduled: Boolean(options.requestRestart), ...(options.runtimeOwnerToken ? { instanceId: options.runtimeOwnerToken } : {}) };
    if (options.requestRestart) reply.raw.once("finish", () => (options.scheduleRestart ?? ((restart) => setTimeout(restart, 50)))(options.requestRestart!));
    reply.send(response);
    return reply;
  });
  app.get("/api/system/model", async () => {
    const webSearchEnabled = Boolean(options.webEvidenceFactory);
    if (!options.modelConfigService) return { ...modelStatus, webSearchEnabled };
    const status = (await options.modelConfigService.status()).primary;
    return { provider: status.providerId, model: status.modelId, configured: status.configured, webSearchEnabled };
  });
  app.get("/api/system/student-sync", async (_request, reply) => {
    if (options.modelApiSecurity) {
      reply.header("cache-control", "no-store");
      reply.header("x-csrf-token", options.modelApiSecurity.csrfToken);
    }
    return options.modelConfigService ? options.modelConfigService.getStudentSyncStatus() : { configured: false };
  });
  app.put("/api/system/student-sync", async (request, reply) => {
    if (!authorizeModelWrite(request, options.modelApiSecurity)) return reply.code(403).send({ code: "FORBIDDEN", message: "Student sync settings writes are allowed only from the local application" });
    if (!options.modelConfigService) return reply.code(503).send({ code: "MODEL_SETTINGS_UNAVAILABLE", message: "Settings storage is unavailable" });
    const parsed = studentSyncInputSchema.parse(request.body);
    return options.modelConfigService.saveStudentSync({
      serverUrl: parsed.serverUrl,
      ...(parsed.syncToken ? { syncToken: parsed.syncToken } : {}),
    });
  });
  app.post<{ Params: { courseId: string } }>("/api/courses/:courseId/sync-to-student", async (request) => {
    if (!options.modelConfigService) throw new StudentSyncClientError("SYNC_NOT_CONFIGURED", "请先配置学生端服务器地址与同步令牌", 400);
    const creds = await options.modelConfigService.resolveStudentSyncCredentials();
    if (!creds) throw new StudentSyncClientError("SYNC_NOT_CONFIGURED", "请先配置学生端服务器地址与同步令牌", 400);
    const courseId = z.string().uuid().parse(request.params.courseId);
    return pushActiveCourseRelease({
      workspaceRoot: options.workspaceRoot,
      courseId,
      serverUrl: creds.serverUrl,
      syncToken: creds.syncToken,
    });
  });
  app.get("/api/dashboard", async () => dashboard.snapshot());
  app.get("/api/rubrics/assignments", async (request) => {
    const query = z.object({ courseId: z.string().uuid().optional() }).parse(request.query);
    const list = await rubrics.listAssignments(query.courseId ? { courseId: query.courseId } : {});
    return Promise.all(list.map(async (assignment) => {
      const versions = await rubrics.listVersions(assignment.id).catch(() => []);
      return {
        ...assignment,
        frozenVersionCount: versions.length,
        latestFrozenVersion: versions[0]?.version ?? null,
      };
    }));
  });
  app.post("/api/rubrics/assignments", async (request, reply) => {
    const input = rubricAssignmentSchema.parse(request.body);
    const courses = await materials.listCourses();
    const courseId = input.courseId ?? (courses.length === 1 ? courses[0]!.id : undefined);
    if (!courseId) throw new RubricCourseBindingError();
    if (!courses.some((course) => course.id === courseId)) throw new RubricCourseBindingError("所选课程不存在或已被移除，请刷新后重试");
    return reply.code(201).send(await rubrics.createAssignment({ ...input, courseId }));
  });
  app.get("/api/rubrics/assignments/:assignmentId", async (request) => rubrics.getAssignment(rubricAssignmentIdSchema.parse(request.params).assignmentId));
  app.put("/api/rubrics/assignments/:assignmentId", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const { courseId, ...rest } = rubricAssignmentSchema.parse(request.body);
    return rubrics.updateAssignment(assignmentId, {
      ...rest,
      ...(courseId ? { courseId } : {}),
    });
  });
  app.get("/api/rubrics/assignments/:assignmentId/sources/:sourceId", async (request) => {
    const { assignmentId, sourceId } = z.object({ assignmentId: z.string().uuid(), sourceId: z.string().uuid() }).parse(request.params);
    const assignment = await rubrics.getAssignment(assignmentId);
    const meta = assignment.sources.find((item) => item.id === sourceId);
    if (!meta) throw new RubricServiceError("Rubric source was not found");
    return { ...meta, content: await rubrics.readSource(assignmentId, sourceId) };
  });
  app.get("/api/rubrics/assignments/:assignmentId/session", async (request) => (await rubrics.getDesignSession(rubricAssignmentIdSchema.parse(request.params).assignmentId)) ?? null);
  app.patch("/api/rubrics/assignments/:assignmentId", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    return rubrics.renameAssignment(assignmentId, rubricTitleSchema.parse(request.body).title);
  });
  app.delete(rubricAssignmentRoute, async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    if (gradingApi.hasRubricReferences(assignmentId)) {
      return reply.code(409).send({
        code: "RUBRIC_IN_USE",
        message: "该评分标准关联批改会话、批次或上传草稿，无法删除。需要修改标准时，可从冻结版本创建修订。",
      });
    }
    await rubrics.deleteAssignment(assignmentId);
    return reply.code(204).send();
  });
  app.get("/api/rubrics/assignments/:assignmentId/recommendations", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const assignment = await rubrics.getAssignment(assignmentId);
    if (assignment.sources.length === 0 || !options.rubricDesignerFactory) return { source: "static" as const, ...staticRubricRecommendation() };
    try {
      const sources = await Promise.all(assignment.sources.map((source) => rubrics.readSource(assignmentId, source.id)));
      return { source: "model" as const, ...(await options.rubricDesignerFactory(assignmentId, rubrics).recommendModes(sources)) };
    } catch {
      return { source: "static" as const, ...staticRubricRecommendation() };
    }
  });
  app.put("/api/rubrics/assignments/:assignmentId/mode", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const session = await rubrics.selectMode(assignmentId, rubricModeSchema.parse(request.body).mode);
    return { ...session, state: options.rubricDesignerFactory ? "ready" : "manual" };
  });
  app.put("/api/rubrics/assignments/:assignmentId/mode/stream", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const { mode } = rubricModeSchema.parse(request.body);
    await assertRubricCanOpenDraft(rubrics, assignmentId);
    await rubrics.selectMode(assignmentId, mode);
    if (!options.rubricDesignerFactory) {
      const assignment = await rubrics.getAssignment(assignmentId);
      const draft = (await rubrics.getDraft(assignmentId)) ?? await rubrics.createDraft(assignmentId, manualRubric(mode, assignment.totalScore));
      return { selectedMode: mode, state: "manual", draft };
    }
    const previousDraft = await rubrics.getDraft(assignmentId);
    return streamRubricDesign(request, reply, options.rubricDesignerFactory(assignmentId, rubrics), "请根据当前作业要求和参考资料生成第一版评分表。", (outcome) => persistRubricDesignOutcome(rubrics, assignmentId, outcome), (user, assistant) => rubrics.appendConversationTurn(assignmentId, user, assistant), activeAgentRuns, previousDraft?.rubric);
  });
  app.get("/api/rubrics/assignments/:assignmentId/draft", async (request) => (await rubrics.getDraft(rubricAssignmentIdSchema.parse(request.params).assignmentId)) ?? null);
  app.put("/api/rubrics/assignments/:assignmentId/draft", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const payload = rubricDraftSchema.parse(request.body);
    const parsed = rubricSchema.parse(payload.rubric);
    if (payload.expectedVersion === 0) return rubrics.createDraft(assignmentId, parsed);
    return rubrics.replaceDraft(assignmentId, payload.expectedVersion, parsed);
  });
  app.post("/api/rubrics/assignments/:assignmentId/validate", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    await rubrics.getAssignment(assignmentId);
    const rubric = rubricSchema.parse(rubricValueSchema.parse(request.body).rubric);
    const validation = validateRubric(rubric);
    if (validation.errors.length > 0) return reply.code(422).send({ code: "RUBRIC_VALIDATION_FAILED", ...validation });
    return validation;
  });
  app.post("/api/rubrics/assignments/:assignmentId/freeze", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const payload = rubricFreezeSchema.parse(request.body);
    return reply.code(201).send(await rubrics.freeze(assignmentId, payload.expectedVersion, payload.acknowledgedWarningCodes));
  });
  app.get("/api/rubrics/assignments/:assignmentId/versions", async (request) => rubrics.listVersions(rubricAssignmentIdSchema.parse(request.params).assignmentId));
  app.get("/api/rubrics/assignments/:assignmentId/versions/:version", async (request) => {
    const { assignmentId, version } = rubricVersionParamsSchema.parse(request.params);
    return rubrics.getVersion(assignmentId, version);
  });
  app.post("/api/rubrics/assignments/:assignmentId/versions/:version/revisions", async (request) => {
    const { assignmentId, version } = rubricVersionParamsSchema.parse(request.params);
    return rubrics.createRevision(assignmentId, version);
  });
  app.get("/api/rubrics/assignments/:assignmentId/versions/:version/export.json", async (request, reply) => {
    const { assignmentId, version } = rubricVersionParamsSchema.parse(request.params);
    return reply.type("application/json; charset=utf-8").send(await rubrics.getVersion(assignmentId, version));
  });
  app.get("/api/rubrics/assignments/:assignmentId/versions/:version/export.md", async (request, reply) => {
    const { assignmentId, version } = rubricVersionParamsSchema.parse(request.params);
    return reply.type("text/markdown; charset=utf-8").send(await rubrics.renderVersionMarkdown(assignmentId, version));
  });
  app.post("/api/rubrics/assignments/:assignmentId/messages/stream", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const { message } = rubricChatSchema.parse(request.body);
    if (!await rubrics.getDesignSession(assignmentId)) throw new RubricServiceError("Select a scoring mode before starting rubric design");
    await assertRubricCanOpenDraft(rubrics, assignmentId);
    if (!options.rubricDesignerFactory) return reply.code(200).send({ state: "manual", message: "Manual rubric editing is available while the model is not configured." });
    const previousDraft = await rubrics.getDraft(assignmentId);
    return streamRubricDesign(request, reply, options.rubricDesignerFactory(assignmentId, rubrics), message, (outcome) => persistRubricDesignOutcome(rubrics, assignmentId, outcome), (user, assistant) => rubrics.appendConversationTurn(assignmentId, user, assistant), activeAgentRuns, previousDraft?.rubric);
  });
  app.get("/api/courses", async (request) => {
    const query = z.object({ includeArchived: z.enum(["true", "false"]).optional() }).parse(request.query);
    return materials.listCourses({ includeArchived: query.includeArchived === "true" });
  });
  app.post("/api/courses", async (request, reply) => {
    const course = await materials.createCourse(createCourseSchema.parse(request.body).name);
    return reply.code(201).send(course);
  });
  app.patch("/api/courses/:courseId", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    const body = updateCourseSchema.parse(request.body);
    return materials.updateCourse(courseId, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.archived !== undefined ? { archived: body.archived } : {}),
    });
  });
  app.delete(courseRoute, async (request, reply) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    const assignments = await rubrics.listAssignments({ courseId });
    const assignmentIds = assignments.map((assignment) => assignment.id);
    await gradingApi.deleteCourseData(courseId, assignmentIds);
    for (const assignment of assignments) {
      await rubrics.deleteAssignment(assignment.id);
    }
    await materials.deleteCourse(courseId);
    return reply.code(204).send();
  });

  app.post("/api/courses/:courseId/imports", { bodyLimit: 64 * 1024 * 1024 }, async (request, reply) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    const payload = importSchema.parse(request.body);
    const imported = await materials.createImport(courseId, payload.files);
    const draft = await materials.planImport(courseId, imported.id, planner);
    return reply.code(201).send({ ...imported, draftVersion: draft.version, manifestHash: draft.manifestHash, status: "ready" });
  });

  await app.register(async (scoped) => {
    await scoped.register(multipart, {
      limits: { fileSize: 10 * 1024 * 1024, files: 50, fields: 100, parts: 150 },
    });
    scoped.post("/api/courses/:courseId/convert-documents", async (request) => {
      const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
      await materials.listDrafts(courseId);
      const uploaded: Array<{ relativePath: string; bytes: Buffer }> = [];
      let totalBytes = 0;
      for await (const part of request.parts()) {
        if (part.type !== "file") continue;
        if (part.fieldname !== "file" && part.fieldname !== "files") {
          part.file.resume();
          continue;
        }
        const bytes = await part.toBuffer();
        totalBytes += bytes.byteLength;
        if (totalBytes > 50 * 1024 * 1024) {
          throw new KnowledgeReleaseError("单次上传转换文件总大小不能超过 50 MiB");
        }
        uploaded.push({ relativePath: part.filename || "document.md", bytes });
      }
      if (uploaded.length === 0) {
        throw new KnowledgeReleaseError("请选择至少一个要导入的讲义文件");
      }
      const converted: Array<{ relativePath: string; content: string }> = [];
      const supported = new Set([".md", ".markdown", ".txt", ".docx", ".pdf"]);
      for (const item of uploaded) {
        const normalizedRel = item.relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
        const ext = path.posix.extname(normalizedRel).toLowerCase();
        if (!supported.has(ext)) {
          throw new KnowledgeReleaseError(
            `不支持的课程资料格式：${item.relativePath}（仅支持 .md、.markdown、.txt、.docx、.pdf）`,
            "KNOWLEDGE_UNSUPPORTED_FORMAT",
          );
        }
        if (item.bytes.byteLength === 0) {
          throw new KnowledgeReleaseError(`文件内容为空：${item.relativePath}`, "KNOWLEDGE_EMPTY_FILE");
        }
        validateFileSignature(ext, item.bytes);
        const targetPath = normalizedRel.slice(0, normalizedRel.length - ext.length) + (ext === ".markdown" ? ".markdown" : ".md");
        if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
          let content: string;
          try {
            content = new TextDecoder("utf-8", { fatal: true }).decode(item.bytes);
          } catch {
            throw new KnowledgeReleaseError(
              `文本文件不是有效的 UTF-8 编码：${item.relativePath}`,
              "KNOWLEDGE_INVALID_ENCODING",
            );
          }
          converted.push({ relativePath: targetPath, content });
          continue;
        }
        if (!options.conversionClient) {
          throw new SubmissionConverterNotConfiguredError();
        }
        const basename = path.posix.basename(normalizedRel);
        const { markdown: rawMarkdown, documentMeta } = await convertBinaryDocumentToMarkdownWithMeta(
          options.conversionClient,
          { filename: basename, bytes: item.bytes },
          {
            pollIntervalMs: options.submissionConversionOptions?.pollIntervalMs ?? 500,
            timeoutMs: (options.submissionConversionOptions?.taskTimeoutSeconds ?? 300) * 1000,
          },
        );
        if (
          ext === ".pdf"
          && documentMeta?.format === "pdf"
          && documentMeta.perPageChars?.length
          && documentMeta.perPageChars.every((count) => count < 10)
        ) {
          throw new KnowledgeReleaseError(
            `无法导入纯扫描版 PDF（${item.relativePath}）：未检测到可提取文本层，请先转为带文本层的 PDF 或 Markdown`,
            "KNOWLEDGE_SCANNED_PDF_UNSUPPORTED",
          );
        }
        converted.push({
          relativePath: targetPath,
          content: sanitizeKnowledgeConvertedMarkdown(rawMarkdown),
        });
      }
      return { files: converted };
    });
  });

  app.get("/api/courses/:courseId/imports/:importId", async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    return materials.getImport(courseId, importId);
  });
  app.delete("/api/courses/:courseId/imports/:importId", async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    await materials.deleteDraft(courseId, importId);
    return { deleted: true };
  });
  app.post("/api/courses/:courseId/imports/:importId/files", { bodyLimit: 64 * 1024 * 1024 }, async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    const payload = addDraftFilesSchema.parse(request.body);
    return materials.addFilesToDraft(courseId, importId, payload.expectedVersion, payload.files);
  });
  app.get("/api/courses/:courseId/imports/:importId/tree", async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    return materials.getDraft(courseId, importId);
  });
  app.get("/api/courses/:courseId/imports/:importId/content", async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    const { path: relativePath } = z.object({ path: z.string().min(1).max(240) }).parse(request.query);
    return { content: await materials.readDraftContent(courseId, importId, relativePath) };
  });
  app.patch("/api/courses/:courseId/imports/:importId/content", { bodyLimit: 16 * 1024 * 1024 }, async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    const payload = contentEditSchema.parse(request.body);
    return materials.updateDraftContent(courseId, importId, payload.expectedVersion, payload.path, payload.content);
  });
  app.patch("/api/courses/:courseId/imports/:importId/tree", async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    const payload = editSchema.parse(request.body);
    return materials.editDraft(courseId, importId, payload.expectedVersion, payload.operations);
  });
  app.post("/api/courses/:courseId/imports/:importId/rerun", async (request) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    const payload = z.object({ expectedVersion: z.number().int().positive().optional() }).optional().parse(request.body ?? undefined);
    return materials.planImport(courseId, importId, planner, payload?.expectedVersion);
  });
  app.post("/api/courses/:courseId/imports/:importId/publish", async (request, reply) => {
    const { courseId, importId } = z.object({ courseId: z.string().uuid(), importId: z.string().uuid() }).parse(request.params);
    const payload = publishSchema.parse(request.body);
    return reply.code(201).send(await materials.publish(courseId, importId, payload.expectedVersion, payload.expectedManifestHash));
  });

  app.get("/api/courses/:courseId/releases", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    return materials.listReleases(courseId);
  });
  app.get("/api/courses/:courseId/drafts", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    return materials.listDrafts(courseId);
  });
  app.get("/api/courses/:courseId/active", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    return materials.getActiveRelease(courseId);
  });
  app.post("/api/courses/:courseId/active", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    return materials.activateRelease(courseId, activateSchema.parse(request.body).releaseId);
  });
  app.get("/api/courses/:courseId/releases/:releaseId/tree", async (request) => {
    const { courseId, releaseId } = z.object({ courseId: z.string().uuid(), releaseId: z.string().uuid() }).parse(request.params);
    return materials.getReleaseTree(courseId, releaseId);
  });
  app.post("/api/courses/:courseId/releases/:releaseId/revisions", async (request, reply) => {
    const { courseId, releaseId } = z.object({ courseId: z.string().uuid(), releaseId: z.string().uuid() }).parse(request.params);
    const { imported, draft } = await materials.createRevisionDraft(courseId, releaseId);
    return reply.code(201).send({
      ...imported,
      draftVersion: draft.version,
      manifestHash: draft.manifestHash,
      tree: draft.tree,
    });
  });
  app.get("/api/courses/:courseId/releases/:releaseId/content", async (request) => {
    const { courseId, releaseId } = z.object({ courseId: z.string().uuid(), releaseId: z.string().uuid() }).parse(request.params);
    const { path: relativePath } = z.object({ path: z.string().min(1).max(240) }).parse(request.query);
    return { content: await materials.readReleaseContent(courseId, releaseId, relativePath) };
  });

  app.post("/api/courses/:courseId/qa/sessions", async (request, reply) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    const courseKnowledge = await knowledge.forCourse(courseId);
    return reply.code(201).send(await sessions.create(courseId, courseKnowledge.release.id));
  });
  app.get("/api/courses/:courseId/qa/sessions", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    return sessions.list(courseId);
  });
  app.get("/api/courses/:courseId/qa/active", async (request) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    const courseKnowledge = await knowledge.forCourse(courseId);
    const releases = await materials.listReleases(courseId).catch(() => []);
    const releaseIndex = releases.findIndex((release) => release.id === courseKnowledge.release.id);
    const versionNumber = releaseIndex >= 0 ? releases.length - releaseIndex : undefined;
    return {
      releaseId: courseKnowledge.release.id,
      ...(versionNumber ? { versionNumber, versionLabel: `v${versionNumber}` } : {}),
      documents: courseKnowledge.documents,
    };
  });
  app.get("/api/courses/:courseId/qa/sessions/:sessionId", async (request, reply) => {
    const { courseId, sessionId } = z.object({ courseId: z.string().uuid(), sessionId: z.string().uuid() }).parse(request.params);
    const scope = `${courseId}:${sessionId}`;
    const answerWasInProgress = activeQaTurns.has(scope);
    const session = await sessions.get(courseId, sessionId);
    reply.header("cache-control", "no-store");
    return { ...session, answerInProgress: answerWasInProgress || activeQaTurns.has(scope) };
  });
  app.patch("/api/courses/:courseId/qa/sessions/:sessionId", async (request) => {
    const { courseId, sessionId } = z.object({ courseId: z.string().uuid(), sessionId: z.string().uuid() }).parse(request.params);
    return sessions.rename(courseId, sessionId, sessionTitleSchema.parse(request.body).title);
  });
  app.delete("/api/courses/:courseId/qa/sessions/:sessionId", async (request, reply) => {
    const { courseId, sessionId } = z.object({ courseId: z.string().uuid(), sessionId: z.string().uuid() }).parse(request.params);
    await sessions.delete(courseId, sessionId);
    return reply.code(204).send();
  });
  app.get("/api/courses/:courseId/qa/active/content", async (request, reply) => {
    const { courseId } = z.object({ courseId: z.string().uuid() }).parse(request.params);
    const query = lineContentQuerySchema.parse(request.query);
    if (!query.sessionId) return knowledge.readActiveLines(courseId, query);
    reply.header("cache-control", "no-store");
    const session = await sessions.get(courseId, query.sessionId);
    if (!session.messages.some((message) => message.role === "assistant" && message.citations.some((citation) => matchesKnowledgeCitation(citation, query)))) {
      return reply.code(404).send({ code: "CITATION_NOT_FOUND", message: userErrorMessage("CITATION_NOT_FOUND") });
    }
    const lines = await knowledge.readActiveLines(courseId, query, session.releaseId);
    if (!lines) return reply.code(409).send({ code: "CITATION_RELEASE_CHANGED", message: userErrorMessage("CITATION_RELEASE_CHANGED") });
    return lines;
  });
  app.post("/api/courses/:courseId/qa/sessions/:sessionId/messages/stream", async (request, reply) => {
    const { courseId, sessionId } = z.object({ courseId: z.string().uuid(), sessionId: z.string().uuid() }).parse(request.params);
    const { question, allowWebSearch } = questionSchema.parse(request.body);
    const runId = randomUUID();
    const scope = `${courseId}:${sessionId}`;
    const pending = activeQaTurns.get(scope) ?? new Set<string>();
    pending.add(runId);
    activeQaTurns.set(scope, pending);
    const releaseQaTurn = () => {
      const current = activeQaTurns.get(scope);
      if (!current) return;
      current.delete(runId);
      if (current.size === 0) activeQaTurns.delete(scope);
    };
    try {
      const session = await sessions.get(courseId, sessionId);
      const isFirstTurn = session.messages.length === 0 && !session.title?.trim();
      const courseKnowledge = await knowledge.forCourse(courseId);
      if (session.releaseId !== courseKnowledge.release.id) return reply.code(409).send({ code: "SESSION_RELEASE_CHANGED", message: "Create a new session for the current knowledge release" });
      if (!options.courseQaAgentFactory) return reply.code(503).send({ code: "MODEL_NOT_CONFIGURED", message: "The course QA model is not configured" });

      reply.hijack();
      const controller = new AbortController();
      activeAgentRuns.set(runId, controller);
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-agent-run-id": runId,
      });
      reply.raw.write(sseComment("course-qa"));
      const keepAlive = setInterval(() => { if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(sseComment("keep-alive")); }, 15_000);
      const emit = (event: CourseQaEvent) => { if (!controller.signal.aborted && !reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(sseFrame(event.type, event)); };
      try {
        const web = allowWebSearch ? options.webEvidenceFactory?.() : undefined;
        const answer = await options.courseQaAgentFactory(courseKnowledge, web).answer(question, emit, controller.signal);
        // A later publication may make the committed turn historical without changing its release binding.
        if (!controller.signal.aborted && !await knowledge.isActiveRelease(courseId, courseKnowledge.release.id)) {
          emit({ type: "error", code: "SESSION_RELEASE_CHANGED", message: userErrorMessage("SESSION_RELEASE_CHANGED") });
          return reply;
        }
        if (!controller.signal.aborted) {
          activeAgentRuns.delete(runId);
          const savedSession = await sessions.appendCompletedTurn(
            courseId,
            sessionId,
            { role: "user", content: question },
            { role: "assistant", content: answer.answer, citations: answer.citations, ...(answer.insufficient ? { insufficient: true } : {}) },
          );
          releaseQaTurn();
          emit({ type: "final", ...answer, releaseId: courseKnowledge.release.id, sessionId, ...(savedSession.updatedAt ? { updatedAt: savedSession.updatedAt } : {}), ...(savedSession.title ? { title: savedSession.title } : {}) });
          if (isFirstTurn && !savedSession.title?.trim() && options.qaSessionTitleGenerator) {
            try {
              const generatedTitle = await options.qaSessionTitleGenerator({
                question,
                answer: answer.answer,
                signal: AbortSignal.timeout(8_000),
              });
              if (generatedTitle) {
                const renamed = await sessions.renameIfUntitled(courseId, sessionId, generatedTitle);
                if (renamed.title) {
                  emit({ type: "session_title", sessionId, title: renamed.title, updatedAt: renamed.updatedAt });
                }
              }
            } catch {
              // Best-effort auto-rename must not fail a completed QA turn.
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) emit({ type: "error", code: error instanceof AgentExecutionLimitError ? error.code : "QA_FAILED", message: error instanceof AgentExecutionLimitError ? error.message : "The course answer could not be completed" });
      } finally {
        clearInterval(keepAlive);
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          if (controller.signal.aborted) reply.raw.write(sseFrame("cancelled", { type: "cancelled" }));
          reply.raw.end();
        }
      }
      return reply;
    } finally {
      activeAgentRuns.delete(runId);
      releaseQaTurn();
    }
  });

  app.addHook("onClose", async () => gradingApi.close());
  return app;
}

function authorizeModelWrite(request: FastifyRequest, security: ServerOptions["modelApiSecurity"]): boolean {
  if (!security) return false;
  return security.isLoopback(request)
    && request.headers.origin === security.allowedOrigin
    && request.headers["x-csrf-token"] === security.csrfToken;
}

function isLoopbackHost(authority: string | undefined): boolean {
  if (!authority || authority.includes("@")) return false;
  try {
    const url = new URL(`http://${authority}`);
    return url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === ""
      && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && url.origin === origin && url.username === "" && url.password === ""
      && url.pathname === "/" && url.search === "" && url.hash === ""
      && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function staticRubricRecommendation() {
  return {
    options: [
      { mode: "additive" as const, recommended: false, benefit: "各评分项的权重与得分清晰，适合按完成质量逐项给分。" },
      { mode: "deductive" as const, recommended: true, reason: "尚无参考资料时，以满分为基准并列明扣分规则，最便于教师快速建立可执行标准。" },
      { mode: "hybrid" as const, recommended: false, benefit: "可同时表达基础评分项、奖励表现与明确扣分。" },
    ],
  };
}

function manualRubric(mode: Rubric["mode"], totalScore: number): Rubric {
  const step = Math.round(totalScore * 100) % 50 === 0 ? (0.5 as const) : (0.01 as const);
  const criterion = {
    id: "overall_quality",
    name: "整体完成质量",
    description: "请将本项拆分为适合当前作业的可观察评分维度。",
    maxScore: totalScore,
    scoringType: "scored" as const,
    step,
    evidenceRequired: true,
  };
  if (mode === "additive") return { schemaVersion: "2.0", mode, totalScore, criteria: [criterion] };
  if (mode === "deductive") return {
    schemaVersion: "2.0",
    mode,
    totalScore,
    rules: [{ id: "general_issue", name: "通用问题", condition: "请填写明确、可观察的扣分触发条件。", policy: "fixed", amount: Math.min(1, totalScore), evidenceRequired: true }],
    overlapGroups: [],
  };
  return { schemaVersion: "2.0", mode, totalScore, criteria: [criterion], bonusRules: [], deductionRules: [], overlapGroups: [] };
}

async function streamRubricDesign(
  request: FastifyRequest,
  reply: FastifyReply,
  designer: PiRubricDesigner,
  message: string,
  persistOutcome: (outcome: RubricDesignerOutcome) => Promise<void>,
  persistTurn: (user: { role: "user"; content: string }, assistant: { role: "assistant"; content: string; process?: string; tools?: RubricConversationTool[]; options?: string[] }) => Promise<unknown>,
  activeAgentRuns: Map<string, AbortController>,
  previousRubric?: Rubric,
): Promise<FastifyReply> {
  reply.hijack();
  const controller = new AbortController();
  const runId = randomUUID();
  activeAgentRuns.set(runId, controller);
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-agent-run-id": runId,
  });
  reply.raw.write(sseComment("rubric-designer"));
  const keepAlive = setInterval(() => { if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(sseComment("keep-alive")); }, 15_000);
  const emit = (event: string, value: unknown) => {
    if (!controller.signal.aborted && !reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(sseFrame(event, value));
  };
  let process = "";
  const tools = new Map<string, RubricConversationTool>();
  const onEvent = (event: RubricDesignEvent) => {
    if (event.type === "process_delta") return;
    emit(event.type, event);
    if (event.type === "status" && !process) {
      process = RUBRIC_SAFE_PROCESS_SUMMARY;
      emit("process_delta", { type: "process_delta", delta: process });
    }
    if (event.type === "tool_start") tools.set(event.id, { id: event.id, name: event.name, label: event.label, summary: event.summary, status: "completed" });
    if (event.type === "tool_end") tools.set(event.id, { id: event.id, name: event.name, label: event.label, summary: event.summary, status: event.status });
  };
  try {
    const outcome = await designer.design(message, onEvent, controller.signal);
    if (!controller.signal.aborted) {
      await persistOutcome(outcome);
      const content = outcome.kind === "question"
        ? outcome.question.question
        : outcome.kind === "reply"
          ? outcome.reply
          : summarizeRubricDraftUpdate(previousRubric, outcome.draft.rubric, outcome.draft.version);
      await persistTurn(
        { role: "user", content: message },
        { role: "assistant", content, ...(process ? { process } : {}), ...(tools.size > 0 ? { tools: [...tools.values()] } : {}), ...(outcome.kind === "question" && outcome.question.options ? { options: outcome.question.options } : {}) },
      );
      if (outcome.kind === "question") emit("question", { question: outcome.question });
      else if (outcome.kind === "reply") emit("reply", { reply: outcome.reply });
      else emit("draft", { version: outcome.draft.version, updatedAt: outcome.draft.updatedAt });
      emit("final", { kind: outcome.kind, message: outcome.message, ...(outcome.kind === "draft" ? { summary: content } : {}) });
    }
  } catch (error) {
    if (!controller.signal.aborted) emit("error", { code: error instanceof AgentExecutionLimitError ? error.code : "RUBRIC_DESIGN_FAILED", message: error instanceof AgentExecutionLimitError ? error.message : "评分表设计未能完成，请稍后重试或先使用人工编辑。" });
  } finally {
    clearInterval(keepAlive);
    activeAgentRuns.delete(runId);
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
  }
  return reply;
}

async function persistRubricDesignOutcome(rubrics: RubricService, assignmentId: string, outcome: RubricDesignerOutcome): Promise<void> {
  if (outcome.kind !== "draft") return;
  const stored = await rubrics.getDraft(assignmentId);
  if (!stored) {
    const created = await rubrics.createDraft(assignmentId, outcome.draft.rubric);
    if (!sameRubricDraft(created, outcome.draft)) throw new RubricServiceError("The generated rubric draft version could not be verified");
    return;
  }
  if (sameRubricDraft(stored, outcome.draft)) return;
  if (outcome.draft.version !== stored.version + 1) throw new RubricServiceError("The generated rubric draft version could not be verified");
  const updated = await rubrics.replaceDraft(assignmentId, stored.version, outcome.draft.rubric);
  if (!sameRubricDraft(updated, outcome.draft)) throw new RubricServiceError("The generated rubric draft version could not be verified");
}

async function assertRubricCanOpenDraft(rubrics: RubricService, assignmentId: string): Promise<void> {
  if (await rubrics.getDraft(assignmentId)) return;
  if ((await rubrics.listVersions(assignmentId)).length > 0) throw new RubricServiceError("Create a revision from a frozen rubric version before editing again");
}

function sameRubricDraft(left: { version: number; rubric: unknown }, right: { version: number; rubric: unknown }): boolean {
  return left.version === right.version && JSON.stringify(left.rubric) === JSON.stringify(right.rubric);
}

async function defaultPlanner(sections: SourceSection[]): Promise<KnowledgePlan> {
  return {
    documents: sections.map((section, index) => ({
      path: `资料/${String(index + 1).padStart(2, "0")}-${slug(section.title)}.md`,
      title: section.title,
      sectionIds: [section.id],
    })),
  };
}

function slug(value: string): string {
  const normalized = value.replace(/[\\/:*?"<>|]/g, "-").trim().slice(0, 50);
  return normalized || "未命名";
}
