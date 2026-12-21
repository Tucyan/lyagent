import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog.js";
import { BatchExecutionPanel } from "../components/grading/BatchExecutionPanel.js";
import { BatchGuidedCreateForm } from "../components/grading/BatchGuidedCreateForm.js";
import { BatchUploadDraftPanel } from "../components/grading/BatchUploadDraftPanel.js";
import type {
  BatchFrozenRubric,
  BatchJob,
  BatchRecord,
  BatchUpload,
  BatchUploadItem,
} from "../components/grading/batch-types.js";
import { useConverterStatus } from "../components/grading/ConverterOfflineNotice.js";
import {
  readInitialAutoConfirmControlState,
  type AutoConfirmControlState,
} from "../components/grading/HighConfidenceAutoConfirmControl.js";
import { useToast } from "../components/ToastProvider.js";
import { apiErrorFromResponse, apiFetch, userErrorMessage, withJsonHeaders } from "../lib/api.js";
import { LatestRequestGate, startSerialPolling } from "../lib/async-state.js";
import { COURSE_CHANGED_EVENT, readCourseFromUrl, resolveActiveCourseId } from "../lib/course-context.js";
import {
  applyUploadDraftResponse,
  batchStatusLabel,
  canConfirmFromBatchList,
  completeCommittedUploadDraftRestore,
  formatBatchScore,
  shouldPollBatch,
  shouldPollBatchUpload,
  UploadDraftRequestTracker,
  type BatchDetailJobFilter,
} from "./grading-batch-page-model.js";
import { pickPreferredExportRubric } from "./grading-export-page-model.js";
import { buildAssetManifest } from "./grading-page-model.js";

type Batch = BatchRecord & { concurrency: number; totalJobs: number };

const DRAFT_STORAGE_KEY = "batch-grading-upload-draft";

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

type DraftOption = Pick<BatchUpload, "id" | "title" | "assignmentId" | "rubricVersion">;

