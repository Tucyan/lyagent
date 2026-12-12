import { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { AgentExecutionLimitError } from "../core/agent-execution-budget.js";
import { z } from "zod";
import { sseComment, sseFrame } from "./streaming/sse.js";
import { MaterialService } from "../services/material-service.js";
import type {
  PiRubricDesigner,
  RubricDesignEvent,
  RubricDesignerOutcome,
} from "../agents/rubric-designer/agent.js";
import { rubricSchema, validateRubric, type Rubric } from "../schemas/rubric.js";
import {
  RUBRIC_SAFE_PROCESS_SUMMARY,
  RubricService,
  RubricServiceError,
  type RubricConversationTool,
} from "../services/rubric-service.js";
import { summarizeRubricDraftUpdate } from "../services/rubric-diff-summary.js";
import type { GradingApiControl } from "./grading-routes.js";

export type RubricDesignerFactory = (assignmentId: string, rubricService: RubricService) => PiRubricDesigner;

export class RubricCourseBindingError extends Error {
  constructor(message = "请选择要绑定的课程") {
    super(message);
    this.name = "RubricCourseBindingError";
  }
}

export const rubricAssignmentRoute = "/api/rubrics/assignments/:assignmentId";

const rubricAssignmentSchema = z.object({
  courseId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(120),
  totalScore: z.number().positive(),
  requirements: z.string().trim().max(100_000).default(""),
  sources: z
    .array(
      z.object({
        role: z.enum(["rubric_draft", "note"]),
        name: z.string().trim().min(1).max(160),
        content: z.string().max(1024 * 1024),
      }),
    )
    .max(10)
    .default([]),
});
const rubricAssignmentIdSchema = z.object({ assignmentId: z.string().uuid() });
const rubricVersionParamsSchema = z.object({
  assignmentId: z.string().uuid(),
  version: z.coerce.number().int().positive(),
});
const rubricModeSchema = z.object({ mode: z.enum(["additive", "deductive", "hybrid"]) });
const rubricDraftSchema = z.object({ expectedVersion: z.number().int().nonnegative(), rubric: z.unknown() });
const rubricValueSchema = z.object({ rubric: z.unknown() });
const rubricFreezeSchema = z.object({
  expectedVersion: z.number().int().positive(),
  acknowledgedWarningCodes: z.array(z.string().min(1).max(120)).max(100),
});
const rubricChatSchema = z.object({ message: z.string().trim().min(1).max(8_000) });
const rubricTitleSchema = z.object({ title: z.string().trim().min(1).max(120) });
export function registerRubricRoutes(
  app: FastifyInstance,
  {
    materials,
    rubrics,
    gradingApi,
    activeAgentRuns,
    rubricDesignerFactory,
  }: {
    materials: MaterialService;
    rubrics: RubricService;
    gradingApi: Pick<GradingApiControl, "hasRubricReferences">;
    activeAgentRuns: Map<string, AbortController>;
    rubricDesignerFactory: RubricDesignerFactory | undefined;
  },
) {
  app.get("/api/rubrics/assignments", async (request) => {
    const query = z.object({ courseId: z.string().uuid().optional() }).parse(request.query);
    const list = await rubrics.listAssignments(query.courseId ? { courseId: query.courseId } : {});
    return Promise.all(
      list.map(async (assignment) => {
        const versions = await rubrics.listVersions(assignment.id).catch(() => []);
        return {
          ...assignment,
          frozenVersionCount: versions.length,
          latestFrozenVersion: versions[0]?.version ?? null,
        };
      }),
    );
  });
  app.post("/api/rubrics/assignments", async (request, reply) => {
    const input = rubricAssignmentSchema.parse(request.body);
    const courses = await materials.listCourses();
    const courseId = input.courseId ?? (courses.length === 1 ? courses[0]!.id : undefined);
    if (!courseId) throw new RubricCourseBindingError();
    if (!courses.some((course) => course.id === courseId))
      throw new RubricCourseBindingError("所选课程不存在或已被移除，请刷新后重试");
    return reply.code(201).send(await rubrics.createAssignment({ ...input, courseId }));
  });
  app.get("/api/rubrics/assignments/:assignmentId", async (request) =>
    rubrics.getAssignment(rubricAssignmentIdSchema.parse(request.params).assignmentId),
  );
  app.put("/api/rubrics/assignments/:assignmentId", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const { courseId, ...rest } = rubricAssignmentSchema.parse(request.body);
    return rubrics.updateAssignment(assignmentId, {
      ...rest,
      ...(courseId ? { courseId } : {}),
    });
  });
  app.get("/api/rubrics/assignments/:assignmentId/sources/:sourceId", async (request) => {
    const { assignmentId, sourceId } = z
      .object({ assignmentId: z.string().uuid(), sourceId: z.string().uuid() })
      .parse(request.params);
    const assignment = await rubrics.getAssignment(assignmentId);
    const meta = assignment.sources.find((item) => item.id === sourceId);
    if (!meta) throw new RubricServiceError("Rubric source was not found");
    return { ...meta, content: await rubrics.readSource(assignmentId, sourceId) };
  });
  app.get(
    "/api/rubrics/assignments/:assignmentId/session",
    async (request) =>
      (await rubrics.getDesignSession(rubricAssignmentIdSchema.parse(request.params).assignmentId)) ?? null,
  );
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
    if (assignment.sources.length === 0 || !rubricDesignerFactory)
      return { source: "static" as const, ...staticRubricRecommendation() };
    try {
      const sources = await Promise.all(
        assignment.sources.map((source) => rubrics.readSource(assignmentId, source.id)),
      );
      return {
        source: "model" as const,
        ...(await rubricDesignerFactory(assignmentId, rubrics).recommendModes(sources)),
      };
    } catch {
      return { source: "static" as const, ...staticRubricRecommendation() };
    }
  });
  app.put("/api/rubrics/assignments/:assignmentId/mode", async (request) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const session = await rubrics.selectMode(assignmentId, rubricModeSchema.parse(request.body).mode);
    return { ...session, state: rubricDesignerFactory ? "ready" : "manual" };
  });
  app.put("/api/rubrics/assignments/:assignmentId/mode/stream", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const { mode } = rubricModeSchema.parse(request.body);
    await assertRubricCanOpenDraft(rubrics, assignmentId);
    await rubrics.selectMode(assignmentId, mode);
    if (!rubricDesignerFactory) {
      const assignment = await rubrics.getAssignment(assignmentId);
      const draft =
        (await rubrics.getDraft(assignmentId)) ??
        (await rubrics.createDraft(assignmentId, manualRubric(mode, assignment.totalScore)));
      return { selectedMode: mode, state: "manual", draft };
    }
    const previousDraft = await rubrics.getDraft(assignmentId);
    return streamRubricDesign(
      request,
      reply,
      rubricDesignerFactory(assignmentId, rubrics),
      "请根据当前作业要求和参考资料生成第一版评分表。",
      (outcome) => persistRubricDesignOutcome(rubrics, assignmentId, outcome),
      (user, assistant) => rubrics.appendConversationTurn(assignmentId, user, assistant),
      activeAgentRuns,
      previousDraft?.rubric,
    );
  });
  app.get(
    "/api/rubrics/assignments/:assignmentId/draft",
    async (request) =>
      (await rubrics.getDraft(rubricAssignmentIdSchema.parse(request.params).assignmentId)) ?? null,
  );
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
    if (validation.errors.length > 0)
      return reply.code(422).send({ code: "RUBRIC_VALIDATION_FAILED", ...validation });
    return validation;
  });
  app.post("/api/rubrics/assignments/:assignmentId/freeze", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const payload = rubricFreezeSchema.parse(request.body);
    return reply
      .code(201)
      .send(await rubrics.freeze(assignmentId, payload.expectedVersion, payload.acknowledgedWarningCodes));
  });
  app.get("/api/rubrics/assignments/:assignmentId/versions", async (request) =>
    rubrics.listVersions(rubricAssignmentIdSchema.parse(request.params).assignmentId),
  );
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
    return reply
      .type("text/markdown; charset=utf-8")
      .send(await rubrics.renderVersionMarkdown(assignmentId, version));
  });
  app.post("/api/rubrics/assignments/:assignmentId/messages/stream", async (request, reply) => {
    const { assignmentId } = rubricAssignmentIdSchema.parse(request.params);
    const { message } = rubricChatSchema.parse(request.body);
    if (!(await rubrics.getDesignSession(assignmentId)))
      throw new RubricServiceError("Select a scoring mode before starting rubric design");
    await assertRubricCanOpenDraft(rubrics, assignmentId);
    if (!rubricDesignerFactory)
      return reply
        .code(200)
        .send({
          state: "manual",
          message: "Manual rubric editing is available while the model is not configured.",
        });
    const previousDraft = await rubrics.getDraft(assignmentId);
    return streamRubricDesign(
      request,
      reply,
      rubricDesignerFactory(assignmentId, rubrics),
      message,
      (outcome) => persistRubricDesignOutcome(rubrics, assignmentId, outcome),
      (user, assistant) => rubrics.appendConversationTurn(assignmentId, user, assistant),
      activeAgentRuns,
      previousDraft?.rubric,
    );
  });
}

