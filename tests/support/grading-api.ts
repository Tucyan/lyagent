import { useTempDirs } from "./workspace.js";
import { afterEach, expect } from "vitest";
import type { GradingAgentBuilder } from "../../src/api/grading-routes.js";
import { createServer } from "../../src/api/server.js";
import type { Rubric } from "../../src/schemas/rubric.js";
import { type DocumentConversionClient } from "../../src/services/document-conversion-client.js";
import type { SubmissionConversionOptions } from "../../src/services/submission-conversion-service.js";

const tempDir = useTempDirs();

export const rubric: Rubric = {
  schemaVersion: "1.0",
  mode: "additive",
  totalScore: 10,
  partialCreditAllowed: true,
  criteria: [
    {
      id: "C1",
      name: "内容",
      maxScore: 10,
      description: "内容质量",
      scorePolicy: "range",
      evidenceRequired: true,
      levels: [
        { id: "L1", minScore: 5, maxScore: 10, condition: "完整" },
        { id: "L0", minScore: 0, maxScore: 4.99, condition: "缺失" },
      ],
    },
  ],
};

export type GradingTestServer = Awaited<ReturnType<typeof createServer>>;

const servers = new Set<GradingTestServer>();
afterEach(async () => {
  await Promise.all(Array.from(servers, (app) => app.close()));
});

export async function setup(
  graderFactory?: GradingAgentBuilder,
  conversionClient?: DocumentConversionClient,
  conversionOptions?: SubmissionConversionOptions,
  titleFactory?: GradingAgentBuilder,
) {
  const root = await tempDir("grading-api-");
  const submissionTitleAgentFactory: GradingAgentBuilder = (sessionId, _runId, services) => ({
    async run() {
      await services.sessions.resolveSubmissionTitle(sessionId, "自动识别作业");
      return { kind: "title", title: "自动识别作业" };
    },
  });
  const app = await createServer({
    workspaceRoot: root,
    submissionTitleAgentFactory: titleFactory ?? submissionTitleAgentFactory,
    ...(graderFactory ? { gradingAgentFactory: graderFactory } : {}),
    ...(conversionClient ? { conversionClient } : {}),
    ...(conversionOptions ? { submissionConversionOptions: conversionOptions } : {}),
  });
  servers.add(app);
  app.addHook("onClose", async () => {
    servers.delete(app);
  });
  const course = (
    await app.inject({
      method: "POST",
      url: "/api/courses",
      payload: { name: "唯一课程" },
    })
  ).json();
  expect(course.id).toBeTruthy();
  const assignmentResponse = await app.inject({
    method: "POST",
    url: "/api/rubrics/assignments",
    payload: {
      title: "评分表",
      totalScore: 10,
      requirements: "评价报告。",
      sources: [],
    },
  });
  expect(assignmentResponse.statusCode, assignmentResponse.body).toBe(201);
  const assignment = assignmentResponse.json();
  const modeResponse = await app.inject({
    method: "PUT",
    url: `/api/rubrics/assignments/${assignment.id}/mode`,
    payload: { mode: "additive" },
  });
  expect(modeResponse.statusCode, modeResponse.body).toBe(200);
  const draftResponse = await app.inject({
    method: "PUT",
    url: `/api/rubrics/assignments/${assignment.id}/draft`,
    payload: { expectedVersion: 0, rubric },
  });
  expect(draftResponse.statusCode, draftResponse.body).toBe(200);
  const freezeResponse = await app.inject({
    method: "POST",
    url: `/api/rubrics/assignments/${assignment.id}/freeze`,
    payload: { expectedVersion: 1, acknowledgedWarningCodes: [] },
  });
  expect(freezeResponse.statusCode, freezeResponse.body).toBe(201);
  return { app, assignmentId: assignment.id, courseId: course.id, root };
}

export async function waitForConversionStatus(
  app: GradingTestServer,
  sessionId: string,
  status: string,
): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const detail = (
      await app.inject({
        method: "GET",
        url: `/api/grading/sessions/${sessionId}`,
      })
    ).json<Record<string, any>>();
    if (detail.conversionStatus === status) return detail;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Conversion did not reach ${status}`);
}

export function uploadReport(
  app: GradingTestServer,
  assignmentId: string,
  filename: string,
  content: string,
  fields: Record<string, string> = {},
) {
  return app.inject({
    method: "POST",
    url: "/api/grading/sessions",
    headers: { "content-type": "multipart/form-data; boundary=report-part" },
    payload: multipartWithAssets(
      "report-part",
      {
        assignmentId,
        rubricVersion: "1",
        studentName: "张晓明",
        studentNumber: "20260001",
        ...fields,
      },
      { filename, bytes: Buffer.from(content) },
      [],
    ),
  });
}

export function multipartWithAssets(
  boundary: string,
  fields: Record<string, string>,
  report: { filename: string; bytes: Buffer },
  assets: Array<{ filename: string; bytes: Buffer }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields))
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    );
  const file = (fieldname: string, item: { filename: string; bytes: Buffer }) => {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldname}"; filename="${item.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
    );
    chunks.push(item.bytes, Buffer.from("\r\n"));
  };
  file("file", report);
  for (const asset of assets) file("asset", asset);
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}
