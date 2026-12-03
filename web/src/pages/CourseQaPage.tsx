import { useEffect, useMemo, useRef, useState } from "react";
import { ChatComposer } from "../components/ChatComposer";
import { RichMarkdown } from "../components/RichMarkdown";
import { ChatSidebar, type QaCourse, type QaSessionSummary } from "../components/ChatSidebar";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/ToastProvider";
import { ToolActivity, type ToolStep } from "../components/ToolActivity";
import { ApiError, apiErrorFromResponse, withJsonHeaders, apiFetch, userErrorMessage, reviewReasonLabel, rubricProblemMessage } from "../lib/api";
import { navigateWithinApp } from "../lib/app-navigation";
import { COURSE_CHANGED_EVENT, readCourseFromUrl, resolveActiveCourseId, withCourseQuery } from "../lib/course-context";
import { LatestRequestGate, startSerialPolling } from "../lib/async-state";
import { consumeSse } from "../lib/consume-sse";
import { appendProcessText, shouldOpenProcess } from "../lib/qa-presentation";
import { courseQaComposerState, type KnowledgeStatus } from "./course-qa-page-model";

type Citation = { type: "knowledge"; path: string; startLine: number; endLine: number } | { type: "web"; sourceId: string; title: string; url: string; startLine: number; endLine: number };
type QaMessage = { id: string; role: "user" | "assistant"; content: string; citations?: Citation[]; insufficient?: boolean; steps?: ToolStep[]; process?: string };
type Session = { id: string; releaseId: string; title?: string; updatedAt?: string; answerInProgress?: boolean; messages: Array<{ role: "user" | "assistant"; content: string; citations?: Citation[]; insufficient?: boolean }> };
type ActiveKnowledge = { releaseId: string; versionNumber?: number; versionLabel?: string; documents: Array<{ path: string; title: string }> };
type StreamEvent = { code?: string; type: string; id?: string; name?: string; label?: string; summary?: string; status?: "completed" | "failed"; delta?: string; answer?: string; citations?: Citation[]; insufficient?: boolean; message?: string; title?: string; sessionId?: string; releaseId?: string; updatedAt?: string };
type QaRequest = { courseId: string; sessionId: string; controller: AbortController; runId?: string | null; stopRequested: boolean; terminal?: "final" | "error" | "cancelled" };

function upsertQaSession(
  items: QaSessionSummary[],
  entry: { id: string; summary?: string; updatedAt?: string; forceTitleUpdate?: boolean },
): QaSessionSummary[] {
  const existing = items.find((item) => item.id === entry.id);
  if (!entry.forceTitleUpdate && existing && entry.updatedAt && existing.updatedAt && entry.updatedAt < existing.updatedAt) {
    return items;
  }
  const summary = entry.summary?.trim() || existing?.summary || "新对话";
  const nextEntry: QaSessionSummary = {
    id: entry.id,
    summary,
    updatedAt: entry.updatedAt ?? existing?.updatedAt ?? new Date().toISOString(),
  };
  return [nextEntry, ...items.filter((item) => item.id !== entry.id)];
}
async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response.json() as Promise<T>;
}

