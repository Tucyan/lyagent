import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPiCourseQaAgent } from "../src/agents/course-qa/agent.js";
import { createPiAssignmentGrader } from "../src/agents/assignment-grader/agent.js";
import { createPiRubricDesigner } from "../src/agents/rubric-designer/agent.js";
import { CourseKnowledgeService } from "../src/services/knowledge-service.js";
import { RubricService } from "../src/services/rubric-service.js";
import { GradingSessionService } from "../src/services/grading-session-service.js";
import { GradingResultService } from "../src/services/grading-result-service.js";
import { validateRubric, rubricSchema } from "../src/schemas/rubric.js";
import { criterionPoints } from "../src/schemas/criterion-points.js";
import { normalizeRubric } from "../src/schemas/rubric-engine.js";
import { isHighConfidenceAutoConfirmEligible } from "../src/schemas/grading.js";
import { courses, questions, rubric, request, samples } from "./fixtures/course.js";
import { formats, matchesSource } from "./fixtures/formats.js";
import { assessAnswer, summarizeGrades, percentile, rounds, type Grade, type Reference } from "./metrics.js";
import { provider, tool } from "./provider.js";
import { AgentExecutionLimitError } from "../src/core/agent-execution-budget.js";

function snapshot(course: (typeof courses)[number]) {
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const docs = new Map(course.docs.map((d) => [d.path, d.content]));
  return new CourseKnowledgeService(
    {
      id: course.id,
      courseId: course.id,
      importId: course.id,
      createdAt: new Date(0).toISOString(),
      manifestHash: digest(JSON.stringify(course.docs)),
    },
    course.docs.map(({ title, path }) => ({ title, path })),
    new Map(course.docs.map((d) => [d.path, digest(d.content)])),
    async (p) => docs.get(p)!,
  );
}

function scriptedDraft(lines: string[]) {
  const normalized = normalizeRubric(rubricSchema.parse(rubric));
  return {
    schemaVersion: "1.0",
    mode: "additive",
    warnings: [],
    strengths: [],
    improvements: [],
    criteria: lines.map((quote, i) => {
      const points = criterionPoints(normalized.criteria[i]!);
      if (!points) throw new Error("Expected a checklist rubric");
      const excerpts = quote.split("；");
      return {
        criterionId: rubric.criteria[i]!.id,
        confidence: !i && excerpts.length === 1 ? 0.55 : 0.96,
        pointChecks: points.map(({ label }) => {
          const excerpt = excerpts.find((s) => s.startsWith(label + "："));
          return excerpt ? { label, met: true, quote: excerpt } : { label, met: false };
        }),
      };
    }),
  };
}

