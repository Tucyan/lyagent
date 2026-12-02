import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AgentExecutionLimitError } from "../../core/agent-execution-budget.js";
import type { CourseQaAgentFactory } from "../../api/server.js";
import { sseComment, sseFrame } from "../../api/streaming/sse.js";
import { lineContentQuerySchema } from "../../schemas/knowledge.js";
import { matchesKnowledgeCitation } from "../../schemas/qa-stream.js";
import { userErrorMessage } from "../../schemas/user-feedback.js";
import { KnowledgeAccessError, KnowledgeService } from "../../services/knowledge-service.js";
import { SessionNotFoundError } from "../../services/session-service.js";
import type { WebEvidenceService } from "../../services/web-evidence-service.js";
import type { AuthenticatedUser } from "../services/auth-service.js";
import { QuotaExceededError, QuotaService } from "../services/quota-service.js";
import { StudentSessionService } from "../services/student-session-service.js";
import type { CourseQaTokenUsage } from "../../agents/course-qa/agent.js";
import type { CourseQaTitleGenerator } from "../../agents/course-qa/title-generator.js";

const courseIdSchema = z.string().uuid();
const sessionIdSchema = z.string().uuid();
const runIdSchema = z.string().uuid();
const titleSchema = z.object({ title: z.string().trim().min(1).max(80) });
const askSchema = z.object({
  question: z.string().trim().min(1).max(4_000),
  allowWebSearch: z.boolean().optional().default(false),
});
const studentLineContentQuerySchema = lineContentQuerySchema.extend({ citationSourceId: z.string().uuid().optional() })
  .refine((query) => !query.citationSourceId || query.sessionId, "Citation source requires a session");

