import type { RubricMode, RubricValue } from "../RubricPreviewEditor.js";
import type { ToolStep } from "../ToolActivity.js";
import { apiErrorFromResponse, apiFetch, withJsonHeaders } from "../../lib/api.js";

export type RubricCourse = { id: string; name: string };
export type RubricAssignment = {
  id: string;
  courseId: string;
  title: string;
  totalScore: number;
  requirements: string;
  sources: Array<{ id: string; role: "rubric_draft" | "note"; name: string; size: number }>;
  frozenVersionCount?: number;
  latestFrozenVersion?: number | null;
};
export type Recommendation = { mode: RubricMode; recommended: boolean; reason?: string; benefit?: string };
export type RubricDraft = { version: number; updatedAt: string; baseRubricVersion?: number; rubric: RubricValue };
export type FrozenRubric = { version: number; hash: string; frozenAt: string; rubric: RubricValue };
export type RubricMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  process?: string;
  tools?: ToolStep[];
  options?: string[];
};
export type RubricSession = {
  assignmentId: string;
  selectedMode: RubricMode;
  updatedAt: string;
  messages: Array<{
    role: "user" | "assistant";
    content: string;
    process?: string;
    tools?: Array<{ id: string; label: string; summary: string; status: "completed" | "failed" }>;
    options?: string[];
  }>;
};
export type RubricValidation = {
  errors: Array<{ code: string; message: string; path?: string }>;
  warnings: Array<{ code: string; message: string; path?: string }>;
};
export type RubricStreamEvent = {
  code?: string;
  type?: string;
  id?: string;
  label?: string;
  summary?: string;
  status?: "completed" | "failed";
  delta?: string;
  kind?: "question" | "reply" | "draft";
  message?: string;
  reply?: string;
  question?: { question: string; options?: string[] };
};

export const rubricModeLabel: Record<RubricMode, string> = {
  additive: "加分制",
  deductive: "减分制",
  hybrid: "混合制",
};

export const narrowRubricWorkspace = "(max-width: 900px)";

export async function rubricApi<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response, "请求失败");
  return response.json() as Promise<T>;
}
