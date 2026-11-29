import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog";
import { ConverterUploadNotice } from "../components/ConverterUploadNotice";
import { useToast } from "../components/ToastProvider";
import { apiErrorFromResponse, withJsonHeaders, apiFetch, userErrorMessage } from "../lib/api";
import { LatestRequestGate, startSerialPolling } from "../lib/async-state";
import { COURSE_CHANGED_EVENT, readCourseFromUrl, resolveActiveCourseId, withCourseQuery } from "../lib/course-context";
import {
  batchActions,
  batchExportHref,
  batchJobStatusTone,
  batchProgress,
  batchReviewHref,
  batchStatusLabel,
  batchJobStatusLabel,
  batchUploadItemStatusLabel,
  applyUploadDraftResponse,
  canCommitBatchUpload,
  canConfirmFromBatchList,
  canRetryBatchJob,
  completeCommittedUploadDraftRestore,
  countBatchDetailJobsByFilter,
  filterBatchDetailJobs,
  formatBatchConfidence,
  formatBatchScore,
  selectedBatchConfirmItems,
  shouldPollBatch,
  shouldPollBatchUpload,
  UploadDraftRequestTracker,
  type BatchDetailJobFilter,
  type BatchJobCounts,
} from "./grading-batch-page-model";
import { pickPreferredExportRubric } from "./grading-export-page-model";
import { buildAssetManifest } from "./grading-page-model";

type FrozenRubric = {
  assignmentId: string;
  courseId?: string;
  title: string;
  version: number;
  sessionCount?: number;
  confirmedCount?: number;
};
type BatchJob = {
  id: string; sessionId: string; studentName: string; studentNumber: string;
  submissionTitle: string; status: string; attemptCount: number; maxAttempts: number;
  lastErrorCode?: string; question?: string; resultVersion?: number;
  score?: { earned: number; possible: number };
  confidence?: { overall: number; minimum: number; lowCount: number };
  reviewStatus?: "needs_review" | "confirmed"; confirmationMode?: "auto" | "manual"; requiresReview?: boolean; reviewReasons?: string[];
};
type Batch = {
  id: string; title: string; assignmentId: string; rubricVersion: number; status: string;
  concurrency: number; autoConfirmHighConfidence?: boolean; totalJobs: number; counts: BatchJobCounts; jobs?: BatchJob[];
};
type BatchUploadItem = {
  id: string; filename: string; status: string; studentName?: string; studentNumber?: string;
  sessionId?: string; submissionTitle?: string; errorCode?: string; errorMessage?: string;
};
type BatchUpload = {
  id: string; title: string; assignmentId: string; rubricVersion: number; concurrency: number;
  autoConfirmHighConfidence?: boolean; status: string; committedBatchId?: string; items: BatchUploadItem[];
};

type DraftIdentity = { studentName: string; studentNumber: string; submissionTitle: string };
type BatchConfirmItem = { jobId: string; expectedVersion: number };
type BatchConfirmResult = { confirmedIds: string[]; skipped: Array<{ jobId: string; code: string }> };

const DRAFT_STORAGE_KEY = "batch-grading-upload-draft";
const defaultBatchReviewNote = "教师在批次列表正式确认成绩";

function draftIdentity(item: BatchUploadItem): DraftIdentity {
  return {
    studentName: item.studentName ?? "",
    studentNumber: item.studentNumber ?? "",
    submissionTitle: item.submissionTitle ?? "",
  };
}
const reportAccept = ".md,.txt,.docx,.pdf,.pptx,.png,.jpg,.jpeg";

function batchRubricStorageKey(courseId: string): string {
  return courseId ? `batch-grading-rubric:${courseId}` : "batch-grading-rubric";
}

function batchDraftStorageKey(courseId: string): string {
  return courseId ? `${DRAFT_STORAGE_KEY}:${courseId}` : DRAFT_STORAGE_KEY;
}

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response.json() as Promise<T>;
}