export function CourseQaPage() {
  const toast = useToast();
  const query = new URLSearchParams(location.search);
  const [courses, setCourses] = useState<QaCourse[]>([]);
  const [coursesLoaded, setCoursesLoaded] = useState(false);
  const [courseId, setCourseId] = useState(query.get("course") ?? "");
  const [active, setActive] = useState<ActiveKnowledge>();
  const [knowledgeStatus, setKnowledgeStatus] = useState<KnowledgeStatus>(courseId ? "loading" : "idle");
  const [sessions, setSessions] = useState<QaSessionSummary[]>([]);
  const [sessionId, setSessionId] = useState(query.get("session") ?? "");
  const [sessionTurnStatus, setSessionTurnStatus] = useState<"loading" | "pending" | "idle">(sessionId ? "loading" : "idle");
  const [messages, setMessages] = useState<QaMessage[]>([]);
  const [input, setInput] = useState("");
  const [allowWebSearch, setAllowWebSearch] = useState(false);
  const [webSearchEnabled, setWebSearchEnabled] = useState(true);
  const [modelReady, setModelReady] = useState(false);
  const [notice, setNotice] = useState("正在加载课程…");
  const [runNotice, setRunNotice] = useState<string>();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [source, setSource] = useState<{ citation: Citation; content: string }>();
  const [citationNotice, setCitationNotice] = useState<string>();
  const [sessionToRename, setSessionToRename] = useState<QaSessionSummary>();
  const [renameTitle, setRenameTitle] = useState("");
  const [sessionToDelete, setSessionToDelete] = useState<QaSessionSummary>();
  const [sessionActionError, setSessionActionError] = useState("");
  const currentRequest = useRef<QaRequest | undefined>(undefined);
  const inputRevision = useRef(0);
  const courseGate = useRef(new LatestRequestGate());
  const sessionGate = useRef(new LatestRequestGate());
  const sourceGate = useRef(new LatestRequestGate());
  const streamGate = useRef(new LatestRequestGate());
  const courseIdRef = useRef(courseId);
  const sessionIdRef = useRef(sessionId);
  const skipNextReloadSessionRef = useRef("");
  const sessionsEpochRef = useRef(0);
  const messageListRef = useRef<HTMLElement>(null);
  const stickToBottomRef = useRef(true);
  courseIdRef.current = courseId;
  sessionIdRef.current = sessionId;
  const [streamingMessageId, setStreamingMessageId] = useState<string>();
  const streaming = Boolean(streamingMessageId);
  const currentCourse = courses.find((course) => course.id === courseId);

  useEffect(() => {
    const el = messageListRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: streaming ? "auto" : "smooth" });
  }, [messages, streaming]);

  const formatQaScopeNotice = (webAllowed: boolean, webEnabled: boolean) => {
    if (!webEnabled) return "系统配置已关闭联网搜索；仅依据已发布课程资料回答";
    return webAllowed
      ? "课程资料优先；需要外部或最新公开信息时按需联网补充"
      : "仅依据已发布课程资料回答";
  };

  const refreshCourse = async (id: string) => {
    const lease = courseGate.current.begin();
    const epochAtStart = sessionsEpochRef.current;
    if (!id) {
      if (lease.isCurrent()) {
        setActive(undefined);
        setSessions([]);
        setKnowledgeStatus("idle");
      }
      return undefined;
    }
    setKnowledgeStatus("loading");
    const [activeResult, sessionsResult] = await Promise.allSettled([
      api<ActiveKnowledge>(`/api/courses/${id}/qa/active`),
      api<QaSessionSummary[]>(`/api/courses/${id}/qa/sessions`),
    ]);
    if (!lease.isCurrent() || id !== courseIdRef.current) return undefined;
    const nextSessions = sessionsResult.status === "fulfilled" ? sessionsResult.value : [];
    if (epochAtStart === sessionsEpochRef.current) setSessions(nextSessions);
    if (activeResult.status === "rejected") {
      setActive(undefined);
      throw activeResult.reason;
    }
    const nextActive = activeResult.value;
    setActive(nextActive);
    setKnowledgeStatus("ready");
    setNotice(formatQaScopeNotice(allowWebSearch, webSearchEnabled));
    return { nextActive, nextSessions };
  };

  useEffect(() => {
    Promise.all([api<QaCourse[]>("/api/courses"), api<{ configured: boolean; webSearchEnabled?: boolean }>("/api/system/model")])
      .then(([nextCourses, model]) => {
        setCourses(nextCourses);
        setModelReady(model.configured);
        if (model.webSearchEnabled === false) {
          setWebSearchEnabled(false);
          setAllowWebSearch(false);
        }
        const selected = resolveActiveCourseId(nextCourses, courseIdRef.current || readCourseFromUrl());
        if (selected !== courseIdRef.current) navigateWithinApp(selected ? `/qa?course=${encodeURIComponent(selected)}` : "/qa", true);
      })
      .catch((error: Error) => setNotice(error.message))
      .finally(() => setCoursesLoaded(true));
  }, []);
  useEffect(() => {
    const syncLocation = () => {
      const nextQuery = new URLSearchParams(window.location.search);
      const nextCourseId = nextQuery.get("course") ?? "";
      const nextSessionId = nextQuery.get("session") ?? "";
      if (nextCourseId === courseIdRef.current && nextSessionId === sessionIdRef.current) {
        setSidebarOpen(false);
        return;
      }
      const request = currentRequest.current;
      const openingCreatedSession = request && !sessionIdRef.current && nextSessionId &&
        request.courseId === nextCourseId && request.sessionId === nextSessionId;
      if (!openingCreatedSession) {
        currentRequest.current?.controller.abort();
        currentRequest.current = undefined;
        skipNextReloadSessionRef.current = "";
        streamGate.current.invalidate();
        setStreamingMessageId(undefined);
        setRunNotice(undefined);
      }
      sourceGate.current.invalidate();
      sessionGate.current.invalidate();
      courseIdRef.current = nextCourseId;
      sessionIdRef.current = nextSessionId;
      setCourseId(nextCourseId);
      setSessionId(nextSessionId);
      setSessionTurnStatus(openingCreatedSession ? "idle" : nextCourseId && nextSessionId ? "loading" : "idle");
      setMessages([]);
      setSource(undefined);
      setCitationNotice(undefined);
      setSidebarOpen(false);
    };
    window.addEventListener("popstate", syncLocation);
    window.addEventListener(COURSE_CHANGED_EVENT, syncLocation);
    return () => {
      window.removeEventListener("popstate", syncLocation);
      window.removeEventListener(COURSE_CHANGED_EVENT, syncLocation);
      currentRequest.current?.controller.abort();
      currentRequest.current = undefined;
      streamGate.current.invalidate();
    };
  }, []);
  useEffect(() => { refreshCourse(courseId).catch((error: Error) => {
    if (courseId !== courseIdRef.current) return;
    setActive(undefined);
    if (error instanceof ApiError && error.code === "ACTIVE_RELEASE_NOT_FOUND") {
      setKnowledgeStatus("missing");
      setNotice("当前课程尚未发布资料，请先到课程资料库发布后再开始答疑");
    } else {
      setKnowledgeStatus("error");
      setNotice(error.message);
    }
  }); }, [courseId]);
  useEffect(() => {
    const lease = sessionGate.current.begin();
    if (!courseId || !sessionId) {
      if (lease.isCurrent()) setMessages([]);
      return;
    }
    if (skipNextReloadSessionRef.current === sessionId) {
      skipNextReloadSessionRef.current = "";
      if (lease.isCurrent()) setSessionTurnStatus("idle");
      return;
    }
    if (currentRequest.current?.sessionId === sessionId) {
      if (lease.isCurrent()) setSessionTurnStatus("idle");
      return;
    }
    const ownsSession = () => lease.isCurrent() && courseId === courseIdRef.current && sessionId === sessionIdRef.current;
    let stopPolling: (() => void) | undefined;
    const leaveMissingSession = (error: unknown) => {
      if (!ownsSession() || !(error instanceof ApiError) || error.code !== "SESSION_NOT_FOUND") return false;
      stopPolling?.();
      setSessions((items) => items.filter((item) => item.id !== sessionId));
      navigateWithinApp(`/qa?course=${encodeURIComponent(courseId)}`, true);
      setNotice("该答疑会话已不存在。可以开始新的对话。");
      return true;
    };
    const readSession = async () => {
      const epochAtStart = sessionsEpochRef.current;
      const session = await api<Session>(`/api/courses/${courseId}/qa/sessions/${sessionId}`);
      if (!ownsSession()) return;
      setMessages(session.messages.map((message, index) => ({ ...message, id: `${session.id}-${index}` })));
      if (session.title && epochAtStart === sessionsEpochRef.current) {
        setSessions((items) =>
          items.map((item) => {
            if (item.id !== session.id) return item;
            if (item.updatedAt && session.updatedAt && session.updatedAt < item.updatedAt) return item;
            if (item.summary === session.title) return item;
            return { ...item, summary: session.title!, ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}) };
          }),
        );
      }
      setSessionTurnStatus(session.answerInProgress ? "pending" : "idle");
      if (session.answerInProgress) {
        stopPolling ??= startSerialPolling(readSession, {
          intervalMs: 1_000,
          onError: leaveMissingSession,
        });
      } else {
        stopPolling?.();
      }
    };
    void readSession().catch((error: Error) => {
      if (!ownsSession() || leaveMissingSession(error)) return;
      setSessionTurnStatus("idle");
      setNotice(error.message);
    });
    return () => {
      stopPolling?.();
      if (lease.isCurrent()) sessionGate.current.invalidate();
    };
  }, [courseId, sessionId]);

  const examples = useMemo(() => active?.documents.slice(0, 3).map((document) => `请解释“${document.title}”中的核心概念`) ?? [], [active]);
  const beginNewChat = () => {
    navigateWithinApp(courseId ? `/qa?course=${encodeURIComponent(courseId)}` : "/qa");
    setNotice(active ? "可以开始新的课程答疑" : "请先选择已发布课程");
  };
  const selectCourse = (id: string) => {
    navigateWithinApp(id ? `/qa?course=${encodeURIComponent(id)}` : "/qa");
  };
  const renameSession = async () => {
    if (!courseId || !sessionToRename) return;
    const title = renameTitle.trim();
    if (!title) { setSessionActionError("请输入会话名称"); return; }
    try {
      sessionsEpochRef.current += 1;
      const updated = await api<{ id: string; title?: string; updatedAt?: string }>(`/api/courses/${courseId}/qa/sessions/${sessionToRename.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
      sessionsEpochRef.current += 1;
      setSessions((items) => upsertQaSession(items, {
        id: sessionToRename.id,
        summary: updated.title ?? title,
        ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
      }));
      setSessionToRename(undefined);
      setSessionActionError("");
    } catch (error) { setSessionActionError((error as Error).message); }
  };
  const deleteSession = async () => {
    if (!courseId || !sessionToDelete) return;
    try {
      const response = await apiFetch(`/api/courses/${courseId}/qa/sessions/${sessionToDelete.id}`, { method: "DELETE" });
      if (!response.ok) throw await apiErrorFromResponse(response, "删除会话失败");
      sessionsEpochRef.current += 1;
      setSessions((items) => items.filter((item) => item.id !== sessionToDelete.id));
      if (sessionId === sessionToDelete.id) {
        navigateWithinApp(`/qa?course=${encodeURIComponent(courseId)}`, true);
      }
      setSessionToDelete(undefined);
      setSessionActionError("");
    } catch (error) { setSessionActionError((error as Error).message); }
  };
  const editInput = (value: string) => {
    inputRevision.current += 1;
    setInput(value);
  };
  const ownsRequest = (request: QaRequest) => currentRequest.current === request &&
    request.courseId === courseIdRef.current && request.sessionId === sessionIdRef.current;
  const cancelRequest = async (request: QaRequest) => {
    if (!ownsRequest(request) || request.terminal || request.runId === undefined) return;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 5_000);
    try {
      if (!request.runId) throw new Error("暂时无法停止本轮生成，请等待结果。");
      const response = await apiFetch(`/api/agent-runs/${encodeURIComponent(request.runId)}/cancel`, { method: "POST", signal: timeout.signal });
      if (response.status === 404) {
        if (ownsRequest(request) && !request.terminal) setRunNotice("本轮已无法取消，请等待结果。");
        return;
      }
      if (!response.ok) throw await apiErrorFromResponse(response, "停止生成失败");
      const result = await response.json() as { cancelled: boolean };
      if (!result.cancelled) throw new Error("未能停止本轮生成，请重试。");
    } catch (error) {
      if (!ownsRequest(request) || request.terminal) return;
      request.stopRequested = false;
      const failure = timeout.signal.aborted ? new Error("停止请求超时，可再次点击“停止生成”。") : error;
      setRunNotice((failure as Error).message);
      toast.fromError(failure);
    } finally {
      clearTimeout(timer);
    }
  };
  const send = async () => {
    const submittedInput = input;
    const question = submittedInput.trim();
    if (!question || !courseId || !active || !modelReady || sessionTurnStatus !== "idle" || currentRequest.current) return;
    const request: QaRequest = { courseId, sessionId, controller: new AbortController(), stopRequested: false };
    const submittedInputRevision = inputRevision.current;
    const userId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    currentRequest.current = request;
    const lease = streamGate.current.begin();
    sessionGate.current.invalidate();
    setInput("");
    setRunNotice(undefined);
    setCitationNotice(undefined);
    let streamFailure: string | undefined;
    setStreamingMessageId(assistantId);
    const preserveUnsubmittedQuestion = (message: string) => {
      setMessages((items) => items.filter((item) => item.id !== userId && item.id !== assistantId));
      if (inputRevision.current === submittedInputRevision) setInput(submittedInput);
      setRunNotice(message);
    };
    const stoppedNotice = "已停止，未保存本轮回答。可修改问题后重新发送。";
    try {
      if (!request.sessionId) {
        const created = await api<{ id: string }>(`/api/courses/${request.courseId}/qa/sessions`, { method: "POST", signal: request.controller.signal });
        if (!ownsRequest(request)) return;
        request.sessionId = created.id;
        skipNextReloadSessionRef.current = created.id;
        navigateWithinApp(`/qa?course=${encodeURIComponent(request.courseId)}&session=${encodeURIComponent(request.sessionId)}`, true);
        if (request.stopRequested) {
          preserveUnsubmittedQuestion(stoppedNotice);
          return;
        }
      }
      setMessages((items) => [...items, { id: userId, role: "user", content: question }, { id: assistantId, role: "assistant", content: "", steps: [] }]);
      const response = await apiFetch(`/api/courses/${request.courseId}/qa/sessions/${request.sessionId}/messages/stream`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question, allowWebSearch }), signal: request.controller.signal });
      if (!ownsRequest(request)) return;
      if (!response.ok) throw await apiErrorFromResponse(response, "答疑请求失败");
      request.runId = response.headers.get("x-agent-run-id");
      if (request.stopRequested) void cancelRequest(request);
      const result = await consumeSse(response, (_event, raw) => {
        const event = raw as StreamEvent;
        if (event.type === "session_title" && event.title) {
          if (request.courseId !== courseIdRef.current) return;
          const targetSessionId = event.sessionId ?? request.sessionId;
          if (targetSessionId !== request.sessionId && targetSessionId !== sessionIdRef.current) return;
          sessionsEpochRef.current += 1;
          setSessions((items) => upsertQaSession(items, {
            id: targetSessionId,
            summary: event.title!,
            forceTitleUpdate: true,
            ...(event.updatedAt ? { updatedAt: event.updatedAt } : {}),
          }));
          return;
        }
        if (!lease.isCurrent() || !ownsRequest(request)) return;
        if (event.type === "final" || event.type === "error" || event.type === "cancelled") request.terminal = event.type;
        if (event.type === "final") {
          setRunNotice(undefined);
          setStreamingMessageId(undefined);
          if (currentRequest.current === request) currentRequest.current = undefined;
          sessionsEpochRef.current += 1;
          setSessions((items) => {
            const existing = items.find((item) => item.id === request.sessionId);
            return upsertQaSession(items, {
              id: request.sessionId,
              summary: event.title ?? existing?.summary ?? question.slice(0, 80),
              ...(event.updatedAt ? { updatedAt: event.updatedAt } : existing?.updatedAt ? { updatedAt: existing.updatedAt } : {}),
            });
          });
        }
        if (event.type === "error") streamFailure = userErrorMessage(event.code ?? "QA_FAILED");
        setMessages((items) => items.map((message) => {
          if (message.id !== assistantId) return message;
          if (event.type === "tool_start" && event.id && event.label && event.summary) return { ...message, steps: [...(message.steps ?? []), { id: event.id, label: event.label, summary: event.summary, status: "running" }] };
          if (event.type === "tool_end" && event.id) return { ...message, steps: (message.steps ?? []).map((step) => step.id === event.id ? { ...step, status: event.status === "failed" ? "failed" : "completed" } : step) };
          if (event.type === "answer_delta" && event.delta) return { ...message, process: appendProcessText(message.process, event.delta) };
          if (event.type === "final") return { ...message, content: event.answer ?? message.content, citations: event.citations, insufficient: event.insufficient };
          if (event.type === "error") return { ...message, content: streamFailure ?? "答疑未能完成" };
          return message;
        }));
      });
      if (!lease.isCurrent() || request.courseId !== courseIdRef.current || request.sessionId !== sessionIdRef.current) return;
      if (!result.terminalEvent) throw new Error("答疑连接已中断，请重试");
      if (result.terminalEvent === "cancelled") {
        preserveUnsubmittedQuestion(stoppedNotice);
        return;
      }
      if (streamFailure) throw new Error(streamFailure);
      const listEpoch = sessionsEpochRef.current;
      try {
        const nextSessions = await api<QaSessionSummary[]>(`/api/courses/${request.courseId}/qa/sessions`);
        if (lease.isCurrent() && request.courseId === courseIdRef.current && listEpoch === sessionsEpochRef.current) setSessions(nextSessions);
      } catch {
        // Keep the upserted session summary in the sidebar when list refresh fails.
      }
    } catch (error) {
      if (ownsRequest(request) && request.terminal !== "final") {
        preserveUnsubmittedQuestion((error as Error).message);
        toast.fromError(error);
      }
    } finally {
      if (currentRequest.current === request) {
        currentRequest.current = undefined;
        setStreamingMessageId(undefined);
      }
      if (lease.isCurrent() && request.courseId === courseIdRef.current && request.sessionId === sessionIdRef.current) {
        setSessionTurnStatus("idle");
      }
    }
  };
  const stopCurrentRun = () => {
    const request = currentRequest.current;
    if (!request || request.stopRequested || request.terminal) return;
    request.stopRequested = true;
    setRunNotice("正在停止生成…");
    void cancelRequest(request);
  };
  const openCitation = async (citation: Citation) => {
    if (citation.type === "web") { window.open(citation.url, "_blank", "noopener,noreferrer"); return; }
    if (!courseId || !sessionId) return;
    const requestCourseId = courseId;
    const requestSessionId = sessionId;
    const lease = sourceGate.current.begin();
    const ownsCitation = () => lease.isCurrent() && requestCourseId === courseIdRef.current && requestSessionId === sessionIdRef.current;
    setSource(undefined);
    setCitationNotice(undefined);
    const query = new URLSearchParams({ sessionId: requestSessionId, path: citation.path, startLine: String(citation.startLine), endLine: String(citation.endLine) });
    try {
      const result = await api<{ content: string }>(`/api/courses/${requestCourseId}/qa/active/content?${query}`);
      if (ownsCitation()) setSource({ citation, content: result.content });
    } catch (error) {
      if (ownsCitation()) setCitationNotice((error as Error).message);
    }
  };

  const handleAllowWebSearchChange = (next: boolean) => {
    setAllowWebSearch(next);
    if (knowledgeStatus === "ready") {
      setNotice(formatQaScopeNotice(next, webSearchEnabled));
    }
  };

  const isCurrentAssistantMessage = (message: QaMessage) => streaming && message.id === streamingMessageId;
  const composerState = courseQaComposerState({ courseId, knowledgeStatus, modelReady });
  const waitingNotice = "后台仍在生成回答，完成后会自动显示。";
  const composerPlaceholder = composerState.disabled ? composerState.placeholder :
    sessionTurnStatus === "pending" ? waitingNotice :
    sessionTurnStatus === "loading" ? "正在加载当前会话…" : composerState.placeholder;

  return <div className="qa-shell">
    <ChatSidebar courses={courses} courseId={courseId} sessions={sessions} activeSessionId={sessionId || undefined} onCourseChange={selectCourse} onNewChat={beginNewChat} onRename={(session) => { setSessionToRename(session); setRenameTitle(session.summary); setSessionActionError(""); }} onDelete={(session) => { setSessionToDelete(session); setSessionActionError(""); }} open={sidebarOpen} onClose={() => setSidebarOpen(false)} hideCourseSelect />
    <section className="qa-main">
      <header className="qa-header">
        <div className="qa-header-title">
          <button className="sidebar-toggle" onClick={() => setSidebarOpen(true)} aria-label="打开会话侧栏" aria-expanded={sidebarOpen}>☰</button>
          <span>{currentCourse?.name ?? (coursesLoaded ? "课程答疑" : "正在加载课程…")}</span>
          <em className="qa-preview-badge">教师调试预览{active?.versionLabel ? ` · 当前版本 ${active.versionLabel}` : ""}</em>
        </div>
        <small role="status">{citationNotice ?? runNotice ?? (sessionTurnStatus === "pending" ? waitingNotice : notice)}</small>
      </header>
      <section
        ref={messageListRef}
        className="message-list"
        aria-live="polite"
        onScroll={(event) => {
          const el = event.currentTarget;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 120;
        }}
      >
        {messages.length === 0 ? <div className="qa-welcome"><h1>{!coursesLoaded ? "正在加载课程资料…" : currentCourse ? `你好，准备学习 ${currentCourse.name}` : "选择一门课程开始答疑"}</h1><p>{knowledgeStatus === "missing" || knowledgeStatus === "error" ? notice : "我会优先依据当前已发布的课程资料作答，并附上可核查的引用。"}</p>{courseId && (knowledgeStatus === "missing" || knowledgeStatus === "error") && <a className="primary-button qa-recovery-link" href={`/knowledge?course=${encodeURIComponent(courseId)}`}>前往整理课程资料</a>}{examples.map((example) => <button key={example} onClick={() => editInput(example)}>{example}</button>)}</div> : messages.map((message) => {
          const webSearchFailed = message.steps?.some((step) => step.label === "搜索网络" && step.status === "failed");
          const webSearchRan = message.steps?.some((step) => step.label === "搜索网络");
          const insufficientText = webSearchFailed
            ? "资料不足：课程资料未覆盖该问题，且本次联网检索失败（请检查网络或 Python ddgs 环境配置）。"
            : webSearchRan
              ? "资料不足：当前课程资料与公开网页检索结果均无法支持该问题。"
              : allowWebSearch && webSearchEnabled
                ? "资料不足：当前可用资料无法支持这个问题（仅在需要外部公开信息时按需触发联网检索；课程内部规定与讲义请前往课程资料库补充）。"
                : "资料不足：当前可用资料无法支持这个问题。";
          return <article className={`chat-message ${message.role}`} key={message.id}>{message.role === "assistant" && <><ToolActivity steps={message.steps ?? []} streaming={isCurrentAssistantMessage(message)} />{message.process && <details className="assistant-process" open={shouldOpenProcess(isCurrentAssistantMessage(message))}><summary>模型处理过程 <small>非最终回答</small></summary><p>{message.process}</p></details>}</>}{message.content && (message.role === "assistant" ? <RichMarkdown cjkStrong>{message.content}</RichMarkdown> : <p>{message.content}</p>)}{message.insufficient && <p className="insufficient">{insufficientText}</p>}{message.citations?.map((citation) => <button className="citation" key={citation.type === "knowledge" ? `${citation.path}-${citation.startLine}` : `${citation.sourceId}-${citation.startLine}`} onClick={() => void openCitation(citation)}>{citation.type === "knowledge" ? `${citation.path.split("/").at(-1)} · L${citation.startLine}–L${citation.endLine}` : `${citation.title || new URL(citation.url).hostname} · 网络来源`}</button>)}</article>;
        })}</section>
      <ChatComposer value={input} onChange={editInput} onSend={() => void send()} onStop={stopCurrentRun} allowWebSearch={allowWebSearch} onAllowWebSearchChange={handleAllowWebSearchChange} webSearchEnabled={webSearchEnabled} disabled={composerState.disabled || sessionTurnStatus !== "idle"} placeholder={composerPlaceholder} streaming={streaming} />
    </section>
    {source?.citation.type === "knowledge" && (() => {
      const citation = source.citation;
      return <aside className="source-drawer" aria-label="引用原文"><button onClick={() => setSource(undefined)} aria-label="关闭原文">×</button><h2>{citation.path.split("/").at(-1)}</h2><div className="source-drawer-meta"><p className="source-drawer-range">L{citation.startLine}–L{citation.endLine}</p>{courseId && <button type="button" className="source-drawer-edit-link" onClick={() => navigateWithinApp(withCourseQuery(`/knowledge?path=${encodeURIComponent(citation.path)}`, courseId))}>在资料库中查看 / 编辑</button>}</div><div className="source-drawer-body"><RichMarkdown cjkStrong components={{ img: ({ alt }) => <>{alt}</>, a: ({ children }) => <>{children}</> }}>{source.content}</RichMarkdown></div></aside>;
    })()}
    <PromptDialog
      open={Boolean(sessionToRename)}
      title="重命名会话"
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
      title="删除会话？"
      description={sessionToDelete ? `“${sessionToDelete.summary}”及其历史消息将从本机永久删除，无法恢复。` : ""}
      confirmLabel="永久删除"
      tone="danger"
      error={sessionActionError}
      onConfirm={() => void deleteSession()}
      onCancel={() => { setSessionToDelete(undefined); setSessionActionError(""); }}
    />
  </div>;
}