function staticRubricRecommendation() {
  return {
    options: [
      {
        mode: "additive" as const,
        recommended: false,
        benefit: "各评分项的权重与得分清晰，适合按完成质量逐项给分。",
      },
      {
        mode: "deductive" as const,
        recommended: true,
        reason: "尚无参考资料时，以满分为基准并列明扣分规则，最便于教师快速建立可执行标准。",
      },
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
  if (mode === "deductive")
    return {
      schemaVersion: "2.0",
      mode,
      totalScore,
      rules: [
        {
          id: "general_issue",
          name: "通用问题",
          condition: "请填写明确、可观察的扣分触发条件。",
          policy: "fixed",
          amount: Math.min(1, totalScore),
          evidenceRequired: true,
        },
      ],
      overlapGroups: [],
    };
  return {
    schemaVersion: "2.0",
    mode,
    totalScore,
    criteria: [criterion],
    bonusRules: [],
    deductionRules: [],
    overlapGroups: [],
  };
}

async function streamRubricDesign(
  request: FastifyRequest,
  reply: FastifyReply,
  designer: PiRubricDesigner,
  message: string,
  persistOutcome: (outcome: RubricDesignerOutcome) => Promise<void>,
  persistTurn: (
    user: { role: "user"; content: string },
    assistant: {
      role: "assistant";
      content: string;
      process?: string;
      tools?: RubricConversationTool[];
      options?: string[];
    },
  ) => Promise<unknown>,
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
  const keepAlive = setInterval(() => {
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(sseComment("keep-alive"));
  }, 15_000);
  const emit = (event: string, value: unknown) => {
    if (!controller.signal.aborted && !reply.raw.writableEnded && !reply.raw.destroyed)
      reply.raw.write(sseFrame(event, value));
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
    if (event.type === "tool_start")
      tools.set(event.id, {
        id: event.id,
        name: event.name,
        label: event.label,
        summary: event.summary,
        status: "completed",
      });
    if (event.type === "tool_end")
      tools.set(event.id, {
        id: event.id,
        name: event.name,
        label: event.label,
        summary: event.summary,
        status: event.status,
      });
  };
  try {
    const outcome = await designer.design(message, onEvent, controller.signal);
    if (!controller.signal.aborted) {
      await persistOutcome(outcome);
      const content =
        outcome.kind === "question"
          ? outcome.question.question
          : outcome.kind === "reply"
            ? outcome.reply
            : summarizeRubricDraftUpdate(previousRubric, outcome.draft.rubric, outcome.draft.version);
      await persistTurn(
        { role: "user", content: message },
        {
          role: "assistant",
          content,
          ...(process ? { process } : {}),
          ...(tools.size > 0 ? { tools: [...tools.values()] } : {}),
          ...(outcome.kind === "question" && outcome.question.options
            ? { options: outcome.question.options }
            : {}),
        },
      );
      if (outcome.kind === "question") emit("question", { question: outcome.question });
      else if (outcome.kind === "reply") emit("reply", { reply: outcome.reply });
      else emit("draft", { version: outcome.draft.version, updatedAt: outcome.draft.updatedAt });
      emit("final", {
        kind: outcome.kind,
        message: outcome.message,
        ...(outcome.kind === "draft" ? { summary: content } : {}),
      });
    }
  } catch (error) {
    if (!controller.signal.aborted)
      emit("error", {
        code: error instanceof AgentExecutionLimitError ? error.code : "RUBRIC_DESIGN_FAILED",
        message:
          error instanceof AgentExecutionLimitError
            ? error.message
            : "评分表设计未能完成，请稍后重试或先使用人工编辑。",
      });
  } finally {
    clearInterval(keepAlive);
    activeAgentRuns.delete(runId);
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
  }
  return reply;
}

async function persistRubricDesignOutcome(
  rubrics: RubricService,
  assignmentId: string,
  outcome: RubricDesignerOutcome,
): Promise<void> {
  if (outcome.kind !== "draft") return;
  const stored = await rubrics.getDraft(assignmentId);
  if (!stored) {
    const created = await rubrics.createDraft(assignmentId, outcome.draft.rubric);
    if (!sameRubricDraft(created, outcome.draft))
      throw new RubricServiceError("The generated rubric draft version could not be verified");
    return;
  }
  if (sameRubricDraft(stored, outcome.draft)) return;
  if (outcome.draft.version !== stored.version + 1)
    throw new RubricServiceError("The generated rubric draft version could not be verified");
  const updated = await rubrics.replaceDraft(assignmentId, stored.version, outcome.draft.rubric);
  if (!sameRubricDraft(updated, outcome.draft))
    throw new RubricServiceError("The generated rubric draft version could not be verified");
}

async function assertRubricCanOpenDraft(rubrics: RubricService, assignmentId: string): Promise<void> {
  if (await rubrics.getDraft(assignmentId)) return;
  if ((await rubrics.listVersions(assignmentId)).length > 0)
    throw new RubricServiceError("Create a revision from a frozen rubric version before editing again");
}

function sameRubricDraft(
  left: { version: number; rubric: unknown },
  right: { version: number; rubric: unknown },
): boolean {
  return left.version === right.version && JSON.stringify(left.rubric) === JSON.stringify(right.rubric);
}
