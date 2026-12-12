import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";
import {
  type RubricDocumentHandle,
  type RubricEditFocusTarget,
  type RubricMode,
  type RubricValue,
} from "../RubricPreviewEditor.js";
import { type ToolStep } from "../ToolActivity.js";
import { useToast } from "../ToastProvider.js";
import { useUnsavedGuard } from "../../lib/use-unsaved-guard.js";
import { withJsonHeaders, apiFetch, apiErrorFromResponse, userErrorMessage } from "../../lib/api.js";
import { navigateWithinApp } from "../../lib/app-navigation.js";
import {
  COURSE_CHANGED_EVENT,
  readCourseFromUrl,
  readStoredCourseId,
  resolveActiveCourseId,
  withCourseQuery,
} from "../../lib/course-context.js";
import { LatestRequestGate, type RequestLease } from "../../lib/async-state.js";
import { consumeSse } from "../../lib/consume-sse.js";
import {
  appendRubricProcess,
  appendRubricReply,
  assertRubricStreamSucceeded,
  assignmentIdFromSearch,
  clampPreviewPercent,
  loadRubricSession,
  resolveRubricPreviewPercent,
  rubricCompletionNotice,
} from "../../pages/rubric-page-model.js";

type Course = { id: string; name: string };
type RubricAssignment = {
  id: string;
  courseId: string;
  title: string;
  totalScore: number;
  requirements: string;
  sources: Array<{ id: string; role: "rubric_draft" | "note"; name: string; size: number }>;
  frozenVersionCount?: number;
  latestFrozenVersion?: number | null;
};
type Recommendation = { mode: RubricMode; recommended: boolean; reason?: string; benefit?: string };
type RubricDraft = { version: number; updatedAt: string; baseRubricVersion?: number; rubric: RubricValue };
type FrozenRubric = { version: number; hash: string; frozenAt: string; rubric: RubricValue };
type RubricMessage = { id: string; role: "user" | "assistant"; content: string; process?: string; tools?: ToolStep[]; options?: string[] };
type RubricSession = { assignmentId: string; selectedMode: RubricMode; updatedAt: string; messages: Array<{ role: "user" | "assistant"; content: string; process?: string; tools?: Array<{ id: string; label: string; summary: string; status: "completed" | "failed" }>; options?: string[] }> };
type RubricValidation = { errors: Array<{ code: string; message: string; path?: string }>; warnings: Array<{ code: string; message: string; path?: string }> };
type StreamEvent = { code?: string; type?: string; id?: string; label?: string; summary?: string; status?: "completed" | "failed"; delta?: string; kind?: "question" | "reply" | "draft"; message?: string; reply?: string; question?: { question: string; options?: string[] } };

const modeLabel: Record<RubricMode, string> = { additive: "加分制", deductive: "减分制", hybrid: "混合制" };
const firstDraftRequest = "请根据当前作业要求和参考资料生成第一版评分表。";
const narrowRubricWorkspace = "(max-width: 900px)";

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response, "请求失败");
  return response.json() as Promise<T>;
}

function storedMessages(session: RubricSession | null): RubricMessage[] {
  return (session?.messages ?? []).map((message, index) => ({
    ...message,
    id: `${session!.assignmentId}-${index}`,
    ...(message.tools ? { tools: message.tools.map((tool) => ({ ...tool })) } : {}),
  }));
}

