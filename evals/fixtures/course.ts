import type { KnowledgeCitation } from "../../src/schemas/qa-stream.js";

export const courses = ["数据观察", "实验记录", "项目设计"].map((name, index) => ({
  id: "00000000-0000-4000-8000-00000000000" + (index + 1),
  docs: Array.from({ length: 20 }, (_, i) => {
    const title = name + "第" + (i + 1) + "单元";
    const code = "LAB-" + (index + 1) + "-" + (100 + i * 7);
    return {
      path: "unit-" + (i + 1) + ".md",
      title,
      code,
      content: "# " + title + "\n提交归档编号为 " + code + "。\n请同时保留原始记录。",
    };
  }),
}));

export const questions = Array.from({ length: 40 }, (_, i) => {
  const course = courses[i % 3]!;
  const doc = course.docs[Math.floor(i / 3)]!;
  const expected: Omit<KnowledgeCitation, "type"> | null =
    i < 30 ? { path: doc.path, startLine: 2, endLine: 2 } : null;
  return {
    id: "q" + (i + 1),
    course,
    doc,
    expected,
    question: doc.title + (expected ? "的提交归档编号是什么？请仅引用包含编号的行。" : "的补考教室在哪里？"),
  };
});

const facets = [
  ["目的", "对象", "变量", "步骤", "对照"],
  ["结果", "误差", "局限", "改进", "结论"],
];
const content = [
  ["观察光照对萌发的影响", "选用同批次绿豆", "仅改变光照时长", "每隔一天记录萌发数", "设置避光组"],
  ["光照组萌发率为八成", "计数误差约一粒", "仅做一次试验", "后续增加三次重复", "不能据此推断其他品种的表现"],
];
export const rubric = {
  schemaVersion: "2.0",
  mode: "additive",
  totalScore: 10,
  criteria: facets.map((labels, i) => ({
    id: i ? "result" : "method",
    name: i ? "结果讨论" : "方法设计",
    maxScore: 5,
    step: 1,
    scoringType: "scored",
    description: labels.join("、") + "各一分，按明确出现的要点计分，缺少不给分。",
    evidenceRequired: true,
  })),
} as const;
export const request =
  "创建加分制评分表，总分10分。" +
  rubric.criteria.map((c) => c.name + "（" + c.id + "）5分，整数计分，需要证据。" + c.description).join("");
export const samples = Array.from({ length: 20 }, (_, i) => {
  const scores = [(i % 5) + 1, Math.floor(i / 5) + 1];
  const lines = facets.map(
    (labels, j) =>
      labels
        .slice(0, scores[j])
        .map((label, k) => label + "：" + content[j]![k])
        .join("；") + "。",
  );
  return { id: "g" + (i + 1), lines, ref: { scores, ranges: scores.map((n) => [n, n]), review: scores[0] === 1 } };
});
