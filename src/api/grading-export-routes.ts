import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { GradingCsvExportService } from "../services/grading-csv-export-service.js";
import { GradingSessionService } from "../services/grading-session-service.js";
import { courseFilterSchema } from "./grading-request-schemas.js";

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
  columns: z
    .object({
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
      reviewNote: z.boolean().default(false),
      feedbackSummary: z.boolean().default(false),
    })
    .refine((value) => Object.values(value).some(Boolean), "请至少选择一列导出字段"),
});

export function registerGradingExportRoutes(
  scoped: FastifyInstance,
  sessions: GradingSessionService,
  csv: GradingCsvExportService,
) {
  scoped.post("/api/grading/exports/preview", async (request) => {
    const body = csvExportSchema.parse(request.body);
    return csv.preview(body);
  });
  scoped.get("/api/grading/exports/students", async (request) => {
    const query = courseFilterSchema.parse(request.query);
    const list = await sessions.listSessions(query.courseId ? { courseId: query.courseId } : {});
    const grouped = new Map<
      string,
      {
        studentNumber: string;
        studentName: string;
        confirmedCount: number;
        totalCount: number;
        confirmedRubrics: Set<string>;
      }
    >();
    for (const session of list) {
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
      .header("content-disposition", body.scope.kind === "batch" && body.scope.includeUnconfirmed
        ? `attachment; filename="grading-includes-unconfirmed.csv"; filename*=UTF-8''${encodeURIComponent("成绩-含未确认成绩.csv")}`
        : 'attachment; filename="grading-results.csv"')
      .type("text/csv; charset=utf-8")
      .send(content);
  });
}