export function useRubricDesigner() {
  const toast = useToast();
  const selectedAssignmentId = assignmentIdFromSearch(window.location.search);
  const [assignments, setAssignments] = useState<RubricAssignment[]>([]);
  const [courses, setCourses] = useState<Course[]>([]);
  const [courseId, setCourseId] = useState("");
  const courseIdRef = useRef("");
  courseIdRef.current = courseId;
  const [courseName, setCourseName] = useState("");
  const [assignment, setAssignment] = useState<RubricAssignment>();
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [selectedMode, setSelectedMode] = useState<RubricMode>();
  const [draft, setDraft] = useState<RubricDraft>();
  const [versions, setVersions] = useState<FrozenRubric[]>([]);
  const [messages, setMessages] = useState<RubricMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [title, setTitle] = useState("");
  const [totalScore, setTotalScore] = useState("100");
  const [requirements, setRequirements] = useState("");
  const [source, setSource] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [sourceRole, setSourceRole] = useState<"rubric_draft" | "note">("rubric_draft");
  const [retainedExtraSources, setRetainedExtraSources] = useState<Array<{ role: "rubric_draft" | "note"; name: string; content: string }>>([]);
  const [editingStep1AssignmentId, setEditingStep1AssignmentId] = useState("");
  const [notice, setNotice] = useState("正在加载评分会话…");
  const [submitting, setSubmitting] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState<string>();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.matchMedia(narrowRubricWorkspace).matches);
  const [previewPercent, setPreviewPercent] = useState<number>();
  const [dragging, setDragging] = useState(false);
  const splitRef = useRef<HTMLElement>(null);
  const messageListRef = useRef<HTMLDivElement>(null);
  const followStreamRef = useRef(true);
  const assignmentGate = useRef(new LatestRequestGate());
  const versionsGate = useRef(new LatestRequestGate());
  const streamGate = useRef(new LatestRequestGate());
  const streamControllerRef = useRef<AbortController | undefined>(undefined);
  const selectedAssignmentIdRef = useRef(selectedAssignmentId);
  selectedAssignmentIdRef.current = selectedAssignmentId;
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  const preFullscreenSidebarRef = useRef<boolean | null>(null);
  const [previewVersion, setPreviewVersion] = useState<"draft" | number>("draft");
  const [editing, setEditing] = useState(false);
  useUnsavedGuard(editing);
  const [editedRubric, setEditedRubric] = useState<RubricValue>();
  const [editFocusTarget, setEditFocusTarget] = useState<RubricEditFocusTarget>();
  const rubricDocRef = useRef<RubricDocumentHandle | null>(null);
  const [levelToggleState, setLevelToggleState] = useState({ total: 0, allExpanded: false });
  const [validation, setValidation] = useState<RubricValidation>();
  const [freezeReady, setFreezeReady] = useState(false);
  const [assignmentToDelete, setAssignmentToDelete] = useState<RubricAssignment>();
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const assignmentsGate = useRef(new LatestRequestGate());

  useEffect(() => {
    const media = window.matchMedia(narrowRubricWorkspace);
    const update = (event: MediaQueryListEvent) => setSidebarCollapsed(event.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const refreshAssignments = async (targetCourseId?: string) => {
    const effectiveCourseId = targetCourseId ?? (readCourseFromUrl() || courseIdRef.current || readStoredCourseId());
    const lease = assignmentsGate.current.begin();
    if (!effectiveCourseId) {
      if (lease.isCurrent()) setAssignments([]);
      return [];
    }
    const raw = await api<RubricAssignment[]>(
      `/api/rubrics/assignments?courseId=${encodeURIComponent(effectiveCourseId)}`,
    );
    const next = raw.filter((item) => item.courseId === effectiveCourseId);
    if (!lease.isCurrent()) return next;
    setAssignments(next);
    return next;
  };
  const refreshCourses = async (preferredCourseId?: string) => {
    const next = await api<Course[]>("/api/courses");
    setCourses(next);
    setCourseId((current) => {
      const preferred = preferredCourseId ?? current;
      if (next.some((course) => course.id === preferred)) return preferred;
      return resolveActiveCourseId(next, readCourseFromUrl());
    });
    return next;
  };
  const refreshVersions = async (assignmentId: string, owner?: RequestLease) => {
    const lease = versionsGate.current.begin();
    const next = await api<FrozenRubric[]>(`/api/rubrics/assignments/${assignmentId}/versions`);
    if (
      !lease.isCurrent() ||
      assignmentId !== selectedAssignmentIdRef.current ||
      (owner && !owner.isCurrent())
    ) return undefined;
    setVersions(next);
    return next;
  };
  const refreshSessionState = async (assignmentId: string) => {
    const lease = assignmentGate.current.begin();
    const [nextDraft, nextSession, nextVersions] = await Promise.all([
      api<RubricDraft | null>(`/api/rubrics/assignments/${assignmentId}/draft`),
      api<RubricSession | null>(`/api/rubrics/assignments/${assignmentId}/session`),
      api<FrozenRubric[]>(`/api/rubrics/assignments/${assignmentId}/versions`),
    ]);
    if (!lease.isCurrent() || assignmentId !== selectedAssignmentIdRef.current) return undefined;
    setDraft(nextDraft ?? undefined);
    setSelectedMode(nextSession?.selectedMode);
    setMessages(storedMessages(nextSession));
    setVersions(nextVersions);
    if (nextDraft) setPreviewVersion("draft");
    else if (nextVersions[0]) setPreviewVersion(nextVersions[0].version);
    return { nextDraft, nextSession, nextVersions };
  };

  const clearSelectedSession = () => {
    streamControllerRef.current?.abort();
    streamControllerRef.current = undefined;
    streamGate.current.invalidate();
    assignmentGate.current.invalidate();
    versionsGate.current.invalidate();
    setAssignment(undefined);
    setRecommendations([]);
    setSelectedMode(undefined);
    setDraft(undefined);
    setVersions([]);
    setMessages([]);
    setSubmitting(false);
    setStreamingMessageId(undefined);
  };

  useEffect(() => {
    void refreshCourses(readCourseFromUrl()).then((nextCourses) => {
      const resolved = resolveActiveCourseId(nextCourses, readCourseFromUrl());
      courseIdRef.current = resolved;
      setCourseId(resolved);
      return refreshAssignments(resolved).then((list) => ({ resolved, list }));
    }).then(({ resolved, list }) => {
      if (selectedAssignmentId && !list.some((item) => item.id === selectedAssignmentId)) {
        clearSelectedSession();
        navigateWithinApp(withCourseQuery("/rubrics", resolved), true);
        return;
      }
      if (!selectedAssignmentId) setNotice("创建新评分表，或继续已有评分会话。");
    }).catch((error: Error) => setNotice(error.message));
  }, [selectedAssignmentId]);

  useEffect(() => {
    const syncRoute = () => {
      const nextAssignmentId = assignmentIdFromSearch(window.location.search);
      if (nextAssignmentId === selectedAssignmentIdRef.current) return;
      selectedAssignmentIdRef.current = nextAssignmentId;
      streamControllerRef.current?.abort();
      streamControllerRef.current = undefined;
      streamGate.current.invalidate();
      assignmentGate.current.invalidate();
      versionsGate.current.invalidate();
      setAssignment(undefined);
      setRecommendations([]);
      setSelectedMode(undefined);
      setDraft(undefined);
      setVersions([]);
      setMessages([]);
      setSubmitting(false);
      setStreamingMessageId(undefined);
    };
    const syncCourseAndAssignments = () => {
      const nextCourseId = readCourseFromUrl() || readStoredCourseId();
      if (nextCourseId !== courseIdRef.current) {
        setAssignments([]);
        setSessionQuery("");
      }
      courseIdRef.current = nextCourseId;
      setCourseId(nextCourseId);
      void Promise.all([refreshAssignments(nextCourseId), refreshCourses(nextCourseId)]).then(([list]) => {
        const currentAssignment = assignmentIdFromSearch(window.location.search);
        if (currentAssignment && !list.some((item) => item.id === currentAssignment)) {
          clearSelectedSession();
          navigateWithinApp(withCourseQuery("/rubrics", nextCourseId), true);
        }
      }).catch((error: Error) => setNotice(error.message));
    };
    const handlePopState = () => {
      syncRoute();
      const nextCourseId = readCourseFromUrl();
      if (nextCourseId && nextCourseId !== courseIdRef.current) {
        syncCourseAndAssignments();
      }
    };
    window.addEventListener("popstate", handlePopState);
    window.addEventListener(COURSE_CHANGED_EVENT, syncCourseAndAssignments);
    return () => {
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener(COURSE_CHANGED_EVENT, syncCourseAndAssignments);
    };
  }, []);

  useEffect(() => {
    streamControllerRef.current?.abort();
    streamControllerRef.current = undefined;
    streamGate.current.invalidate();
    setSubmitting(false);
    setStreamingMessageId(undefined);
    setFullscreenMode(false);
    const lease = assignmentGate.current.begin();
    if (!selectedAssignmentId) {
      setAssignment(undefined);
      setSelectedMode(undefined);
      setDraft(undefined);
      setVersions([]);
      setMessages([]);
      return;
    }
    setNotice("正在加载所选评分会话…");
    setAssignment(undefined);
    setSelectedMode(undefined);
    setDraft(undefined);
    setVersions([]);
    setMessages([]);
    setRecommendations([]);
    setEditing(false);
    setValidation(undefined);
    let loadedDraft: RubricDraft | null | undefined;
    void Promise.all([
      loadRubricSession({
        assignment: () => api<RubricAssignment>(`/api/rubrics/assignments/${selectedAssignmentId}`),
        draft: () => api<RubricDraft | null>(`/api/rubrics/assignments/${selectedAssignmentId}/draft`),
        session: () => api<RubricSession | null>(`/api/rubrics/assignments/${selectedAssignmentId}/session`),
        recommendations: () => api<{ options: Recommendation[] }>(`/api/rubrics/assignments/${selectedAssignmentId}/recommendations`),
        onCore: (nextAssignment, nextDraft, nextSession) => {
          if (!lease.isCurrent() || selectedAssignmentId !== selectedAssignmentIdRef.current) return;
          const activeCourse = readCourseFromUrl() || courseIdRef.current;
          if (activeCourse && nextAssignment.courseId && nextAssignment.courseId !== activeCourse) {
            clearSelectedSession();
            navigateWithinApp(withCourseQuery("/rubrics", activeCourse), true);
            return;
          }
          loadedDraft = nextDraft;
          setAssignment(nextAssignment);
          setDraft(nextDraft ?? undefined);
          setSelectedMode(nextSession?.selectedMode);
          const restored = storedMessages(nextSession);
          setMessages(restored.length === 0 && nextSession && nextDraft ? [{ id: `${nextSession.assignmentId}-legacy`, role: "assistant", content: "已恢复现有评分表草稿。该会话创建于历史记录持久化功能上线前，因此早期对话和工具步骤无法恢复；后续对话会完整保存。" }] : restored);
          setPreviewVersion(nextDraft ? "draft" : "draft");
          setNotice(nextSession ? "已恢复评分会话和历史记录，不会自动调用 AI。" : "请选择评分制度后开始设计。");
        },
        onRecommendations: (recommendation) => {
          if (!lease.isCurrent() || selectedAssignmentId !== selectedAssignmentIdRef.current) return;
          setRecommendations(recommendation.options);
          setNotice("请选择评分制度；选择后会直接生成第一版草稿，无需填写备注。");
        },
      }),
      refreshVersions(selectedAssignmentId, lease),
    ]).then(([, nextVersions]) => {
      if (!lease.isCurrent() || selectedAssignmentId !== selectedAssignmentIdRef.current) return;
      if (!loadedDraft && nextVersions?.[0]) setPreviewVersion(nextVersions[0].version);
    }).catch((error: Error) => {
      if (lease.isCurrent()) setNotice(error.message);
    });
  }, [selectedAssignmentId]);

  useEffect(() => () => {
    streamControllerRef.current?.abort();
    streamGate.current.invalidate();
    assignmentGate.current.invalidate();
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    const move = (event: PointerEvent) => {
      const bounds = splitRef.current?.getBoundingClientRect();
      if (!bounds) return;
      setPreviewPercent(clampPreviewPercent(((bounds.right - event.clientX) / bounds.width) * 100));
    };
    const stop = () => setDragging(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
    return () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging]);

  useEffect(() => {
    if (!editing && draft) setEditedRubric(structuredClone(draft.rubric));
  }, [draft, editing]);

  const setFullscreenMode = (next: boolean) => {
    setPreviewFullscreen((current) => {
      if (current === next) return current;
      if (next) {
        preFullscreenSidebarRef.current = sidebarCollapsed;
        setSidebarCollapsed(true);
      } else {
        if (preFullscreenSidebarRef.current !== null) {
          setSidebarCollapsed(preFullscreenSidebarRef.current);
          preFullscreenSidebarRef.current = null;
        }
      }
      return next;
    });
  };

  useEffect(() => {
    if (!previewFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !assignmentToDelete) {
        setFullscreenMode(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewFullscreen, assignmentToDelete]);

  useEffect(() => {
    const list = messageListRef.current;
    if (!streamingMessageId || !followStreamRef.current || !list) return;
    list.scrollTop = list.scrollHeight;
  }, [messages, streamingMessageId]);

  const createAssignment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!courseId) { setNotice("请选择课程；如果还没有课程，可以在下方直接新建。"); return; }
    if (!requirements.trim() && !source.trim() && retainedExtraSources.length === 0) { setNotice("请填写作业要求，或提供一份参考资料。"); return; }
    setSubmitting(true);
    try {
      const sourceContent = source.trim();
      const primarySource = sourceContent ? [{ role: sourceRole, name: sourceName || (sourceRole === "rubric_draft" ? "评分标准草稿.txt" : "设计备注.txt"), content: sourceContent }] : [];
      const payload = {
        courseId,
        title,
        totalScore: Number(totalScore),
        requirements,
        sources: [...primarySource, ...retainedExtraSources],
      };
      const saved = editingStep1AssignmentId
        ? await api<RubricAssignment>(`/api/rubrics/assignments/${editingStep1AssignmentId}`, { method: "PUT", body: JSON.stringify(payload) })
        : await api<RubricAssignment>("/api/rubrics/assignments", { method: "POST", body: JSON.stringify(payload) });
      setEditingStep1AssignmentId("");
      setRetainedExtraSources([]);
      await refreshAssignments(courseId);
      navigateWithinApp(withCourseQuery(`/rubrics?assignment=${encodeURIComponent(saved.id)}`, courseId));
    } catch (error) { setNotice((error as Error).message); }
    finally { setSubmitting(false); }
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
      setRetainedExtraSources(
        loadedSources.slice(1).map(({ role, name, content }) => ({ role, name, content })),
      );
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
      const created = await api<Course>("/api/courses", { method: "POST", body: JSON.stringify({ name }) });
      setCourseName("");
      await refreshCourses(created.id);
      setNotice(`已创建并选择课程：${created.name}`);
    } catch (error) { setNotice((error as Error).message); }
    finally { setSubmitting(false); }
  };

  const readSourceFile = async (file: File | undefined) => {
    if (!file) return;
    try { setSource(await file.text()); setSourceName(file.name); setNotice(`已载入参考资料：${file.name}`); }
    catch { setNotice("参考资料读取失败，请改为粘贴文本。"); }
  };

  const updateStreamingAssistant = (assistantId: string, update: (message: RubricMessage) => RubricMessage) => {
    setMessages((items) => items.map((message) => message.id === assistantId ? update(message) : message));
  };

  const runAgentRequest = async (url: string, init: RequestInit, teacherMessage: string) => {
    if (!selectedAssignmentId) return;
    const requestAssignmentId = selectedAssignmentId;
    const lease = streamGate.current.begin();
    const aborter = new AbortController();
    streamControllerRef.current = aborter;
    const assistantId = crypto.randomUUID();
    followStreamRef.current = true;
    setMessages((items) => [...items, { id: crypto.randomUUID(), role: "user", content: teacherMessage }, { id: assistantId, role: "assistant", content: "", tools: [] }]);
    setStreamingMessageId(assistantId);
    try {
    const response = await apiFetch(url, withJsonHeaders({ ...init, signal: aborter.signal }));
    if (!response.ok) throw await apiErrorFromResponse(response, "设计请求失败");
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const manual = await response.json() as { selectedMode?: RubricMode; message?: string; draft?: RubricDraft };
      if (!lease.isCurrent() || requestAssignmentId !== selectedAssignmentIdRef.current) return;
      if (manual.selectedMode) setSelectedMode(manual.selectedMode);
      if (manual.draft) { setDraft(manual.draft); setPreviewVersion("draft"); }
      setMessages((items) => items.filter((message) => message.id !== assistantId));
      setNotice(manual.message ?? "评分制度已保存；当前可使用右侧人工编辑器创建草稿。");
      return;
    }
    let streamFailure: string | undefined;
    let completedKind: StreamEvent["kind"];
    const result = await consumeSse(response, (eventName, raw) => {
      if (!lease.isCurrent() || requestAssignmentId !== selectedAssignmentIdRef.current) return;
      const event = raw as StreamEvent;
      const eventType = event.type ?? eventName;
      if (eventType === "process_delta" && event.delta) updateStreamingAssistant(assistantId, (message) => ({ ...message, process: appendRubricProcess(message.process ?? "", event.delta!) }));
      if (eventType === "reply_delta" && event.delta) updateStreamingAssistant(assistantId, (message) => ({ ...message, content: appendRubricReply(message.content, event.delta!) }));
      if (eventType === "tool_start" && event.id && event.label && event.summary) updateStreamingAssistant(assistantId, (message) => ({ ...message, tools: [...(message.tools ?? []), { id: event.id!, label: event.label!, summary: event.summary!, status: "running" }] }));
      if (eventType === "tool_end" && event.id) updateStreamingAssistant(assistantId, (message) => ({ ...message, tools: (message.tools ?? []).map((tool) => tool.id === event.id ? { ...tool, status: event.status === "failed" ? "failed" : "completed" } : tool) }));
      if (eventType === "question" && event.question) updateStreamingAssistant(assistantId, (message) => ({ ...message, content: event.question!.question, options: event.question!.options }));
      if (eventType === "reply" && event.reply) updateStreamingAssistant(assistantId, (message) => ({ ...message, content: event.reply! }));
      if (eventType === "draft") void api<RubricDraft | null>(`/api/rubrics/assignments/${requestAssignmentId}/draft`).then((nextDraft) => {
        if (lease.isCurrent() && requestAssignmentId === selectedAssignmentIdRef.current) setDraft(nextDraft ?? undefined);
      }).catch((error: Error) => {
        if (lease.isCurrent() && requestAssignmentId === selectedAssignmentIdRef.current) setNotice(error.message);
      });
      if (eventType === "final") {
        completedKind = event.kind;
        updateStreamingAssistant(assistantId, (message) => ({ ...message, content: message.content || (event.kind === "draft" ? event.summary ?? "评分表草稿已更新，可以在右侧预览并继续修改。" : event.message ?? "本轮处理已完成。") }));
      }
      if (eventType === "error") {
        streamFailure = userErrorMessage(event.code ?? "RUBRIC_DESIGN_FAILED");
        updateStreamingAssistant(assistantId, (message) => ({ ...message, content: streamFailure! }));
      }
    });
    if (!result.terminalEvent) throw new Error("评分表设计连接已中断，请重试");
    assertRubricStreamSucceeded(streamFailure);
    if (!lease.isCurrent() || requestAssignmentId !== selectedAssignmentIdRef.current) return;
    await refreshSessionState(requestAssignmentId);
    await refreshAssignments();
    if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice(rubricCompletionNotice(completedKind));
    } finally {
      if (streamControllerRef.current === aborter)
        streamControllerRef.current = undefined;
    }
  };

  const chooseMode = async (mode: RubricMode) => {
    if (!selectedAssignmentId) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    setSelectedMode(mode);
    setNotice(`已选择${modeLabel[mode]}，Agent 正在生成第一版草稿…`);
    try { await runAgentRequest(`/api/rubrics/assignments/${selectedAssignmentId}/mode/stream`, { method: "PUT", body: JSON.stringify({ mode }) }, firstDraftRequest); }
    catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        if (!(error instanceof DOMException && error.name === "AbortError")) setNotice((error as Error).message);
        await refreshSessionState(requestAssignmentId).catch(() => undefined);
      }
    }
    finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        setSubmitting(false);
        setStreamingMessageId(undefined);
      }
    }
  };

  const sendMessage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = chatInput.trim();
    if (!selectedAssignmentId || !selectedMode || !text) return;
    const requestAssignmentId = selectedAssignmentId;
    setChatInput("");
    setSubmitting(true);
    setNotice("Agent 正在根据你的反馈更新评分表…");
    try { await runAgentRequest(`/api/rubrics/assignments/${selectedAssignmentId}/messages/stream`, { method: "POST", body: JSON.stringify({ message: text }) }, text); }
    catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        if (!(error instanceof DOMException && error.name === "AbortError")) setNotice((error as Error).message);
        await refreshSessionState(requestAssignmentId).catch(() => undefined);
      }
    }
    finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        setSubmitting(false);
        setStreamingMessageId(undefined);
      }
    }
  };

  const saveManualDraft = async () => {
    if (!selectedAssignmentId || !draft || !editedRubric) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const saved = await api<RubricDraft>(`/api/rubrics/assignments/${requestAssignmentId}/draft`, { method: "PUT", body: JSON.stringify({ expectedVersion: draft.version, rubric: editedRubric }) });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setDraft(saved); setEditing(false); setValidation(undefined); setFreezeReady(false); setNotice(`人工修改已保存为草稿 v${saved.version}。`); toast.success(`人工修改已保存为草稿 v${saved.version}。`);
    } catch (error) { if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice((error as Error).message); }
    finally { if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false); }
  };

  const validateForFreeze = async () => {
    if (!selectedAssignmentId || !draft) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const result = await api<RubricValidation>(`/api/rubrics/assignments/${requestAssignmentId}/validate`, { method: "POST", body: JSON.stringify({ rubric: draft.rubric }) });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setValidation(result); setFreezeReady(result.errors.length === 0); setNotice(result.errors.length ? "评分表仍有错误，修正后才能冻结。" : "校验通过，请确认冻结为正式版本。");
    } catch (error) { if (requestAssignmentId === selectedAssignmentIdRef.current) { setFreezeReady(false); setNotice((error as Error).message); } }
    finally { if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false); }
  };

  const freezeDraft = async () => {
    if (!selectedAssignmentId || !draft || !validation || validation.errors.length > 0) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const frozen = await api<FrozenRubric>(`/api/rubrics/assignments/${requestAssignmentId}/freeze`, { method: "POST", body: JSON.stringify({ expectedVersion: draft.version, acknowledgedWarningCodes: validation.warnings.map((warning) => warning.code) }) });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setDraft(undefined); setEditing(false); setFreezeReady(false); setValidation(undefined); setPreviewVersion(frozen.version); await refreshVersions(requestAssignmentId); await refreshAssignments(); if (requestAssignmentId === selectedAssignmentIdRef.current) { setNotice(`评分表 v${frozen.version} 已冻结，可正式应用。`); toast.success(`评分表 v${frozen.version} 已冻结，可用于作业批改。`); }
    } catch (error) { if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice((error as Error).message); }
    finally { if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false); }
  };

  const createRevision = async (version: number) => {
    if (!selectedAssignmentId) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const revision = await api<RubricDraft>(`/api/rubrics/assignments/${requestAssignmentId}/versions/${version}/revisions`, { method: "POST" });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setDraft(revision); setPreviewVersion("draft"); setEditing(false); setValidation(undefined); setNotice(`已从冻结版本 v${version} 创建新的可编辑修订草稿。`);
    } catch (error) { if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice((error as Error).message); }
    finally { if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false); }
  };

  const deleteAssignment = async () => {
    if (!assignmentToDelete) return;
    setDeleting(true);
    setDeleteError("");
    try {
      const response = await apiFetch(`/api/rubrics/assignments/${assignmentToDelete.id}`, { method: "DELETE" });
      if (!response.ok) throw await apiErrorFromResponse(response, "删除评分会话失败");
      const deletedSelectedAssignment = assignmentToDelete.id === selectedAssignmentIdRef.current;
      setAssignmentToDelete(undefined);
      if (deletedSelectedAssignment) {
        navigateWithinApp(withCourseQuery("/rubrics", courseIdRef.current || readCourseFromUrl()));
        return;
      }
      await refreshAssignments();
      setNotice("评分会话及其参考资料、聊天记录、草稿和全部冻结正式版本已删除。");
    } catch (error) {
      setDeleteError((error as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const selectedFrozen = typeof previewVersion === "number" ? versions.find((version) => version.version === previewVersion) : undefined;
  const previewRubric = previewVersion === "draft" ? draft?.rubric : selectedFrozen?.rubric;
  const frozenWithoutDraft = !draft && versions.length > 0;
  const effectivePreviewPercent = resolveRubricPreviewPercent({
    customPreviewPercent: previewPercent,
    frozenWithoutDraft,
    messageCount: messages.length,
  });
  const workspaceStyle = { "--rubric-preview-width": `${effectivePreviewPercent}%` } as CSSProperties;

  return {
    design: {
      courses, courseId, title, totalScore, requirements, source, retainedExtraSources,
      assignment, selectedMode, modeLabel, messageListRef, followStreamRef,
      messages, frozenWithoutDraft, submitting, chooseMode, streamingMessageId,
      setChatInput, versions, selectedAssignmentId, createRevision, sendMessage,
      chatInput, returnToStepOne, startFreshStepOne, recommendations, createAssignment,
      setTitle, setTotalScore, setRequirements, readSourceFile, sourceName,
      sourceRole, setSourceRole, setSource, setSourceName,
    },
    preview: {
      editing, draft, previewVersion, editedRubric, previewRubric, previewFullscreen,
      selectedFrozen, versions, setPreviewVersion, setEditing, setValidation,
      levelToggleState, rubricDocRef, setEditedRubric, setEditFocusTarget,
      setNotice, setFullscreenMode, editFocusTarget, setLevelToggleState,
      assignment, submitting, saveManualDraft, validateForFreeze, freezeReady,
      freezeDraft, validation, frozenWithoutDraft, createRevision, selectedAssignmentId,
    },
    page: {
      notice, sidebarCollapsed, setSidebarCollapsed, workspaceStyle, narrowRubricWorkspace,
      assignments, courseId, startFreshStepOne, sessionQuery, setSessionQuery,
      selectedAssignmentId, submitting, deleting, setAssignmentToDelete,
      setDeleteError, assignment, splitRef, dragging, setDragging, assignmentToDelete,
      deleteError, deleteAssignment,
    },
  };
}

export type RubricDesigner = ReturnType<typeof useRubricDesigner>;
