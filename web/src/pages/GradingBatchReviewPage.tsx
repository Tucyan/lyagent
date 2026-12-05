import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { SubmissionMarkdown } from "../components/grading/SubmissionMarkdown.js";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AnnotatedSubmissionViewer } from "../components/grading/AnnotatedSubmissionViewer";
import { OriginalDocumentPreview, supportsOriginalPreview } from "../components/grading/OriginalDocumentPreview";
import { DecisionEditor } from "../components/grading/DecisionPanels";
import {
  GradingResultOverviewStrip,
  GradingResultReviewShell,
} from "../components/grading/GradingResultReviewShell";
import {
  collectAllEvidenceTargets,
  QUICK_EDIT_NOTES,
  QUICK_REVIEW_NOTES,
  type EvidenceJumpTarget,
} from "../components/grading/grading-result-model.js";
import type { RubricValue } from "../components/RubricPreviewEditor.js";
import { useToast } from "../components/ToastProvider";
import { apiErrorFromResponse, withJsonHeaders, apiFetch } from "../lib/api";
import { navigateWithinApp } from "../lib/app-navigation";
import { readCourseFromUrl, withCourseQuery } from "../lib/course-context";
import { LatestRequestGate, startSerialPolling } from "../lib/async-state";
import { useUnsavedGuard } from "../lib/use-unsaved-guard";
import {
  batchExportHref,
  batchReviewHref,
  batchJobStatusLabel,
  canConfirmBatchJob,
  canRetryBatchJob,
  formatBatchConfidence,
  formatBatchScore,
  sortBatchReviewJobs,
  type BatchJobCounts,
  type BatchReviewSort,
} from "./grading-batch-page-model";
import { clampBatchReviewReportPercent, parseBatchReviewLocation, selectBatchReviewSession } from "./grading-batch-review-page-model";

type BatchJob = {
  id: string;
  sessionId: string;
  studentName: string;
  studentNumber: string;
  submissionTitle: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  resultVersion?: number;
  score?: { earned: number; possible: number };
  confidence?: { overall: number; minimum: number; lowCount: number };
  reviewStatus?: "needs_review" | "confirmed";
  confirmationMode?: "auto" | "manual";
  reviewReasons?: string[];
};
type Batch = {
  id: string;
  assignmentId: string;
  rubricVersion: number;
  title: string;
  status: string;
  counts: BatchJobCounts;
  jobs: BatchJob[];
};
type Draft = {
  version: number;
  result: {
    score: { earned: number; possible: number };
    confidence: { overall: number; minimum: number; lowCount?: number; lowConfidenceCount?: number };
    review: { requiresReview: boolean; reasons: string[] };
    decisions: Record<string, unknown>;
  };
};
type SessionDetail = {
  rubric: RubricValue;
  id: string;
  originalFilename?: string;
  originalExtension?: string;
  studentName: string;
  studentNumber: string;
  submissionTitle?: string;
  submissionVersion?: number;
  autoConfirmOverallThreshold?: number;
  autoConfirmMinimumThreshold?: number;
  submission: { markdown: string; locked: boolean } | null;
  draft: Draft | null;
  confirmed: ({ resultHash: string; confirmationMode?: "auto" | "manual" } & Draft) | null;
};

type ReviewFilter = "all" | "needs_review" | "unconfirmed" | "confirmed" | "attention";

export function filterBatchReviewJobs(jobs: BatchJob[], filter: ReviewFilter, query: string): BatchJob[] {
  const normalized = query.trim().toLowerCase();
  return jobs.filter((job) => {
    if (filter === "needs_review" && job.reviewStatus !== "needs_review") return false;
    if (filter === "unconfirmed" && job.reviewStatus === "confirmed") return false;
    if (filter === "confirmed" && job.reviewStatus !== "confirmed") return false;
    if (filter === "attention" && !["failed", "waiting_for_teacher", "interrupted"].includes(job.status)) return false;
    if (!normalized) return true;
    return `${job.studentName} ${job.studentNumber} ${job.submissionTitle}`.toLowerCase().includes(normalized);
  });
}

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response.json() as Promise<T>;
}

