import { useEffect, useMemo, useRef, useState } from "react";
import { RichMarkdown } from "../components/RichMarkdown";
import { consumeSse, StudentApiError, studentFetch, studentJson } from "../lib/api";

type Citation =
  | { type: "knowledge"; path: string; title?: string; startLine: number; endLine: number }
  | { type: "web"; sourceId: string; title: string; url: string; startLine: number; endLine: number };

interface ToolStep {
  id: string;
  label: string;
  summary: string;
  status: "running" | "completed" | "failed";
}

interface QaMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: Citation[];
  citationSourceId?: string;
  insufficient?: boolean;
  steps?: ToolStep[];
  process?: string;
  stopped?: boolean;
}

interface SessionSummary {
  id: string;
  releaseId: string;
  updatedAt: string;
  summary: string;
  title?: string;
}

function upsertStudentSession(
  items: SessionSummary[],
  entry: { id: string; releaseId?: string; summary?: string; title?: string; updatedAt?: string; forceTitleUpdate?: boolean },
): SessionSummary[] {
  const existing = items.find((item) => item.id === entry.id);
  if (!entry.forceTitleUpdate && existing && entry.updatedAt && existing.updatedAt && entry.updatedAt < existing.updatedAt) {
    return items;
  }
  const summary = entry.title?.trim() || entry.summary?.trim() || existing?.summary || "新对话";
  const nextEntry: SessionSummary = {
    id: entry.id,
    releaseId: entry.releaseId ?? existing?.releaseId ?? "",
    updatedAt: entry.updatedAt ?? existing?.updatedAt ?? new Date().toISOString(),
    summary,
    ...(entry.title ? { title: entry.title } : existing?.title ? { title: existing.title } : {}),
  };
  return [nextEntry, ...items.filter((item) => item.id !== entry.id)];
}

interface QuotaSummary {
  emergencyQaPaused: boolean;
  dailyLimit: number;
  dailyUsed: number;
  dailyRemaining: number;
  totalLimit: number | null;
  totalUsed: number;
  totalRemaining: number | null;
  perMinuteLimit: number;
}

