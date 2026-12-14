import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { BatchReviewSidebar } from "../components/grading/BatchReviewSidebar.js";
import { BatchReviewWorkspacePane } from "../components/grading/BatchReviewWorkspacePane.js";
import type {
  BatchJob,
  BatchRecord,
  BatchReviewSessionDetail,
  ReviewFilter,
} from "../components/grading/batch-types.js";
import { collectAllEvidenceTargets, type EvidenceJumpTarget } from "../components/grading/grading-result-model.js";
import { useToast } from "../components/ToastProvider.js";
import { apiErrorFromResponse, apiFetch, withJsonHeaders } from "../lib/api.js";
import { navigateWithinApp } from "../lib/app-navigation.js";
import { LatestRequestGate, startSerialPolling } from "../lib/async-state.js";
import { readCourseFromUrl, withCourseQuery } from "../lib/course-context.js";
import { useUnsavedGuard } from "../lib/use-unsaved-guard.js";
import {
  batchExportHref,
  batchReviewHref,
  canConfirmBatchJob,
  canRetryBatchJob,
  sortBatchReviewJobs,
  type BatchReviewSort,
} from "./grading-batch-page-model.js";
import {
  clampBatchReviewReportPercent,
  parseBatchReviewLocation,
  selectBatchReviewSession,
} from "./grading-batch-review-page-model.js";

type ReviewBatch = BatchRecord & { jobs: BatchJob[] };

