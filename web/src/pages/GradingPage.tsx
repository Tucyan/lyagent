import type { FrozenRubric, SessionDetail, GradingSession } from "../components/grading/session-types.js";
import { GradingHeader, GradingSessionSidebar } from "../components/grading/GradingNavigation.js";
import { NewSessionPanel } from "../components/grading/NewSessionPanel.js";
import { GradingPreview, useGradingPreview } from "../components/grading/GradingPreview.js";
import { type CSSProperties, useEffect, useEffectEvent, useRef, useState } from "react";
import { ConversationBubble, LiveBubble } from "../components/grading/GradingConversation.js";
import { consumeSse } from "../lib/consume-sse.js";
import { apiErrorFromResponse, withJsonHeaders, apiFetch, userErrorMessage } from "../lib/api.js";
import { LatestRequestGate, startSerialPolling } from "../lib/async-state.js";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog.js";
import { DecisionCards, DecisionEditor } from "../components/grading/DecisionPanels.js";
import { useToast } from "../components/ToastProvider.js";
import { useUnsavedGuard } from "../lib/use-unsaved-guard.js";
import { COURSE_CHANGED_EVENT, readCourseFromUrl, resolveActiveCourseId, withCourseQuery } from "../lib/course-context.js";
import { navigateWithinApp } from "../lib/app-navigation.js";

function gradingRubricStorageKey(courseId: string): string {
  return courseId ? `grading-rubric:${courseId}` : "grading-rubric";
}
export { DecisionCards, DecisionEditor, ConversationBubble };
import {
  applyGradingEvent,
  clampGradingPreviewPercent,
  gradingSessionCompactStatus,
  gradingStatusLabel,
  gradingConversationRequest,
  canAnswerGradingQuestion,
  initialLiveMessage,
  resolveGradingSessionScope,
  resolveGradingRubricKey,
  rubricSelectionKey,
  shouldPollSessionPreparation,
  submissionTitlePresentation,
  type LiveGradingMessage,
} from "./grading-page-model.js";

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response.json() as Promise<T>;
}

