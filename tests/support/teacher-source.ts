import { readFileSync } from "node:fs";

// Include only the modules extracted from each page in its existing source checks.
const pages = {
  Grading: [
    "GradingNavigation.tsx",
    "NewSessionPanel.tsx",
    "GradingPreview.tsx",
    "SubmissionPreview.tsx",
    "ResultPreview.tsx",
  ],
  Rubric: ["useRubricDesigner.ts", "RubricDesignPanel.tsx", "RubricPreviewPanel.tsx"],
};

export function readTeacherSource(page: keyof typeof pages) {
  const files = pages[page].map((name) => "web/src/components/" + page.toLowerCase() + "/" + name);
  return ["web/src/pages/" + page + "Page.tsx", ...files].map((file) => readFileSync(file, "utf8")).join("\n");
}