export function filterBatchReviewJobs(jobs: BatchJob[], filter: ReviewFilter, query: string): BatchJob[] {
  const normalized = query.trim().toLowerCase();
  return jobs.filter((job) => {
    if (filter === "needs_review" && job.reviewStatus !== "needs_review") return false;
    if (filter === "unconfirmed" && job.reviewStatus === "confirmed") return false;
    if (filter === "confirmed" && job.reviewStatus !== "confirmed") return false;
    if (filter === "attention" && !["failed", "waiting_for_teacher", "interrupted"].includes(job.status))
      return false;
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
  const [batch, setBatch] = useState<ReviewBatch>();
  const [detail, setDetail] = useState<BatchReviewSessionDetail>();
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
    const next = await api<ReviewBatch>(`/api/grading/batches/${encodeURIComponent(id)}`);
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
    const next = await api<BatchReviewSessionDetail>(`/api/grading/sessions/${encodeURIComponent(id)}`);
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
    setBatch((current) => (current?.id === batchId ? current : undefined));
    setDetail(undefined);
    if (!batchId) {
      setNotice("缺少批次参数，请从批量批改页进入复核工作台。");
      return;
    }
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
  const nextJob =
    currentIndex >= 0
      ? currentIndex < filteredJobs.length - 1
        ? filteredJobs[currentIndex + 1]
        : undefined
      : filteredJobs[0];

  useEffect(() => {
    if (!batch || batch.id !== batchId || !selectedJob) return;
    if (selectedJob.sessionId !== sessionId) {
      navigateWithinApp(
        withCourseQuery(batchReviewHref(batch.id, selectedJob.sessionId), readCourseFromUrl()),
        true,
      );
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
    if (
      !batch ||
      batch.id !== batchId ||
      !batch.jobs.some(({ status }) => ["pending", "running"].includes(status))
    ) {
      return;
    }
    return startSerialPolling(
      async () => {
        const next = await refreshBatch(batch.id);
        const currentJob = selectBatchReviewSession(next?.jobs ?? [], sessionIdRef.current);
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
    setReportPercent(clampBatchReviewReportPercent(((event.clientX - bounds.left) / bounds.width) * 100));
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
    } finally {
      setBusyAction(undefined);
      setBusy(false);
    }
  };

  const retry = async () => {
    if (!batch || !selectedJob || !canRetryBatchJob(selectedJob)) return;
    const requestBatchId = batch.id;
    const requestSessionId = selectedJob.sessionId;
    setBusy(true);
    setBusyAction("retry");
    try {
      await api(`/api/grading/batches/${requestBatchId}/jobs/${selectedJob.id}/retry`, {
        method: "POST",
        body: "{}",
      });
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
    } finally {
      setBusyAction(undefined);
      setBusy(false);
    }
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
        const [, refreshedBatch] = await Promise.all([
          refreshSession(requestSessionId),
          refreshBatch(requestBatchId),
        ]);
        if (requestSessionId !== sessionIdRef.current || requestBatchId !== batchIdRef.current) return;
        setNotice(`${selectedJob.studentName} 的成绩已正式确认。`);
        if (advanceNext) {
          const nextUnconfirmed =
            refreshedBatch?.jobs.find(
              (job) => job.sessionId !== requestSessionId && job.reviewStatus === "needs_review",
            ) ??
            refreshedBatch?.jobs.find(
              (job) =>
                job.sessionId !== requestSessionId &&
                job.reviewStatus !== "confirmed" &&
                job.resultVersion !== undefined,
            );
          if (nextUnconfirmed) {
            toast.success(
              `已确认 ${selectedJob.studentName}，已自动切换到下一份：${nextUnconfirmed.studentName}。`,
            );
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
    } finally {
      setBusyAction(undefined);
      setBusy(false);
    }
  };

  const result = currentDetail?.confirmed ?? currentDetail?.draft ?? undefined;
  const reasons = result?.result.review.reasons ?? [];
  const allAcknowledged = reasons.every((reason) => acknowledgedReasons.includes(reason));
  const requiresReview = Boolean(currentDetail?.draft?.result.review.requiresReview);
  const noteVisible = requiresReview || showOptionalNote || reviewNote.length > 0;
  const confirmDisabled =
    busy ||
    !selectedJob ||
    !currentDetail?.draft ||
    !canConfirmBatchJob(selectedJob) ||
    (requiresReview && (!reviewNote.trim() || !allAcknowledged));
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
  const attentionCount =
    batch?.jobs.filter((job) => ["failed", "waiting_for_teacher", "interrupted"].includes(job.status)).length ?? 0;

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
    if (filter === "attention" && attentionCount === 0) setFilter("all");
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
      if (
        !editing &&
        event.target instanceof HTMLElement &&
        event.target.closest("input, textarea, select, [contenteditable]")
      ) {
        return;
      }
      const targetJob = event.key === "ArrowLeft" ? prevJob : nextJob;
      if (!targetJob) return;
      event.preventDefault();
      chooseSession(targetJob.sessionId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    busy,
    editing,
    fullscreen,
    pendingConfirmAction,
    batch?.id,
    selectedJob?.sessionId,
    prevJob?.sessionId,
    nextJob?.sessionId,
  ]);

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
    ? withCourseQuery(
        batchExportHref(batch.id, `${batch.assignmentId}:${batch.rubricVersion}`),
        readCourseFromUrl(),
      )
    : undefined;

  return (
    <div className="batch-review-page">
      <header className="workspace-header batch-review-header" inert={fullscreen || Boolean(pendingConfirmAction)}>
        {sidebarCollapsed && (
          <button className="rubric-session-toggle" type="button" onClick={() => setSidebarCollapsed(false)}>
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
          <a className="secondary-link-button" href={withCourseQuery(returnHref, readCourseFromUrl())}>
            返回批量批改
          </a>
        </div>
      </header>
      <div className={`batch-review-layout${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
        <BatchReviewSidebar
          inert={fullscreen || sidebarCollapsed || Boolean(pendingConfirmAction)}
          totalCount={batch?.jobs.length ?? 0}
          filteredJobs={filteredJobs}
          selectedSessionId={selectedJob?.sessionId}
          sortBy={sortBy}
          onChangeSort={setSortBy}
          onCollapse={() => setSidebarCollapsed(true)}
          searchQuery={searchQuery}
          onChangeSearch={setSearchQuery}
          filter={filter}
          onChangeFilter={setFilter}
          needsReviewCount={needsReviewCount}
          confirmedCount={confirmedCount}
          unconfirmedCount={unconfirmedCount}
          attentionCount={attentionCount}
          busy={busy}
          activeJobRef={activeJobRef}
          onSelectSession={chooseSession}
        />
        <section
          className={`batch-review-main${fullscreen ? " is-fullscreen" : ""}`}
          aria-label="批量复核详情"
          inert={Boolean(pendingConfirmAction)}
        >
          {!selectedJob ? (
            <section className="batch-empty">
              <h2>本批次暂无会话</h2>
            </section>
          ) : (
            <>
              <div className="batch-review-student">
                <div>
                  <h2>
                    {selectedJob.studentName}（{selectedJob.studentNumber}）
                  </h2>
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
              <BatchReviewWorkspacePane
                fullscreen={fullscreen}
                splitRef={splitRef}
                reportPercent={reportPercent}
                setReportPercent={setReportPercent}
                startResize={startResize}
                resize={resize}
                rubricVersion={batch?.rubricVersion}
                selectedJob={selectedJob}
                currentDetail={currentDetail}
                loadingSessionDetail={loadingSessionDetail}
                result={result}
                submissionView={submissionView}
                setSubmissionView={setSubmissionView}
                annotationMode={annotationMode}
                setAnnotationMode={setAnnotationMode}
                allEvidenceTargets={allEvidenceTargets}
                activeEvidence={activeEvidence}
                setActiveEvidence={setActiveEvidence}
                editing={editing}
                edited={edited}
                setEdited={setEdited}
                editNote={editNote}
                setEditNote={setEditNote}
                reviewNote={reviewNote}
                setReviewNote={setReviewNote}
                acknowledgedReasons={acknowledgedReasons}
                setAcknowledgedReasons={setAcknowledgedReasons}
                requiresReview={requiresReview}
                noteVisible={noteVisible}
                setShowOptionalNote={setShowOptionalNote}
                focusItemKey={focusItemKey}
                busy={busy}
                busyAction={busyAction}
                confirmDisabled={confirmDisabled}
                confirmBlockHint={confirmBlockHint}
                openEdit={openEdit}
                closeEdit={closeEdit}
                saveEdit={saveEdit}
                retry={retry}
                confirm={confirm}
              />
            </>
          )}
        </section>
      </div>
      <ConfirmDialog
        open={Boolean(pendingConfirmAction)}
        title="放弃未保存的评分修改？"
        description={
          pendingConfirmAction?.type === "exitFullscreen"
            ? "当前正在修改评分结果，退出全屏后尚未保存的改动将会丢失。"
            : "当前正在修改评分结果，切换学生后尚未保存的改动将会丢失。"
        }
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
    </div>
  );
}