export function GradingPage() {
  const toast = useToast();
  const [locationSearch, setLocationSearch] = useState(window.location.search);
  const query = new URLSearchParams(locationSearch);
  const selectedId = query.get("session") ?? undefined;
  const [sessionList, setSessionList] = useState<{ search: string; items: GradingSession[] }>({ search: "", items: [] }),
    [detail, setDetail] = useState<SessionDetail>(),
    [rubrics, setRubrics] = useState<FrozenRubric[]>([]);
  const sessions = sessionList.items;
  const [activeCourseId, setActiveCourseId] = useState(() => readCourseFromUrl());
  const [creating, setCreating] = useState(!selectedId),
    [selectedRubricKey, setSelectedRubricKey] = useState(
      query.get("rubric") ?? localStorage.getItem(gradingRubricStorageKey(readCourseFromUrl())) ?? "",
    ),
    [sidebarCollapsed, setSidebarCollapsed] = useState(false),
    [previewPercent, setPreviewPercent] = useState(40),
    [dragging, setDragging] = useState(false);
  const preview = useGradingPreview();
  const { fullscreen, setFullscreen, setAnnotationMode, setSubmissionView, setActiveEvidence,
    manualEditing, setManualEditing, pendingExitFullscreen, setPendingExitFullscreen,
    editing, setEditing, markdown, setMarkdown, reviewNote, setReviewNote, acknowledgedReasons, setAcknowledgedReasons } = preview;
  const [message, setMessage] = useState(""),
    [live, setLive] = useState<LiveGradingMessage>(),
    [notice, setNotice] = useState("正在加载批改会话…");
  const [sessionToRename, setSessionToRename] = useState<GradingSession>(),
    [renameTitle, setRenameTitle] = useState(""),
    [sessionToDelete, setSessionToDelete] = useState<GradingSession>(),
    [sessionActionError, setSessionActionError] = useState("");
  const [retryingTitle, setRetryingTitle] = useState<string>();
  const [sessionOperations, setSessionOperations] = useState<string[]>([]);
  const splitRef = useRef<HTMLElement>(null);
  const detailGate = useRef(new LatestRequestGate());
  const listGate = useRef(new LatestRequestGate());
  const pageLoadGate = useRef(new LatestRequestGate());
  const runGate = useRef(new LatestRequestGate());
  const selectedIdRef = useRef(selectedId);
  const editingRef = useRef(editing);
  const markdownSessionRef = useRef<string | undefined>(undefined);
  const operationKeysRef = useRef(new Set<string>());
  const messageListRef = useRef<HTMLDivElement>(null);
  selectedIdRef.current = selectedId;
  editingRef.current = editing;
  useUnsavedGuard(editing);

  useEffect(() => {
    const el = messageListRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 140 || (live && !live.complete)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [detail?.conversation.messages.length, live?.process, live?.content, live?.tools.length, live?.complete]);
  const navigateWithinGrading = (search: URLSearchParams) => {
    const currentCourse = readCourseFromUrl() || activeCourseId;
    if (currentCourse && !search.has("course")) search.set("course", currentCourse);
    const suffix = search.toString();
    const nextSessionId = search.get("session") ?? undefined;
    selectedIdRef.current = nextSessionId;
    detailGate.current.invalidate();
    listGate.current.invalidate();
    setDetail((current) => current?.id === nextSessionId ? current : undefined);
    window.history.pushState(null, "", `/grading${suffix ? `?${suffix}` : ""}`);
    setLocationSearch(window.location.search);
  };
  const navigateToSession = (id: string) => {
    const search = new URLSearchParams();
    search.set("session", id);
    navigateWithinGrading(search);
  };
  const navigateToRubric = (key: string) => {
    const search = new URLSearchParams();
    if (key) search.set("rubric", key);
    navigateWithinGrading(search);
  };
  const selectedRubric = rubrics.find(
    (rubric) => rubricSelectionKey(rubric) === selectedRubricKey,
  );
  const refreshList = async (
    currentSession?: Pick<GradingSession, "assignmentId" | "rubricVersion">,
  ) => {
    if (window.location.search !== locationSearch) return undefined;
    const lease = listGate.current.begin();
    const rubric = resolveGradingSessionScope(
      currentSession,
      rubrics,
      selectedRubricKey,
    );
    const next = rubric
      ? await api<GradingSession[]>(
          `/api/grading/sessions?assignmentId=${encodeURIComponent(rubric.assignmentId)}&rubricVersion=${rubric.version}`,
        )
      : [];
    if (!lease.isCurrent() || window.location.search !== locationSearch) return undefined;
    setSessionList({ search: locationSearch, items: next });
    return next;
  };
  const refreshDetail = async (id = selectedId) => {
    const lease = detailGate.current.begin();
    if (!id) {
      if (lease.isCurrent()) setDetail(undefined);
      return undefined;
    }
    const next = await api<SessionDetail>(`/api/grading/sessions/${id}`);
    if (!lease.isCurrent() || id !== selectedIdRef.current) return undefined;
    setDetail(next);
    const editing = editingRef.current;
    if (markdownSessionRef.current !== next.id) {
      setMarkdown(next.submission?.markdown ?? "");
      setSubmissionView("markdown");
      markdownSessionRef.current = next.id;
    } else if (!editing) {
      setMarkdown(next.submission?.markdown ?? "");
    }
    return next;
  };

  useEffect(() => {
    const updateLocation = () => {
      const nextSessionId = new URLSearchParams(window.location.search).get("session") ?? undefined;
      selectedIdRef.current = nextSessionId;
      detailGate.current.invalidate();
      listGate.current.invalidate();
      setDetail((current) => current?.id === nextSessionId ? current : undefined);
      setLocationSearch(window.location.search);
    };
    window.addEventListener("popstate", updateLocation);
    window.addEventListener(COURSE_CHANGED_EVENT, updateLocation);
    return () => {
      window.removeEventListener("popstate", updateLocation);
      window.removeEventListener(COURSE_CHANGED_EVENT, updateLocation);
    };
  }, []);
  useEffect(() => {

    setCreating(!selectedId && !query.has("rubric"));
  }, [locationSearch]);

  useEffect(() => {
    const lease = pageLoadGate.current.begin();
    void (async () => {
      try {
        const courses = await api<Array<{ id: string }>>("/api/courses");
        const resolvedCourseId = resolveActiveCourseId(courses, readCourseFromUrl());
        setActiveCourseId(resolvedCourseId);
        const rubricsUrl = resolvedCourseId
          ? `/api/grading/rubrics?courseId=${encodeURIComponent(resolvedCourseId)}`
          : "/api/grading/rubrics";
        const [rawRubrics, nextDetail] = await Promise.all([
          api<FrozenRubric[]>(rubricsUrl),
          refreshDetail(),
        ]);
        if (!lease.isCurrent()) return;
        const nextRubrics = resolvedCourseId
          ? rawRubrics.filter((item) => !item.courseId || item.courseId === resolvedCourseId)
          : rawRubrics;
        const scopedDetail =
          nextDetail && (!resolvedCourseId || nextDetail.courseId === resolvedCourseId)
            ? nextDetail
            : undefined;
        if (nextDetail && !scopedDetail) {
          selectedIdRef.current = undefined;
          setDetail(undefined);
          navigateWithinApp(withCourseQuery("/grading", resolvedCourseId), true);
        }
        setRubrics(nextRubrics);
        const requestedRubricKey = new URLSearchParams(locationSearch).get("rubric")
          ?? localStorage.getItem(gradingRubricStorageKey(resolvedCourseId))
          ?? "";
        const key = resolveGradingRubricKey(
          nextRubrics,
          scopedDetail
            ? `${scopedDetail.assignmentId}:${scopedDetail.rubricVersion}`
            : requestedRubricKey,
        );
        setSelectedRubricKey(key);
        if (key) localStorage.setItem(gradingRubricStorageKey(resolvedCourseId), key);
        const rubric = nextRubrics.find(
          (item) => rubricSelectionKey(item) === key,
        );
        const loadedSessions = await refreshList(
          scopedDetail ??
            (rubric
              ? {
                  assignmentId: rubric.assignmentId,
                  rubricVersion: rubric.version,
                }
              : undefined),
        );
        if (!lease.isCurrent()) return;
        const firstSession = loadedSessions?.[0];
        if (!scopedDetail && !selectedId && query.has("rubric") && firstSession) {
          navigateToSession(firstSession.id);
          return;
        }
        setNotice("");
      } catch (error) {
        if (lease.isCurrent()) setNotice((error as Error).message);
      }
    })();
    return () => {
      if (lease.isCurrent()) pageLoadGate.current.invalidate();
    };
  }, [locationSearch]);
  useEffect(() => {
    setAcknowledgedReasons([]);
  }, [detail?.draft?.version]);
  const preparingDetail = detail && shouldPollSessionPreparation(detail) ? detail : undefined;
  const hasPreparingBackgroundSession = sessionList.search === locationSearch && sessions.some(
    (session) => session.id !== selectedId && shouldPollSessionPreparation(session),
  );
  const shouldPollPreparation = Boolean(preparingDetail) || hasPreparingBackgroundSession;
  const refreshPreparation = useEffectEvent(async () => {
    if (preparingDetail) {
      const next = await refreshDetail(preparingDetail.id);
      if (next) await refreshList(next);
    } else if (hasPreparingBackgroundSession) {
      await refreshList(detail);
    }
  });
  useEffect(() => {
    if (!shouldPollPreparation) return;
    return startSerialPolling(
      () => refreshPreparation(),
      {
        intervalMs: 1_000,
        onError: (error) => setNotice((error as Error).message),
      },
    );
  }, [locationSearch, shouldPollPreparation]);
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent) => {
      const box = splitRef.current?.getBoundingClientRect();
      if (box)
        setPreviewPercent(
          clampGradingPreviewPercent(
            ((box.right - event.clientX) / box.width) * 100,
          ),
        );
    };
    const stop = () => setDragging(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };
  }, [dragging]);

  const followRun = async (sessionId: string, runId: string) => {
    const lease = runGate.current.begin();
    setLive((current) =>
      current?.runId === runId ? current : initialLiveMessage(runId),
    );
    let after = 0;
    let terminal = false;
    while (!terminal && lease.isCurrent()) {
      const response = await apiFetch(
        `/api/grading/sessions/${sessionId}/runs/${runId}/events?after=${after}&follow=true`,
      );
      if (!response.ok) throw new Error("无法连接批改事件流");
      const result = await consumeSse(response, (type, value) => {
        if (!lease.isCurrent() || selectedIdRef.current !== sessionId) return;
        const event = value as Record<string, unknown>;
        const eventType = typeof event.type === "string" ? event.type : type;
        if (typeof event.sequence === "number")
          after = Math.max(after, event.sequence);
        terminal = ["final", "error", "cancelled"].includes(eventType);
        setLive((current) =>
          applyGradingEvent(current ?? initialLiveMessage(runId), eventType, event),
        );
      });
      if (result.terminalEvent) terminal = true;
      else throw new Error("批改连接已中断，请重试");
    }
    if (lease.isCurrent() && selectedIdRef.current === sessionId)
      await Promise.all([refreshDetail(sessionId), refreshList()]);
  };
  const runSessionOperation = async <T,>(
    name: string,
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T | undefined> => {
    const key = `${sessionId}:${name}`;
    if (operationKeysRef.current.has(key)) return undefined;
    operationKeysRef.current.add(key);
    setSessionOperations((current) =>
      current.includes(key) ? current : [...current, key],
    );
    try {
      return await operation();
    } catch (error) {
      if (selectedIdRef.current === sessionId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
      return undefined;
    } finally {
      operationKeysRef.current.delete(key);
      setSessionOperations((current) =>
        current.filter((item) => item !== key),
      );
    }
  };
  const isSessionOperationBusy = (name: string, sessionId = detail?.id) =>
    Boolean(sessionId && sessionOperations.includes(`${sessionId}:${name}`));
  const startRun = async (kind: "grade" | "chat", text: string) => {
    if (!detail) return;
    const sessionId = detail.id;
    await runSessionOperation("run", sessionId, async () => {
      const run = await api<{ id: string }>(
        kind === "grade"
          ? `/api/grading/sessions/${sessionId}/runs`
          : `/api/grading/sessions/${sessionId}/messages`,
        { method: "POST", body: JSON.stringify({ message: kind === "chat" ? gradingConversationRequest(detail.gradingStatus, text) : text }) },
      );
      if (selectedIdRef.current === sessionId) setMessage("");
      await followRun(sessionId, run.id);
    });
  };
  const cancelRun = async () => {
    if (!detail || !live || live.complete) return;
    const sessionId = detail.id;
    await runSessionOperation("cancel", sessionId, async () => {
      await api(`/api/agent-runs/${live.runId}/cancel`, { method: "POST" });
      if (selectedIdRef.current === sessionId) setNotice("本次运行已停止。");
    });
  };
  const retryConversion = async () => {
    if (!detail) return;
    const sessionId = detail.id;
    await runSessionOperation("conversion", sessionId, async () => {
      await api(`/api/grading/sessions/${sessionId}/conversion/retry`, {
        method: "POST",
      });
      if (selectedIdRef.current === sessionId)
        await Promise.all([refreshDetail(sessionId), refreshList()]);
    });
  };
  const retrySubmissionTitle = async () => {
    if (!detail || retryingTitle === detail.id) return;
    const sessionId = detail.id;
    setRetryingTitle(sessionId);
    setNotice("作业名称正在重新识别…");
    setDetail((current) => current?.id === sessionId
      ? { ...current, submissionTitleStatus: "resolving", submissionTitleError: undefined }
      : current);
    setSessionList((current) => ({
      ...current,
      items: current.items.map((session) => session.id === sessionId
        ? { ...session, submissionTitleStatus: "resolving", submissionTitleError: undefined }
        : session),
    }));
    try {
      const next = await api<GradingSession>(
        `/api/grading/sessions/${sessionId}/title/retry`,
        { method: "POST" },
      );
      if (selectedIdRef.current === sessionId) {
        setDetail((current) => current?.id === sessionId
          ? { ...current, ...next }
          : current);
        await refreshList(next);
      }
    } catch (error) {
      setRetryingTitle((current) => current === sessionId ? undefined : current);
      if (selectedIdRef.current === sessionId) {
        setNotice((error as Error).message);
        await refreshDetail(sessionId).catch(() => undefined);
      }
    }
  };
  const createRevision = async () => {
    if (!detail) return;
    const sessionId = detail.id;
    await runSessionOperation("revision", sessionId, async () => {
      const revision = await api<{ id: string }>(
        `/api/grading/sessions/${sessionId}/revisions`,
        { method: "POST" },
      );
      if (selectedIdRef.current === sessionId) navigateToSession(revision.id);
    });
  };
  const saveSubmission = async () => {
    if (!detail?.submissionVersion) return;
    const sessionId = detail.id;
    const expectedVersion = detail.submissionVersion;
    await runSessionOperation("save", sessionId, async () => {
      await api(`/api/grading/sessions/${sessionId}/submission`, {
        method: "PUT",
        body: JSON.stringify({ expectedVersion, markdown }),
      });
      if (selectedIdRef.current === sessionId) {
        editingRef.current = false;
        setEditing(false);
        await refreshDetail(sessionId);
        await refreshList();
      }
    });
  };
  const confirm = async () => {
    if (!detail?.draft) return;
    const sessionId = detail.id;
    const expectedVersion = detail.draft.version;
    await runSessionOperation("confirm", sessionId, async () => {
      await api(`/api/grading/sessions/${sessionId}/confirm`, {
        method: "POST",
        body: JSON.stringify({
          expectedVersion,
          reviewNote: reviewNote?.sessionId === sessionId ? reviewNote.text : "",
          acknowledgedReasons,
        }),
      });
      if (selectedIdRef.current === sessionId) {
        await refreshDetail(sessionId);
        await refreshList();
      }
    });
  };
  const saveManualReview = async (decisions: Record<string, unknown>, note: string) => {
    if (!detail?.draft || !note.trim()) return;
    const sessionId = detail.id;
    const expectedVersion = detail.draft.version;
    await runSessionOperation("save-review", sessionId, async () => {
      await api(`/api/grading/sessions/${sessionId}/draft`, {
        method: "PUT",
        body: JSON.stringify({ expectedVersion, draft: decisions, note }),
      });
      if (selectedIdRef.current !== sessionId) return;
      const next = await refreshDetail(sessionId);
      if (!next || selectedIdRef.current !== sessionId) return;
      setManualEditing(false);
      toast.success("人工修订已保存并重新计算总分。");
    });
  };
  const chooseRubric = (key: string) => {
    setSelectedRubricKey(key);
    localStorage.setItem(gradingRubricStorageKey(activeCourseId), key);
    setCreating(false);
    navigateToRubric(key);
  };
  const renameSession = async () => {
    if (!sessionToRename) return;
    try {
      await api(`/api/grading/sessions/${sessionToRename.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: renameTitle }),
      });
      setSessionToRename(undefined);
      setSessionActionError("");
      await refreshList();
      if (detail?.id === sessionToRename.id) await refreshDetail(detail.id);
      toast.success("会话已重命名。");
    } catch (error) {
      setSessionActionError((error as Error).message);
    }
  };
  const deleteSession = async () => {
    if (!sessionToDelete) return;
    try {
      const response = await apiFetch(
        `/api/grading/sessions/${sessionToDelete.id}`,
        { method: "DELETE" },
      );
      if (!response.ok) throw await apiErrorFromResponse(response, "删除失败");
      const deletingCurrent = selectedId === sessionToDelete.id;
      setSessionToDelete(undefined);
      setSessionActionError("");
      if (deletingCurrent)
        navigateToRubric(selectedRubricKey);
      else await refreshList();
    } catch (error) {
      setSessionActionError((error as Error).message);
    }
  };
  useEffect(() => {
    if (detail?.activeRunId && (!live || live.runId !== detail.activeRunId))
      void followRun(detail.id, detail.activeRunId).catch((error: Error) =>
        setNotice(error.message),
      );
  }, [detail?.activeRunId]);

  useEffect(() => {
    if (!retryingTitle) return;
    if (selectedId !== retryingTitle) {
      setRetryingTitle(undefined);
      return;
    }
    if (
      detail?.id === retryingTitle &&
      !["pending", "resolving"].includes(detail.submissionTitleStatus)
    ) setRetryingTitle(undefined);
  }, [selectedId, retryingTitle, detail?.id, detail?.submissionTitleStatus]);

  useEffect(() => {
    runGate.current.invalidate();
    setDetail((current) => current?.id === selectedId ? current : undefined);
    setReviewNote((current) => current?.sessionId === selectedId ? current : undefined);
    editingRef.current = false;
    setEditing(false);
    setLive(undefined);
  }, [selectedId]);

  const titlePresentation = detail
    ? submissionTitlePresentation({
        status: detail.submissionTitleStatus,
        title: detail.submissionTitle,
        error: detail.submissionTitleError,
        retrying: retryingTitle === detail.id,
      })
    : undefined;

  const dualPaneFullscreen = fullscreen && !creating && Boolean(detail);
  const reviewBusy = isSessionOperationBusy("save-review") || isSessionOperationBusy("confirm");
  const closeFullscreen = () => {
    setFullscreen(false);
    setAnnotationMode(false);
    setActiveEvidence(undefined);
    setManualEditing(false);
    setPendingExitFullscreen(false);
  };
  const requestCloseFullscreen = () => {
    if (reviewBusy) return;
    if (manualEditing) {
      setPendingExitFullscreen(true);
      return;
    }
    closeFullscreen();
  };
  useEffect(() => {
    setActiveEvidence(undefined);
    setFullscreen(false);
    setAnnotationMode(false);
    setManualEditing(false);
    setPendingExitFullscreen(false);
  }, [detail?.id]);
  useEffect(() => {
    setManualEditing(false);
    setPendingExitFullscreen(false);
  }, [detail?.draft?.version, detail?.confirmed?.version]);
  useEffect(() => {
    if (!dualPaneFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !sessionToRename && !sessionToDelete && !pendingExitFullscreen) {
        requestCloseFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dualPaneFullscreen, sessionToRename, sessionToDelete, pendingExitFullscreen, manualEditing, reviewBusy]);

  return (
    <div className="grading-page">
      <GradingHeader
        dualPaneFullscreen={dualPaneFullscreen} sidebarCollapsed={sidebarCollapsed}
        onExpand={() => setSidebarCollapsed(false)} detail={detail} notice={notice}
        selectedRubric={selectedRubric} rubrics={rubrics} selectedRubricKey={selectedRubricKey}
        chooseRubric={chooseRubric} activeCourseId={activeCourseId} locationSearch={locationSearch}
      />
      <div
        className={`grading-workspace ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
      >
        <GradingSessionSidebar
          dualPaneFullscreen={dualPaneFullscreen} detail={detail} sessions={sessions} selectedId={selectedId}
          onCollapse={() => setSidebarCollapsed(true)} onCreate={() => setCreating(true)}
          onSelect={(id) => { setCreating(false); navigateToSession(id); }}
          onRename={(session) => { setSessionToRename(session); setRenameTitle(session.title); setSessionActionError(""); }}
          onDelete={(session) => { setSessionToDelete(session); setSessionActionError(""); }}
        />
        <section
          className={`grading-split ${creating ? "is-creating" : ""}`}
          ref={splitRef}
          style={{ "--grading-preview": `${previewPercent}%` } as CSSProperties}
        >
          <section className="grading-conversation" inert={dualPaneFullscreen}>
            {creating ? (
              <NewSessionPanel
                rubric={selectedRubric}
                close={() => setCreating(false)}
                created={navigateToSession}
              />
            ) : !detail ? (
              <div className="grading-empty">
                <h2>从一份学生报告开始</h2>
                <p>
                  上传 Markdown、DOCX、PDF、PPTX 或图片，并选择已冻结的评分表。
                </p>
                <button type="button" onClick={() => setCreating(true)}>
                  创建批改会话
                </button>
              </div>
            ) : (
              <>
                <div className="grading-chat-heading">
                  <div className="grading-chat-heading-main">
                    <div className="grading-chat-title-row">
                      <h2>与批改 Agent 对话</h2>
                      {live && !live.complete && (
                        <span className="grading-live-pill" role="status">
                          <i className="grading-live-dot" aria-hidden="true" />
                          批改进行中
                        </span>
                      )}
                    </div>
                    <div className="grading-chat-meta-row">
                      <span className="grading-chat-chip">评分标准 v{detail.rubricVersion}</span>
                      <span className={`grading-chat-chip is-status-${gradingSessionCompactStatus(detail).tone}`}>
                        {gradingStatusLabel(detail.gradingStatus, detail.confirmed?.confirmationMode ?? detail.confirmationMode)}
                      </span>
                      {detail.autoConfirmHighConfidence && (
                        <span className="grading-chat-chip">
                          高置信度自动确认（≥ {Math.round((detail.autoConfirmOverallThreshold ?? 0.85) * 100)}%）
                        </span>
                      )}
                    </div>
                    <p className="grading-chat-assignment">
                      作业名称：{titlePresentation?.label}
                    </p>
                    {titlePresentation?.error && (
                      <p className="modal-error">
                        {userErrorMessage(titlePresentation.error.code)}
                      </p>
                    )}
                  </div>
                  {titlePresentation?.showRetry && (
                    <button
                      type="button"
                      disabled={titlePresentation.retryDisabled}
                      onClick={() => void retrySubmissionTitle()}
                    >
                      {titlePresentation.retryLabel}
                    </button>
                  )}
                  {detail.conversionStatus === "ready" &&
                    !detail.owningBatchId &&
                    ["not_started", "queued", "failed", "cancelled"].includes(
                      detail.gradingStatus,
                    ) &&
                    !detail.activeRunId && (
                      <button
                        type="button"
                        disabled={isSessionOperationBusy("run")}
                        onClick={() =>
                          void startRun("grade", "请开始批改当前作业。")
                        }
                      >
                        {isSessionOperationBusy("run")
                          ? "正在开始…"
                          : ["failed", "cancelled"].includes(detail.gradingStatus)
                            ? "重试批改"
                            : "开始批改"}
                      </button>
                    )}
                </div>
                <div className="grading-message-list" ref={messageListRef}>
                  {detail.conversation.messages.map((item, index) => (
                    <ConversationBubble
                      message={item}
                      canAnswer={!detail.owningBatchId && canAnswerGradingQuestion(detail.gradingStatus, Boolean(live && !live.complete), index, detail.conversation.messages.length - 1) && !isSessionOperationBusy("run")}
                      onOption={(option) => void startRun("chat", option)}
                      key={`${item.runId}-${index}`}
                    />
                  ))}
                  {live &&
                    !detail.conversation.messages.some(
                      ({ runId, role }) =>
                        runId === live.runId && role === "assistant",
                    ) && <LiveBubble message={live} />}
                </div>
                {detail.owningBatchId ? <div className="grading-composer grading-composer-help is-batch" role="status">
                  <div className="grading-composer-help-card">
                    <div className="grading-composer-help-text">
                      <span className="grading-composer-help-badge">批量批改会话</span>
                      <p>此会话属于批量批改，不能在单份页面发送对话。请进入批次复核工作台核对评分、人工修订或确认；需要回答教师问题时，请到批量工作台处理。</p>
                    </div>
                    <a
                      className="grading-composer-help-cta"
                      href={`/grading/batches/review?batch=${encodeURIComponent(detail.owningBatchId)}&session=${encodeURIComponent(detail.id)}`}
                    >
                      进入本批次复核 →
                    </a>
                  </div>
                </div> : detail.gradingStatus === "confirmed" ? <div className="grading-composer grading-composer-help is-confirmed" role="status">
                  <div className="grading-composer-help-card">
                    <div className="grading-composer-help-text">
                      <span className="grading-composer-help-badge is-confirmed">成绩已归档锁定</span>
                      <p>当前成绩已确认归档，已锁定草稿修改；如需调整提交内容或重新批改，请在右侧“学生作业”点击「创建副本以编辑」或另建批改会话。</p>
                    </div>
                  </div>
                </div> : <form
                  className="grading-composer"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (message.trim()) void startRun("chat", message);
                  }}
                >
                  <textarea
                    aria-label="批改对话消息"
                    value={message}
                    onChange={(event) => setMessage(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                      event.preventDefault();
                      if (message.trim() && !isSessionOperationBusy("run") && !(live && !live.complete)) void startRun("chat", message);
                    }}
                    aria-describedby="grading-send-help"
                    placeholder={detail.gradingStatus === "waiting_for_teacher" ? "回答上面的评分问题，发送后继续批改" : "询问评分依据，或明确要求 Agent 修改草稿"}
                    disabled={
                      Boolean(live && !live.complete) ||
                      isSessionOperationBusy("run")
                    }
                  />
                  {live && !live.complete ? (
                    <button
                      type="button"
                      disabled={isSessionOperationBusy("cancel")}
                      onClick={() => void cancelRun()}
                    >
                      {isSessionOperationBusy("cancel") ? "正在停止…" : "停止"}
                    </button>
                  ) : (
                    <button
                      type="submit"
                      disabled={!message.trim() || isSessionOperationBusy("run")}
                    >
                      {isSessionOperationBusy("run") ? "正在发送…" : detail.gradingStatus === "waiting_for_teacher" ? "回答并继续批改" : "发送"}
                    </button>
                  )}
                </form>}
                {!detail.owningBatchId && detail.gradingStatus !== "confirmed" && <p className="grading-send-help" id="grading-send-help">Enter 换行 · Ctrl＋Enter（Mac：⌘＋Enter）发送；发送后等待本轮完成。</p>}
              </>
            )}
          </section>
          <button
            className="grading-resizer"
            inert={dualPaneFullscreen}
            type="button"
            aria-label="调整预览宽度"
            onPointerDown={() => setDragging(true)}
          />
          <GradingPreview
            preview={preview} dualPaneFullscreen={dualPaneFullscreen} reviewBusy={reviewBusy}
            detail={detail} creating={creating} onReupload={() => setCreating(true)}
            requestCloseFullscreen={requestCloseFullscreen} isSessionOperationBusy={isSessionOperationBusy}
            createRevision={createRevision} retryConversion={retryConversion} saveSubmission={saveSubmission}
            confirm={confirm} saveManualReview={saveManualReview}
          />
        </section>
      </div>
      <PromptDialog
        open={Boolean(sessionToRename)}
        title="重命名批改会话"
        label="会话名称"
        value={renameTitle}
        maxLength={80}
        error={sessionActionError}
        onChange={setRenameTitle}
        onConfirm={() => void renameSession()}
        onCancel={() => { setSessionToRename(undefined); setSessionActionError(""); }}
      />
      <ConfirmDialog
        open={Boolean(sessionToDelete)}
        title="删除批改会话？"
        description={sessionToDelete ? `“${sessionToDelete.title}”的作业文件、批改过程和结果将从本机永久删除，无法恢复。` : ""}
        confirmLabel="永久删除"
        tone="danger"
        error={sessionActionError}
        onConfirm={() => void deleteSession()}
        onCancel={() => { setSessionToDelete(undefined); setSessionActionError(""); }}
      />
      <ConfirmDialog
        open={pendingExitFullscreen}
        title="放弃未保存的人工修订？"
        description="当前正在人工修订评分项，退出全屏后尚未保存的改动将会丢失。"
        confirmLabel="放弃并退出"
        tone="danger"
        onConfirm={closeFullscreen}
        onCancel={() => setPendingExitFullscreen(false)}
      />
    </div>
  );
}