export function GradingBatchPage() {
  const toast = useToast();
  const [rubrics, setRubrics] = useState<FrozenRubric[]>([]);
  const [activeCourseId, setActiveCourseId] = useState(() => readCourseFromUrl());
  const [rubricKey, setRubricKey] = useState(
    localStorage.getItem(batchRubricStorageKey(readCourseFromUrl())) ?? "",
  );
  const [batches, setBatches] = useState<Batch[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creatingBatch, setCreatingBatch] = useState(false);
  const [detail, setDetail] = useState<Batch>();
  const [uploadDraft, setUploadDraft] = useState<BatchUpload>();
  const [files, setFiles] = useState<File[]>([]);
  const [assetFiles, setAssetFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("班级批量批改");
  const [titleManuallyEdited, setTitleManuallyEdited] = useState(false);
  const [batchToRename, setBatchToRename] = useState<Batch>();
  const [renameTitle, setRenameTitle] = useState("");
  const [renameError, setRenameError] = useState("");
  const [renamingBatch, setRenamingBatch] = useState(false);
  const [concurrency, setConcurrency] = useState(4);
  const [autoConfirmHighConfidence, setAutoConfirmHighConfidence] = useState(
    () => localStorage.getItem("batch-auto-confirm") === "true",
  );
  const [notice, setNotice] = useState("正在加载批次…");
  const [busy, setBusy] = useState(false);
  const [busyItemIds, setBusyItemIds] = useState<string[]>([]);
  const [busyJobIds, setBusyJobIds] = useState<string[]>([]);
  const [retryingItemId, setRetryingItemId] = useState<string>();
  const [retryingJobId, setRetryingJobId] = useState<string>();
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [identities, setIdentities] = useState<Record<string, DraftIdentity>>({});
  const [selectedVersions, setSelectedVersions] = useState<Record<string, number>>({});
  const batchReviewNoteRef = useRef<HTMLTextAreaElement>(null);
  const [jobFilter, setJobFilter] = useState<BatchDetailJobFilter>("all");
  const [jobSearch, setJobSearch] = useState("");
  const [historyScope, setHistoryScope] = useState<"all" | "rubric">("all");
  const [historySearch, setHistorySearch] = useState("");
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: ReactNode;
    details?: string[];
    confirmLabel?: string;
    tone?: "default" | "danger";
    onConfirm: () => Promise<void> | void;
  }>();
  const closeConfirmDialog = useCallback(() => setConfirmState(undefined), []);
  const listGate = useRef(new LatestRequestGate());
  const detailGate = useRef(new LatestRequestGate());
  const draftGate = useRef(new LatestRequestGate());
  const selectedIdRef = useRef(selectedId);
  const uploadDraftIdRef = useRef(new UploadDraftRequestTracker());
  selectedIdRef.current = selectedId;
  const selectedRubric = useMemo(
    () => rubrics.find((rubric) => `${rubric.assignmentId}:${rubric.version}` === rubricKey),
    [rubrics, rubricKey],
  );
  useEffect(() => {
    if (!titleManuallyEdited && selectedRubric) {
      const next = `${selectedRubric.title} · 批量批改`;
      setTitle(next.length <= 120 ? next : `${next.slice(0, 119)}…`);
    }
  }, [selectedRubric?.assignmentId, selectedRubric?.version, titleManuallyEdited]);

  useEffect(() => { setSelectedVersions({}); }, [selectedId]);
  useEffect(() => { setIdentities({}); }, [uploadDraft?.id]);

  const setItemBusy = (id: string, active: boolean) => {
    setBusyItemIds((current) => active ? (current.includes(id) ? current : [...current, id]) : current.filter((item) => item !== id));
  };
  const setJobBusy = (id: string, active: boolean) => {
    setBusyJobIds((current) => active ? (current.includes(id) ? current : [...current, id]) : current.filter((item) => item !== id));
  };

  const refreshList = async (
    rubric = selectedRubric,
    preferredBatchId = "",
    options: { scope?: "all" | "rubric"; courseId?: string } = {},
  ) => {
    const lease = listGate.current.begin();
    const effectiveCourseId = options.courseId ?? activeCourseId;
    const scope = options.scope ?? historyScope;
    const url = scope === "all" && effectiveCourseId
      ? `/api/grading/batches?courseId=${encodeURIComponent(effectiveCourseId)}`
      : rubric
        ? `/api/grading/batches?assignmentId=${encodeURIComponent(rubric.assignmentId)}&rubricVersion=${rubric.version}`
        : "";
    const next = url ? await api<Batch[]>(url) : [];
    if (!lease.isCurrent()) return undefined;
    setBatches(next);
    const preferred = next.find((batch) => batch.id === preferredBatchId) ?? next[0];
    if (!selectedIdRef.current && preferred) {
      selectedIdRef.current = preferred.id;
      setSelectedId(preferred.id);
    }
    return next;
  };
  const refreshDetail = async (id = selectedId) => {
    const lease = detailGate.current.begin();
    if (!id) {
      if (lease.isCurrent()) setDetail(undefined);
      return undefined;
    }
    const next = await api<Batch>(`/api/grading/batches/${id}`);
    if (!lease.isCurrent() || id !== selectedIdRef.current) return undefined;
    setDetail(next);
    return next;
  };
  const refreshDraft = async (id = uploadDraft?.id) => {
    const lease = draftGate.current.begin();
    if (!id) return undefined;
    const next = await api<BatchUpload>(`/api/grading/batch-uploads/${id}`);
    if (!lease.isCurrent() || !applyUploadDraftResponse(uploadDraftIdRef.current, id, next, setUploadDraft)) return undefined;
    return next;
  };

  useEffect(() => {
    const loadForCourse = async () => {
      try {
        const urlCourseId = readCourseFromUrl();
        const courses = urlCourseId
          ? [{ id: urlCourseId }]
          : await api<Array<{ id: string }>>("/api/courses").catch(() => []);
        const nextCourseId = urlCourseId || resolveActiveCourseId(courses, "");
        setActiveCourseId(nextCourseId);
        const rubricStorageKey = batchRubricStorageKey(nextCourseId);
        const draftStorageKey = batchDraftStorageKey(nextCourseId);
        const rawRubrics = await api<FrozenRubric[]>(
          nextCourseId
            ? `/api/grading/rubrics?courseId=${encodeURIComponent(nextCourseId)}`
            : "/api/grading/rubrics",
        );
        const nextRubrics = nextCourseId
          ? rawRubrics.filter((item) => !item.courseId || item.courseId === nextCourseId)
          : rawRubrics;
        setRubrics(nextRubrics);
        const params = new URLSearchParams(window.location.search);
        const requestedRubricKey = params.get("rubric") ?? "";
        const requestedBatchId = params.get("batch") ?? "";
        const storedRubricKey = localStorage.getItem(batchRubricStorageKey(nextCourseId)) ?? "";
        const preferredRubricKey = requestedRubricKey || storedRubricKey;
        const key = pickPreferredExportRubric(nextRubrics, preferredRubricKey);
        setRubricKey(key);
        if (key) localStorage.setItem(rubricStorageKey, key);
        const initialHistoryScope: "all" | "rubric" = nextCourseId ? "all" : "rubric";
        setHistoryScope(initialHistoryScope);
        selectedIdRef.current = "";
        setSelectedId("");
        setDetail(undefined);
        uploadDraftIdRef.current.set(undefined);
        setUploadDraft(undefined);
        const nextBatches = await refreshList(
          nextRubrics.find((item) => `${item.assignmentId}:${item.version}` === key),
          requestedBatchId,
          { scope: initialHistoryScope, courseId: nextCourseId },
        );
        if (nextBatches?.some((batch) => batch.id === requestedBatchId)) {
          setCreatingBatch(false);
          setNotice("已返回当前批次。");
          return;
        }
        const draftId = localStorage.getItem(draftStorageKey);
        if (draftId) {
          try {
            uploadDraftIdRef.current.set(draftId);
            const restored = await refreshDraft(draftId);
            const wasAlreadyCommitted = restored && completeCommittedUploadDraftRestore(restored, uploadDraftIdRef.current, {
              invalidateRequests: () => draftGate.current.invalidate(),
              removeStoredDraft: () => localStorage.removeItem(draftStorageKey),
              clearDraft: () => setUploadDraft(undefined),
              selectBatch: (id) => {
                selectedIdRef.current = id;
                setSelectedId(id);
              },
            });
            if (!wasAlreadyCommitted) setNotice("已恢复上次未完成的批次上传草稿。");
          } catch {
            if (localStorage.getItem(draftStorageKey) === draftId && uploadDraftIdRef.current.matches(draftId)) {
              localStorage.removeItem(draftStorageKey);
            }
          }
        } else setNotice("选择 1–120 份学生报告创建可恢复的上传草稿。");
      } catch (error) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    };
    void loadForCourse();
    const onCourseChange = () => void loadForCourse();
    window.addEventListener("popstate", onCourseChange);
    window.addEventListener(COURSE_CHANGED_EVENT, onCourseChange);
    return () => {
      window.removeEventListener("popstate", onCourseChange);
      window.removeEventListener(COURSE_CHANGED_EVENT, onCourseChange);
    };
  }, []);
  useEffect(() => {
    const id = selectedId;
    void refreshDetail(id).catch((error) => {
      if (id === selectedIdRef.current) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    });
  }, [selectedId]);
  useEffect(() => {
    if (!detail || !shouldPollBatch(detail)) return;
    return startSerialPolling(
      async () => {
        const next = await refreshDetail(detail.id);
        if (next) await refreshList();
      },
      {
        intervalMs: 800,
        onError: (error) => setNotice((error as Error).message),
      },
    );
  }, [detail?.id, detail?.status, rubricKey]);
  useEffect(() => {
    if (!uploadDraft || !shouldPollBatchUpload(uploadDraft)) return;
    return startSerialPolling(
      async () => {
        await refreshDraft(uploadDraft.id);
      },
      {
        intervalMs: 800,
        onError: (error) => setNotice((error as Error).message),
      },
    );
  }, [uploadDraft?.id, uploadDraft?.status, uploadDraft?.items.map(({ status }) => status).join(",")]);

  const chooseRubric = async (key: string) => {
    setRubricKey(key);
    setHistoryScope("rubric");
    localStorage.setItem(batchRubricStorageKey(activeCourseId), key);
    selectedIdRef.current = undefined;
    detailGate.current.invalidate();
    setSelectedId(undefined);
    setDetail(undefined);
    try {
      await refreshList(
        rubrics.find((item) => `${item.assignmentId}:${item.version}` === key),
        "",
        { scope: "rubric" },
      );
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    }
  };

  const switchHistoryScope = async (nextScope: "all" | "rubric") => {
    setHistoryScope(nextScope);
    selectedIdRef.current = undefined;
    detailGate.current.invalidate();
    setSelectedId(undefined);
    setDetail(undefined);
    try {
      await refreshList(selectedRubric, "", { scope: nextScope });
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    }
  };
  const renameBatch = async () => {
    if (!batchToRename) return;
    const nextTitle = renameTitle.trim();
    if (!nextTitle) {
      setRenameError("请输入批次名称");
      return;
    }
    setRenamingBatch(true);
    setRenameError("");
    try {
      const updated = await api<Batch>(`/api/grading/batches/${batchToRename.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: nextTitle }),
      });
      setBatches((current) => current.map((item) => item.id === updated.id ? { ...item, title: updated.title } : item));
      setDetail((current) => current?.id === updated.id ? { ...current, title: updated.title } : current);
      setBatchToRename(undefined);
      toast.success("批次已重命名。");
    } catch (error) {
      setRenameError((error as Error).message);
    } finally {
      setRenamingBatch(false);
    }
  };
  const chooseBatch = (id: string) => {
    setCreatingBatch(false);
    selectedIdRef.current = id;
    detailGate.current.invalidate();
    setSelectedId(id);
    setDetail((current) => current?.id === id ? current : undefined);
  };
  const uploadItem = async (draft: BatchUpload, item: BatchUploadItem, file: File) => {
    const manifest = buildAssetManifest(assetFiles);
    const form = new FormData();
    form.set("file", file);
    assetFiles.forEach((asset) => form.append("asset", asset));
    form.set("assetManifest", JSON.stringify(manifest));
    const response = await apiFetch(`/api/grading/batch-uploads/${draft.id}/items/${item.id}/file`, { method: "PUT", body: form });
    if (!response.ok) throw await apiErrorFromResponse(response, `${file.name} 上传失败`);
    const uploaded = await response.json() as BatchUploadItem;
    if (uploaded.status === "failed") {
      setUploadDraft((current) => current?.id === draft.id
        ? { ...current, items: current.items.map((entry) => entry.id === uploaded.id ? uploaded : entry) }
        : current);
      throw new Error(userErrorMessage(uploaded.errorCode ?? "BATCH_UPLOAD_PROCESSING_FAILED"));
    }
    return uploaded;
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedRubric || files.length < 1 || files.length > 120) return;
    setBusy(true);
    setUploadErrors([]);
    try {
      buildAssetManifest(assetFiles);
      const draft = await api<BatchUpload>("/api/grading/batch-uploads", {
        method: "POST",
        body: JSON.stringify({
          title, assignmentId: selectedRubric.assignmentId, rubricVersion: selectedRubric.version,
          concurrency, autoConfirmHighConfidence, items: files.map(({ name }) => ({ filename: name })),
        }),
      });
      uploadDraftIdRef.current.set(draft.id);
      setUploadDraft(draft);
      localStorage.setItem(batchDraftStorageKey(activeCourseId), draft.id);
      let completed = 0;
      const errors: string[] = [];
      const queue = draft.items.map((item, index) => ({ item, file: files[index]! }));
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const next = queue.shift();
          if (!next) return;
          try { await uploadItem(draft, next.item, next.file); }
          catch (error) {
            const msg = `${next.file.name}：${(error as Error).message}`;
            errors.push(msg);
            setUploadErrors([...errors]);
          }
          finally {
            completed += 1;
            setNotice(`已上传 ${completed}/${files.length} 份报告${errors.length ? `（${errors.length} 份需要处理）` : ""}。`);
          }
        }
      });
      await Promise.allSettled(workers);
      await refreshDraft(draft.id);
      setFiles([]);
      if (errors.length > 0) {
        toast.warning(`${errors.length} 份报告上传或解析需要处理，可在下方列表中单独补填身份、替换或移除。`);
      } else {
        toast.success(`已上传全部 ${files.length} 份报告，待全部就绪后即可创建正式批次。`);
      }
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    }
    finally { setBusy(false); }
  };
  const clearIdentity = (id: string) => setIdentities((current) => {
    const next = { ...current };
    delete next[id];
    return next;
  });

  const patchIdentity = async (item: BatchUploadItem) => {
    if (!uploadDraft) return;
    const { studentName, studentNumber, submissionTitle } = identities[item.id] ?? draftIdentity(item);
    const ready = item.status === "ready";
    const identity = { studentName, studentNumber, ...(ready ? { submissionTitle } : {}) };
    setItemBusy(item.id, true);
    try {
      const updated = await api<BatchUploadItem>(`/api/grading/batch-uploads/${uploadDraft.id}/items/${item.id}/identity`, { method: "PATCH", body: JSON.stringify(identity) });
      if (!uploadDraftIdRef.current.matches(uploadDraft.id)) return;
      draftGate.current.invalidate();
      setUploadDraft((current) => current?.id === uploadDraft.id
        ? { ...current, items: current.items.map((entry) => entry.id === updated.id ? updated : entry) }
        : current);
      clearIdentity(item.id);
      toast.success(ready ? `已更新 ${item.filename} 的身份与作业名称。` : `已保存 ${item.filename} 的学生身份。`);
      await refreshDraft(uploadDraft.id);
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    }
    finally { setItemBusy(item.id, false); }
  };
  const performDraftItemCommand = async (item: BatchUploadItem, action: "retry" | "remove") => {
    if (!uploadDraft) return;
    if (action === "retry") setRetryingItemId(item.id);
    setItemBusy(item.id, true);
    try {
      await api(`/api/grading/batch-uploads/${uploadDraft.id}/items/${item.id}${action === "retry" ? "/retry" : ""}`, { method: action === "retry" ? "POST" : "DELETE", ...(action === "retry" ? { body: "{}" } : {}) });
      await refreshDraft(uploadDraft.id);
      if (action === "remove") {
        clearIdentity(item.id);
        toast.info(`已从上传草稿中移除 ${item.filename}。`);
      }
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    }
    finally {
      if (action === "retry") setRetryingItemId(undefined);
      setItemBusy(item.id, false);
    }
  };
  const draftItemCommand = (item: BatchUploadItem, action: "retry" | "remove") => {
    if (action === "remove") {
      setConfirmState({
        title: "从上传草稿中移除该报告？",
        description: `移除“${item.filename}”后，该文件不会进入本次正式批次。`,
        details: item.sessionId ? ["该文件对应的单份会话已保留，可在单份批改页继续查看。"] : undefined,
        confirmLabel: "确认移除",
        tone: "danger",
        onConfirm: () => performDraftItemCommand(item, "remove"),
      });
      return;
    }
    void performDraftItemCommand(item, action);
  };
  const commitDraft = async (startImmediately: boolean) => {
    if (!uploadDraft) return;
    setBusy(true);
    let batchId: string | undefined;
    try {
      const batch = await api<Batch>(`/api/grading/batch-uploads/${uploadDraft.id}/commit`, { method: "POST", body: "{}" });
      batchId = batch.id;
      localStorage.removeItem(batchDraftStorageKey(activeCourseId));
      if (uploadDraftIdRef.current.matches(uploadDraft.id)) {
        uploadDraftIdRef.current.set(undefined);
        draftGate.current.invalidate();
        setUploadDraft(undefined);
        setUploadErrors([]);
        chooseBatch(batch.id);
        setDetail(batch);
      }
      if (startImmediately) {
        await api(`/api/grading/batches/${batch.id}/start`, { method: "POST", body: "{}" });
      }
      const message = startImmediately ? "批次已创建并启动批改。" : "正式批次已创建，点击“启动批改”即可开始。";
      setNotice(message);
      toast.success(message);
    } catch (error) {
      setNotice(batchId && startImmediately
        ? "正式批次已创建。请检查批次状态，尚未启动时可点击“启动批改”重试。"
        : (error as Error).message);
      toast.fromError(error);
    } finally {
      try {
        if (batchId && selectedIdRef.current === batchId)
          await Promise.all([refreshDetail(batchId), refreshList()]);
      } catch (error) {
        toast.fromError(error);
      } finally {
        setBusy(false);
      }
    }
  };
  const performCancelDraft = async () => {
    if (!uploadDraft) return;
    setBusy(true);
    try {
      const result = await api<{ preservedSessionIds: string[] }>(`/api/grading/batch-uploads/${uploadDraft.id}`, { method: "DELETE" });
      localStorage.removeItem(batchDraftStorageKey(activeCourseId));
      uploadDraftIdRef.current.set(undefined);
      setUploadDraft(undefined);
      setUploadErrors([]);
      const msg = result.preservedSessionIds.length
        ? `草稿已取消；已创建的 ${result.preservedSessionIds.length} 个会话已安全保留。`
        : "上传草稿和未使用的暂存文件已清理。";
      setNotice(msg);
      toast.info(msg);
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    }
    finally { setBusy(false); }
  };
  const cancelDraft = () => {
    if (!uploadDraft) return;
    const readyCount = uploadDraft.items.filter(({ status }) => status === "ready").length;
    setConfirmState({
      title: "取消当前上传草稿？",
      description: `当前草稿“${uploadDraft.title}”包含 ${uploadDraft.items.length} 份报告（其中 ${readyCount} 份已就绪）。`,
      details: ["已成功转换并建档的会话会保留在单份批改列表中，未使用的暂存文件将被清理。"],
      confirmLabel: "确认取消草稿",
      tone: "danger",
      onConfirm: performCancelDraft,
    });
  };
  const command = async (action: "start" | "pause" | "resume") => {
    if (!detail) return;
    const batchId = detail.id;
    setBusy(true);
    try {
      await api(`/api/grading/batches/${batchId}/${action}`, { method: "POST", body: "{}" });
      if (selectedIdRef.current === batchId) await Promise.all([refreshDetail(batchId), refreshList()]);
      toast.success(action === "start" ? "批量批改已启动。" : action === "pause" ? "已暂停领取新任务，正在运行的任务会自然结束。" : "已恢复批量批改。");
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    }
    finally { setBusy(false); }
  };
  const jobCommand = async (job: BatchJob, action: "retry" | "answer") => {
    if (!detail) return;
    const batchId = detail.id;
    if (action === "retry") setRetryingJobId(job.id);
    setJobBusy(job.id, true);
    try {
      await api(`/api/grading/batches/${batchId}/jobs/${job.id}/${action}`, {
        method: "POST", body: JSON.stringify(action === "answer" ? { answer: answers[job.id] ?? "" } : {}),
      });
      if (selectedIdRef.current === batchId) await refreshDetail(batchId);
      toast.success(action === "retry" ? `${job.studentName} 已重新进入批改队列。` : `已回复 ${job.studentName} 的评分问题，批改将继续。`);
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    }
    finally {
      if (action === "retry") setRetryingJobId(undefined);
      setJobBusy(job.id, false);
    }
  };
  const performConfirmJobs = async (batchId: string, items: BatchConfirmItem[], reviewNote: string) => {
    if (selectedIdRef.current !== batchId) return;
    setBusy(true);
    try {
      const response = await api<BatchConfirmResult>(`/api/grading/batches/${batchId}/jobs/batch-confirm`, {
        method: "POST",
        body: JSON.stringify({ items, reviewNote }),
      });
      if (selectedIdRef.current !== batchId) return;
      setSelectedVersions((current) => {
        const next = { ...current };
        for (const { jobId } of items) delete next[jobId];
        return next;
      });
      const confirmation = `已正式确认 ${response.confirmedIds.length} 份成绩。`;
      const notice = response.skipped.length
        ? `${confirmation} 跳过 ${response.skipped.length} 份：${[...new Set(response.skipped.map(({ code }) => userErrorMessage(code)))].join(" ")}`
        : confirmation;
      setNotice(notice);
      if (response.skipped.length) toast.info(notice);
      else toast.success(notice);
      await Promise.all([refreshDetail(batchId), refreshList()]);
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmJob = (job: BatchJob) => {
    if (!detail || !canConfirmFromBatchList(job)) return;
    const batchId = detail.id;
    setConfirmState({
      title: "正式确认该学生成绩？",
      description: `确认将 ${job.studentName}（${job.studentNumber}）的当前得分（${formatBatchScore(job)}）正式入库并纳入班级成绩表？`,
      confirmLabel: "正式确认",
      onConfirm: () => performConfirmJobs(batchId, [{ jobId: job.id, expectedVersion: job.resultVersion }], defaultBatchReviewNote),
    });
  };

  const confirmSelected = (batchId: string, items: BatchConfirmItem[]) => {
    setConfirmState({
      title: `正式确认已选的 ${items.length} 份成绩？`,
      description: <>
        <p>仅确认当前版本与所选版本一致、且无需人工复核的成绩。</p>
        <label className="batch-confirm-note">复核备注
          <textarea ref={batchReviewNoteRef} defaultValue={defaultBatchReviewNote} maxLength={4_000} rows={3} />
        </label>
      </>,
      confirmLabel: "批量确认",
      onConfirm: () => performConfirmJobs(batchId, items, batchReviewNoteRef.current?.value ?? defaultBatchReviewNote),
    });
  };
  const progress = detail ? batchProgress(detail) : undefined;
  const actions = detail ? batchActions(detail) : undefined;
  const firstReviewJob = detail?.jobs?.find(({ reviewStatus }) => reviewStatus === "needs_review")
    ?? detail?.jobs?.find(({ resultVersion }) => resultVersion !== undefined)
    ?? detail?.jobs?.[0];
  const draftReadyCount = uploadDraft ? uploadDraft.items.filter(({ status }) => status === "ready").length : 0;
  const draftPendingCount = uploadDraft ? uploadDraft.items.length - draftReadyCount : 0;
  const showGuidedCreate = !uploadDraft && (creatingBatch || (!detail && !selectedId));
  const hasDraftIdentityEdits = uploadDraft?.items.some((item) => item.status === "ready" && identities[item.id]);
  const draftCanCommit = Boolean(uploadDraft && canCommitBatchUpload(uploadDraft)
    && !hasDraftIdentityEdits && busyItemIds.length === 0);
  const step1Done = Boolean(selectedRubric);
  const step2Done = files.length >= 1 && files.length <= 120;

  return <div className="batch-grading-page">
    <header className="workspace-header batch-grading-header">
      <div className="batch-header-title"><h1>批量作业批改</h1><span className="batch-header-notice">{notice}</span></div>
    </header>
    <div className="batch-grading-layout">
      <aside className="batch-grading-sidebar">
        <button
          type="button"
          className={`batch-new-button ${showGuidedCreate ? "active" : ""}`}
          disabled={Boolean(uploadDraft)}
          onClick={() => setCreatingBatch(true)}
        >
          ＋ 新建批改批次
        </button>
        {!showGuidedCreate && <label>评分标准<select aria-label="批量评分标准" value={rubricKey} onChange={(event) => void chooseRubric(event.target.value)}>
          <option value="">选择已定稿评分标准</option>{rubrics.map((rubric) => <option key={`${rubric.assignmentId}:${rubric.version}`} value={`${rubric.assignmentId}:${rubric.version}`}>{rubric.title} · v{rubric.version}</option>)}
        </select></label>}
        <div className="batch-history-controls">
          <div className="batch-history-head">
            <p className="batch-sidebar-heading">历史批次（{batches.length}）</p>
            {activeCourseId && (
              <div className="batch-history-scope-pills" role="group" aria-label="历史批次范围">
                <button
                  type="button"
                  className={historyScope === "all" ? "active" : ""}
                  onClick={() => void switchHistoryScope("all")}
                >
                  全部标准
                </button>
                <button
                  type="button"
                  className={historyScope === "rubric" ? "active" : ""}
                  onClick={() => void switchHistoryScope("rubric")}
                >
                  当前标准
                </button>
              </div>
            )}
          </div>
          {batches.length > 0 && (
            <input
              type="search"
              className="grading-session-search"
              aria-label="搜索历史批次"
              value={historySearch}
              onChange={(event) => setHistorySearch(event.target.value)}
              placeholder="搜索批次名称…"
            />
          )}
        </div>
        {(() => {
          const hQuery = historySearch.trim().toLowerCase();
          const filteredBatches = hQuery
            ? batches.filter((batch) => batch.title.toLowerCase().includes(hQuery))
            : batches;
          return <nav>{filteredBatches.length === 0 ? <p className="muted">{batches.length === 0 ? "尚无历史批次" : "没有匹配的历史批次"}</p> : filteredBatches.map((batch) => (
            <div className={`batch-history-card ${!showGuidedCreate && selectedId === batch.id ? "active" : ""}`} key={batch.id}>
              <button className="batch-history-select" type="button" onClick={() => chooseBatch(batch.id)}>
                <strong>{batch.title}</strong>
                <span>{batchStatusLabel(batch.status)} · 已确认 {batch.counts.completed}/{batch.totalJobs} 份</span>
              </button>
              <div className="grading-session-actions"><button type="button" onClick={() => { setBatchToRename(batch); setRenameTitle(batch.title); setRenameError(""); }}>重命名</button></div>
            </div>
          ))}</nav>;
        })()}
      </aside>
      <div className="batch-grading-main">
        {!uploadDraft && !showGuidedCreate && selectedId && !detail && <p className="muted" role="status">正在加载批次详情…</p>}
        {showGuidedCreate && <form className="batch-create-card batch-guided-card" onSubmit={create}>
          <div className="batch-guided-header">
            <h2>开始批量批改</h2>
            <p>选择评分标准，上传并核对报告，然后创建批次并启动批改。</p>
          </div>
          <ol className="batch-stepper" aria-label="批量批改步骤">
            <li className={step1Done ? "done" : "current"}><span>{step1Done ? "✓" : "1"}</span>选择评分标准</li>
            <li className={step2Done ? "done" : step1Done ? "current" : ""}><span>{step2Done ? "✓" : "2"}</span>上传学生报告</li>
            <li className={step1Done && step2Done ? "current" : ""}><span>3</span>确认并开始批改</li>
          </ol>

          <section className={`batch-step-block ${step1Done ? "completed" : "active"}`}>
            <div className="batch-step-title"><strong>1. 选择已定稿评分标准</strong>{step1Done && <span className="batch-step-badge">已就绪</span>}</div>
            {rubrics.length === 0 ? <div className="batch-no-rubric">
              <p>还没有已定稿的评分标准，请先完成一份标准的设计与定稿。</p>
              <a className="secondary-link-button" href={withCourseQuery("/rubrics", activeCourseId)}>前往设计评分标准</a>
            </div> : <select aria-label="批量评分标准" value={rubricKey} onChange={(event) => void chooseRubric(event.target.value)}>
              <option value="">请选择一份已定稿的评分标准…</option>
              {rubrics.map((rubric) => <option key={`${rubric.assignmentId}:${rubric.version}`} value={`${rubric.assignmentId}:${rubric.version}`}>{rubric.title} · v{rubric.version}</option>)}
            </select>}
          </section>

          <section className={`batch-step-block ${step2Done ? "completed" : step1Done ? "active" : ""}`}>
            <div className="batch-step-title"><strong>2. 上传学生报告（1–120 份）</strong>{step2Done && <span className="batch-step-badge">已选 {files.length} 份</span>}</div>
            <label className="batch-dropzone">
              <input aria-label="选择学生报告" type="file" multiple accept={reportAccept} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
              <strong>{files.length ? `已选择 ${files.length} 份学生报告（点击可重新选择）` : "点击选择学生报告文件"}</strong>
              <span>支持 DOCX、PDF、PPTX、Markdown、TXT 与图片，单批最多 120 份</span>
              {files.length > 0 && <small className="batch-file-preview">{files.slice(0, 3).map((file) => file.name).join("、")}{files.length > 3 ? ` 等 ${files.length} 份` : ""}</small>}
            </label>
            <ConverterUploadNotice />
            <p>推荐命名：学号_姓名_作业名.md（如 20230101_张三_实验一.md），系统将自动识别学生身份。</p>
          </section>

          <section className="batch-step-block compact">
            <label className="batch-title-field">批次名称<input value={title} maxLength={120} onChange={(event) => { setTitle(event.target.value); setTitleManuallyEdited(true); }} placeholder="例如：2026 春季班第一次作业" /></label>
            <details className="batch-advanced-options">
              <summary>更多设置（并发数：{concurrency}{autoConfirmHighConfidence ? " · 高置信度自动确认" : ""}{assetFiles.length ? ` · 已选 ${assetFiles.length} 个图片附件` : ""}）</summary>
              <div className="batch-advanced-grid">
                <label>同时批改并发数<select aria-label="并发数" value={concurrency} onChange={(event) => setConcurrency(Number(event.target.value))}>{[1, 2, 3, 4, 5, 6, 7, 8].map((value) => <option key={value}>{value}</option>)}</select></label>
                <label className="batch-file-input">Markdown 共享 assets 目录（可选）<input aria-label="选择共享 assets 目录" type="file" multiple {...({ webkitdirectory: "" } as object)} onChange={(event) => setAssetFiles(Array.from(event.target.files ?? []))} /><span>{assetFiles.length ? `已选择 ${assetFiles.length} 个附件` : "仅 Markdown 引用本地图片时需要选择"}</span></label>
                <label className="inline-check inline-check-with-hint batch-auto-confirm-check">
                  <input
                    type="checkbox"
                    checked={autoConfirmHighConfidence}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setAutoConfirmHighConfidence(checked);
                      localStorage.setItem("batch-auto-confirm", String(checked));
                    }}
                  />
                  <span>
                    <strong>高置信度结果自动复核确认</strong>
                    <small>
                      作用于本批次全部作业：整体置信度 ≥ 85%、单项 ≥ 70%、无低置信度项、无复核提示或警告且未等待教师回答时自动确认。
                    </small>
                  </span>
                </label>
              </div>
            </details>
          </section>

          <footer className="batch-guided-footer">
            {(!selectedRubric || files.length < 1 || files.length > 120) ? <span className="inline-requirement-hint">{!selectedRubric ? "请先在第 1 步选择已定稿评分标准" : files.length > 120 ? "单批次最多支持 120 份报告，请减少文件数" : "请在第 2 步选择至少 1 份学生报告"}</span> : <span className="batch-ready-hint">已就绪，点击后将上传并逐份识别学生姓名与学号</span>}
            <button className="primary-button" disabled={busy || !selectedRubric || files.length < 1 || files.length > 120} type="submit">{busy ? "正在上传报告…" : "下一步：上传并准备批次"}</button>
          </footer>
        </form>}
        {uploadDraft && <section className="batch-detail">
          <header><div><p className="eyebrow">可恢复上传草稿{uploadDraft.autoConfirmHighConfidence ? " · 已启用高置信度自动确认（≥ 85%）" : ""}</p><h2>{uploadDraft.title}</h2><p>每份文件独立处理；补填身份或替换失败项不会丢失其他已就绪的报告。</p></div><strong>{draftReadyCount}/{uploadDraft.items.length}</strong></header>
          {uploadErrors.length > 0 && <div className="batch-error-summary" role="alert">
            <div><strong>部分文件上传需要处理（{uploadErrors.length}）</strong><button type="button" onClick={() => setUploadErrors([])}>收起</button></div>
            <ul>{uploadErrors.slice(0, 5).map((item, idx) => <li key={idx}>{item}</li>)}</ul>
          </div>}
          <div className="batch-controls">
            <button className="primary-button" disabled={busy || !draftCanCommit} onClick={() => void commitDraft(true)}>{busy ? "正在创建…" : "创建并启动批改"}</button>
            <button disabled={busy || !draftCanCommit} onClick={() => void commitDraft(false)}>仅创建批次</button>
            <button disabled={busy} onClick={() => cancelDraft()}>取消草稿</button>
            {!canCommitBatchUpload(uploadDraft) && <span className="inline-requirement-hint">{draftPendingCount > 0 ? `还有 ${draftPendingCount} 份报告未就绪，请等待转换或处理异常项` : "至少需要保留 1 份已就绪的报告"}</span>}
            {hasDraftIdentityEdits && <span className="inline-requirement-hint">请先保存或取消正在编辑的身份与作业名称。</span>}
          </div>
          <div className="batch-job-table batch-draft-table"><table>
            <thead><tr><th>文件</th><th>身份与作业名称</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>{uploadDraft.items.map((item) => {
              const identity = identities[item.id] ?? draftIdentity(item);
              const editingReady = item.status === "ready" && Boolean(identities[item.id]);
              const editing = item.status === "identity_required" || editingReady;
              const itemBusy = busy || busyItemIds.includes(item.id);
              const updateIdentity = (patch: Partial<DraftIdentity>) =>
                setIdentities((current) => ({ ...current, [item.id]: { ...(current[item.id] ?? identity), ...patch } }));
              return <tr key={item.id}>
                <td>{item.filename}{item.sessionId && <small>会话已保留</small>}</td>
                <td>{editing ? <div className="batch-identity-editor">
                  <input aria-label={`${item.filename} 姓名`} placeholder="姓名" value={identity.studentName} maxLength={120} disabled={itemBusy} onChange={(event) => updateIdentity({ studentName: event.target.value })} />
                  <input aria-label={`${item.filename} 学号`} placeholder="学号" value={identity.studentNumber} maxLength={80} disabled={itemBusy} onChange={(event) => updateIdentity({ studentNumber: event.target.value })} />
                  {editingReady && <input aria-label={`${item.filename} 作业名称`} placeholder="作业名称" value={identity.submissionTitle} maxLength={200} disabled={itemBusy} onChange={(event) => updateIdentity({ submissionTitle: event.target.value })} />}
                  <button disabled={itemBusy || !identity.studentName.trim() || !identity.studentNumber.trim() || (editingReady && !identity.submissionTitle.trim())} onClick={() => void patchIdentity(item)}>{busyItemIds.includes(item.id) ? "保存中…" : "保存"}</button>
                  {editingReady && <button disabled={itemBusy} onClick={() => clearIdentity(item.id)}>取消</button>}
                </div> : <>{item.studentName ?? "—"}<small>{item.studentNumber}</small>{item.submissionTitle && <small>{item.submissionTitle}</small>}</>}</td>
                <td>
                  <span className={`batch-status ${item.status}`}>{batchUploadItemStatusLabel(item.status)}</span>
                  {(item.errorCode || item.status === "failed") && <small>{userErrorMessage(item.errorCode ?? "GRADING_BATCH_ERROR")}</small>}
                </td>
                <td><div className="batch-draft-row-actions">
                  {item.status === "ready" && !editingReady && <button disabled={itemBusy} onClick={() => updateIdentity({})}>修改</button>}
                  {["failed", "identity_required"].includes(item.status) && <button disabled={itemBusy} onClick={() => draftItemCommand(item, "retry")}>{retryingItemId === item.id ? "重试中…" : "重试"}</button>}
                  <label className="button-link">替换<input hidden type="file" accept={reportAccept} disabled={itemBusy || editingReady} onChange={(event) => {
                    const replacement = event.target.files?.[0];
                    if (!replacement) return;
                    setItemBusy(item.id, true);
                    void uploadItem(uploadDraft, item, replacement).then(() => {
                      clearIdentity(item.id);
                      toast.success(`已替换 ${item.filename}`);
                      return refreshDraft(uploadDraft.id);
                    }).catch((error) => { setNotice((error as Error).message); toast.fromError(error); }).finally(() => setItemBusy(item.id, false));
                  }} /></label>
                  <button disabled={itemBusy || editingReady} onClick={() => draftItemCommand(item, "remove")}>移除</button>
                </div></td>
              </tr>;
            })}</tbody>
          </table></div>
        </section>}
        {!uploadDraft && !showGuidedCreate && detail && <section className="batch-detail">
          <header><div><p className="eyebrow">{batchStatusLabel(detail.status)}</p><h2>{detail.title}</h2><p>并发 {detail.concurrency}{detail.autoConfirmHighConfidence ? " · 已开启高置信度自动确认（≥ 85%）" : ""} · {progress?.settled}/{detail.totalJobs} 已结束本轮处理</p></div><strong>{progress?.percent}%</strong></header>
          <div className="batch-progress"><i style={{ width: `${progress?.percent ?? 0}%` }} /></div>
          <div className="batch-controls">
            {actions?.canStart && <button className="primary-button" disabled={busy} onClick={() => void command("start")}>启动批改</button>}
            {actions?.canPause && <button disabled={busy} onClick={() => void command("pause")}>暂停领取</button>}
            {actions?.canResume && <button className="primary-button" disabled={busy} onClick={() => void command("resume")}>恢复批改</button>}
            {actions?.canExport && <a className="button-link" href={withCourseQuery(batchExportHref(detail.id, `${detail.assignmentId}:${detail.rubricVersion}`), activeCourseId)}>导出成绩</a>}
            {detail.status !== "draft" && <a className="button-link primary-link" href={withCourseQuery(batchReviewHref(detail.id, firstReviewJob?.sessionId), activeCourseId)}>进入复核</a>}
          </div>
          <div className="batch-counts">{Object.entries(detail.counts).filter(([, count]) => count > 0).map(([status, count]) => <span key={status}>{status === "completed" ? "已确认" : batchStatusLabel(status)} <strong>{count}</strong></span>)}</div>
          {detail.status === "completed" && <p className="batch-review-hint">本轮批改已结束。无需复核的成绩可在列表确认，有复核提示的成绩请进入复核工作台。</p>}
          {(() => {
            const allJobs = detail.jobs ?? [];
            const visibleJobs = filterBatchDetailJobs(allJobs, jobFilter, jobSearch);
            const showSelection = allJobs.some(canConfirmFromBatchList);
            const selectedItems = selectedBatchConfirmItems(allJobs.filter((job) => !busyJobIds.includes(job.id)), selectedVersions);
            const visibleConfirmable = visibleJobs.filter((job) => canConfirmFromBatchList(job) && !busyJobIds.includes(job.id));
            const allVisibleSelected = visibleConfirmable.length > 0
              && visibleConfirmable.every((job) => selectedVersions[job.id] === job.resultVersion);
            const toggleSelections = (jobs: BatchJob[], checked: boolean) => setSelectedVersions((current) => {
              const next = { ...current };
              for (const job of jobs) {
                if (checked && canConfirmFromBatchList(job)) next[job.id] = job.resultVersion;
                else delete next[job.id];
              }
              return next;
            });
            const filterCounts = countBatchDetailJobsByFilter(allJobs);
            const hasJobFilter = jobFilter !== "all" || Boolean(jobSearch.trim());
            const filterTabs: Array<[BatchDetailJobFilter, string]> = [
              ["all", `全部 (${filterCounts.all})`],
              ["needs_review", `待复核 (${filterCounts.needs_review})`],
              ["waiting_for_teacher", `待回答 (${filterCounts.waiting_for_teacher})`],
              ["failed", `失败 (${filterCounts.failed})`],
              ["confirmed", `已确认 (${filterCounts.confirmed})`],
            ];
            return <>
              <div className="batch-detail-filters" aria-label="筛选批次作业">
                <input
                  type="search"
                  aria-label="搜索批次作业"
                  value={jobSearch}
                  onChange={(event) => setJobSearch(event.target.value)}
                  placeholder="搜索学生姓名、学号或作业…"
                />
                <div className="batch-detail-filter-tabs" role="tablist">
                  {filterTabs.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={jobFilter === key ? "active" : ""}
                      onClick={() => setJobFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="batch-detail-filter-count">显示 {visibleJobs.length}/{allJobs.length}</span>
                {hasJobFilter && (
                  <button
                    type="button"
                    className="sidebar-clear-filter"
                    onClick={() => {
                      setJobFilter("all");
                      setJobSearch("");
                    }}
                  >
                    重置筛选
                  </button>
                )}
                {showSelection && <button type="button" disabled={busy || selectedItems.length === 0}
                  onClick={() => confirmSelected(detail.id, selectedItems)}>
                  批量确认已选（{selectedItems.length} 份）
                </button>}
              </div>
              <div className="batch-job-table"><table><thead><tr>
                {showSelection && <th><input type="checkbox" aria-label="全选当前筛选中无需复核的作业"
                  checked={allVisibleSelected} disabled={busy || visibleConfirmable.length === 0}
                  onChange={(event) => toggleSelections(visibleConfirmable, event.target.checked)} /></th>}
                <th>学生</th><th>作业</th><th>状态</th><th>分数</th><th>置信度</th><th>尝试</th><th>操作</th>
              </tr></thead><tbody>{visibleJobs.length === 0 ? <tr><td colSpan={showSelection ? 8 : 7} className="muted">当前筛选条件下没有匹配的作业</td></tr> : visibleJobs.map((job) => {
            const jobBusy = busy || busyJobIds.includes(job.id);
            const canConfirm = canConfirmFromBatchList(job);
            return <tr key={job.id}>
              {showSelection && <td><span title={job.reviewStatus === "needs_review" && !canConfirm ? "存在复核提示，请进入复核工作台确认" : undefined}>
                <input type="checkbox" aria-label={`选择 ${job.studentName} 的 ${job.submissionTitle}`} disabled={jobBusy || !canConfirm}
                  checked={canConfirm && selectedVersions[job.id] === job.resultVersion}
                  onChange={(event) => toggleSelections([job], event.target.checked)} />
              </span></td>}
              <td>{job.studentName}<small>{job.studentNumber}</small></td>
              <td><a href={withCourseQuery(batchReviewHref(detail.id, job.sessionId), activeCourseId)}>{job.submissionTitle}</a></td>
              <td>
                <span className={`batch-status ${batchJobStatusTone(job)}`}>{batchJobStatusLabel(job)}</span>
                {job.lastErrorCode && <small>{userErrorMessage(job.lastErrorCode)}</small>}
              </td>
              <td>{formatBatchScore(job)}</td>
              <td>{formatBatchConfidence(job)}</td>
              <td>{job.attemptCount}/{job.maxAttempts}</td>
              <td><div className="batch-row-actions">
                {canRetryBatchJob(job) && <button disabled={jobBusy} onClick={() => void jobCommand(job, "retry")}>{retryingJobId === job.id ? "重试中…" : "重试"}</button>}
                {canConfirm && <button className="primary-button" disabled={jobBusy} onClick={() => confirmJob(job)}>确认</button>}
                {job.status === "waiting_for_teacher" && <div className="batch-answer">
                  <span>{job.question}</span>
                  <input aria-label={`回答 ${job.studentName}`} value={answers[job.id] ?? ""} onChange={(event) => setAnswers({ ...answers, [job.id]: event.target.value })} />
                  <button disabled={jobBusy || !(answers[job.id] ?? "").trim()} onClick={() => void jobCommand(job, "answer")}>回答</button>
                </div>}
                {!canRetryBatchJob(job) && !canConfirm && job.status !== "waiting_for_teacher" && "—"}
              </div></td>
            </tr>;
          })}</tbody></table></div>
            </>;
          })()}
        </section>}
      </div>
    </div>
    <PromptDialog
      open={Boolean(batchToRename)}
      title="重命名批改批次"
      label="批次名称"
      value={renameTitle}
      maxLength={120}
      busy={renamingBatch}
      error={renameError}
      onChange={setRenameTitle}
      onConfirm={() => void renameBatch()}
      onCancel={() => { setBatchToRename(undefined); setRenameError(""); }}
    />
    <ConfirmDialog
      open={Boolean(confirmState)}
      title={confirmState?.title ?? ""}
      description={confirmState?.description ?? ""}
      details={confirmState?.details}
      confirmLabel={confirmState?.confirmLabel}
      tone={confirmState?.tone}
      busy={busy}
      onConfirm={() => {
        const action = confirmState?.onConfirm;
        setConfirmState(undefined);
        if (action) void action();
      }}
      onCancel={closeConfirmDialog}
    />
  </div>;
}