export function GradingBatchPage() {
  const toast = useToast();
  const [rubrics, setRubrics] = useState<BatchFrozenRubric[]>([]);
  const [activeCourseId, setActiveCourseId] = useState(() => readCourseFromUrl());
  const [rubricKey, setRubricKey] = useState(
    localStorage.getItem(batchRubricStorageKey(readCourseFromUrl())) ?? "",
  );
  const [batches, setBatches] = useState<Batch[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [creatingBatch, setCreatingBatch] = useState(false);
  const [detail, setDetail] = useState<Batch>();
  const [uploadDraft, setUploadDraft] = useState<BatchUpload>();
  const [draftOptions, setDraftOptions] = useState<DraftOption[]>([]);
  const [draftListFailed, setDraftListFailed] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [assetFiles, setAssetFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("班级批量批改");
  const [titleManuallyEdited, setTitleManuallyEdited] = useState(false);
  const [batchToRename, setBatchToRename] = useState<Batch>();
  const [renameTitle, setRenameTitle] = useState("");
  const [renameError, setRenameError] = useState("");
  const [renamingBatch, setRenamingBatch] = useState(false);
  const [concurrency, setConcurrency] = useState(4);
  const [autoConfirmState, setAutoConfirmState] = useState<AutoConfirmControlState>(() =>
    readInitialAutoConfirmControlState("batch-auto-confirm"),
  );
  const [notice, setNotice] = useState("正在加载批次…");
  const [busy, setBusy] = useState(false);
  const [busyItemIds, setBusyItemIds] = useState<string[]>([]);
  const [busyJobIds, setBusyJobIds] = useState<string[]>([]);
  const [retryingItemId, setRetryingItemId] = useState<string>();
  const [retryingJobId, setRetryingJobId] = useState<string>();
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [identities, setIdentities] = useState<Record<string, { studentName: string; studentNumber: string }>>({});
  const [jobFilter, setJobFilter] = useState<BatchDetailJobFilter>("all");
  const [jobSearch, setJobSearch] = useState("");
  const [selectedJobVersions, setSelectedJobVersions] = useState<Record<string, number>>({});
  const [bulkConfirming, setBulkConfirming] = useState(false);
  const [historyScope, setHistoryScope] = useState<"all" | "rubric">("all");
  const [historySearch, setHistorySearch] = useState("");
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    details?: string[];
    confirmLabel?: string;
    tone?: "default" | "danger";
    onConfirm: () => Promise<void> | void;
  }>();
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

  const setItemBusy = (id: string, active: boolean) => {
    setBusyItemIds((current) =>
      active ? (current.includes(id) ? current : [...current, id]) : current.filter((item) => item !== id),
    );
  };
  const setJobBusy = (id: string, active: boolean) => {
    setBusyJobIds((current) =>
      active ? (current.includes(id) ? current : [...current, id]) : current.filter((item) => item !== id),
    );
  };

  const refreshList = async (
    rubric = selectedRubric,
    preferredBatchId = "",
    options: { scope?: "all" | "rubric"; courseId?: string } = {},
  ) => {
    const lease = listGate.current.begin();
    const effectiveCourseId = options.courseId ?? activeCourseId;
    const scope = options.scope ?? historyScope;
    const url =
      scope === "all" && effectiveCourseId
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
  useEffect(() => {
    let current = true;
    setDraftOptions([]);
    setDraftListFailed(false);
    if (!activeCourseId || uploadDraft?.id) return;
    void api<DraftOption[]>(`/api/grading/batch-uploads?courseId=${encodeURIComponent(activeCourseId)}`)
      .then((items) => {
        if (current) setDraftOptions(items);
      })
      .catch(() => {
        if (current) setDraftListFailed(true);
      });
    return () => {
      current = false;
    };
  }, [activeCourseId, uploadDraft?.id]);

  const refreshDraft = async (id = uploadDraft?.id) => {
    const lease = draftGate.current.begin();
    if (!id) return undefined;
    const next = await api<BatchUpload>(`/api/grading/batch-uploads/${id}`);
    if (!lease.isCurrent() || !applyUploadDraftResponse(uploadDraftIdRef.current, id, next, setUploadDraft)) {
      return undefined;
    }
    return next;
  };

  useEffect(() => {
    const loadForCourse = async () => {
      draftGate.current.invalidate();
      uploadDraftIdRef.current.set(undefined);
      setUploadDraft(undefined);
      setFiles([]);
      setAssetFiles([]);
      setIdentities({});
      setUploadErrors([]);
      try {
        const urlCourseId = readCourseFromUrl();
        const courses = urlCourseId
          ? [{ id: urlCourseId }]
          : await api<Array<{ id: string }>>("/api/courses").catch(() => []);
        const nextCourseId = urlCourseId || resolveActiveCourseId(courses, "");
        setActiveCourseId(nextCourseId);
        const rubricStorageKey = batchRubricStorageKey(nextCourseId);
        const draftStorageKey = batchDraftStorageKey(nextCourseId);
        const rawRubrics = await api<BatchFrozenRubric[]>(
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
        const nextBatches = await refreshList(
          nextRubrics.find((item) => `${item.assignmentId}:${item.version}` === key),
          requestedBatchId,
          { scope: initialHistoryScope, courseId: nextCourseId },
        );
        if (!nextBatches) return;
        if (nextBatches.some((batch) => batch.id === requestedBatchId)) {
          setCreatingBatch(false);
          setNotice("已返回当前批次。");
          return;
        }
        const draftId = localStorage.getItem(draftStorageKey);
        if (draftId) {
          try {
            uploadDraftIdRef.current.set(draftId);
            const restored = await refreshDraft(draftId);
            const wasAlreadyCommitted =
              restored &&
              completeCommittedUploadDraftRestore(restored, uploadDraftIdRef.current, {
                invalidateRequests: () => draftGate.current.invalidate(),
                removeStoredDraft: () => localStorage.removeItem(draftStorageKey),
                clearDraft: () => setUploadDraft(undefined),
                selectBatch: (id) => {
                  selectedIdRef.current = id;
                  setSelectedId(id);
                },
              });
            if (restored && !wasAlreadyCommitted) {
              setRubricKey(`${restored.assignmentId}:${restored.rubricVersion}`);
              setNotice("已恢复上次未完成的批次上传草稿。");
            }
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

  const pollingBatch = detail ? shouldPollBatch(detail) : false;
  useEffect(() => {
    if (!detail?.id || !pollingBatch) return;
    return startSerialPolling(
      async () => {
        const next = await refreshDetail(detail.id);
        if (next) await refreshList();
      },
      { intervalMs: 800, onError: (error) => setNotice((error as Error).message) },
    );
  }, [detail?.id, pollingBatch, rubricKey]);

  useEffect(() => {
    if (!uploadDraft || !shouldPollBatchUpload(uploadDraft)) return;
    return startSerialPolling(
      async () => {
        await refreshDraft(uploadDraft.id);
      },
      { intervalMs: 800, onError: (error) => setNotice((error as Error).message) },
    );
  }, [uploadDraft?.id, uploadDraft?.status, uploadDraft?.items.map(({ status }) => status).join(",")]);

  const openDraft = async (id: string) => {
    const option = draftOptions.find((draft) => draft.id === id);
    if (!option || busy) return;
    setBusy(true);
    const lease = draftGate.current.begin();
    try {
      const draft = await api<BatchUpload>(`/api/grading/batch-uploads/${id}`);
      if (!lease.isCurrent()) return;
      if (
        draft.status !== "draft" ||
        draft.assignmentId !== option.assignmentId ||
        draft.rubricVersion !== option.rubricVersion
      ) {
        setDraftOptions((items) => items.filter((item) => item.id !== id));
        setNotice("草稿已变更，请刷新批次列表。");
        return;
      }
      uploadDraftIdRef.current.set(id);
      localStorage.setItem(batchDraftStorageKey(activeCourseId), id);
      const key = `${draft.assignmentId}:${draft.rubricVersion}`;
      setRubricKey(key);
      localStorage.setItem(batchRubricStorageKey(activeCourseId), key);
      setCreatingBatch(false);
      setUploadDraft(draft);
      setUploadErrors([]);
      setIdentities({});
      setNotice("已恢复上传草稿，可继续补充、替换或取消。");
    } catch (error) {
      if (lease.isCurrent()) toast.fromError(error);
    } finally {
      setBusy(false);
    }
  };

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
      setBatches((current) =>
        current.map((item) => (item.id === updated.id ? { ...item, title: updated.title } : item)),
      );
      setDetail((current) => (current?.id === updated.id ? { ...current, title: updated.title } : current));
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
    setSelectedJobVersions({});
    selectedIdRef.current = id;
    detailGate.current.invalidate();
    setSelectedId(id);
    setDetail((current) => (current?.id === id ? current : undefined));
  };

  const uploadItem = async (draft: BatchUpload, item: BatchUploadItem, file: File) => {
    const manifest = buildAssetManifest(assetFiles);
    const form = new FormData();
    form.set("file", file);
    assetFiles.forEach((asset) => form.append("asset", asset));
    form.set("assetManifest", JSON.stringify(manifest));
    const response = await apiFetch(`/api/grading/batch-uploads/${draft.id}/items/${item.id}/file`, {
      method: "PUT",
      body: form,
    });
    if (!response.ok) throw await apiErrorFromResponse(response, `${file.name} 上传失败`);
    const uploaded = (await response.json()) as BatchUploadItem;
    if (uploaded.status === "failed") {
      setUploadDraft((current) =>
        current?.id === draft.id
          ? { ...current, items: current.items.map((entry) => (entry.id === uploaded.id ? uploaded : entry)) }
          : current,
      );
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
          title,
          assignmentId: selectedRubric.assignmentId,
          rubricVersion: selectedRubric.version,
          concurrency,
          autoConfirmHighConfidence: autoConfirmState.enabled,
          autoConfirmOverallThreshold: autoConfirmState.overallThreshold,
          autoConfirmMinimumThreshold: autoConfirmState.minimumThreshold,
          items: files.map(({ name }) => ({ filename: name })),
        }),
      });
      if (autoConfirmState.customSavedEnabled && autoConfirmState.applyMode === "once") {
        setAutoConfirmState(readInitialAutoConfirmControlState("batch-auto-confirm"));
      }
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
          try {
            await uploadItem(draft, next.item, next.file);
          } catch (error) {
            errors.push(`${next.file.name}：${(error as Error).message}`);
            setUploadErrors([...errors]);
          } finally {
            completed += 1;
            setNotice(
              `已上传 ${completed}/${files.length} 份报告${errors.length ? `（${errors.length} 份需要处理）` : ""}。`,
            );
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
    } finally {
      setBusy(false);
    }
  };

  const patchIdentity = async (item: BatchUploadItem) => {
    if (!uploadDraft) return;
    const identity = identities[item.id] ?? {
      studentName: item.studentName ?? "",
      studentNumber: item.studentNumber ?? "",
    };
    setItemBusy(item.id, true);
    try {
      await api(`/api/grading/batch-uploads/${uploadDraft.id}/items/${item.id}/identity`, {
        method: "PATCH",
        body: JSON.stringify(identity),
      });
      await refreshDraft(uploadDraft.id);
      toast.success(`已保存 ${item.filename} 的学生身份。`);
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    } finally {
      setItemBusy(item.id, false);
    }
  };

  const performDraftItemCommand = async (item: BatchUploadItem, action: "retry" | "remove") => {
    if (!uploadDraft) return;
    if (action === "retry") setRetryingItemId(item.id);
    setItemBusy(item.id, true);
    try {
      await api(
        `/api/grading/batch-uploads/${uploadDraft.id}/items/${item.id}${action === "retry" ? "/retry" : ""}`,
        {
          method: action === "retry" ? "POST" : "DELETE",
          ...(action === "retry" ? { body: "{}" } : {}),
        },
      );
      await refreshDraft(uploadDraft.id);
      if (action === "remove") toast.info(`已从上传草稿中移除 ${item.filename}。`);
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    } finally {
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

  const replaceDraftItem = (item: BatchUploadItem, replacement: File) => {
    if (!uploadDraft) return;
    setItemBusy(item.id, true);
    void uploadItem(uploadDraft, item, replacement)
      .then(() => {
        toast.success(`已替换 ${item.filename}`);
        return refreshDraft(uploadDraft.id);
      })
      .catch((error) => {
        setNotice((error as Error).message);
        toast.fromError(error);
      })
      .finally(() => setItemBusy(item.id, false));
  };

  const commitDraft = async () => {
    if (!uploadDraft) return;
    setBusy(true);
    try {
      const batch = await api<Batch>(`/api/grading/batch-uploads/${uploadDraft.id}/commit`, {
        method: "POST",
        body: "{}",
      });
      localStorage.removeItem(batchDraftStorageKey(activeCourseId));
      uploadDraftIdRef.current.set(undefined);
      setUploadDraft(undefined);
      setUploadErrors([]);
      setAssetFiles([]);
      selectedIdRef.current = batch.id;
      setSelectedId(batch.id);
      setCreatingBatch(false);
      await refreshList();
      setNotice("正式批次已创建，点击“启动批改”开始并发评分。");
      toast.success("正式批次已创建，点击“启动批改”即可开始。");
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    } finally {
      setBusy(false);
    }
  };

  const performCancelDraft = async () => {
    if (!uploadDraft) return;
    setBusy(true);
    try {
      const result = await api<{ preservedSessionIds: string[] }>(`/api/grading/batch-uploads/${uploadDraft.id}`, {
        method: "DELETE",
      });
      localStorage.removeItem(batchDraftStorageKey(activeCourseId));
      uploadDraftIdRef.current.set(undefined);
      setUploadDraft(undefined);
      setUploadErrors([]);
      setAssetFiles([]);
      const msg = result.preservedSessionIds.length
        ? `草稿已取消；已创建的 ${result.preservedSessionIds.length} 个会话已安全保留。`
        : "上传草稿和未使用的暂存文件已清理。";
      setNotice(msg);
      toast.info(msg);
    } catch (error) {
      setNotice((error as Error).message);
      toast.fromError(error);
    } finally {
      setBusy(false);
    }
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
      toast.success(
        action === "start"
          ? "批量批改已启动。"
          : action === "pause"
            ? "已暂停领取新任务，正在运行的任务会自然结束。"
            : "已恢复批量批改。",
      );
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    } finally {
      setBusy(false);
    }
  };

  const jobCommand = async (job: BatchJob, action: "retry" | "answer") => {
    if (!detail) return;
    const batchId = detail.id;
    if (action === "retry") setRetryingJobId(job.id);
    setJobBusy(job.id, true);
    try {
      await api(`/api/grading/batches/${batchId}/jobs/${job.id}/${action}`, {
        method: "POST",
        body: JSON.stringify(action === "answer" ? { answer: answers[job.id] ?? "" } : {}),
      });
      if (selectedIdRef.current === batchId) await refreshDetail(batchId);
      toast.success(
        action === "retry"
          ? `${job.studentName} 已重新进入批改队列。`
          : `已回复 ${job.studentName} 的评分问题，批改将继续。`,
      );
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    } finally {
      if (action === "retry") setRetryingJobId(undefined);
      setJobBusy(job.id, false);
    }
  };

  const performConfirmJob = async (job: BatchJob) => {
    if (!detail || !canConfirmFromBatchList(job)) return;
    const batchId = detail.id;
    setJobBusy(job.id, true);
    try {
      await api(`/api/grading/batches/${batchId}/jobs/${job.id}/confirm`, {
        method: "POST",
        body: JSON.stringify({
          expectedVersion: job.resultVersion,
          reviewNote: "教师在批次列表正式确认成绩",
          acknowledgedReasons: job.reviewReasons ?? [],
        }),
      });
      if (selectedIdRef.current === batchId) {
        await Promise.all([refreshDetail(batchId), refreshList()]);
        setNotice(`${job.studentName} 的成绩已正式确认。`);
        toast.success(`${job.studentName} 的成绩已正式确认。`);
      }
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    } finally {
      setJobBusy(job.id, false);
    }
  };

  const confirmJob = (job: BatchJob) => {
    if (!detail || !canConfirmFromBatchList(job)) return;
    setConfirmState({
      title: "正式确认该学生成绩？",
      description: `确认将 ${job.studentName}（${job.studentNumber}）的当前得分（${formatBatchScore(job)}）正式入库并纳入班级成绩表？`,
      confirmLabel: "正式确认",
      onConfirm: () => performConfirmJob(job),
    });
  };

  const performBatchConfirm = async (batchId: string, jobs: Array<{ jobId: string; expectedVersion: number }>) => {
    setBulkConfirming(true);
    try {
      const result = await api<{ confirmedCount: number; skippedCount: number }>(
        `/api/grading/batches/${batchId}/jobs/batch-confirm`,
        {
          method: "POST",
          body: JSON.stringify({ jobs, reviewNote: "教师在批次列表批量确认成绩" }),
        },
      );
      if (selectedIdRef.current === batchId) {
        setSelectedJobVersions({});
        await Promise.all([refreshDetail(batchId), refreshList()]);
        const msg =
          result.skippedCount > 0
            ? `已确认 ${result.confirmedCount} 份成绩，${result.skippedCount} 份未确认。请核对下方结果。`
            : `已批量确认 ${result.confirmedCount} 份学生成绩。`;
        setNotice(msg);
        toast.success(msg);
      }
    } catch (error) {
      if (selectedIdRef.current === batchId) {
        setNotice((error as Error).message);
        toast.fromError(error);
      }
    } finally {
      setBulkConfirming(false);
    }
  };

  const confirmSelectedJobs = (batchId: string, jobs: Array<{ jobId: string; expectedVersion: number }>) => {
    if (jobs.length === 0) return;
    setConfirmState({
      title: `批量确认 ${jobs.length} 份学生成绩？`,
      description: `将把所选 ${jobs.length} 份无需额外复核的成绩正式入库，纳入班级汇总与成绩导出。`,
      confirmLabel: `确认入库（${jobs.length} 份）`,
      onConfirm: () => performBatchConfirm(batchId, jobs),
    });
  };

  const updateJobSelection = (job: BatchJob, selected: boolean) => {
    if (!canConfirmFromBatchList(job)) return;
    setSelectedJobVersions((current) => {
      const next = { ...current };
      if (selected) next[job.id] = job.resultVersion;
      else delete next[job.id];
      return next;
    });
  };

  const showGuidedCreate = !uploadDraft && (creatingBatch || !detail);
  const converterStatus = useConverterStatus(showGuidedCreate);
  const hQuery = historySearch.trim().toLowerCase();
  const filteredBatches = hQuery ? batches.filter((batch) => batch.title.toLowerCase().includes(hQuery)) : batches;

  return (
    <div className="batch-grading-page">
      <header className="workspace-header batch-grading-header">
        <div className="batch-header-title">
          <h1>批量作业批改</h1>
          <span className="batch-header-notice">{notice}</span>
        </div>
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
          {!uploadDraft && draftListFailed && <span role="alert">草稿列表加载失败，请刷新重试。</span>}
          {!uploadDraft && draftOptions.length > 0 && (
            <label>
              恢复上传草稿
              <select
                value=""
                disabled={busy || files.length > 0 || assetFiles.length > 0}
                onChange={(event) => void openDraft(event.target.value)}
              >
                <option value="">当前课程有 {draftOptions.length} 份未完成草稿</option>
                {draftOptions.map((draft) => {
                  const rubric = rubrics.find(
                    (r) => r.assignmentId === draft.assignmentId && r.version === draft.rubricVersion,
                  );
                  return (
                    <option key={draft.id} value={draft.id}>
                      {draft.title} · {rubric?.title} v{draft.rubricVersion}
                    </option>
                  );
                })}
              </select>
            </label>
          )}
          {uploadDraft && (
            <button
              type="button"
              disabled={busy || busyItemIds.length > 0}
              onClick={() => {
                draftGate.current.invalidate();
                uploadDraftIdRef.current.set(undefined);
                localStorage.removeItem(batchDraftStorageKey(activeCourseId));
                setUploadDraft(undefined);
                setAssetFiles([]);
                setCreatingBatch(false);
                setNotice("已保留服务端草稿。可在同一工作区、同一课程下继续上传。");
              }}
            >
              保留草稿并返回
            </button>
          )}
          {!showGuidedCreate && (
            <label>
              评分标准
              <select
                aria-label="批量评分标准"
                disabled={Boolean(uploadDraft) || busy}
                value={rubricKey}
                onChange={(event) => void chooseRubric(event.target.value)}
              >
                <option value="">选择冻结评分标准</option>
                {rubrics.map((rubric) => (
                  <option
                    key={`${rubric.assignmentId}:${rubric.version}`}
                    value={`${rubric.assignmentId}:${rubric.version}`}
                  >
                    {rubric.title} · v{rubric.version}
                  </option>
                ))}
              </select>
            </label>
          )}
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
          <nav>
            {filteredBatches.length === 0 ? (
              <p className="muted">{batches.length === 0 ? "尚无历史批次" : "没有匹配的历史批次"}</p>
            ) : (
              filteredBatches.map((batch) => (
                <div
                  className={`batch-history-card ${!showGuidedCreate && selectedId === batch.id ? "active" : ""}`}
                  key={batch.id}
                >
                  <button className="batch-history-select" type="button" onClick={() => chooseBatch(batch.id)}>
                    <strong>{batch.title}</strong>
                    <span>
                      {batchStatusLabel(batch.status)} · 已确认 {batch.counts.completed}/{batch.totalJobs} 份
                    </span>
                  </button>
                  <div className="grading-session-actions">
                    <button
                      type="button"
                      onClick={() => {
                        setBatchToRename(batch);
                        setRenameTitle(batch.title);
                        setRenameError("");
                      }}
                    >
                      重命名
                    </button>
                  </div>
                </div>
              ))
            )}
          </nav>
        </aside>
        <section className="batch-grading-main">
          {showGuidedCreate && (
            <BatchGuidedCreateForm
              rubrics={rubrics}
              rubricKey={rubricKey}
              selectedRubric={selectedRubric}
              onChooseRubric={(key) => void chooseRubric(key)}
              files={files}
              onChangeFiles={setFiles}
              assetFiles={assetFiles}
              onChangeAssetFiles={setAssetFiles}
              title={title}
              onChangeTitle={(next) => {
                setTitle(next);
                setTitleManuallyEdited(true);
              }}
              concurrency={concurrency}
              onChangeConcurrency={setConcurrency}
              autoConfirmState={autoConfirmState}
              onChangeAutoConfirmState={setAutoConfirmState}
              converterStatus={converterStatus}
              busy={busy}
              onSubmit={(event) => void create(event)}
            />
          )}
          {uploadDraft && (
            <BatchUploadDraftPanel
              uploadDraft={uploadDraft}
              uploadErrors={uploadErrors}
              onClearUploadErrors={() => setUploadErrors([])}
              identities={identities}
              onChangeIdentity={(itemId, next) => setIdentities({ ...identities, [itemId]: next })}
              busy={busy}
              busyItemIds={busyItemIds}
              retryingItemId={retryingItemId}
              onCommit={() => void commitDraft()}
              onCancel={cancelDraft}
              onPatchIdentity={(item) => void patchIdentity(item)}
              onDraftItemCommand={draftItemCommand}
              onReplaceItem={replaceDraftItem}
            />
          )}
          {!uploadDraft && !showGuidedCreate && detail && (
            <BatchExecutionPanel
              detail={detail}
              activeCourseId={activeCourseId}
              busy={busy}
              bulkConfirming={bulkConfirming}
              busyJobIds={busyJobIds}
              retryingJobId={retryingJobId}
              jobFilter={jobFilter}
              onChangeJobFilter={setJobFilter}
              jobSearch={jobSearch}
              onChangeJobSearch={setJobSearch}
              selectedJobVersions={selectedJobVersions}
              onChangeSelectedJobVersions={setSelectedJobVersions}
              onUpdateJobSelection={updateJobSelection}
              answers={answers}
              onChangeAnswer={(jobId, value) => setAnswers({ ...answers, [jobId]: value })}
              onCommand={(action) => void command(action)}
              onJobCommand={(job, action) => void jobCommand(job, action)}
              onConfirmJob={confirmJob}
              onConfirmSelectedJobs={confirmSelectedJobs}
            />
          )}
        </section>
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
        onCancel={() => {
          setBatchToRename(undefined);
          setRenameError("");
        }}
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
        onCancel={() => setConfirmState(undefined)}
      />
    </div>
  );
}
