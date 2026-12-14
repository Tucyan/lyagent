import { type FormEvent, useState } from "react";
import { navigateWithinApp } from "../../lib/app-navigation.js";
import { withCourseQuery } from "../../lib/course-context.js";
import { rubricApi as api, type RubricAssignment, type RubricCourse } from "./rubric-types.js";

export function useRubricStepOneForm(options: {
  courseId: string;
  assignment: RubricAssignment | undefined;
  setSubmitting(value: boolean): void;
  setNotice(message: string): void;
  setFullscreenMode(next: boolean): void;
  refreshAssignments(targetCourseId?: string): Promise<RubricAssignment[]>;
  refreshCourses(preferredCourseId?: string): Promise<RubricCourse[]>;
}) {
  const { courseId, assignment, setSubmitting, setNotice, setFullscreenMode, refreshAssignments, refreshCourses } =
    options;

  const [courseName, setCourseName] = useState("");
  const [title, setTitle] = useState("");
  const [totalScore, setTotalScore] = useState("100");
  const [requirements, setRequirements] = useState("");
  const [source, setSource] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [sourceRole, setSourceRole] = useState<"rubric_draft" | "note">("rubric_draft");
  const [retainedExtraSources, setRetainedExtraSources] = useState<
    Array<{ role: "rubric_draft" | "note"; name: string; content: string }>
  >([]);
  const [editingStep1AssignmentId, setEditingStep1AssignmentId] = useState("");

  const createAssignment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!courseId) {
      setNotice("请选择课程；如果还没有课程，可以在下方直接新建。");
      return;
    }
    if (!requirements.trim() && !source.trim() && retainedExtraSources.length === 0) {
      setNotice("请填写作业要求，或提供一份参考资料。");
      return;
    }
    setSubmitting(true);
    try {
      const sourceContent = source.trim();
      const primarySource = sourceContent
        ? [
            {
              role: sourceRole,
              name: sourceName || (sourceRole === "rubric_draft" ? "评分标准草稿.txt" : "设计备注.txt"),
              content: sourceContent,
            },
          ]
        : [];
      const payload = {
        courseId,
        title,
        totalScore: Number(totalScore),
        requirements,
        sources: [...primarySource, ...retainedExtraSources],
      };
      const saved = editingStep1AssignmentId
        ? await api<RubricAssignment>(`/api/rubrics/assignments/${editingStep1AssignmentId}`, {
            method: "PUT",
            body: JSON.stringify(payload),
          })
        : await api<RubricAssignment>("/api/rubrics/assignments", {
            method: "POST",
            body: JSON.stringify(payload),
          });
      setEditingStep1AssignmentId("");
      setRetainedExtraSources([]);
      await refreshAssignments(courseId);
      navigateWithinApp(withCourseQuery(`/rubrics?assignment=${encodeURIComponent(saved.id)}`, courseId));
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const returnToStepOne = async () => {
    if (!assignment) return;
    setSubmitting(true);
    try {
      const loadedSources = await Promise.all(
        assignment.sources.map((src) =>
          api<{ role: "rubric_draft" | "note"; name: string; content: string }>(
            `/api/rubrics/assignments/${assignment.id}/sources/${src.id}`,
          ),
        ),
      );
      setTitle(assignment.title);
      setTotalScore(String(assignment.totalScore));
      setRequirements(assignment.requirements);
      const firstSource = loadedSources[0];
      if (firstSource) {
        setSource(firstSource.content);
        setSourceName(firstSource.name);
        setSourceRole(firstSource.role);
      } else {
        setSource("");
        setSourceName("");
        setSourceRole("rubric_draft");
      }
      setRetainedExtraSources(loadedSources.slice(1).map(({ role, name, content }) => ({ role, name, content })));
      setEditingStep1AssignmentId(assignment.id);
      navigateWithinApp(withCourseQuery("/rubrics", courseId));
      setNotice("已返回第 1 步，可修改作业信息后重新进入下一步。");
    } catch (error) {
      setNotice((error as Error).message || "无法完整读取原参考资料，请刷新后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const startFreshStepOne = () => {
    setFullscreenMode(false);
    setEditingStep1AssignmentId("");
    setRetainedExtraSources([]);
    setTitle("");
    setTotalScore("100");
    setRequirements("");
    setSource("");
    setSourceName("");
    setSourceRole("rubric_draft");
  };

  const createCourse = async () => {
    const name = courseName.trim();
    if (!name) return;
    setSubmitting(true);
    try {
      const created = await api<RubricCourse>("/api/courses", { method: "POST", body: JSON.stringify({ name }) });
      setCourseName("");
      await refreshCourses(created.id);
      setNotice(`已创建并选择课程：${created.name}`);
    } catch (error) {
      setNotice((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const readSourceFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      setSource(await file.text());
      setSourceName(file.name);
      setNotice(`已载入参考资料：${file.name}`);
    } catch {
      setNotice("参考资料读取失败，请改为粘贴文本。");
    }
  };

  return {
    title,
    setTitle,
    totalScore,
    setTotalScore,
    requirements,
    setRequirements,
    source,
    setSource,
    sourceName,
    setSourceName,
    sourceRole,
    setSourceRole,
    retainedExtraSources,
    createAssignment,
    returnToStepOne,
    startFreshStepOne,
    createCourse,
    readSourceFile,
  };
}