export async function runSuite(real: boolean, refs?: Map<string, Reference>) {
  const model = provider(real);
  const start = performance.now();
  const rows: Array<{ id: string; ms: number; issue: string | null } & ReturnType<typeof model.usage>> = [];
  async function measure(id: string, run: () => Promise<string | null>) {
    model.prepare([]);
    const before = performance.now();
    let issue: string | null;
    try {
      issue = await run();
    } catch (error) {
      issue = error instanceof AgentExecutionLimitError ? error.code : "execution";
    }
    rows.push({ id, ms: performance.now() - before, issue, ...model.usage() });
  }
  for (const [name, parse] of Object.entries(formats)) {
    await measure("format-" + name, async () => (matchesSource(parse().markdown) ? null : "content"));
  }
  for (const { id, course, doc, expected, question } of questions) {
    await measure(id, async () => {
      const knowledge = snapshot(course);
      const hits = await knowledge.search(doc.title);
      if (hits[0]?.path !== doc.path || JSON.stringify(hits) !== JSON.stringify(await knowledge.search(doc.title)))
        return "search";
      model.prepare([
        tool("search_knowledge", { query: doc.title }),
        tool("read_knowledge_lines", { path: doc.path, startLine: 1, endLine: 3 }),
        tool("submit_answer", {
          answer: expected ? doc.code : "资料不足",
          insufficient: !expected,
          citations: expected ? [{ type: "knowledge", path: doc.path, startLine: 2, endLine: 2 }] : [],
        }),
      ]);
      const answer = await createPiCourseQaAgent({ ...model.agent, knowledge }).answer(question);
      return assessAnswer(answer, expected, doc.code);
    });
  }

  const grades: Grade[] = [];
  const root = await mkdtemp(path.join(tmpdir(), "course-eval-"));
  try {
    const rubrics = new RubricService(root);
    const assignmentInput = {
      courseId: courses[0]!.id,
      title: "观察报告",
      totalScore: 10,
      requirements: request,
      sources: [],
    };
    await measure("rubric", async () => {
      const assignment = await rubrics.createAssignment(assignmentInput);
      await rubrics.selectMode(assignment.id, "additive");
      model.prepare([tool("read_assignment_context", {}), tool("create_rubric_draft", { rubric })]);
      const designer = createPiRubricDesigner({
        ...model.agent,
        rubricService: rubrics,
        assignmentId: assignment.id,
      });
      const output = await designer.design(request);
      if (output.kind !== "draft") return "missing-draft";
      const value = output.draft.rubric;
      if (
        value.schemaVersion !== "2.0" ||
        value.mode !== "additive" ||
        value.criteria.length !== 2 ||
        !rubric.criteria.every((c) =>
          value.criteria.some(
            (v) =>
              v.id === c.id &&
              v.maxScore === 5 &&
              v.evidenceRequired &&
              v.scoringType === "scored" &&
              v.step === 1,
          ),
        )
      )
        return "criteria";
      return validateRubric(value).errors.length ? "validation" : null;
    });
    // Always grade against the fixed reference, independent of the designer's output.
    const assignment = await rubrics.createAssignment({ ...assignmentInput, title: "固定观察报告" });
    await rubrics.selectMode(assignment.id, "additive");
    await rubrics.createDraft(assignment.id, rubricSchema.parse(rubric));
    const warnings = validateRubric(rubric).warnings.map((w) => w.code);
    const frozen = await rubrics.freeze(assignment.id, 1, [...new Set(warnings)]);
    const sessions = new GradingSessionService(root, rubrics);
    try {
      const results = new GradingResultService(root, sessions, rubrics);
      for (const { id, lines, ref } of samples) {
        const originalFilename = id + ".md",
          originalPath = path.join(root, originalFilename);
        await writeFile(originalPath, lines.join("\n"));
        const grade: Grade = { id, ref: refs?.get(id) ?? ref, attempts: [] };
        grades.push(grade);
        for (const repeat of rounds) {
          await measure(id + "-" + repeat, async () => {
            const session = await sessions.createSession({
              assignmentId: assignment.id,
              rubricVersion: frozen.version,
              studentName: "合成样本",
              studentNumber: id + "-" + repeat,
              originalPath,
              originalFilename,
              autoStartAfterConversion: false,
            });
            await sessions.lockSubmissionForGrading(session.id);
            const file = (await sessions.getLockedSubmission(session.id)).path;
            model.prepare([
              tool("read_submission_lines", { path: file, startLine: 1, endLine: 2 }),
              tool("submit_grading_draft", { expectedVersion: 0, draft: scriptedDraft(lines) }),
            ]);
            const grader = createPiAssignmentGrader({
              ...model.agent,
              primaryModel: model.agent.model,
              sessions,
              results,
              rubrics,
              sessionId: session.id,
              runId: randomUUID(),
            });
            const output = await grader.run({ kind: "grade", message: "按冻结标准逐项计分，提供证据。" });
            if (output.kind !== "draft") return "missing-grade";
            const { result } = output.draft;
            const decisions = result.decisions;
            if (decisions.mode !== "additive") return "mode";
            const scores = rubric.criteria.flatMap((c) =>
              decisions.criteria.filter((d) => d.criterionId === c.id).map((d) => d.score),
            );
            if (
              scores.length !== rubric.criteria.length ||
              scores.reduce((a, b) => a + b, 0) !== result.score.earned ||
              result.score.possible !== rubric.totalScore
            )
              return "total";
            grade.attempts.push({ scores, auto: isHighConfidenceAutoConfirmEligible(result), repeat });
            return null;
          });
        }
      }
    } finally {
      sessions.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  const grading = summarizeGrades(grades);
  const failures = rows.filter((r) => r.issue).map(({ id, issue }) => ({ id, issue }));
  const qa = rows.filter((r) => r.id.startsWith("q"));
  const expectedIds = new Set(questions.filter((q) => q.expected).map((q) => q.id));
  const answered = qa.filter((r) => expectedIds.has(r.id));
  const citations = answered.filter((r) => !r.issue || r.issue === "answer").length / answered.length;
  const insufficient = qa.filter((r) => !expectedIds.has(r.id) && !r.issue).length;
  const gradeRows = rows.filter((r) => r.id.startsWith("g"));
  const cost = (items: typeof rows) =>
    items.some((r) => r.usd === null) ? null : items.reduce((sum, r) => sum + r.usd!, 0);
  const gradingCost = cost(gradeRows);
  const times = gradeRows.map((r) => r.ms);
  return {
    passed:
      failures.every((f) => real && f.issue === "citation") &&
      answered.length === 30 &&
      citations >= 0.95 &&
      insufficient === 10 &&
      grading.passed,
    elapsedMs: performance.now() - start,
    calls: rows.reduce((sum, r) => sum + r.calls, 0),
    replayed: rows.reduce((sum, r) => sum + r.replayed, 0),
    tokens: rows.reduce((sum, r) => sum + r.tokens, 0),
    estimatedUsd: cost(rows),
    qa: { answerable: answered.length, citations, insufficient },
    grading: {
      ...grading,
      p50Ms: percentile(times, 0.5),
      p95Ms: percentile(times, 0.95),
      usdPerAttempt: gradingCost === null ? null : gradingCost / gradeRows.length,
    },
    failures,
    rows,
    results: grades.map(({ id, attempts }) => ({ id, attempts })),
  };
}
