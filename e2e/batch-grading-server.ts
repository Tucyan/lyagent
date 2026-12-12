import { access } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { GradingAgentBuilder } from "../src/api/grading-routes.js";
import { createServer } from "../src/api/server.js";
import { registerWebAssets } from "../src/api/web-assets.js";

export async function createBatchGradingServer(workspaceRoot: string, delayMs = 0) {
  const assets = path.resolve("dist/web");
  await access(path.join(assets, "index.html")).catch(() => {
    throw new Error("未找到教师端构建产物，请先执行 npm run build:web");
  });
  const grader: GradingAgentBuilder = (sessionId, runId, services) => ({
    async run() {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const stored = await services.results.submitDraft(
        sessionId,
        0,
        {
          schemaVersion: "1.0",
          mode: "additive",
          criteria: [
            {
              criterionId: "C1",
              selectedLevelId: "L1",
              score: 8,
              reason: "合成报告覆盖主要要求，仍可补充细节。",
              evidence: [
                {
                  kind: "analysis",
                  observation: "报告包含问题、方法、结果与反思。",
                  rubricBasis: "对应完整性与论证质量标准。",
                  scoreJustification: "达到良好等级，保留两分改进空间。",
                },
              ],
              confidence: 0.9,
            },
          ],
          strengths: ["结构完整"],
          improvements: ["补充量化证据"],
          warnings: [],
        },
        { type: "agent", id: runId },
      );
      return { kind: "draft", draft: stored };
    },
  });
  const titleAgent: GradingAgentBuilder = (sessionId, _runId, services) => ({
    async run() {
      const title = "合成报告";
      await services.sessions.resolveSubmissionTitle(sessionId, title);
      return { kind: "title", title };
    },
  });

  const app = await createServer({
    workspaceRoot,
    studentIdentityClient: {
      async identify(filename) {
        const match = /^(\d+)_([^_]+)_/.exec(filename);
        if (!match) throw new Error("Synthetic fixture filename is invalid");
        return { studentNumber: match[1]!, studentName: match[2]! };
      },
    },
    gradingAgentFactory: grader,
    submissionTitleAgentFactory: titleAgent,
    modelStatus: {
      provider: "deterministic-acceptance",
      model: "m5-fake",
      configured: true,
    },
  });
  try {
    await registerWebAssets(app, assets);
    await seedRubric(app);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

async function seedRubric(app: FastifyInstance) {
  async function request(options: InjectOptions) {
    const response = await app.inject(options);
    if (response.statusCode >= 400) {
      throw new Error(`合成评分表初始化失败 ${options.method} ${options.url} (${response.statusCode})`);
    }
    return response;
  }

  const courses = (await request({ method: "GET", url: "/api/courses" })).json<Array<{ id: string }>>();
  if (courses.length === 0) {
    await request({
      method: "POST",
      url: "/api/courses",
      payload: { name: "M5 合成验收课程" },
    });
    const assignment = (
      await request({
        method: "POST",
        url: "/api/rubrics/assignments",
        payload: {
          title: "M5 合成报告评分表",
          totalScore: 10,
          requirements: "评价合成研究报告的完整性与论证。",
          sources: [],
        },
      })
    ).json<{ id: string }>();
    await request({
      method: "PUT",
      url: `/api/rubrics/assignments/${assignment.id}/mode`,
      payload: { mode: "additive" },
    });
    await request({
      method: "PUT",
      url: `/api/rubrics/assignments/${assignment.id}/draft`,
      payload: {
        expectedVersion: 0,
        rubric: {
          schemaVersion: "1.0",
          mode: "additive",
          totalScore: 10,
          partialCreditAllowed: true,
          criteria: [
            {
              id: "C1",
              name: "报告完整性与论证",
              maxScore: 10,
              description: "检查问题、方法、结果与反思。",
              scorePolicy: "range",
              evidenceRequired: true,
              levels: [
                {
                  id: "L1",
                  minScore: 5,
                  maxScore: 10,
                  condition: "主要结构完整",
                },
                {
                  id: "L0",
                  minScore: 0,
                  maxScore: 4.99,
                  condition: "关键内容缺失",
                },
              ],
            },
          ],
        },
      },
    });
    await request({
      method: "POST",
      url: `/api/rubrics/assignments/${assignment.id}/freeze`,
      payload: { expectedVersion: 1, acknowledgedWarningCodes: [] },
    });
  }
}