export function registerStudentQaRoutes(
  app: FastifyInstance,
  deps: {
    workspaceRoot: string;
    quotas: QuotaService;
    courseQaAgentFactory?: CourseQaAgentFactory;
    qaSessionTitleGenerator?: CourseQaTitleGenerator;
    webEvidenceFactory?: () => WebEvidenceService;
    requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<AuthenticatedUser | undefined>;
    requireCourseAccess: (request: FastifyRequest, reply: FastifyReply, courseId: string) => Promise<AuthenticatedUser | undefined>;
  },
): void {
  const knowledge = new KnowledgeService(deps.workspaceRoot);
  const sessions = new StudentSessionService(deps.workspaceRoot);
  const activeRuns = new Map<string, { userId: string; controller: AbortController }>();

  app.get<{ Params: { courseId: string } }>("/api/student/courses/:courseId/quota", async (request, reply) => {
    const courseId = courseIdSchema.parse(request.params.courseId);
    const user = await deps.requireCourseAccess(request, reply, courseId);
    if (!user) return;
    return {
      role: user.role,
      modelConfigured: Boolean(deps.courseQaAgentFactory),
      webSearchAvailable: Boolean(deps.webEvidenceFactory),
      quota: deps.quotas.getStudentQuotaSummary(user.id, courseId),
    };
  });

  app.get<{ Params: { courseId: string } }>(
    "/api/student/courses/:courseId/qa/content",
    async (request, reply) => {
      const courseId = courseIdSchema.parse(request.params.courseId);
      const user = await deps.requireCourseAccess(request, reply, courseId);
      if (!user) return;
      const query = studentLineContentQuerySchema.parse(request.query);
      if (!query.sessionId) return knowledge.readActiveLines(courseId, query);
      reply.header("cache-control", "no-store");
      const session = await sessions.get(user.id, courseId, query.sessionId);
      if (!query.citationSourceId) {
        return reply.code(409).send({ code: "CITATION_RELEASE_UNVERIFIED", message: userErrorMessage("CITATION_RELEASE_UNVERIFIED") });
      }
      if (!session.messages.some((message) => message.role === "assistant" && message.citationSourceId === query.citationSourceId
        && message.citations.some((citation) => matchesKnowledgeCitation(citation, query)))) {
        return reply.code(404).send({ code: "CITATION_NOT_FOUND", message: userErrorMessage("CITATION_NOT_FOUND") });
      }
      const lines = await knowledge.readActiveLines(courseId, query, session.releaseId);
      if (!lines) return reply.code(409).send({ code: "CITATION_RELEASE_CHANGED", message: userErrorMessage("CITATION_RELEASE_CHANGED") });
      return lines;
    },
  );

  app.post<{ Params: { runId: string } }>("/api/student/agent-runs/:runId/cancel", async (request, reply) => {
    const user = await deps.requireAuth(request, reply);
    if (!user) return;
    const runId = runIdSchema.parse(request.params.runId);
    const active = activeRuns.get(runId);
    if (!active || active.userId !== user.id) {
      return reply.code(404).send({ cancelled: false });
    }
    active.controller.abort();
    return { cancelled: true };
  });

  app.get<{ Params: { courseId: string } }>("/api/student/courses/:courseId/sessions", async (request, reply) => {
    const courseId = courseIdSchema.parse(request.params.courseId);
    const user = await deps.requireCourseAccess(request, reply, courseId);
    if (!user) return;
    return { sessions: await sessions.list(user.id, courseId) };
  });

  app.post<{ Params: { courseId: string } }>("/api/student/courses/:courseId/sessions", async (request, reply) => {
    const courseId = courseIdSchema.parse(request.params.courseId);
    const user = await deps.requireCourseAccess(request, reply, courseId);
    if (!user) return;
    const courseKnowledge = await knowledge.forCourse(courseId);
    const session = await sessions.create(user.id, courseId, courseKnowledge.release.id);
    return reply.code(201).send(session);
  });

  app.get<{ Params: { courseId: string; sessionId: string } }>(
    "/api/student/courses/:courseId/sessions/:sessionId",
    async (request, reply) => {
      const courseId = courseIdSchema.parse(request.params.courseId);
      const sessionId = sessionIdSchema.parse(request.params.sessionId);
      const user = await deps.requireCourseAccess(request, reply, courseId);
      if (!user) return;
      return sessions.get(user.id, courseId, sessionId);
    },
  );

  app.patch<{ Params: { courseId: string; sessionId: string } }>(
    "/api/student/courses/:courseId/sessions/:sessionId",
    async (request, reply) => {
      const courseId = courseIdSchema.parse(request.params.courseId);
      const sessionId = sessionIdSchema.parse(request.params.sessionId);
      const user = await deps.requireCourseAccess(request, reply, courseId);
      if (!user) return;
      const { title } = titleSchema.parse(request.body);
      return sessions.rename(user.id, courseId, sessionId, title);
    },
  );

  app.delete<{ Params: { courseId: string; sessionId: string } }>(
    "/api/student/courses/:courseId/sessions/:sessionId",
    async (request, reply) => {
      const courseId = courseIdSchema.parse(request.params.courseId);
      const sessionId = sessionIdSchema.parse(request.params.sessionId);
      const user = await deps.requireCourseAccess(request, reply, courseId);
      if (!user) return;
      await sessions.delete(user.id, courseId, sessionId);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { courseId: string; sessionId: string } }>(
    "/api/student/courses/:courseId/sessions/:sessionId/ask",
    async (request, reply) => {
      const courseId = courseIdSchema.parse(request.params.courseId);
      const sessionId = sessionIdSchema.parse(request.params.sessionId);
      const user = await deps.requireCourseAccess(request, reply, courseId);
      if (!user) return;

      if (!deps.courseQaAgentFactory) {
        return reply.code(503).send({ code: "QA_MODEL_NOT_CONFIGURED", message: "管理员尚未配置答疑模型服务" });
      }

      const { question, allowWebSearch } = askSchema.parse(request.body);
      const existingSession = await sessions.get(user.id, courseId, sessionId);
      const isFirstTurn = existingSession.messages.length === 0 && !existingSession.title?.trim();
      const courseKnowledge = await knowledge.forCourse(courseId);
      if (existingSession.releaseId !== courseKnowledge.release.id) {
        return reply.code(409).send({ code: "SESSION_RELEASE_CHANGED", message: userErrorMessage("SESSION_RELEASE_CHANGED") });
      }

      // Reserve quota before starting model execution (teachers bypass quota deduction)
      let ledgerId: string | undefined;
      if (user.role === "student") {
        try {
          ledgerId = deps.quotas.reserveQuota({ userId: user.id, courseId, sessionId });
        } catch (error) {
          if (error instanceof QuotaExceededError) {
            return reply.code(error.statusCode).send({ code: error.code, message: error.message });
          }
          throw error;
        }
      }

      const runId = randomUUID();
      const controller = new AbortController();
      activeRuns.set(runId, { userId: user.id, controller });

      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-agent-run-id": runId,
      });
      reply.raw.flushHeaders?.();
      const emit = (event: string, data: unknown) => {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.write(sseFrame(event, data));
        }
      };

      const onClose = () => controller.abort();
      request.raw.once("close", onClose);
      const keepAlive = setInterval(() => {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(sseComment("keepalive"));
      }, 15_000);

      emit("ready", { runId });

      const historyPrefix = existingSession.messages.length > 0
        ? `以下是本会话的先前问答上下文（仅作指代参考，不能替代课程证据）：\n${existingSession.messages
            .slice(-6)
            .map((m) => `${m.role === "user" ? "学生" : "助教"}：${m.content}`)
            .join("\n")}\n\n当前问题：`
        : "";

      let usage: CourseQaTokenUsage | undefined;
      try {
        const web = allowWebSearch ? deps.webEvidenceFactory?.() : undefined;
        const agent = deps.courseQaAgentFactory(courseKnowledge, web);
        const answer = await agent.answer(
          `${historyPrefix}${question}`,
          (event) => emit(event.type, event),
          controller.signal,
          (collected) => {
            usage = collected;
          },
        );

        if (controller.signal.aborted) {
          if (ledgerId) deps.quotas.refundQuota(ledgerId, "client_aborted");
          return reply;
        }

        // A later publication may make the committed turn historical without changing its release binding.
        if (!await knowledge.isActiveRelease(courseId, courseKnowledge.release.id)) {
          if (ledgerId) deps.quotas.refundQuota(ledgerId, "release_changed");
          emit("error", {
            code: "RELEASE_CHANGED",
            message: `${userErrorMessage("SESSION_RELEASE_CHANGED")}本次不扣减额度。`,
          });
          return reply;
        }

        // Atomic commit boundary: check abort and remove runId from activeRuns synchronously together
        if (controller.signal.aborted) {
          if (ledgerId) deps.quotas.refundQuota(ledgerId, "client_aborted");
          return reply;
        }
        activeRuns.delete(runId);
        request.raw.removeListener("close", onClose);

        const updatedSession = await sessions.appendCompletedTurn(
          user.id,
          courseId,
          sessionId,
          { role: "user", content: question },
          {
            role: "assistant",
            content: answer.answer,
            citations: answer.citations,
            ...(answer.insufficient ? { insufficient: true } : {}),
          },
        );
        if (ledgerId) deps.quotas.completeQuota(ledgerId, usage);
        const quota = deps.quotas.getStudentQuotaSummary(user.id, courseId);
        emit("final", { answer, session: updatedSession, quota });

        if (isFirstTurn && !updatedSession.title?.trim() && deps.qaSessionTitleGenerator) {
          try {
            let titleUsage: CourseQaTokenUsage | undefined;
            const generatedTitle = await deps.qaSessionTitleGenerator({
              question,
              answer: answer.answer,
              signal: AbortSignal.timeout(8_000),
              onUsage: (collected) => {
                titleUsage = collected;
              },
            });
            if (titleUsage && ledgerId) {
              deps.quotas.addCompletedTokens(ledgerId, titleUsage);
            }
            if (generatedTitle) {
              const renamed = await sessions.renameIfUntitled(user.id, courseId, sessionId, generatedTitle);
              if (renamed.title) {
                emit("session_title", { sessionId, title: renamed.title, updatedAt: renamed.updatedAt });
              }
            }
          } catch {
            // Best-effort auto-rename must not fail a completed QA turn.
          }
        }
      } catch (error) {
        if (ledgerId) {
          deps.quotas.refundQuota(ledgerId, controller.signal.aborted ? "client_aborted" : "agent_error");
        }
        if (!controller.signal.aborted) {
          if (error instanceof KnowledgeAccessError) {
            emit("error", { code: error.code, message: error.message });
          } else if (error instanceof SessionNotFoundError) {
            emit("error", { code: "SESSION_NOT_FOUND", message: "会话不存在" });
          } else if (error instanceof AgentExecutionLimitError) {
            emit("error", { code: error.code, message: error.message });
          } else {
            emit("error", { code: "QA_FAILED", message: "答疑处理未能完成，本次不扣减额度，请稍后重试" });
          }
        }
      } finally {
        clearInterval(keepAlive);
        request.raw.removeListener("close", onClose);
        activeRuns.delete(runId);
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
      }
      return reply;
    },
  );
}
