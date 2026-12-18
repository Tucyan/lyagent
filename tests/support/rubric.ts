import { RubricService } from "../../src/services/rubric-service.js";

interface DeductiveFixture {
  title?: string;
  totalScore?: number;
  requirements?: string;
  id?: string;
  name?: string;
  condition?: string;
  deduction?: number;
  evidenceRequired?: boolean;
}

export async function freezeDeductiveRubric(root: string, options: DeductiveFixture = {}) {
  const { totalScore = 100, deduction = 20 } = options;
  const rubrics = new RubricService(root);
  const assignment = await rubrics.createAssignment({
    courseId: "11111111-1111-4111-8111-111111111111",
    title: options.title ?? "报告",
    totalScore,
    requirements: options.requirements ?? "评分",
    sources: [],
  });
  await rubrics.selectMode(assignment.id, "deductive");
  await rubrics.createDraft(assignment.id, {
    schemaVersion: "1.0",
    mode: "deductive",
    totalScore,
    overlapGroups: [],
    rules: [
      {
        id: options.id ?? "missing",
        name: options.name ?? "缺失",
        condition: options.condition ?? "缺失",
        deduction,
        maxDeduction: deduction,
        occurrence: "once",
        evidenceRequired: options.evidenceRequired ?? true,
      },
    ],
  });
  const frozen = await rubrics.freeze(assignment.id, 1, []);
  return { rubrics, assignment, frozen };
}