export function StudentQaPage({ courseId, courseName }: { courseId: string; courseName: string }) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState("");
  const [documents, setDocuments] = useState<Array<{ path: string; title: string }>>([]);
  const [messages, setMessages] = useState<QaMessage[]>([]);
  const [quota, setQuota] = useState<QuotaSummary | null>(null);
  const [role, setRole] = useState<"teacher" | "student">("student");
  const [modelConfigured, setModelConfigured] = useState(true);
  const [webSearchAvailable, setWebSearchAvailable] = useState(false);
  const [allowWebSearch, setAllowWebSearch] = useState(true);
  const [input, setInput] = useState("");
  const [streamingMessageId, setStreamingMessageId] = useState<string>();
  const [error, setError] = useState("");
  const [citationError, setCitationError] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [source, setSource] = useState<{ citation: Extract<Citation, { type: "knowledge" }>; content: string }>();
  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef<string | undefined>(undefined);
  const sessionsEpochRef = useRef(0);
  const courseEpochRef = useRef(0);
  const sessionRequestRef = useRef({ id: "" });
  const citationEpochRef = useRef(0);
  const courseIdRef = useRef(courseId);
  const displayedSessionIdRef = useRef(sessionId);
  courseIdRef.current = courseId;
  displayedSessionIdRef.current = sessionId;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const messageListRef = useRef<HTMLElement>(null);
  const stickToBottomRef = useRef(true);
  const streaming = Boolean(streamingMessageId);

  useEffect(() => {
    const el = messageListRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: streaming ? "auto" : "smooth" });
  }, [messages, streaming]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const maxHeight = 180;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [input, courseId]);

  const loadCourseState = async (cid: string) => {
    setWebSearchAvailable(false);
    if (!cid) return;
    const expectedCourseEpoch = courseEpochRef.current;
    setError("");
    const [quotaRes, sessionsRes, treeRes] = await Promise.all([
      studentJson<{
        role: "teacher" | "student";
        modelConfigured: boolean;
        webSearchAvailable: boolean;
        quota: QuotaSummary;
      }>(`/api/student/courses/${encodeURIComponent(cid)}/quota`),
      studentJson<{ sessions: SessionSummary[] }>(`/api/student/courses/${encodeURIComponent(cid)}/sessions`),
      studentJson<{ documents: Array<{ path: string; title: string }> }>(
        `/api/student/courses/${encodeURIComponent(cid)}/tree`,
      ),
    ]);
    if (cid !== courseIdRef.current || expectedCourseEpoch !== courseEpochRef.current) return;
    setQuota(quotaRes.quota);
    setRole(quotaRes.role);
    setModelConfigured(quotaRes.modelConfigured);
    setWebSearchAvailable(quotaRes.webSearchAvailable);
    if (!quotaRes.webSearchAvailable) setAllowWebSearch(false);
    setSessions(sessionsRes.sessions);
    setDocuments(treeRes.documents);
    if (sessionsRes.sessions.length > 0) {
      await openSession(cid, sessionsRes.sessions[0]!.id);
    } else {
      sessionRequestRef.current = { id: "" };
      setSessionId("");
      setMessages([]);
      clearCitation();
    }
  };

  const clearCitation = () => {
    citationEpochRef.current += 1;
    setSource(undefined);
    setCitationError("");
  };

  const openSession = async (cid: string, sid: string) => {
    const expectedCourseEpoch = courseEpochRef.current;
    const request = { id: sid };
    sessionRequestRef.current = request;
    clearCitation();
    setError("");
    const ownsSessionRequest = () => cid === courseIdRef.current && expectedCourseEpoch === courseEpochRef.current && sessionRequestRef.current === request;
    try {
      const detail = await studentJson<{
        id: string;
        releaseId: string;
        messages: Array<Omit<QaMessage, "id">>;
      }>(`/api/student/courses/${encodeURIComponent(cid)}/sessions/${encodeURIComponent(sid)}`);
      if (!ownsSessionRequest()) return;
      setSessionId(detail.id);
      setMessages(detail.messages.map((m, idx) => ({ ...m, id: `${detail.id}-${idx}` })));
      setSidebarOpen(false);
    } catch (err) {
      if (!ownsSessionRequest()) return;
      sessionRequestRef.current = { id: displayedSessionIdRef.current };
      setError(err instanceof StudentApiError ? err.message : "无法打开答疑会话");
    }
  };

  useEffect(() => {
    controllerRef.current?.abort();
    courseEpochRef.current += 1;
    sessionRequestRef.current = { id: "" };
    setStreamingMessageId(undefined);
    clearCitation();
    setSessions([]);
    setSessionId("");
    setMessages([]);
    if (courseId) {
      void loadCourseState(courseId).catch((err) => {
        setError(err instanceof StudentApiError ? err.message : "加载答疑状态失败");
      });
    }
    return () => {
      controllerRef.current?.abort();
      citationEpochRef.current += 1;
    };
  }, [courseId]);

  const examples = useMemo(
    () => documents.slice(0, 3).map((doc) => `请解释“${doc.title}”中的核心概念`),
    [documents],
  );

  const beginNewChat = () => {
    if (streaming) return;
    sessionRequestRef.current = { id: "" };
    setSessionId("");
    setMessages([]);
    clearCitation();
    setError("");
    setSidebarOpen(false);
  };

  const renameSession = async (s: SessionSummary) => {
    if (!courseId || streaming) return;
    const nextTitle = window.prompt("重命名会话", s.summary);
    if (!nextTitle?.trim()) return;
    sessionsEpochRef.current += 1;
    const updated = await studentJson<{ id: string; title?: string; updatedAt?: string }>(
      `/api/student/courses/${encodeURIComponent(courseId)}/sessions/${encodeURIComponent(s.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ title: nextTitle.trim() }),
      },
    );
    sessionsEpochRef.current += 1;
    setSessions((prev) =>
      upsertStudentSession(prev, {
        id: s.id,
        summary: updated.title ?? nextTitle.trim(),
        ...(updated.title ? { title: updated.title } : { title: nextTitle.trim() }),
        ...(updated.updatedAt ? { updatedAt: updated.updatedAt } : {}),
      }),
    );
  };

  const deleteSession = async (sid: string) => {
    if (!courseId || streaming) return;
    if (!window.confirm("确定永久删除该会话及其历史消息吗？")) return;
    await studentJson(`/api/student/courses/${encodeURIComponent(courseId)}/sessions/${encodeURIComponent(sid)}`, {
      method: "DELETE",
    });
    await loadCourseState(courseId);
  };

  const openCitation = async (citation: Citation, citationSourceId?: string) => {
    if (citation.type === "web") {
      window.open(citation.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (!courseId || !sessionId || sessionId !== sessionRequestRef.current.id) return;
    clearCitation();
    const citationEpoch = citationEpochRef.current;
    const sessionRequest = sessionRequestRef.current;
    const ownsCitation = () => citationEpoch === citationEpochRef.current && courseId === courseIdRef.current && sessionRequest === sessionRequestRef.current;
    const query = new URLSearchParams({ sessionId, path: citation.path, startLine: String(citation.startLine), endLine: String(citation.endLine) });
    if (citationSourceId) query.set("citationSourceId", citationSourceId);
    try {
      const res = await studentJson<{ content: string }>(
        `/api/student/courses/${encodeURIComponent(courseId)}/qa/content?${query}`,
      );
      if (ownsCitation()) setSource({ citation, content: res.content });
    } catch (err) {
      if (ownsCitation()) setCitationError(err instanceof StudentApiError ? err.message : "无法读取引用资料");
    }
  };

  const stopCurrentRun = async () => {
    const runId = runIdRef.current;
    try {
      if (runId) await studentFetch(`/api/student/agent-runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
    } finally {
      controllerRef.current?.abort();
    }
  };

  const sendQuestion = async () => {
    const question = input.trim();
    if (!question || !courseId || streaming) return;
    const requestCourseId = courseId;
    const requestCourseEpoch = courseEpochRef.current;
    setError("");
    setCitationError("");
    const assistantMsgId = `a-${Date.now()}`;
    const userMsgId = `u-${Date.now()}`;
    setStreamingMessageId(assistantMsgId);

    let targetSessionId = sessionId;
    try {
      if (!targetSessionId) {
        const created = await studentJson<{ id: string }>(
          `/api/student/courses/${encodeURIComponent(requestCourseId)}/sessions`,
          { method: "POST" },
        );
        if (requestCourseId !== courseIdRef.current || requestCourseEpoch !== courseEpochRef.current) return;
        targetSessionId = created.id;
        sessionRequestRef.current = { id: created.id };
        setSessionId(created.id);
      }

      setInput("");
      setMessages((prev) => [
        ...prev,
        { id: userMsgId, role: "user", content: question },
        { id: assistantMsgId, role: "assistant", content: "", steps: [] },
      ]);

      const controller = new AbortController();
      controllerRef.current = controller;
      const response = await studentFetch(
        `/api/student/courses/${encodeURIComponent(courseId)}/sessions/${encodeURIComponent(targetSessionId)}/ask`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question, allowWebSearch: webSearchAvailable && allowWebSearch }),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        let msg = `提问失败 (${response.status})`;
        try {
          const body = (await response.json()) as { message?: string };
          if (body.message) msg = body.message;
        } catch {
          // ignore
        }
        setMessages((prev) => prev.filter((m) => m.id !== assistantMsgId && m.id !== userMsgId));
        setInput(question);
        setError(msg);
        return;
      }

      runIdRef.current = response.headers.get("x-agent-run-id") ?? undefined;
      await consumeSse(response, (event, raw) => {
        const data = raw as {
          id?: string;
          label?: string;
          summary?: string;
          status?: "completed" | "failed";
          delta?: string;
          message?: string;
          answer?: { answer: string; citations?: Citation[]; insufficient?: boolean };
          session?: { id: string; releaseId?: string; title?: string; updatedAt?: string; messages?: Array<Pick<QaMessage, "citationSourceId">> };
          sessionId?: string;
          title?: string;
          updatedAt?: string;
          quota?: QuotaSummary;
        };
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== assistantMsgId) return m;
            if (event === "tool_start" && data.id && data.label && data.summary) {
              return {
                ...m,
                steps: [...(m.steps ?? []), { id: data.id, label: data.label, summary: data.summary, status: "running" }],
              };
            }
            if (event === "tool_end" && data.id) {
              return {
                ...m,
                steps: (m.steps ?? []).map((step) =>
                  step.id === data.id ? { ...step, status: data.status === "failed" ? "failed" : "completed" } : step,
                ),
              };
            }
            if (event === "answer_delta" && data.delta) {
              return { ...m, process: `${m.process ?? ""}${data.delta}` };
            }
            if (event === "final" && data.answer) {
              const citationSourceId = data.session?.messages?.at(-1)?.citationSourceId;
              return {
                ...m,
                content: data.answer.answer,
                ...(data.answer.citations ? { citations: data.answer.citations } : {}),
                ...(citationSourceId ? { citationSourceId } : {}),
                ...(data.answer.insufficient ? { insufficient: true } : {}),
              };
            }
            if (event === "error") {
              setError(data.message ?? "答疑失败，本次不扣减额度");
              return { ...m, content: data.message ?? "答疑未能完成" };
            }
            return m;
          }),
        );
        if (event === "final") {
          if (requestCourseId !== courseIdRef.current || requestCourseEpoch !== courseEpochRef.current) return;
          setStreamingMessageId(undefined);
          sessionsEpochRef.current += 1;
          const sid = data.session?.id ?? targetSessionId;
          setSessions((prev) => {
            const existing = prev.find((item) => item.id === sid);
            return upsertStudentSession(prev, {
              id: sid,
              ...(data.session?.releaseId ? { releaseId: data.session.releaseId } : {}),
              summary: data.session?.title ?? existing?.summary ?? question.slice(0, 80),
              ...(data.session?.title ? { title: data.session.title } : {}),
              ...(data.session?.updatedAt ? { updatedAt: data.session.updatedAt } : existing?.updatedAt ? { updatedAt: existing.updatedAt } : {}),
            });
          });
        }
        if (event === "session_title" && data.title) {
          if (requestCourseId !== courseIdRef.current || requestCourseEpoch !== courseEpochRef.current) return;
          const sid = data.sessionId ?? targetSessionId;
          sessionsEpochRef.current += 1;
          setSessions((prev) =>
            upsertStudentSession(prev, {
              id: sid,
              summary: data.title!,
              title: data.title!,
              forceTitleUpdate: true,
              ...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
            }),
          );
        }
        if (event === "final" && data.quota) {
          setQuota(data.quota);
        }
      });

      if (requestCourseId !== courseIdRef.current || requestCourseEpoch !== courseEpochRef.current) return;
      const listEpoch = sessionsEpochRef.current;
      try {
        const list = await studentJson<{ sessions: SessionSummary[] }>(
          `/api/student/courses/${encodeURIComponent(requestCourseId)}/sessions`,
        );
        if (requestCourseId === courseIdRef.current && requestCourseEpoch === courseEpochRef.current && listEpoch === sessionsEpochRef.current) {
          setSessions(list.sessions);
        }
      } catch {
        // Keep the upserted session summary in the sidebar when list refresh fails.
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        setMessages((prev) => prev.map((m) => (m.id === assistantMsgId ? { ...m, stopped: true } : m)));
      } else {
        setError(err instanceof Error ? err.message : "请求中断，未扣减额度");
      }
    } finally {
      controllerRef.current = null;
      runIdRef.current = undefined;
      setStreamingMessageId(undefined);
    }
  };

  if (!courseId) {
    return (
      <div style={{ padding: 24 }}>
        <div className="st-card st-empty-state">
          <h2>暂无可提问的课程</h2>
          <p>请联系授课教师为您分配课程访问权限。</p>
        </div>
      </div>
    );
  }

  const quotaBlocked =
    role === "student" &&
    quota !== null &&
    (quota.emergencyQaPaused ||
      quota.dailyRemaining <= 0 ||
      (quota.totalRemaining !== null && quota.totalRemaining <= 0));

  const composerDisabled = !modelConfigured || quotaBlocked;
  const composerPlaceholder = !modelConfigured
    ? "管理员尚未配置答疑模型，可先查看左侧“课程资料”"
    : quotaBlocked
      ? "当前不可发起答疑，您仍可查看课程资料"
      : "输入你的课程问题";

  return (
    <div className={`qa-shell ${sidebarCollapsed ? "chat-sidebar-collapsed" : ""}`}>
      <button className="sidebar-toggle" onClick={() => setSidebarOpen(true)} aria-label="打开会话侧栏">
        ☰
      </button>

      <aside className={`chat-sidebar ${sidebarOpen ? "open" : ""}`} aria-label="答疑会话" aria-hidden={sidebarCollapsed}>
        <div className="sidebar-heading">
            <strong>课程答疑</strong>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className="st-icon-btn"
                onClick={() => setSidebarCollapsed(true)}
                title="收起会话侧栏"
                aria-label="收起会话侧栏"
              >
                «
              </button>
              <button className="mobile-only" onClick={() => setSidebarOpen(false)} aria-label="关闭会话侧栏">
                ×
              </button>
            </div>
          </div>
        <div className="admin-course-badge" title={courseName}>
          {courseName || "当前课程"}
        </div>
        <button className="new-chat" onClick={beginNewChat} disabled={!courseId || streaming}>
          ＋ 新建对话
        </button>
        <p className="sidebar-label">最近对话</p>
        <nav>
          {sessions.length === 0 ? (
            <p className="muted">尚无对话</p>
          ) : (
            sessions.map((session) => (
              <div className={`session-row ${sessionId === session.id ? "active" : ""}`} key={session.id}>
                <button className="session-link" title={session.summary} onClick={() => void openSession(courseId, session.id)}>
                  <span className="session-link-text">{session.summary}</span>
                </button>
                <div className="session-actions">
                  <button
                    className="session-action"
                    type="button"
                    onClick={() => void renameSession(session)}
                    aria-label={`重命名会话：${session.summary}`}
                    title="重命名"
                  >
                    ✎
                  </button>
                  <button
                    className="session-action delete"
                    type="button"
                    onClick={() => void deleteSession(session.id)}
                    aria-label={`删除会话：${session.summary}`}
                    title="删除"
                  >
                    🗑
                  </button>
                </div>
              </div>
            ))
          )}
        </nav>
      </aside>

      <main className="qa-main">
        <header className="qa-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {sidebarCollapsed && (
              <button
                type="button"
                className="st-icon-btn"
                onClick={() => setSidebarCollapsed(false)}
                title="展开会话侧栏"
                aria-label="展开会话侧栏"
              >
                »
              </button>
            )}
            <span>{courseName || "课程答疑"}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <small>
              {webSearchAvailable && allowWebSearch ? "课程资料优先；可使用网络补充当前信息" : "仅依据已发布课程资料回答"}
            </small>
            {role === "teacher" ? (
              <span className="student-quota-pill">教师预览（不限额度）</span>
            ) : quota ? (
              <span className={`student-quota-pill ${quotaBlocked ? "exhausted" : ""}`}>
                {quota.emergencyQaPaused
                  ? "答疑已暂停"
                  : `今日剩余 ${quota.dailyRemaining}/${quota.dailyLimit} 次${
                      quota.totalRemaining !== null ? ` · 累计余 ${quota.totalRemaining} 次` : ""
                    }`}
              </span>
            ) : null}
          </div>
        </header>

        {(!modelConfigured || error || citationError) && (
          <div className="qa-banners">
            {!modelConfigured && (
              <div className="student-info-banner">
                当前服务尚未配置答疑大模型（需通过环境变量 <code>STUDENT_MODEL_*</code> 配置），您目前仍可正常浏览与搜索全部课程资料。
              </div>
            )}
            {error && <div className="student-error-banner">{error}</div>}
            {citationError && <div className="student-error-banner" role="status">{citationError}</div>}
          </div>
        )}

        <section
          ref={messageListRef}
          className="message-list"
          aria-live="polite"
          onScroll={(event) => {
            const el = event.currentTarget;
            stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 120;
          }}
        >
          {messages.length === 0 ? (
            <div className="qa-welcome">
              <h1>{courseName ? `你好，准备学习 ${courseName}` : "选择一门课程开始答疑"}</h1>
              <p>我会优先依据当前已发布的课程资料作答，并附上可核查的引用。</p>
              {examples.map((example) => (
                <button key={example} type="button" onClick={() => setInput(example)}>
                  {example}
                </button>
              ))}
            </div>
          ) : (
            messages.map((message) => {
              const isCurrent = streaming && message.id === streamingMessageId;
              return (
                <article className={`chat-message ${message.role}`} key={message.id}>
                  {message.role === "assistant" && (
                    <>
                      {message.steps && message.steps.length > 0 && (
                        <div className="tool-activity" style={{ marginBottom: 8 }}>
                          {message.steps.map((step) => (
                            <div key={step.id} className={`tool-step ${step.status}`}>
                              <span>{step.label}</span>
                              <small style={{ marginLeft: 6, color: "var(--text-muted)" }}>{step.summary}</small>
                            </div>
                          ))}
                        </div>
                      )}
                      {message.process && (
                        <details className="assistant-process" open={isCurrent}>
                          <summary>
                            模型处理过程 <small>非最终回答</small>
                          </summary>
                          <p>{message.process}</p>
                        </details>
                      )}
                    </>
                  )}
                  {message.content &&
                    (message.role === "assistant" ? (
                      <RichMarkdown>{message.content}</RichMarkdown>
                    ) : (
                      <p>{message.content}</p>
                    ))}
                  {message.insufficient && (
                    <p className="insufficient">资料不足：当前可用资料无法支持这个问题。</p>
                  )}
                  {message.citations?.map((citation) => (
                    <button
                      type="button"
                      className="citation"
                      key={
                        citation.type === "knowledge"
                          ? `${citation.path}-${citation.startLine}`
                          : `${citation.sourceId}-${citation.startLine}`
                      }
                      onClick={() => void openCitation(citation, message.citationSourceId)}
                    >
                      {citation.type === "knowledge"
                        ? `${citation.path.split("/").at(-1)} · L${citation.startLine}–L${citation.endLine}`
                        : `${citation.title || new URL(citation.url).hostname} · 网络来源`}
                    </button>
                  ))}
                  {message.stopped && <p className="stopped">已停止，未保存本轮回答，本次不扣减额度。</p>}
                </article>
              );
            })
          )}
        </section>

        <form
          className="chat-composer"
          onSubmit={(event) => {
            event.preventDefault();
            void sendQuestion();
          }}
        >
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            disabled={composerDisabled || streaming}
            placeholder={composerPlaceholder}
            aria-label="课程问题"
            rows={1}
            style={{ overflowY: "hidden" }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                return;
              }
              event.preventDefault();
              if (!composerDisabled && !streaming && input.trim()) void sendQuestion();
            }}
          />
          <label className="web-search-toggle" title={webSearchAvailable ? "开启后可联网检索补充最新资料" : "当前无法使用联网搜索"}>
            <input
              type="checkbox"
              checked={webSearchAvailable && allowWebSearch}
              onChange={(event) => setAllowWebSearch(event.target.checked)}
              disabled={composerDisabled || streaming || !webSearchAvailable}
            />
            {webSearchAvailable ? "联网搜索" : "联网不可用"}
          </label>
          {streaming ? (
            <button type="button" className="stop-button" onClick={() => void stopCurrentRun()}>
              停止生成
            </button>
          ) : (
            <button type="submit" disabled={composerDisabled || !input.trim()}>
              发送
            </button>
          )}
        </form>
      </main>

      {source?.citation.type === "knowledge" && (
        <aside className="source-drawer">
          <button onClick={() => setSource(undefined)} aria-label="关闭原文">
            ×
          </button>
          <h2>{source.citation.path.split("/").at(-1)}</h2>
          <p>
            L{source.citation.startLine}–L{source.citation.endLine}
          </p>
          <div className="source-drawer-body">
            <RichMarkdown components={{ img: ({ alt }) => <>{alt}</>, a: ({ children }) => <>{children}</> }}>
              {source.content}
            </RichMarkdown>
          </div>
        </aside>
      )}
    </div>
  );
}
