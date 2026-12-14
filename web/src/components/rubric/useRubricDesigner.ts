import { type FormEvent, useEffect, useRef, useState } from "react";
import type { RubricMode } from "../RubricPreviewEditor.js";
import { useToast } from "../ToastProvider.js";
import { apiErrorFromResponse, apiFetch, userErrorMessage, withJsonHeaders } from "../../lib/api.js";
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
  loadRubricSession,
  rubricCompletionNotice,
} from "../../pages/rubric-page-model.js";
import {
  narrowRubricWorkspace,
  rubricApi as api,
  rubricModeLabel as modeLabel,
  type FrozenRubric,
  type Recommendation,
  type RubricAssignment,
  type RubricCourse,
  type RubricDraft,
  type RubricMessage,
  type RubricSession,
  type RubricStreamEvent,
} from "./rubric-types.js";
import { useRubricPreviewState } from "./useRubricPreviewState.js";
import { useRubricStepOneForm } from "./useRubricStepOneForm.js";

const firstDraftRequest = "请根据当前作业要求和参考资料生成第一版评分表。";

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
  const [courses, setCourses] = useState<RubricCourse[]>([]);
  const [courseId, setCourseId] = useState("");
  const courseIdRef = useRef("");
  courseIdRef.current = courseId;
  const [assignment, setAssignment] = useState<RubricAssignment>();
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [selectedMode, setSelectedMode] = useState<RubricMode>();
  const [draft, setDraft] = useState<RubricDraft>();
  const [versions, setVersions] = useState<FrozenRubric[]>([]);
  const [messages, setMessages] = useState<RubricMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [notice, setNotice] = useState("正在加载评分会话…");
  const [submitting, setSubmitting] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState<string>();
  const [assignmentToDelete, setAssignmentToDelete] = useState<RubricAssignment>();
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");

  const messageListRef = useRef<HTMLDivElement>(null);
  const followStreamRef = useRef(true);
  const assignmentGate = useRef(new LatestRequestGate());
  const versionsGate = useRef(new LatestRequestGate());
  const streamGate = useRef(new LatestRequestGate());
  const assignmentsGate = useRef(new LatestRequestGate());
  const streamControllerRef = useRef<AbortController | undefined>(undefined);
  const selectedAssignmentIdRef = useRef(selectedAssignmentId);
  selectedAssignmentIdRef.current = selectedAssignmentId;

  const refreshAssignments = async (targetCourseId?: string) => {
    const effectiveCourseId =
      targetCourseId ?? (readCourseFromUrl() || courseIdRef.current || readStoredCourseId());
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
    const next = await api<RubricCourse[]>("/api/courses");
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
    if (!lease.isCurrent() || assignmentId !== selectedAssignmentIdRef.current || (owner && !owner.isCurrent())) {
      return undefined;
    }
    setVersions(next);
    return next;
  };

  const previewState = useRubricPreviewState({
    selectedAssignmentId,
    selectedAssignmentIdRef,
    draft,
    setDraft,
    versions,
    messageCount: messages.length,
    hasDeleteModal: Boolean(assignmentToDelete),
    setSubmitting,
    setNotice,
    toast,
    refreshVersions,
    refreshAssignments,
  });

  const stepOne = useRubricStepOneForm({
    courseId,
    assignment,
    setSubmitting,
    setNotice,
    setFullscreenMode: previewState.setFullscreenMode,
    refreshAssignments,
    refreshCourses,
  });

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
    if (nextDraft) previewState.setPreviewVersion("draft");
    else if (nextVersions[0]) previewState.setPreviewVersion(nextVersions[0].version);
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
    void refreshCourses(readCourseFromUrl())
      .then((nextCourses) => {
        const resolved = resolveActiveCourseId(nextCourses, readCourseFromUrl());
        courseIdRef.current = resolved;
        setCourseId(resolved);
        return refreshAssignments(resolved).then((list) => ({ resolved, list }));
      })
      .then(({ resolved, list }) => {
        if (selectedAssignmentId && !list.some((item) => item.id === selectedAssignmentId)) {
          clearSelectedSession();
          navigateWithinApp(withCourseQuery("/rubrics", resolved), true);
          return;
        }
        if (!selectedAssignmentId) setNotice("创建新评分表，或继续已有评分会话。");
      })
      .catch((error: Error) => setNotice(error.message));
  }, [selectedAssignmentId]);

  useEffect(() => {
    const syncRoute = () => {
      const nextAssignmentId = assignmentIdFromSearch(window.location.search);
      if (nextAssignmentId === selectedAssignmentIdRef.current) return;
      selectedAssignmentIdRef.current = nextAssignmentId;
      clearSelectedSession();
    };
    const syncCourseAndAssignments = () => {
      const nextCourseId = readCourseFromUrl() || readStoredCourseId();
      if (nextCourseId !== courseIdRef.current) {
        setAssignments([]);
        setSessionQuery("");
      }
      courseIdRef.current = nextCourseId;
      setCourseId(nextCourseId);
      void Promise.all([refreshAssignments(nextCourseId), refreshCourses(nextCourseId)])
        .then(([list]) => {
          const currentAssignment = assignmentIdFromSearch(window.location.search);
          if (currentAssignment && !list.some((item) => item.id === currentAssignment)) {
            clearSelectedSession();
            navigateWithinApp(withCourseQuery("/rubrics", nextCourseId), true);
          }
        })
        .catch((error: Error) => setNotice(error.message));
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
    previewState.setFullscreenMode(false);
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
    previewState.setEditing(false);
    previewState.setValidation(undefined);
    let loadedDraft: RubricDraft | null | undefined;
    void Promise.all([
      loadRubricSession({
        assignment: () => api<RubricAssignment>(`/api/rubrics/assignments/${selectedAssignmentId}`),
        draft: () => api<RubricDraft | null>(`/api/rubrics/assignments/${selectedAssignmentId}/draft`),
        session: () => api<RubricSession | null>(`/api/rubrics/assignments/${selectedAssignmentId}/session`),
        recommendations: () =>
          api<{ options: Recommendation[] }>(`/api/rubrics/assignments/${selectedAssignmentId}/recommendations`),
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
          setMessages(
            restored.length === 0 && nextSession && nextDraft
              ? [
                  {
                    id: `${nextSession.assignmentId}-legacy`,
                    role: "assistant",
                    content:
                      "已恢复现有评分表草稿。该会话创建于历史记录持久化功能上线前，因此早期对话和工具步骤无法恢复；后续对话会完整保存。",
                  },
                ]
              : restored,
          );
          previewState.setPreviewVersion("draft");
          setNotice(nextSession ? "已恢复评分会话和历史记录，不会自动调用 AI。" : "请选择评分制度后开始设计。");
        },
        onRecommendations: (recommendation) => {
          if (!lease.isCurrent() || selectedAssignmentId !== selectedAssignmentIdRef.current) return;
          setRecommendations(recommendation.options);
          setNotice("请选择评分制度；选择后会直接生成第一版草稿，无需填写备注。");
        },
      }),
      refreshVersions(selectedAssignmentId, lease),
    ])
      .then(([, nextVersions]) => {
        if (!lease.isCurrent() || selectedAssignmentId !== selectedAssignmentIdRef.current) return;
        if (!loadedDraft && nextVersions?.[0]) previewState.setPreviewVersion(nextVersions[0].version);
      })
      .catch((error: Error) => {
        if (lease.isCurrent()) setNotice(error.message);
      });
  }, [selectedAssignmentId]);

  useEffect(
    () => () => {
      streamControllerRef.current?.abort();
      streamGate.current.invalidate();
      assignmentGate.current.invalidate();
    },
    [],
  );

  useEffect(() => {
    const list = messageListRef.current;
    if (!streamingMessageId || !followStreamRef.current || !list) return;
    list.scrollTop = list.scrollHeight;
  }, [messages, streamingMessageId]);

  const updateStreamingAssistant = (assistantId: string, update: (message: RubricMessage) => RubricMessage) => {
    setMessages((items) => items.map((message) => (message.id === assistantId ? update(message) : message)));
  };

  const runAgentRequest = async (url: string, init: RequestInit, teacherMessage: string) => {
    if (!selectedAssignmentId) return;
    const requestAssignmentId = selectedAssignmentId;
    const lease = streamGate.current.begin();
    const aborter = new AbortController();
    streamControllerRef.current = aborter;
    const assistantId = crypto.randomUUID();
    followStreamRef.current = true;
    setMessages((items) => [
      ...items,
      { id: crypto.randomUUID(), role: "user", content: teacherMessage },
      { id: assistantId, role: "assistant", content: "", tools: [] },
    ]);
    setStreamingMessageId(assistantId);
    try {
      const response = await apiFetch(url, withJsonHeaders({ ...init, signal: aborter.signal }));
      if (!response.ok) throw await apiErrorFromResponse(response, "设计请求失败");
      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        const manual = (await response.json()) as {
          selectedMode?: RubricMode;
          message?: string;
          draft?: RubricDraft;
        };
        if (!lease.isCurrent() || requestAssignmentId !== selectedAssignmentIdRef.current) return;
        if (manual.selectedMode) setSelectedMode(manual.selectedMode);
        if (manual.draft) {
          setDraft(manual.draft);
          previewState.setPreviewVersion("draft");
        }
        setMessages((items) => items.filter((message) => message.id !== assistantId));
        setNotice(manual.message ?? "评分制度已保存；当前可使用右侧人工编辑器创建草稿。");
        return;
      }
      let streamFailure: string | undefined;
      let completedKind: RubricStreamEvent["kind"];
      const result = await consumeSse(response, (eventName, raw) => {
        if (!lease.isCurrent() || requestAssignmentId !== selectedAssignmentIdRef.current) return;
        const event = raw as RubricStreamEvent;
        const eventType = event.type ?? eventName;
        if (eventType === "process_delta" && event.delta) {
          updateStreamingAssistant(assistantId, (message) => ({
            ...message,
            process: appendRubricProcess(message.process ?? "", event.delta!),
          }));
        }
        if (eventType === "reply_delta" && event.delta) {
          updateStreamingAssistant(assistantId, (message) => ({
            ...message,
            content: appendRubricReply(message.content, event.delta!),
          }));
        }
        if (eventType === "tool_start" && event.id && event.label && event.summary) {
          updateStreamingAssistant(assistantId, (message) => ({
            ...message,
            tools: [
              ...(message.tools ?? []),
              { id: event.id!, label: event.label!, summary: event.summary!, status: "running" },
            ],
          }));
        }
        if (eventType === "tool_end" && event.id) {
          updateStreamingAssistant(assistantId, (message) => ({
            ...message,
            tools: (message.tools ?? []).map((tool) =>
              tool.id === event.id
                ? { ...tool, status: event.status === "failed" ? "failed" : "completed" }
                : tool,
            ),
          }));
        }
        if (eventType === "question" && event.question) {
          updateStreamingAssistant(assistantId, (message) => ({
            ...message,
            content: event.question!.question,
            options: event.question!.options,
          }));
        }
        if (eventType === "reply" && event.reply) {
          updateStreamingAssistant(assistantId, (message) => ({ ...message, content: event.reply! }));
        }
        if (eventType === "draft") {
          void api<RubricDraft | null>(`/api/rubrics/assignments/${requestAssignmentId}/draft`)
            .then((nextDraft) => {
              if (lease.isCurrent() && requestAssignmentId === selectedAssignmentIdRef.current) {
                setDraft(nextDraft ?? undefined);
              }
            })
            .catch((error: Error) => {
              if (lease.isCurrent() && requestAssignmentId === selectedAssignmentIdRef.current) {
                setNotice(error.message);
              }
            });
        }
        if (eventType === "final") {
          completedKind = event.kind;
          updateStreamingAssistant(assistantId, (message) => ({
            ...message,
            content:
              message.content ||
              (event.kind === "draft"
                ? (event.summary ?? "评分表草稿已更新，可以在右侧预览并继续修改。")
                : (event.message ?? "本轮处理已完成。")),
          }));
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
      if (requestAssignmentId === selectedAssignmentIdRef.current)
        setNotice(rubricCompletionNotice(completedKind));
    } finally {
      if (streamControllerRef.current === aborter) streamControllerRef.current = undefined;
    }
  };

  const chooseMode = async (mode: RubricMode) => {
    if (!selectedAssignmentId) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    setSelectedMode(mode);
    setNotice(`已选择${modeLabel[mode]}，Agent 正在生成第一版草稿…`);
    try {
      await runAgentRequest(
        `/api/rubrics/assignments/${selectedAssignmentId}/mode/stream`,
        { method: "PUT", body: JSON.stringify({ mode }) },
        firstDraftRequest,
      );
    } catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        if (!(error instanceof DOMException && error.name === "AbortError")) setNotice((error as Error).message);
        await refreshSessionState(requestAssignmentId).catch(() => undefined);
      }
    } finally {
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
    try {
      await runAgentRequest(
        `/api/rubrics/assignments/${selectedAssignmentId}/messages/stream`,
        { method: "POST", body: JSON.stringify({ message: text }) },
        text,
      );
    } catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        if (!(error instanceof DOMException && error.name === "AbortError")) setNotice((error as Error).message);
        await refreshSessionState(requestAssignmentId).catch(() => undefined);
      }
    } finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        setSubmitting(false);
        setStreamingMessageId(undefined);
      }
    }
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

  return {
    design: {
      courses,
      courseId,
      title: stepOne.title,
      totalScore: stepOne.totalScore,
      requirements: stepOne.requirements,
      source: stepOne.source,
      retainedExtraSources: stepOne.retainedExtraSources,
      assignment,
      selectedMode,
      modeLabel,
      messageListRef,
      followStreamRef,
      messages,
      frozenWithoutDraft: previewState.frozenWithoutDraft,
      submitting,
      chooseMode,
      streamingMessageId,
      setChatInput,
      versions,
      selectedAssignmentId,
      createRevision: previewState.createRevision,
      sendMessage,
      chatInput,
      returnToStepOne: stepOne.returnToStepOne,
      startFreshStepOne: stepOne.startFreshStepOne,
      recommendations,
      createAssignment: stepOne.createAssignment,
      setTitle: stepOne.setTitle,
      setTotalScore: stepOne.setTotalScore,
      setRequirements: stepOne.setRequirements,
      readSourceFile: stepOne.readSourceFile,
      sourceName: stepOne.sourceName,
      sourceRole: stepOne.sourceRole,
      setSourceRole: stepOne.setSourceRole,
      setSource: stepOne.setSource,
      setSourceName: stepOne.setSourceName,
    },
    preview: {
      editing: previewState.editing,
      draft,
      previewVersion: previewState.previewVersion,
      editedRubric: previewState.editedRubric,
      previewRubric: previewState.previewRubric,
      previewFullscreen: previewState.previewFullscreen,
      selectedFrozen: previewState.selectedFrozen,
      versions,
      setPreviewVersion: previewState.setPreviewVersion,
      setEditing: previewState.setEditing,
      setValidation: previewState.setValidation,
      levelToggleState: previewState.levelToggleState,
      rubricDocRef: previewState.rubricDocRef,
      setEditedRubric: previewState.setEditedRubric,
      setEditFocusTarget: previewState.setEditFocusTarget,
      setNotice,
      setFullscreenMode: previewState.setFullscreenMode,
      editFocusTarget: previewState.editFocusTarget,
      setLevelToggleState: previewState.setLevelToggleState,
      assignment,
      submitting,
      saveManualDraft: previewState.saveManualDraft,
      validateForFreeze: previewState.validateForFreeze,
      freezeReady: previewState.freezeReady,
      freezeDraft: previewState.freezeDraft,
      validation: previewState.validation,
      frozenWithoutDraft: previewState.frozenWithoutDraft,
      createRevision: previewState.createRevision,
      selectedAssignmentId,
    },
    page: {
      notice,
      sidebarCollapsed: previewState.sidebarCollapsed,
      setSidebarCollapsed: previewState.setSidebarCollapsed,
      workspaceStyle: previewState.workspaceStyle,
      narrowRubricWorkspace,
      assignments,
      courseId,
      startFreshStepOne: stepOne.startFreshStepOne,
      sessionQuery,
      setSessionQuery,
      selectedAssignmentId,
      submitting,
      deleting,
      setAssignmentToDelete,
      setDeleteError,
      assignment,
      splitRef: previewState.splitRef,
      dragging: previewState.dragging,
      setDragging: previewState.setDragging,
      assignmentToDelete,
      deleteError,
      deleteAssignment,
    },
  };
}

export type RubricDesigner = ReturnType<typeof useRubricDesigner>;