export function GradingBatchReviewPage() {
  const toast = useToast();
  const [locationSearch, setLocationSearch] = useState(window.location.search);
  const [{ batchId, sessionId }, setRoute] = useState(() => parseBatchReviewLocation(window.location.search));
  const [batch, setBatch] = useState<Batch>();
  const [detail, setDetail] = useState<SessionDetail>();
  const [notice, setNotice] = useState("正在加载批次复核工作台…");
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<"save" | "retry" | "confirm">();
  const [editing, setEditing] = useState(false);
  const [edited, setEdited] = useState<Record<string, unknown>>({});
  const [editNote, setEditNote] = useState("");
  const [reviewNote, setReviewNote] = useState("");
  const [acknowledgedReasons, setAcknowledgedReasons] = useState<string[]>([]);
  const [reportPercent, setReportPercent] = useState(52);
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [sortBy, setSortBy] = useState<BatchReviewSort>("default");
  const [searchQuery, setSearchQuery] = useState("");
  const [showOptionalNote, setShowOptionalNote] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [annotationMode, setAnnotationMode] = useState(false);
  const [submissionView, setSubmissionView] = useState<"markdown" | "original">("markdown");
  const [activeEvidence, setActiveEvidence] = useState<EvidenceJumpTarget>();
  const [focusItemKey, setFocusItemKey] = useState<string>();
  const [pendingConfirmAction, setPendingConfirmAction] = useState<
    { type: "switch"; sessionId: string } | { type: "exitFullscreen" }
  >();
  const splitRef = useRef<HTMLDivElement>(null);
  const activeJobRef = useRef<HTMLButtonElement | null>(null);
  const batchGate = useRef(new LatestRequestGate());
  const sessionGate = useRef(new LatestRequestGate());
  const batchIdRef = useRef(batchId);
  const sessionIdRef = useRef(sessionId);
  batchIdRef.current = batchId;
  sessionIdRef.current = sessionId;

  useUnsavedGuard(editing);

  useEffect(() => {
    const updateRoute = () => {
      const nextRoute = parseBatchReviewLocation(window.location.search);
      if (nextRoute.batchId !== batchIdRef.current) {
        batchIdRef.current = nextRoute.batchId;
        batchGate.current.invalidate();
        setBatch(undefined);
      }
      if (nextRoute.sessionId !== sessionIdRef.current) {
        sessionIdRef.current = nextRoute.sessionId;
        sessionGate.current.invalidate();
        setDetail(undefined);
      }
      setLocationSearch(window.location.search);
      setRoute(nextRoute);
    };
    window.addEventListener("popstate", updateRoute);
    return () => window.removeEventListener("popstate", updateRoute);
  }, []);

  const refreshBatch = async (id = batchId) => {
    const lease = batchGate.current.begin();
    if (!id) return undefined;
    const next = await api<Batch>(`/api/grading/batches/${encodeURIComponent(id)}`);
    if (!lease.isCurrent() || id !== batchIdRef.current) return undefined;
    setBatch(next);
    return next;
  };
  const refreshSession = async (id = sessionId) => {
    const lease = sessionGate.current.begin();
    if (!id) {
      if (lease.isCurrent()) setDetail(undefined);
      return undefined;
    }
    const next = await api<SessionDetail>(`/api/grading/sessions/${encodeURIComponent(id)}`);
    if (!lease.isCurrent() || id !== sessionIdRef.current) return undefined;
    setDetail((prev) => {
      if (prev?.id !== next.id) setSubmissionView("markdown");
      return next;
    });
    return next;
  };

  useEffect(() => {
    batchGate.current.invalidate();
    sessionGate.current.invalidate();
    setBatch((current) => current?.id === batchId ? current : undefined);
    setDetail(undefined);
    if (!batchId) { setNotice("缺少批次参数，请从批量批改页进入复核工作台。"); return; }
    void refreshBatch(batchId).catch((error) => {
      if (batchId === batchIdRef.current) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    });
  }, [batchId]);

  const selectedJob = useMemo(
    () => selectBatchReviewSession(batch?.jobs ?? [], sessionId),
    [batch, sessionId, locationSearch],
  );
  const currentDetail = detail?.id === selectedJob?.sessionId ? detail : undefined;
  const loadingSessionDetail = Boolean(selectedJob && !currentDetail);
  const filteredJobs = useMemo(
    () => sortBatchReviewJobs(filterBatchReviewJobs(batch?.jobs ?? [], filter, searchQuery), sortBy),
    [batch?.jobs, filter, searchQuery, sortBy],
  );
  const currentIndex = filteredJobs.findIndex((job) => job.sessionId === selectedJob?.sessionId);
  useEffect(() => {
    activeJobRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedJob?.sessionId, filteredJobs.length, sortBy]);
  const prevJob = currentIndex > 0 ? filteredJobs[currentIndex - 1] : undefined;
  const nextJob = currentIndex >= 0
    ? (currentIndex < filteredJobs.length - 1 ? filteredJobs[currentIndex + 1] : undefined)
    : filteredJobs[0];

  useEffect(() => {
    if (!batch || batch.id !== batchId || !selectedJob) return;
    if (selectedJob.sessionId !== sessionId) {
      navigateWithinApp(withCourseQuery(batchReviewHref(batch.id, selectedJob.sessionId), readCourseFromUrl()), true);
      return;
    }
    if (detail?.id !== selectedJob.sessionId) setDetail(undefined);
    void refreshSession(selectedJob.sessionId)
      .then((next) => {
        if (next) setNotice("先预览报告与评分概览；点击「进入复核」开启全屏双栏对照、修订或确认成绩。");
      })
      .catch((error) => {
        if (selectedJob.sessionId === sessionIdRef.current) {
          setNotice((error as Error).message);
          toast.fromError(error);
        }
      });
  }, [batch?.id, selectedJob?.sessionId, sessionId]);

  useEffect(() => {
    const current = detail?.draft ?? detail?.confirmed;
    if (current) setEdited(structuredClone(current.result.decisions));
    setEditing(false);
    setEditNote("");
    setReviewNote("");
    setAcknowledgedReasons([]);
    setShowOptionalNote(false);
    setActiveEvidence(undefined);
    setFocusItemKey(undefined);
  }, [detail?.id, detail?.draft?.version, detail?.confirmed?.version]);

  useEffect(() => {
    if (!batch || batch.id !== batchId || !batch.jobs.some(({ status }) => ["pending", "running"].includes(status))) return;
    return startSerialPolling(
      async () => {
        const next = await refreshBatch(batch.id);
        const currentJob = selectBatchReviewSession(
          next?.jobs ?? [],
          sessionIdRef.current,
        );
        if (currentJob) await refreshSession(currentJob.sessionId);
      },
      {
        intervalMs: 900,
        onError: (error) => setNotice((error as Error).message),
      },
    );
  }, [batch?.id, batch?.jobs.map(({ status }) => status).join(",")]);

  const performSwitchSession = (nextSessionId: string) => {
    if (!batch || nextSessionId === selectedJob?.sessionId) return;
    sessionIdRef.current = nextSessionId;
    sessionGate.current.invalidate();
    setDetail(undefined);
    navigateWithinApp(withCourseQuery(batchReviewHref(batch.id, nextSessionId), readCourseFromUrl()));
  };
  const chooseSession = (nextSessionId: string) => {
    if (busy || !batch || nextSessionId === selectedJob?.sessionId) return;
    if (editing) {
      setPendingConfirmAction({ type: "switch", sessionId: nextSessionId });
      return;
    }
    performSwitchSession(nextSessionId);
  };
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !splitRef.current) return;
    const bounds = splitRef.current.getBoundingClientRect();
    setReportPercent(clampBatchReviewReportPercent((event.clientX - bounds.left) / bounds.width * 100));
  };
  const saveEdit = async () => {
    if (busy || !currentDetail?.draft || !editNote.trim()) return;
    const requestBatchId = batch?.id;
    const requestSessionId = currentDetail.id;
    setBusy(true);
    setBusyAction("save");
    try {
      await api(`/api/grading/sessions/${currentDetail.id}/draft`, {
        method: "PUT",
        body: JSON.stringify({ expectedVersion: currentDetail.draft.version, draft: edited, note: editNote }),
      });
      if (requestSessionId === sessionIdRef.current && requestBatchId === batchIdRef.current) {
        await Promise.all([refreshSession(requestSessionId), requestBatchId && refreshBatch(requestBatchId)]);
        if (requestSessionId !== sessionIdRef.current || requestBatchId !== batchIdRef.current) return;
        setNotice("评分修改已保存并重新计算总分与置信度。正式成绩尚未确认。");
        toast.success("评分修改已保存并重算总分；核对无误后请点击确认。");
      }
    } catch (error) {
      if (requestSessionId === sessionIdRef.current) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    }
    finally { setBusyAction(undefined); setBusy(false); }
  };
  const retry = async () => {
    if (!batch || !selectedJob || !canRetryBatchJob(selectedJob)) return;
    const requestBatchId = batch.id;
    const requestSessionId = selectedJob.sessionId;
    setBusy(true);
    setBusyAction("retry");
    try {
      await api(`/api/grading/batches/${requestBatchId}/jobs/${selectedJob.id}/retry`, { method: "POST", body: "{}" });
      if (requestBatchId === batchIdRef.current && requestSessionId === sessionIdRef.current) {
        await refreshBatch(requestBatchId);
        if (requestSessionId !== sessionIdRef.current || requestBatchId !== batchIdRef.current) return;
        setNotice(`${selectedJob.studentName} 已重新进入批改队列。`);
        toast.info(`${selectedJob.studentName} 已重新进入批改队列。`);
      }
    } catch (error) {
      if (requestSessionId === sessionIdRef.current) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    }
    finally { setBusyAction(undefined); setBusy(false); }
  };
  const confirm = async (advanceNext = false) => {
    if (!batch || !selectedJob || !currentDetail?.draft || !canConfirmBatchJob(selectedJob)) return;
    const requestBatchId = batch.id;
    const requestSessionId = currentDetail.id;
    const reasons = currentDetail.draft.result.review.reasons;
    const allAcknowledged = reasons.every((reason) => acknowledgedReasons.includes(reason));
    if (currentDetail.draft.result.review.requiresReview && (!reviewNote.trim() || !allAcknowledged)) return;
    setBusy(true);
    setBusyAction("confirm");
    try {
      await api(`/api/grading/batches/${requestBatchId}/jobs/${selectedJob.id}/confirm`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion: currentDetail.draft.version, reviewNote, acknowledgedReasons }),
      });
      if (requestBatchId === batchIdRef.current && requestSessionId === sessionIdRef.current) {
        const [, refreshedBatch] = await Promise.all([refreshSession(requestSessionId), refreshBatch(requestBatchId)]);
        if (requestSessionId !== sessionIdRef.current || requestBatchId !== batchIdRef.current) return;
        setNotice(`${selectedJob.studentName} 的成绩已正式确认。`);
        if (advanceNext) {
          const nextUnconfirmed = refreshedBatch?.jobs.find((job) => job.sessionId !== requestSessionId && job.reviewStatus === "needs_review")
            ?? refreshedBatch?.jobs.find((job) => job.sessionId !== requestSessionId && job.reviewStatus !== "confirmed" && job.resultVersion !== undefined);
          if (nextUnconfirmed) {
            toast.success(`已确认 ${selectedJob.studentName}，已自动切换到下一份：${nextUnconfirmed.studentName}。`);
            performSwitchSession(nextUnconfirmed.sessionId);
          } else {
            toast.success(`已确认 ${selectedJob.studentName}，当前批次已无待复核作业。`);
          }
        } else {
          toast.success(`${selectedJob.studentName} 的成绩已正式确认。`);
        }
      }
    } catch (error) {
      if (requestSessionId === sessionIdRef.current) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    }
    finally { setBusyAction(undefined); setBusy(false); }
  };

  const result = currentDetail?.confirmed ?? currentDetail?.draft;
  const reasons = result?.result.review.reasons ?? [];
  const allAcknowledged = reasons.every((reason) => acknowledgedReasons.includes(reason));
  const requiresReview = Boolean(currentDetail?.draft?.result.review.requiresReview);
  const noteVisible = requiresReview || showOptionalNote || reviewNote.length > 0;
  const confirmDisabled = busy || !selectedJob || !currentDetail?.draft || !canConfirmBatchJob(selectedJob)
    || (requiresReview && (!reviewNote.trim() || !allAcknowledged));
  const confirmBlockHint = !currentDetail?.draft
    ? undefined
    : requiresReview && !allAcknowledged && !reviewNote.trim()
      ? "请先勾选上方全部复核原因，并填写复核备注后即可确认"
      : requiresReview && !allAcknowledged
        ? "请先勾选上方全部复核原因后即可确认"
        : requiresReview && !reviewNote.trim()
          ? "请填写复核备注后即可确认"
          : undefined;
  const needsReviewCount = batch?.jobs.filter((job) => job.reviewStatus === "needs_review").length ?? 0;
  const confirmedCount = batch?.jobs.filter((job) => job.reviewStatus === "confirmed").length ?? 0;
  const unconfirmedCount = batch?.jobs.filter((job) => job.reviewStatus !== "confirmed").length ?? 0;
  const attentionCount = batch?.jobs.filter((job) => ["failed", "waiting_for_teacher", "interrupted"].includes(job.status)).length ?? 0;

  const openEdit = (itemKey?: string) => {
    if (busy || !currentDetail?.draft) return;
    setEdited(structuredClone(currentDetail.draft.result.decisions));
    setEditNote("");
    setFocusItemKey(itemKey);
    setEditing(true);
  };
  const closeEdit = () => {
    setEditing(false);
    setFocusItemKey(undefined);
    setEditNote("");
    const current = currentDetail?.draft ?? currentDetail?.confirmed;
    if (current) setEdited(structuredClone(current.result.decisions));
  };
  const closeFullscreen = () => {
    setFullscreen(false);
    setAnnotationMode(false);
    setActiveEvidence(undefined);
  };
  const requestCloseFullscreen = () => {
    if (busy) return;
    if (editing) {
      setPendingConfirmAction({ type: "exitFullscreen" });
      return;
    }
    closeFullscreen();
  };

  useEffect(() => {
    if (filter === "attention" && attentionCount === 0) {
      setFilter("all");
    }
  }, [filter, attentionCount]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && fullscreen && !pendingConfirmAction) {
        event.preventDefault();
        requestCloseFullscreen();
        return;
      }
      if (!event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      if (fullscreen) event.preventDefault();
      if (busy || pendingConfirmAction) return;
      if (!editing && event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable]")) return;
      const targetJob = event.key === "ArrowLeft" ? prevJob : nextJob;
      if (!targetJob) return;
      event.preventDefault();
      chooseSession(targetJob.sessionId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, editing, fullscreen, pendingConfirmAction, batch?.id, selectedJob?.sessionId, prevJob?.sessionId, nextJob?.sessionId]);

  const totalBatchJobs = batch?.jobs.length ?? 0;
  const confirmedPercent = totalBatchJobs > 0 ? Math.round((confirmedCount / totalBatchJobs) * 100) : 0;
  const allEvidenceTargets = useMemo(
    () => (result ? collectAllEvidenceTargets(result.result.decisions, currentDetail?.rubric) : []),
    [result, currentDetail?.rubric],
  );

  const returnParams = new URLSearchParams();
  if (batch) {
    returnParams.set("batch", batch.id);
    returnParams.set("rubric", `${batch.assignmentId}:${batch.rubricVersion}`);
  }
  const returnHref = batch ? `/grading/batches?${returnParams}` : "/grading/batches";
  const exportHref = batch
    ? withCourseQuery(batchExportHref(batch.id, `${batch.assignmentId}:${batch.rubricVersion}`), readCourseFromUrl())
    : undefined;
  return <div className="batch-review-page">
    <header className="workspace-header batch-review-header" inert={fullscreen || Boolean(pendingConfirmAction)}>
      {sidebarCollapsed && (
        <button
          className="rubric-session-toggle"
          type="button"
          onClick={() => setSidebarCollapsed(false)}
        >
          展开会话
        </button>
      )}
      <div className="batch-header-title">
        <h1 title={batch?.title ?? "批次复核"}>{batch?.title ?? "批次复核"}</h1>
        {notice && <span className="batch-header-notice">{notice}</span>}
      </div>
      <div className="batch-review-header-tools">
        {exportHref && (
          <a className="grading-export-header-button" href={exportHref}>
            导出成绩
          </a>
        )}
        <a className="secondary-link-button" href={withCourseQuery(returnHref, readCourseFromUrl())}>返回批量批改</a>
      </div>
    </header>
    <div className={`batch-review-layout${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <aside className="batch-review-sidebar" inert={fullscreen || sidebarCollapsed || Boolean(pendingConfirmAction)}>
        <div className="batch-review-sidebar-tools">
          <div className="batch-review-sidebar-head">
            <h2>本批次会话（{filteredJobs.length}/{batch?.jobs.length ?? 0}）</h2>
            <div className="batch-review-sidebar-head-actions">
              <select
                className="batch-review-sort-select"
                aria-label="队列排序"
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as BatchReviewSort)}
              >
                <option value="default">默认顺序</option>
                <option value="confidence_asc">低置信度优先</option>
                <option value="score_asc">低得分率优先</option>
              </select>
              <button
                className="rubric-pane-collapse"
                type="button"
                onClick={() => setSidebarCollapsed(true)}
                aria-label="收起本批次会话列表"
                title="收起会话列表"
              >
                «
              </button>
            </div>
          </div>
          <input type="search" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="搜索姓名或学号…" aria-label="搜索学生" />
          <div className="batch-review-filters" role="tablist" aria-label="筛选会话状态">
            <button type="button" className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>全部 ({batch?.jobs.length ?? 0})</button>
            <button type="button" className={filter === "needs_review" ? "active" : ""} onClick={() => setFilter("needs_review")}>待复核 {needsReviewCount > 0 ? `(${needsReviewCount})` : ""}</button>
            <button type="button" className={filter === "confirmed" ? "active" : ""} onClick={() => setFilter("confirmed")}>已确认 ({confirmedCount})</button>
            {unconfirmedCount !== needsReviewCount && (
              <button type="button" className={filter === "unconfirmed" ? "active" : ""} onClick={() => setFilter("unconfirmed")}>未确认 ({unconfirmedCount})</button>
            )}
            {attentionCount > 0 && <button type="button" className={filter === "attention" ? "active" : ""} onClick={() => setFilter("attention")}>异常 ({attentionCount})</button>}
          </div>
        </div>
        <nav>{filteredJobs.length === 0 ? <div className="sidebar-empty-hint"><p className="muted">当前筛选条件下没有匹配的作业</p>{(filter !== "all" || searchQuery.trim()) && <button type="button" className="sidebar-clear-filter" onClick={() => { setFilter("all"); setSearchQuery(""); }}>清除筛选</button>}</div> : filteredJobs.map((job) => {
          const isActive = job.sessionId === selectedJob?.sessionId;
          const isLowConfidence = typeof job.confidence?.overall === "number" && job.confidence.overall < 0.75;
          return (
            <button
              ref={isActive ? activeJobRef : undefined}
              className={`${isActive ? "active" : ""} ${isLowConfidence ? "is-low-confidence" : ""}`.trim()}
              key={job.id}
              type="button"
              disabled={busy}
              onClick={() => chooseSession(job.sessionId)}
            >
              <div className="batch-review-row-top">
                <strong>{job.studentName}</strong>
                <small>{job.studentNumber}</small>
                <span className={`batch-review-mini-badge ${job.reviewStatus === "confirmed" ? (job.confirmationMode === "auto" ? "is-confirmed is-auto-confirmed" : "is-confirmed") : isLowConfidence ? "is-warn" : ""}`}>
                  {batchJobStatusLabel(job)}
                </span>
              </div>
              <div className="batch-review-row-sub">
                <span>得分 {formatBatchScore(job)}</span>
                <span className={isLowConfidence ? "is-low-confidence-text" : ""}>置信度 {formatBatchConfidence(job)}</span>
              </div>
            </button>
          );
        })}</nav>
      </aside>
      <section className={`batch-review-main${fullscreen ? " is-fullscreen" : ""}`} aria-label="批量复核详情" inert={Boolean(pendingConfirmAction)}>
        {!selectedJob ? <section className="batch-empty"><h2>本批次暂无会话</h2></section> : <>
          <div className="batch-review-student">
            <div>
              <h2>{selectedJob.studentName}（{selectedJob.studentNumber}）</h2>
              <p>{selectedJob.submissionTitle}</p>
            </div>
            <div className="batch-review-student-actions">
              <div className="batch-review-progress" aria-label="批次复核进度">
                <span>
                  已确认 {confirmedCount}/{totalBatchJobs} 份
                  {needsReviewCount > 0 ? ` · 待复核 ${needsReviewCount} 份` : ""}
                </span>
                <div className="batch-review-progress-track">
                  <div className="batch-review-progress-fill" style={{ width: `${confirmedPercent}%` }} />
                </div>
              </div>
              <button
                type="button"
                title="快捷键：Alt + ←"
                disabled={busy || !prevJob}
                onClick={() => prevJob && chooseSession(prevJob.sessionId)}
              >
                上一份
              </button>
              <button
                type="button"
                title="快捷键：Alt + →"
                disabled={busy || !nextJob}
                onClick={() => nextJob && chooseSession(nextJob.sessionId)}
              >
                下一份
              </button>
              {fullscreen ? (
                <>
                  <button
                    type="button"
                    className={!annotationMode ? "active" : ""}
                    onClick={() => {
                      setAnnotationMode(false);
                      setActiveEvidence(undefined);
                    }}
                  >
                    双栏对照
                  </button>
                  <button
                    type="button"
                    className={annotationMode ? "active" : ""}
                    onClick={() => setAnnotationMode(true)}
                  >
                    批注模式
                  </button>
                  <button type="button" onClick={requestCloseFullscreen} disabled={busy}>
                    退出全屏
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="primary-button"
                  disabled={loadingSessionDetail || !result}
                  title={!result ? "尚无评分结果可复核" : "打开全屏双栏复核工作台"}
                  onClick={() => {
                    setAnnotationMode(false);
                    setFullscreen(true);
                  }}
                >
                  进入复核
                </button>
              )}
            </div>
          </div>
          {fullscreen ? (
          <div className="batch-review-split" ref={splitRef} style={{ gridTemplateColumns: `${reportPercent}fr 8px ${100 - reportPercent}fr` }}>
            <section className="batch-review-report">
              <header className="batch-review-report-header">
                <div className="batch-review-pane-heading">
                  <h3>{submissionView === "original" ? "学生报告（原件预览）" : annotationMode ? "学生报告（批注视图）" : "学生报告"}</h3>
                  {currentDetail?.submission && (
                    <span className="batch-review-pane-meta">提交版本 {currentDetail.submissionVersion ?? 1}</span>
                  )}
                </div>
                <div className="batch-review-report-actions">
                  {currentDetail?.submission && supportsOriginalPreview(currentDetail.originalExtension) && (
                    <div className="submission-view-tabs" role="tablist" aria-label="报告展示方式">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={submissionView === "markdown"}
                        className={submissionView === "markdown" ? "active" : ""}
                        onClick={() => setSubmissionView("markdown")}
                      >
                        批注对照
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={submissionView === "original"}
                        className={submissionView === "original" ? "active" : ""}
                        onClick={() => setSubmissionView("original")}
                      >
                        原件预览
                      </button>
                    </div>
                  )}
                  {currentDetail?.submission && (
                    <a
                      className="button-link"
                      href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/original`}
                      download
                    >
                      下载原始文件
                    </a>
                  )}
                  {submissionView !== "original" && (
                    <button
                      type="button"
                      className={annotationMode ? "active" : ""}
                      onClick={() => {
                        setAnnotationMode((value) => {
                          if (value) setActiveEvidence(undefined);
                          return !value;
                        });
                      }}
                    >
                      {annotationMode ? "退出批注" : "批注模式"}
                    </button>
                  )}
                </div>
              </header>
              <div className="batch-review-report-body">
                {currentDetail?.submission ? (
                  submissionView === "original" && supportsOriginalPreview(currentDetail.originalExtension) ? (
                    <OriginalDocumentPreview
                      sessionId={currentDetail.id}
                      originalFilename={currentDetail.originalFilename}
                      originalExtension={currentDetail.originalExtension}
                    />
                  ) : annotationMode ? (
                    <AnnotatedSubmissionViewer
                      sessionId={currentDetail.id}
                      markdown={currentDetail.submission.markdown}
                      decisions={result?.result.decisions}
                      allTargets={allEvidenceTargets}
                      activeTarget={activeEvidence}
                      onSelectTarget={(payload) => {
                        setActiveEvidence((prev) => ({ ...payload, nonce: (prev?.nonce ?? 0) + 1 }));
                      }}
                      onClearTarget={() => setActiveEvidence(undefined)}
                    />
                  ) : (
                    <SubmissionMarkdown sessionId={currentDetail.id}>
                      {currentDetail.submission.markdown}
                    </SubmissionMarkdown>
                  )
                ) : <p className="muted">正在加载报告或报告尚未准备完成…</p>}
              </div>
            </section>
            <div className="batch-review-resizer" role="separator" aria-label="调整报告与评分结果宽度" aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={Math.round(reportPercent)} tabIndex={0} onPointerDown={startResize} onPointerMove={resize} onKeyDown={(event) => { if (["ArrowLeft", "ArrowRight"].includes(event.key)) { event.preventDefault(); setReportPercent((value) => clampBatchReviewReportPercent(value + (event.key === "ArrowLeft" ? -2 : 2))); } }} />
            <section className="batch-review-result">
              <header>
                <div className="batch-review-pane-heading">
                  <h3>评分结果与复核</h3>
                  {batch && <span className="batch-review-pane-meta">评分标准 v{batch.rubricVersion}</span>}
                </div>
              </header>
              <div className="batch-review-result-body">
              {loadingSessionDetail ? <p className="muted">正在加载学生评分详情…</p> : !result ? <p className="muted">尚无评分结果。</p> : (
                <GradingResultReviewShell
                  key={currentDetail?.id ?? selectedJob.sessionId}
                  mode="batch"
                  sessionId={currentDetail?.id ?? selectedJob.sessionId}
                  result={result.result}
                  rubric={currentDetail?.rubric}
                  confirmed={Boolean(currentDetail?.confirmed)}
                  confirmationMode={currentDetail?.confirmed?.confirmationMode}
                  autoConfirmOverallThreshold={currentDetail?.autoConfirmOverallThreshold}
                  autoConfirmMinimumThreshold={currentDetail?.autoConfirmMinimumThreshold}
                  editing={Boolean(editing && currentDetail?.draft)}
                  saving={busyAction === "save"}
                  acknowledgedReasons={acknowledgedReasons}
                  onChangeAcknowledgedReasons={setAcknowledgedReasons}
                  showHeader={true}
                  annotationMode={annotationMode}
                  activeEvidenceKey={activeEvidence?.key}
                  onSelectEvidence={(payload) => {
                    setSubmissionView("markdown");
                    setAnnotationMode(true);
                    setActiveEvidence((prev) => ({ ...payload, nonce: (prev?.nonce ?? 0) + 1 }));
                  }}
                  onEditItem={currentDetail?.draft && !currentDetail.confirmed && !busy ? (itemKey) => {
                    openEdit(itemKey);
                  } : undefined}
                  confirmedSection={currentDetail?.confirmed ? (
                    <section className={`confirmed-badge${currentDetail.confirmed.confirmationMode === "auto" ? " is-auto-confirmed" : ""}`}>
                      <div className="confirmed-badge-row">
                        <p title={`防篡改校验摘要：${currentDetail.confirmed.resultHash}`}>
                          {currentDetail.confirmed.confirmationMode === "auto"
                            ? `成绩已自动确认（整体置信度 ≥ ${Math.round((currentDetail.autoConfirmOverallThreshold ?? 0.85) * 100)}%）`
                            : "成绩已人工确认，复核记录已保存"}
                        </p>
                        <div className="preview-actions">
                          <a href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/export.json`} download>
                            导出 JSON
                          </a>
                          <a href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/export.md`} download>
                            导出 Markdown
                          </a>
                          <a href={withCourseQuery(`/grading?session=${currentDetail.id}`, readCourseFromUrl())}>
                            前往单份页面修订
                          </a>
                        </div>
                      </div>
                    </section>
                  ) : undefined}
                  reviewActions={currentDetail?.draft && !currentDetail.confirmed ? (
                    <div className="batch-review-top-actions">
                      {noteVisible ? (
                        <>
                          <label className="batch-review-note">
                            复核备注{requiresReview ? "（必填）" : "（可选）"}
                            <textarea
                              value={reviewNote}
                              onChange={(event) => setReviewNote(event.target.value)}
                              placeholder={requiresReview ? "请说明核对结果与确认依据…" : "可选：补充复核说明"}
                            />
                          </label>
                          <div className="grading-quick-note-chips" aria-label="常用复核备注快捷填入">
                            {QUICK_REVIEW_NOTES.map((preset) => (
                              <button
                                type="button"
                                key={preset}
                                onClick={() => setReviewNote(preset)}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                        </>
                      ) : null}
                      <div className="batch-review-top-buttons">
                        <button type="button" disabled={busy} onClick={() => openEdit()}>修改评分结果</button>
                        {!noteVisible && (
                          <button
                            type="button"
                            className="text-button grading-optional-note-toggle"
                            onClick={() => setShowOptionalNote(true)}
                          >
                            + 添加复核备注（可选）
                          </button>
                        )}
                      </div>
                    </div>
                  ) : undefined}
                  editorSection={editing && currentDetail?.draft ? (
                    <>
                      <DecisionEditor
                        decisions={edited}
                        rubric={currentDetail.rubric}
                        baselineScore={result.result.score.earned}
                        focusItemKey={focusItemKey}
                        onChange={setEdited}
                      />
                      <section className="batch-review-edit-actions">
                        <label>
                          修改备注（必填）
                          <textarea
                            value={editNote}
                            onChange={(event) => setEditNote(event.target.value)}
                            placeholder="简述人工调整分数的原因…"
                          />
                        </label>
                        <div className="grading-quick-note-chips" aria-label="常用修订备注快捷填入">
                          {QUICK_EDIT_NOTES.map((preset) => (
                            <button
                              type="button"
                              key={preset}
                              onClick={() => setEditNote(preset)}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                        <div>
                          <button type="button" onClick={closeEdit}>取消修改</button>
                          <button
                            className="primary-button"
                            type="button"
                            disabled={busy || !editNote.trim()}
                            onClick={() => void saveEdit()}
                          >
                            {busyAction === "save" ? "保存中…" : "保存修改"}
                          </button>
                        </div>
                      </section>
                    </>
                  ) : undefined}
                />
              )}
              </div>
              {!currentDetail?.confirmed && !loadingSessionDetail && !editing && <footer>
                {confirmBlockHint && <span className="inline-requirement-hint">{confirmBlockHint}</span>}
                <div className="batch-review-footer-buttons">
                  <button type="button" disabled={busy || !selectedJob || !canRetryBatchJob(selectedJob)} onClick={() => void retry()}>{busyAction === "retry" ? "重试中…" : "重试"}</button>
                  <button type="button" disabled={confirmDisabled} onClick={() => void confirm(false)}>{busyAction === "confirm" ? "确认中…" : "确认"}</button>
                  <button className="primary-button" type="button" disabled={confirmDisabled} onClick={() => void confirm(true)}>{busyAction === "confirm" ? "确认中…" : "确认并继续下一份"}</button>
                </div>
              </footer>}
            </section>
          </div>
          ) : (
          <div className="batch-review-overview">
            {loadingSessionDetail ? (
              <section className="grading-overview-strip is-loading" aria-label="评分概览">
                <span className="muted">正在加载学生评分详情…</span>
              </section>
            ) : !result ? (
              <section className="grading-overview-strip is-empty" aria-label="评分概览">
                <div className="grading-overview-strip-main">
                  <span className="muted">尚无评分结果，可重试任务或在批改完成后进入复核。</span>
                  {canRetryBatchJob(selectedJob) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void retry()}
                    >
                      {busyAction === "retry" ? "重试中…" : "重试批改"}
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <GradingResultOverviewStrip
                mode="batch"
                sessionId={currentDetail?.id ?? selectedJob.sessionId}
                result={result.result}
                confirmed={Boolean(currentDetail?.confirmed)}
                confirmationMode={currentDetail?.confirmed?.confirmationMode}
                autoConfirmOverallThreshold={currentDetail?.autoConfirmOverallThreshold}
                autoConfirmMinimumThreshold={currentDetail?.autoConfirmMinimumThreshold}
                extraActions={currentDetail?.confirmed ? (
                  <a href={withCourseQuery(`/grading?session=${currentDetail.id}`, readCourseFromUrl())}>
                    前往单份页面修订
                  </a>
                ) : undefined}
              />
            )}
            <section className="batch-review-report is-overview">
              <header className="batch-review-report-header">
                <div className="batch-review-pane-heading">
                  <h3>{submissionView === "original" ? "学生报告（原件预览）" : "学生报告"}</h3>
                  {currentDetail?.submission && (
                    <span className="batch-review-pane-meta">提交版本 {currentDetail.submissionVersion ?? 1}</span>
                  )}
                </div>
                <div className="batch-review-report-actions">
                  {currentDetail?.submission && supportsOriginalPreview(currentDetail.originalExtension) && (
                    <div className="submission-view-tabs" role="tablist" aria-label="报告展示方式">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={submissionView === "markdown"}
                        className={submissionView === "markdown" ? "active" : ""}
                        onClick={() => setSubmissionView("markdown")}
                      >
                        文本预览
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={submissionView === "original"}
                        className={submissionView === "original" ? "active" : ""}
                        onClick={() => setSubmissionView("original")}
                      >
                        原件预览
                      </button>
                    </div>
                  )}
                  {currentDetail?.submission && (
                    <a
                      className="button-link"
                      href={`/api/grading/sessions/${encodeURIComponent(currentDetail.id)}/original`}
                      download
                    >
                      下载原始文件
                    </a>
                  )}
                </div>
              </header>
              <div className="batch-review-report-body">
                {currentDetail?.submission ? (
                  submissionView === "original" && supportsOriginalPreview(currentDetail.originalExtension) ? (
                    <OriginalDocumentPreview
                      sessionId={currentDetail.id}
                      originalFilename={currentDetail.originalFilename}
                      originalExtension={currentDetail.originalExtension}
                    />
                  ) : (
                    <SubmissionMarkdown sessionId={currentDetail.id}>
                      {currentDetail.submission.markdown}
                    </SubmissionMarkdown>
                  )
                ) : <p className="muted">正在加载报告或报告尚未准备完成…</p>}
              </div>
            </section>
          </div>
          )}
        </>}
      </section>
    </div>
    <ConfirmDialog
      open={Boolean(pendingConfirmAction)}
      title="放弃未保存的评分修改？"
      description={pendingConfirmAction?.type === "exitFullscreen"
        ? "当前正在修改评分结果，退出全屏后尚未保存的改动将会丢失。"
        : "当前正在修改评分结果，切换学生后尚未保存的改动将会丢失。"}
      confirmLabel={pendingConfirmAction?.type === "exitFullscreen" ? "放弃并退出" : "放弃并切换"}
      tone="danger"
      onConfirm={() => {
        const action = pendingConfirmAction;
        setPendingConfirmAction(undefined);
        closeEdit();
        if (action?.type === "switch") performSwitchSession(action.sessionId);
        else if (action?.type === "exitFullscreen") closeFullscreen();
      }}
      onCancel={() => setPendingConfirmAction(undefined)}
    />
  </div>;
}
