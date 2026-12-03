import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog";
import { RichMarkdown } from "../components/RichMarkdown";
import { useToast } from "../components/ToastProvider";
import { KnowledgeDocumentTree } from "../components/knowledge/KnowledgeDocumentTree";
import { KnowledgeDraftWorkspace } from "../components/knowledge/KnowledgeDraftWorkspace";
import { KnowledgeHeader } from "../components/knowledge/KnowledgeHeader";
import { KnowledgeOnboarding } from "../components/knowledge/KnowledgeOnboarding";
import { MaterialAddModal, type MaterialAddTab } from "../components/knowledge/MaterialAddModal";
import { StudentSyncModal } from "../components/knowledge/StudentSyncModal";
import { VersionHistoryDrawer } from "../components/knowledge/VersionHistoryDrawer";
import {
  formatKnowledgeDate,
  type ConverterStatus,
  type Course,
  type Draft,
  type DraftViewMode,
  type ImportSummary,
  type KnowledgeView,
  type NumberedRelease,
  type Release,
  type TreeEntry,
} from "../components/knowledge/types";
import { apiErrorFromResponse, apiFetch, withJsonHeaders } from "../lib/api";
import { navigateWithinApp } from "../lib/app-navigation";
import { LatestRequestGate } from "../lib/async-state";
import {
  COURSE_CHANGED_EVENT,
  readCourseFromUrl,
  resolveActiveCourseId,
  withCourseQuery,
} from "../lib/course-context";
import { useUnsavedGuard } from "../lib/use-unsaved-guard";
import {
  buildPublishSummary,
  numberReleases,
  previewRepeatsTitle,
  resolveInitialKnowledgeView,
  validateDraftRenameFilename,
  type ImportStrategyMode,
} from "./knowledge-library-model";

const DRAFT_VIEW_MODE_KEY = "knowledge-draft-view-mode";
const TREE_COLLAPSED_KEY = "knowledge-tree-collapsed";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  const body = await response.text();
  return (body ? JSON.parse(body) : null) as T;
}

function readSavedDraftViewMode(): DraftViewMode {
  try {
    const saved = window.localStorage.getItem(DRAFT_VIEW_MODE_KEY);
    if (saved === "split" || saved === "preview" || saved === "edit") return saved;
  } catch {
    // ignore storage failures
  }
  return "split";
}

function readSavedTreeCollapsed(): boolean {
  try {
    return window.localStorage.getItem(TREE_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

export function KnowledgeLibraryPage() {
  const toast = useToast();
  const queryCourseId = readCourseFromUrl();
  const queryDocPath = new URLSearchParams(window.location.search).get("path") ?? "";

  const [courses, setCourses] = useState<Course[]>([]);
  const [courseId, setCourseId] = useState(queryCourseId);
  const [releases, setReleases] = useState<NumberedRelease[]>([]);
  const [activeReleaseId, setActiveReleaseId] = useState("");
  const [selectedReleaseId, setSelectedReleaseId] = useState("");
  const [releaseTree, setReleaseTree] = useState<TreeEntry[]>([]);
  const [releasePath, setReleasePath] = useState("");
  const [releaseContent, setReleaseContent] = useState("");
  const [drafts, setDrafts] = useState<ImportSummary[]>([]);
  const [currentImport, setCurrentImport] = useState<ImportSummary>();
  const [draft, setDraft] = useState<Draft>();
  const [draftPath, setDraftPath] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [savedDraftContent, setSavedDraftContent] = useState("");

  const [view, setView] = useState<KnowledgeView>("current");
  const [draftViewMode, setDraftViewMode] = useState<DraftViewMode>(readSavedDraftViewMode);
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(readSavedTreeCollapsed);
  const [treeQuery, setTreeQuery] = useState("");
  const [bannerMessage, setBannerMessage] = useState("");
  const [bannerKind, setBannerKind] = useState<"info" | "error">("info");
  const [busy, setBusy] = useState(false);
  const [converterStatus, setConverterStatus] = useState<ConverterStatus>("unknown");
  const [justPublished, setJustPublished] = useState<{ versionLabel: string; docCount: number }>();

  const [historyOpen, setHistoryOpen] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addModalTab, setAddModalTab] = useState<MaterialAddTab>("files");
  const [newDocName, setNewDocName] = useState("");
  const [newDocContent, setNewDocContent] = useState("");
  const [dragOver, setDragOver] = useState(false);

  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    details?: string[];
    confirmLabel?: string;
    tone?: "default" | "danger";
    onConfirm: () => Promise<void> | void;
  }>();
  const [promptState, setPromptState] = useState<{
    title: string;
    label: string;
    description?: string;
    value: string;
    placeholder?: string;
    suggestions?: string[];
    error?: string;
    onConfirm: (value: string) => Promise<boolean> | boolean;
  }>();

  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [syncConfigured, setSyncConfigured] = useState(false);
  const [syncServerUrl, setSyncServerUrl] = useState("");
  const [syncTokenInput, setSyncTokenInput] = useState("");
  const [syncCsrfToken, setSyncCsrfToken] = useState("");

  const directoryInput = useRef<HTMLInputElement>(null);
  const appendInput = useRef<HTMLInputElement>(null);
  const workspaceGate = useRef(new LatestRequestGate());
  const releaseGate = useRef(new LatestRequestGate());
  const releaseContentGate = useRef(new LatestRequestGate());
  const draftGate = useRef(new LatestRequestGate());
  const draftContentGate = useRef(new LatestRequestGate());
  const courseIdRef = useRef(courseId);
  const selectedReleaseIdRef = useRef(selectedReleaseId);
  const releasePathRef = useRef(releasePath);
  const currentImportIdRef = useRef(currentImport?.id);
  const draftRef = useRef(draft);
  const draftPathRef = useRef(draftPath);
  const draftContentRef = useRef(draftContent);
  const savedDraftContentRef = useRef(savedDraftContent);

  courseIdRef.current = courseId;
  selectedReleaseIdRef.current = selectedReleaseId;
  releasePathRef.current = releasePath;
  currentImportIdRef.current = currentImport?.id;
  draftRef.current = draft;
  draftPathRef.current = draftPath;
  draftContentRef.current = draftContent;
  savedDraftContentRef.current = savedDraftContent;

  const currentCourse = courses.find((course) => course.id === courseId);
  const activeRelease = releases.find((release) => release.id === activeReleaseId);
  const selectedRelease = releases.find((release) => release.id === selectedReleaseId);
  const releaseTitle = releaseTree.find((entry) => entry.path === releasePath)?.title;
  const dirty = Boolean(draft && draftPath && draftContent !== savedDraftContent);
  useUnsavedGuard(dirty);

  const hasDraft = Boolean(draft && currentImport);
  const isOnboarding = Boolean(courseId && !selectedRelease && !hasDraft);
  const isViewingHistory = Boolean(selectedRelease && activeReleaseId && selectedRelease.id !== activeReleaseId);

  const draftDirectories = useMemo(() => {
    const dirs = new Set<string>();
    for (const entry of draft?.tree ?? []) {
      const dir = entry.path.split("/").slice(0, -1).join("/");
      if (dir) dirs.add(dir);
    }
    return [...dirs].sort();
  }, [draft]);

  const existingPathsForAppend = useMemo(() => {
    if (draft?.tree) return draft.tree.map((entry) => entry.path);
    if (activeRelease && selectedReleaseId === activeRelease.id) return releaseTree.map((entry) => entry.path);
    return [];
  }, [draft, activeRelease, selectedReleaseId, releaseTree]);

  const showError = (message: string) => {
    setBannerMessage(message);
    setBannerKind("error");
  };

  const showProgress = (message: string) => {
    setBannerMessage(message);
    setBannerKind("info");
  };

  const clearBanner = () => {
    setBannerMessage("");
    setBannerKind("info");
  };

  const updateDraftViewMode = (mode: DraftViewMode) => {
    setDraftViewMode(mode);
    try {
      window.localStorage.setItem(DRAFT_VIEW_MODE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  };

  const toggleTreeCollapsed = () => {
    setTreeCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(TREE_COLLAPSED_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const resetCourseState = (nextCourseId: string) => {
    courseIdRef.current = nextCourseId;
    workspaceGate.current.invalidate();
    releaseGate.current.invalidate();
    releaseContentGate.current.invalidate();
    draftGate.current.invalidate();
    draftContentGate.current.invalidate();
    setCourseId(nextCourseId);
    selectedReleaseIdRef.current = "";
    releasePathRef.current = "";
    currentImportIdRef.current = undefined;
    draftPathRef.current = "";
    setReleases([]);
    setActiveReleaseId("");
    setSelectedReleaseId("");
    setReleaseTree([]);
    setReleasePath("");
    setReleaseContent("");
    setDrafts([]);
    setCurrentImport(undefined);
    setDraft(undefined);
    setDraftPath("");
    setDraftContent("");
    setSavedDraftContent("");
    setJustPublished(undefined);
    setHistoryOpen(false);
    clearBanner();
    setBusy(false);
  };

  const refreshCourses = async (preferredCourseId = courseId) => {
    const next = await api<Course[]>("/api/courses");
    setCourses(next);
    const selected = resolveActiveCourseId(next, preferredCourseId);
    courseIdRef.current = selected;
    setCourseId(selected);
    const currentQuery = readCourseFromUrl();
    if (selected !== currentQuery) {
      navigateWithinApp(selected ? `/knowledge?course=${encodeURIComponent(selected)}` : "/knowledge", true);
    }
    return selected;
  };

  const readReleaseFile = async (targetCourseId: string, releaseId: string, targetPath: string) => {
    const lease = releaseContentGate.current.begin();
    releasePathRef.current = targetPath;
    setReleasePath(targetPath);
    setReleaseContent("");
    if (!targetPath) {
      if (lease.isCurrent()) setReleaseContent("");
      return;
    }
    const result = await api<{ content: string }>(
      `/api/courses/${targetCourseId}/releases/${releaseId}/content?path=${encodeURIComponent(targetPath)}`,
    );
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current || releaseId !== selectedReleaseIdRef.current || targetPath !== releasePathRef.current) return;
    setReleaseContent(result.content);
  };

  const loadRelease = async (targetCourseId: string, releaseId: string, preferredPath = "") => {
    const lease = releaseGate.current.begin();
    if (!releaseId) {
      if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return;
      selectedReleaseIdRef.current = "";
      releasePathRef.current = "";
      setSelectedReleaseId("");
      setReleaseTree([]);
      setReleasePath("");
      setReleaseContent("");
      return;
    }
    const tree = await api<TreeEntry[]>(`/api/courses/${targetCourseId}/releases/${releaseId}/tree`);
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return;
    const targetPath = tree.some((entry) => entry.path === preferredPath) ? preferredPath : tree[0]?.path ?? "";
    selectedReleaseIdRef.current = releaseId;
    setSelectedReleaseId(releaseId);
    setReleaseTree(tree);
    await readReleaseFile(targetCourseId, releaseId, targetPath);
  };

  const readDraftFile = async (targetCourseId: string, importId: string, targetPath: string) => {
    const lease = draftContentGate.current.begin();
    draftPathRef.current = targetPath;
    setDraftPath(targetPath);
    setDraftContent("");
    setSavedDraftContent("");
    if (!targetPath) {
      setDraftContent("");
      setSavedDraftContent("");
      return;
    }
    const result = await api<{ content: string }>(
      `/api/courses/${targetCourseId}/imports/${importId}/content?path=${encodeURIComponent(targetPath)}`,
    );
    if (!lease.isCurrent()) return;
    if (targetCourseId === courseIdRef.current && importId === currentImportIdRef.current && targetPath === draftPathRef.current) {
      draftContentRef.current = result.content;
      savedDraftContentRef.current = result.content;
      setDraftContent(result.content);
      setSavedDraftContent(result.content);
    }
  };

  const loadDraft = async (targetCourseId: string, imported: ImportSummary, preferredPath = "") => {
    const lease = draftGate.current.begin();
    currentImportIdRef.current = imported.id;
    draftPathRef.current = "";
    setCurrentImport(undefined);
    setDraft(undefined);
    setDraftPath("");
    setDraftContent("");
    setSavedDraftContent("");
    const nextDraft = await api<Draft>(`/api/courses/${targetCourseId}/imports/${imported.id}/tree`);
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return;
    const targetPath = nextDraft.tree.some((entry) => entry.path === preferredPath) ? preferredPath : nextDraft.tree[0]?.path ?? "";
    setCurrentImport({ ...imported, draftVersion: nextDraft.version, manifestHash: nextDraft.manifestHash });
    setDraft(nextDraft);
    await readDraftFile(targetCourseId, imported.id, targetPath);
  };

  const refreshWorkspace = async (targetCourseId: string, preferredReleaseId = "", preferredDraftId = "", preferredPath = "") => {
    if (!targetCourseId) return undefined;
    const lease = workspaceGate.current.begin();
    const [releasesResult, activeResult, draftsResult] = await Promise.allSettled([
      api<Release[]>(`/api/courses/${targetCourseId}/releases`),
      api<Release | null>(`/api/courses/${targetCourseId}/active`),
      api<ImportSummary[]>(`/api/courses/${targetCourseId}/drafts`),
    ]);
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return undefined;
    if (releasesResult.status === "rejected") throw releasesResult.reason;
    if (draftsResult.status === "rejected") throw draftsResult.reason;
    const nextReleases = releasesResult.value;
    const active = activeResult.status === "fulfilled" ? activeResult.value : null;
    const activeError = activeResult.status === "rejected" ? (activeResult.reason as Error).message : undefined;
    const nextDrafts = draftsResult.value;
    const numbered = numberReleases(nextReleases);
    setReleases(numbered);
    setActiveReleaseId(active?.id ?? "");
    setDrafts(nextDrafts);
    const releaseId = numbered.some((release) => release.id === preferredReleaseId)
      ? preferredReleaseId
      : active?.id ?? numbered[0]?.id ?? "";
    await loadRelease(targetCourseId, releaseId, preferredPath);
    const selectedDraft = nextDrafts.find((candidate) => candidate.id === preferredDraftId) ?? nextDrafts[0];
    if (selectedDraft) {
      await loadDraft(targetCourseId, selectedDraft, preferredPath);
    } else {
      if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return undefined;
      currentImportIdRef.current = undefined;
      draftPathRef.current = "";
      setCurrentImport(undefined);
      setDraft(undefined);
      setDraftPath("");
      setDraftContent("");
      setSavedDraftContent("");
    }
    return {
      hasActiveRelease: Boolean(active?.id),
      releaseCount: numbered.length,
      draftCount: nextDrafts.length,
      activeError,
    };
  };

  useEffect(() => {
    refreshCourses(queryCourseId).catch((error: Error) => showError(error.message));
  }, []);

  useEffect(() => {
    resetCourseState(queryCourseId);
  }, [queryCourseId]);

  useEffect(() => {
    const syncRoute = () => {
      const nextCourseId = readCourseFromUrl();
      if (nextCourseId && nextCourseId !== courseIdRef.current) {
        setTreeQuery("");
        setView("current");
        resetCourseState(nextCourseId);
      }
    };
    window.addEventListener("popstate", syncRoute);
    window.addEventListener(COURSE_CHANGED_EVENT, syncRoute);
    return () => {
      window.removeEventListener("popstate", syncRoute);
      window.removeEventListener(COURSE_CHANGED_EVENT, syncRoute);
    };
  }, []);

  useEffect(() => {
    if (!courseId) return;
    setBusy(true);
    const requestCourseId = courseId;
    refreshWorkspace(requestCourseId, "", "", queryDocPath)
      .then((summary) => {
        if (requestCourseId !== courseIdRef.current || !summary) return;
        const initial = resolveInitialKnowledgeView({
          hasCourse: true,
          hasActiveRelease: summary.hasActiveRelease,
          hasDraft: summary.draftCount > 0,
          requestedPath: queryDocPath || undefined,
        });
        setView(initial === "draft" ? "draft" : "current");
        if (summary.activeError) {
          showError(
            summary.releaseCount > 0
              ? "当前课程资料未通过校验，请在「版本历史」中切换可用的历史版本，或重新导入并发布资料。"
              : "当前课程资料未通过校验，请重新导入讲义并发布。",
          );
        } else {
          clearBanner();
        }
      })
      .catch((error: Error) => {
        if (requestCourseId === courseIdRef.current) showError(error.message);
      })
      .finally(() => {
        if (requestCourseId === courseIdRef.current) setBusy(false);
      });
  }, [courseId]);

  const refreshStudentSync = async () => {
    try {
      const res = await apiFetch("/api/system/student-sync", { cache: "no-store" });
      const csrf = res.headers.get("x-csrf-token") ?? "";
      if (csrf) setSyncCsrfToken(csrf);
      if (res.ok) {
        const data = (await res.json()) as { configured: boolean; serverUrl?: string };
        setSyncConfigured(data.configured);
        if (data.serverUrl) setSyncServerUrl(data.serverUrl);
      }
    } catch {
      // ignore when sync endpoint is not active
    }
  };

  useEffect(() => {
    void refreshStudentSync();
    let cancelled = false;
    void apiFetch("/api/system/runtime", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { converter?: { status?: string } } | null) => {
        if (cancelled || !data?.converter?.status) return;
        setConverterStatus(data.converter.status === "ready" ? "ready" : "unavailable");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const persistDraft = async (): Promise<Draft | undefined> => {
    const activeCourseId = courseIdRef.current;
    const importId = currentImportIdRef.current;
    const activeDraft = draftRef.current;
    const targetPath = draftPathRef.current;
    const content = draftContentRef.current;
    if (!activeCourseId || !importId || !activeDraft || !targetPath) return activeDraft;
    if (content === savedDraftContentRef.current) return activeDraft;
    const updated = await api<Draft>(`/api/courses/${activeCourseId}/imports/${importId}/content`, {
      method: "PATCH",
      body: JSON.stringify({ expectedVersion: activeDraft.version, path: targetPath, content }),
    });
    if (activeCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return updated;
    draftRef.current = updated;
    setDraft(updated);
    setCurrentImport((prev) => (prev && prev.id === importId ? { ...prev, draftVersion: updated.version, manifestHash: updated.manifestHash } : prev));
    savedDraftContentRef.current = content;
    setSavedDraftContent(content);
    const nextDrafts = await api<ImportSummary[]>(`/api/courses/${activeCourseId}/drafts`);
    if (activeCourseId === courseIdRef.current && importId === currentImportIdRef.current && targetPath === draftPathRef.current) {
      setDrafts(nextDrafts);
    }
    return updated;
  };

  const upload = async (
    files: FileList | File[] | null,
    mode: "auto" | ImportStrategyMode = "auto",
  ): Promise<ImportSummary | undefined> => {
    if (!courseId || !files?.length) return undefined;
    const requestCourseId = courseId;

    const resolvedMode: ImportStrategyMode = (() => {
      if (mode !== "auto") return mode;
      if (currentImport && draft) return "append-draft";
      if (activeReleaseId) return "revise-and-append";
      return "new";
    })();

    try {
      setBusy(true);
      clearBanner();
      const selected = [...files];
      const directMdFiles = selected.filter((file) => /\.(?:md|markdown)$/i.test(file.name));
      const convertibleFiles = selected.filter((file) => /\.(?:docx|pdf|txt)$/i.test(file.name));
      if (!directMdFiles.length && !convertibleFiles.length) {
        throw new Error("未选择有效的资料文件（支持 .md、.markdown、.txt、.docx、.pdf）");
      }
      showProgress(convertibleFiles.length ? "正在转换文档并整理资料…" : "正在读取并整理资料…");
      const preparedFiles = await Promise.all(
        directMdFiles.map(async (file) => ({
          relativePath: ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).replaceAll("\\", "/"),
          content: await file.text(),
        })),
      );
      if (convertibleFiles.length > 0) {
        const form = new FormData();
        for (const file of convertibleFiles) {
          const relPath = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).replaceAll("\\", "/");
          form.append("file", file, relPath);
        }
        const response = await apiFetch(`/api/courses/${requestCourseId}/convert-documents`, {
          method: "POST",
          body: form,
        });
        if (!response.ok) throw await apiErrorFromResponse(response, "文档转换失败");
        const converted = (await response.json()) as { files: Array<{ relativePath: string; content: string }> };
        preparedFiles.push(...converted.files);
      }
      const payload = { files: preparedFiles };

      if (resolvedMode === "append-draft" && currentImport && draftRef.current) {
        const latestDraft = (await persistDraft()) ?? draftRef.current;
        const targetImportId = currentImport.id;
        const updated = await api<Draft>(`/api/courses/${requestCourseId}/imports/${targetImportId}/files`, {
          method: "POST",
          body: JSON.stringify({ expectedVersion: latestDraft.version, files: payload.files }),
        });
        if (requestCourseId === courseIdRef.current && targetImportId === currentImportIdRef.current) {
          draftRef.current = updated;
          setDraft(updated);
          setCurrentImport({ ...currentImport, draftVersion: updated.version, manifestHash: updated.manifestHash });
          const stillHasUnsavedCurrent = Boolean(
            draftPathRef.current && draftContentRef.current !== savedDraftContentRef.current,
          );
          if (!stillHasUnsavedCurrent) {
            const firstAddedPath = payload.files[0]?.relativePath ?? updated.tree[0]?.path ?? "";
            await readDraftFile(requestCourseId, targetImportId, firstAddedPath);
          }
          const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
          if (requestCourseId === courseIdRef.current) {
            setDrafts(nextDrafts);
            setView("draft");
            clearBanner();
            toast.success(
              stillHasUnsavedCurrent
                ? `已追加 ${payload.files.length} 篇资料；当前文件未保存内容已保留。`
                : `已向当前草稿追加 ${payload.files.length} 篇资料`,
            );
          }
        }
        return currentImport;
      }

      if (resolvedMode === "revise-and-append" && activeReleaseId) {
        const revision = await api<ImportSummary>(
          `/api/courses/${requestCourseId}/releases/${activeReleaseId}/revisions`,
          { method: "POST" },
        );
        if (requestCourseId !== courseIdRef.current) return undefined;
        try {
          const updated = await api<Draft>(`/api/courses/${requestCourseId}/imports/${revision.id}/files`, {
            method: "POST",
            body: JSON.stringify({ expectedVersion: revision.draftVersion, files: payload.files }),
          });
          if (requestCourseId !== courseIdRef.current) return undefined;
          const nextSummary: ImportSummary = {
            ...revision,
            draftVersion: updated.version,
            manifestHash: updated.manifestHash,
          };
          currentImportIdRef.current = nextSummary.id;
          draftRef.current = updated;
          setCurrentImport(nextSummary);
          setDraft(updated);
          const firstAddedPath = payload.files[0]?.relativePath ?? updated.tree[0]?.path ?? "";
          await readDraftFile(requestCourseId, nextSummary.id, firstAddedPath);
          const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
          if (requestCourseId === courseIdRef.current) {
            setDrafts(nextDrafts);
            setView("draft");
            setJustPublished(undefined);
            clearBanner();
            toast.success(`已保留原版本讲义并追加 ${payload.files.length} 篇新资料，核对后即可发布`);
          }
          return nextSummary;
        } catch (appendError) {
          // If appending into the newly created revision fails (e.g. duplicate path), load the revision or clean up cleanly
          await api(`/api/courses/${requestCourseId}/imports/${revision.id}`, { method: "DELETE" }).catch(() => undefined);
          throw appendError;
        }
      }

      const imported = await api<ImportSummary>(`/api/courses/${requestCourseId}/imports`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (requestCourseId === courseIdRef.current) {
        try {
          await loadDraft(requestCourseId, imported);
          const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
          if (requestCourseId === courseIdRef.current) {
            setDrafts(nextDrafts);
            setView("draft");
            setJustPublished(undefined);
            clearBanner();
            toast.success(`已导入 ${payload.files.length} 篇资料并生成草稿，核对无误后点击「发布并生效」`);
          }
        } catch {
          if (requestCourseId === courseIdRef.current) showError("草稿已创建，暂时无法打开，请刷新页面。");
        }
      }
      return imported;
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
      return undefined;
    } finally {
      if (directoryInput.current) directoryInput.current.value = "";
      if (appendInput.current) appendInput.current.value = "";
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const performDeleteCurrentDraft = async () => {
    if (!courseId || !currentImport) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    try {
      setBusy(true);
      await api(`/api/courses/${requestCourseId}/imports/${importId}`, { method: "DELETE" });
      if (requestCourseId !== courseIdRef.current) return;
      const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
      if (requestCourseId !== courseIdRef.current) return;
      setDrafts(nextDrafts);
      if (nextDrafts[0]) {
        await loadDraft(requestCourseId, nextDrafts[0]);
      } else {
        currentImportIdRef.current = undefined;
        draftPathRef.current = "";
        setCurrentImport(undefined);
        setDraft(undefined);
        setDraftPath("");
        setDraftContent("");
        setSavedDraftContent("");
        setView("current");
      }
      clearBanner();
      toast.info("已删除修订草稿，已发布的正式版本不受影响。");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const createRevision = async (releaseId: string) => {
    if (!courseId || !releaseId) return;
    const requestCourseId = courseId;
    try {
      setBusy(true);
      const revision = await api<ImportSummary>(`/api/courses/${requestCourseId}/releases/${releaseId}/revisions`, { method: "POST" });
      if (requestCourseId !== courseIdRef.current) return;
      await loadDraft(requestCourseId, revision);
      const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
      if (requestCourseId !== courseIdRef.current) return;
      setDrafts(nextDrafts);
      setView("draft");
      setJustPublished(undefined);
      clearBanner();
      const versionLabel = releases.find((release) => release.id === releaseId)?.versionLabel ?? "所选版本";
      toast.info(`已基于 ${versionLabel} 创建草稿，修改不影响当前线上答疑`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const saveDraft = async () => {
    const requestCourseId = courseId;
    const importId = currentImport?.id;
    const targetPath = draftPath;
    try {
      setBusy(true);
      await persistDraft();
      if (requestCourseId === courseIdRef.current && importId === currentImportIdRef.current && targetPath === draftPathRef.current) {
        clearBanner();
        toast.success("修改已保存到草稿");
      }
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const performEditTree = async (
    operation:
      | { type: "rename"; path: string; name: string }
      | { type: "move"; path: string; directory: string }
      | { type: "delete"; path: string },
    options: { inlinePromptError?: boolean } = {},
  ): Promise<boolean> => {
    if (!courseId || !currentImport || !draft) return false;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    try {
      setBusy(true);
      const next = await api<Draft>(`/api/courses/${requestCourseId}/imports/${importId}/tree`, {
        method: "PATCH",
        body: JSON.stringify({ expectedVersion: draft.version, operations: [operation] }),
      });
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return true;
      setDraft(next);
      setCurrentImport({ ...currentImport, draftVersion: next.version, manifestHash: next.manifestHash });
      const keepCurrentFile = operation.type === "delete" && targetPath !== operation.path
        && next.tree.some((entry) => entry.path === targetPath);
      if (!keepCurrentFile) await readDraftFile(requestCourseId, importId, next.tree[0]?.path ?? "");
      const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current) return true;
      setDrafts(nextDrafts);
      clearBanner();
      toast.info(operation.type === "delete" ? "已从当前草稿移除文件" : "草稿目录已更新");
      return true;
    } catch (error) {
      if (requestCourseId === courseIdRef.current) {
        const message = (error as Error).message;
        if (options.inlinePromptError) {
          setPromptState((current) => (current ? { ...current, error: message } : current));
        } else {
          showError(message);
        }
      }
      return false;
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const editTree = async (
    operation:
      | { type: "rename"; path: string; name: string }
      | { type: "move"; path: string; directory: string }
      | { type: "delete"; path: string },
  ): Promise<boolean> => {
    if (operation.type === "rename") {
      const validationError = validateDraftRenameFilename(operation.name);
      if (validationError) {
        setPromptState((current) => (current ? { ...current, error: validationError } : current));
        return false;
      }
    }
    if (dirty) {
      setConfirmState({
        title: "放弃未保存的正文修改？",
        description: "调整目录结构前，当前尚未保存的正文修改将被丢弃。",
        confirmLabel: "放弃修改并继续",
        tone: "danger",
        onConfirm: () => void performEditTree(operation),
      });
      return true;
    }
    return performEditTree(operation, { inlinePromptError: true });
  };

  const performRerun = async () => {
    if (!courseId || !currentImport) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    const expectedVersion = draftRef.current?.version;
    try {
      setBusy(true);
      showProgress("正在基于已保存正文重新整理资料目录…");
      const next = await api<Draft>(`/api/courses/${requestCourseId}/imports/${importId}/rerun`, {
        method: "POST",
        ...(expectedVersion !== undefined ? { body: JSON.stringify({ expectedVersion }) } : {}),
      });
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return;
      draftRef.current = next;
      setDraft(next);
      setCurrentImport({ ...currentImport, draftVersion: next.version, manifestHash: next.manifestHash });
      await readDraftFile(requestCourseId, importId, next.tree[0]?.path ?? "");
      const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
      if (requestCourseId === courseIdRef.current && importId === currentImportIdRef.current) {
        setDrafts(nextDrafts);
      }
      clearBanner();
      toast.success("已基于当前已保存正文重新整理目录");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const rerun = () => {
    setConfirmState({
      title: "基于已保存正文重新整理目录？",
      description: dirty
        ? "当前文档有未保存的编辑内容，继续操作会丢弃未保存修改（建议先点击「保存修改」）。已保存的正文内容会被保留，但手动调整过的目录路径与文件拆分会被重新规划；不会影响已发布的正式版本。"
        : "将基于当前草稿中已保存的正文重新规划目录与文件拆分。已保存的正文会保留，但手动调整过的目录路径和文件名会被重置；不会影响已发布的正式版本。",
      confirmLabel: dirty ? "放弃未保存修改并整理" : "继续重新整理",
      tone: "danger",
      onConfirm: () => performRerun(),
    });
  };

  const performPublish = async () => {
    if (!courseId || !currentImport || !draft) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    const docCount = draft.tree.length;
    const nextVersionNumber = releases.length + 1;
    try {
      setBusy(true);
      const readyDraft = await persistDraft();
      if (!readyDraft) return;
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return;
      const release = await api<Release>(`/api/courses/${requestCourseId}/imports/${importId}/publish`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion: readyDraft.version, expectedManifestHash: readyDraft.manifestHash }),
      });
      if (requestCourseId !== courseIdRef.current) return;
      await refreshWorkspace(requestCourseId, release.id);
      if (requestCourseId !== courseIdRef.current) return;
      setView("current");
      clearBanner();
      setJustPublished({ versionLabel: `v${nextVersionNumber}`, docCount });
      toast.success(`已发布并启用 v${nextVersionNumber}`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const publish = () => {
    if (!courseId || !currentImport || !draft) return;
    const baseReleaseLabel = currentImport.baseReleaseId
      ? releases.find((release) => release.id === currentImport.baseReleaseId)?.versionLabel
      : undefined;
    const summary = buildPublishSummary({
      draftCount: draft.tree.length,
      baseReleaseLabel,
      nextVersionNumber: releases.length + 1,
      isDirty: dirty,
    });
    setConfirmState({
      title: summary.title,
      description: summary.description,
      details: summary.details,
      confirmLabel: summary.confirmLabel,
      onConfirm: () => performPublish(),
    });
  };

  const performActivate = async (releaseId: string) => {
    if (!courseId || releaseId === activeReleaseId) return;
    const requestCourseId = courseId;
    const label = releases.find((release) => release.id === releaseId)?.versionLabel ?? "所选版本";
    try {
      setBusy(true);
      await api(`/api/courses/${requestCourseId}/active`, { method: "POST", body: JSON.stringify({ releaseId }) });
      if (requestCourseId !== courseIdRef.current) return;
      await refreshWorkspace(requestCourseId, releaseId, currentImport?.id);
      if (requestCourseId !== courseIdRef.current) return;
      setView("current");
      setHistoryOpen(false);
      clearBanner();
      toast.success(`已切换当前生效版本为 ${label}`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const activate = (releaseId: string) => {
    if (!courseId || releaseId === activeReleaseId) return;
    const label = releases.find((release) => release.id === releaseId)?.versionLabel ?? "所选版本";
    setConfirmState({
      title: `切换当前知识版本为 ${label}？`,
      description: `切换到 ${label} 后，新建答疑会话将使用该版本；已有会话仍保留原版本，历史记录不受影响。`,
      confirmLabel: "确认切换",
      onConfirm: () => performActivate(releaseId),
    });
  };

  const openRelease = async (releaseId: string) => {
    if (!courseId) return;
    const requestCourseId = courseId;
    try {
      setBusy(true);
      await loadRelease(requestCourseId, releaseId);
      if (requestCourseId !== courseIdRef.current) return;
      setView("current");
      clearBanner();
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showError((error as Error).message);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const saveStudentSyncSettings = async () => {
    try {
      setBusy(true);
      let csrf = syncCsrfToken;
      if (!csrf) {
        const res = await apiFetch("/api/system/student-sync", { cache: "no-store" });
        csrf = res.headers.get("x-csrf-token") ?? "";
      }
      await api("/api/system/student-sync", {
        method: "PUT",
        headers: csrf ? { "x-csrf-token": csrf } : {},
        body: JSON.stringify({
          serverUrl: syncServerUrl.trim(),
          ...(syncTokenInput.trim() ? { syncToken: syncTokenInput.trim() } : {}),
        }),
      });
      setSyncTokenInput("");
      setSyncConfigured(true);
      setSyncDialogOpen(false);
      clearBanner();
      toast.success("学生端同步配置已保存");
    } catch (error) {
      showError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const pushToStudentServer = async () => {
    if (!courseId || !activeReleaseId) return;
    if (!syncConfigured) {
      setSyncDialogOpen(true);
      return;
    }
    try {
      setBusy(true);
      const res = await api<{ deduplicated: boolean }>(`/api/courses/${encodeURIComponent(courseId)}/sync-to-student`, {
        method: "POST",
      });
      clearBanner();
      toast.success(res.deduplicated ? "学生端已是当前最新资料版本" : "已成功同步当前课程资料到学生端服务器");
    } catch (error) {
      showError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const openAddModal = (tab: MaterialAddTab = "files") => {
    setAddModalTab(tab);
    setAddModalOpen(true);
  };

  const submitNewDoc = async (strategy: ImportStrategyMode): Promise<boolean> => {
    if (!courseId || busy) return false;
    const rawName = newDocName.trim();
    if (!rawName) return false;
    const filename = /\.(?:md|markdown)$/i.test(rawName) ? rawName : `${rawName}.md`;
    const body = newDocContent.trim() ? newDocContent : `# ${rawName.replace(/\.(?:md|markdown)$/i, "")}\n\n`;
    const imported = await upload([new File([body], filename, { type: "text/markdown" })], strategy);
    if (imported) {
      setNewDocName("");
      setNewDocContent("");
      return true;
    }
    return false;
  };

  const handleSelectDraftEntry = (path: string) => {
    if (!courseId || !currentImport) return;
    const openEntry = () =>
      void readDraftFile(courseId, currentImport.id, path).catch((error: Error) => {
        if (path === draftPathRef.current) showError(error.message);
      });
    if (dirty && path !== draftPath) {
      setConfirmState({
        title: "放弃未保存的修改并切换文件？",
        description: `当前文件“${draftPath}”有尚未保存的修改，切换后这些修改将丢失。`,
        confirmLabel: "放弃并切换",
        tone: "danger",
        onConfirm: openEntry,
      });
    } else {
      openEntry();
    }
  };

  const handleSwitchDraft = (draftId: string) => {
    if (!courseId || !currentImport) return;
    const selected = drafts.find((item) => item.id === draftId);
    if (!selected || selected.id === currentImport.id) return;
    const doSwitch = () =>
      void loadDraft(courseId, selected).catch((error: Error) => {
        if (selected.id === currentImportIdRef.current) showError(error.message);
      });
    if (dirty) {
      setConfirmState({
        title: "放弃未保存的修改并切换草稿？",
        description: `当前文件“${draftPath}”有尚未保存的修改，切换草稿后这些修改将丢失。`,
        confirmLabel: "放弃并切换",
        tone: "danger",
        onConfirm: doSwitch,
      });
    } else {
      doSwitch();
    }
  };

  return (
    <div
      className={`knowledge-page kl-page${dragOver ? " is-drag-over" : ""}`}
      onDragOver={(event) => {
        if (!courseId || busy) return;
        if (event.dataTransfer?.types.includes("Files")) {
          event.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target || !event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(event) => {
        setDragOver(false);
        if (!courseId || busy) return;
        if (event.dataTransfer?.files?.length) {
          event.preventDefault();
          void upload(event.dataTransfer.files, "auto");
        }
      }}
    >
      <KnowledgeHeader
        course={currentCourse}
        courseId={courseId}
        activeRelease={activeRelease}
        releaseDocCount={releaseTree.length}
        releaseCount={releases.length}
        draftCount={drafts.length}
        hasDraft={hasDraft}
        view={view}
        isOnboarding={isOnboarding}
        busy={busy}
        syncConfigured={syncConfigured}
        onOpenAddModal={openAddModal}
        onStartRevision={() => void createRevision(activeReleaseId)}
        onSwitchToDraft={() => {
          setTreeQuery("");
          setView("draft");
        }}
        onOpenHistory={() => setHistoryOpen(true)}
        onPushToStudent={() => void pushToStudentServer()}
        onOpenSyncSettings={() => {
          void refreshStudentSync();
          setSyncDialogOpen(true);
        }}
      />

      <input
        ref={directoryInput}
        className="visually-hidden"
        type="file"
        multiple
        accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => void upload(event.target.files, "auto")}
      />
      <input
        ref={appendInput}
        className="visually-hidden"
        type="file"
        multiple
        accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => void upload(event.target.files, "append-draft")}
      />

      {bannerMessage && (
        <div
          className={`knowledge-notice kl-banner ${bannerKind}`}
          role={bannerKind === "error" ? "alert" : "status"}
        >
          {busy && bannerKind === "info" && <span className="busy-dot" aria-hidden="true" />}
          <span>{bannerMessage}</span>
          {!busy && (
            <button type="button" className="kl-banner-close" aria-label="关闭提示" onClick={clearBanner}>×</button>
          )}
        </div>
      )}

      {justPublished && view === "current" && !isViewingHistory && (
        <div className="kl-post-publish-banner" role="status">
          <div className="kl-post-publish-text">
            <strong>✓ 已发布并生效 {justPublished.versionLabel}（共 {justPublished.docCount} 篇讲义）</strong>
            <span>新建的课程答疑将立即基于这套资料作答。</span>
          </div>
          <div className="kl-post-publish-actions">
            <a className="primary-button kl-link-button" href={withCourseQuery("/qa", courseId)}>
              前往课程答疑测试 →
            </a>
            <button type="button" onClick={() => void pushToStudentServer()} disabled={busy}>
              {syncConfigured ? "同步到学生端" : "配置学生端同步"}
            </button>
            <button
              type="button"
              className="kl-banner-close"
              aria-label="关闭发布提示"
              onClick={() => setJustPublished(undefined)}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {!courseId ? (
        <section className="knowledge-workspace kl-workspace">
          <div className="knowledge-empty prominent">
            <h2>还没有课程</h2>
            <p>请先在课程总览创建课程，再回到这里导入资料并发布。</p>
            <a className="primary-button kl-link-button" href="/">前往课程总览创建课程</a>
          </div>
        </section>
      ) : isOnboarding ? (
        <KnowledgeOnboarding
          courseName={currentCourse?.name}
          busy={busy}
          converterStatus={converterStatus}
          onPickFiles={() => directoryInput.current?.click()}
          onOpenNewDoc={() => openAddModal("create")}
        />
      ) : view === "draft" && draft && currentImport ? (
        <KnowledgeDraftWorkspace
          draft={draft}
          currentImport={currentImport}
          drafts={drafts}
          releases={releases}
          activeRelease={activeRelease}
          draftPath={draftPath}
          draftContent={draftContent}
          dirty={dirty}
          busy={busy}
          treeQuery={treeQuery}
          treeCollapsed={treeCollapsed}
          viewMode={draftViewMode}
          onToggleTreeCollapse={toggleTreeCollapsed}
          onViewModeChange={updateDraftViewMode}
          onTreeQueryChange={setTreeQuery}
          onSelectEntry={handleSelectDraftEntry}
          onDraftContentChange={setDraftContent}
          onSaveDraft={() => void saveDraft()}
          onPublish={publish}
          onViewCurrentRelease={() => {
            setTreeQuery("");
            setView("current");
          }}
          onSwitchDraft={handleSwitchDraft}
          onAddFiles={() => appendInput.current?.click()}
          onNewDocument={() => openAddModal("create")}
          onRerun={rerun}
          onDeleteDraft={() =>
            setConfirmState({
              title: "删除当前修订草稿？",
              description: `确定要放弃并删除当前草稿（共 ${draft.tree.length} 篇资料）吗？此操作不可撤销，但不会影响已发布的正式版本。`,
              confirmLabel: "删除草稿",
              tone: "danger",
              onConfirm: performDeleteCurrentDraft,
            })
          }
          onRenameEntry={(entry: TreeEntry) =>
            setPromptState({
              title: "重命名文件",
              label: "新文件名",
              description: "文件名必须以 .md 结尾。",
              value: entry.path.split("/").at(-1) ?? "",
              placeholder: "例如：lecture-01.md",
              onConfirm: (name) => editTree({ type: "rename", path: entry.path, name: name.trim() }),
            })
          }
          onMoveEntry={(entry: TreeEntry) =>
            setPromptState({
              title: "移动文件到其他目录",
              label: "目标目录",
              description: "可从已有目录中选择，或输入新的相对目录路径；留空则移回根目录。",
              value: entry.path.split("/").slice(0, -1).join("/"),
              placeholder: "例如：chapters/week1",
              suggestions: draftDirectories,
              onConfirm: (directory) => editTree({ type: "move", path: entry.path, directory: directory.trim() }),
            })
          }
          onDeleteEntry={(entry: TreeEntry) =>
            setConfirmState({
              title: "从草稿中删除文件？",
              description: `确定要从当前修订草稿移除“${entry.title}”（${entry.path}）吗？此操作仅影响当前草稿。${dirty && entry.path === draftPath ? "此文件未保存的修改也会丢失。" : ""}`,
              confirmLabel: "删除文件",
              tone: "danger",
              onConfirm: () => void performEditTree({ type: "delete", path: entry.path }),
            })
          }
        />
      ) : (
        <section className="knowledge-workspace kl-workspace" aria-label="生效资料浏览区">
          {selectedRelease && isViewingHistory && (
            <div className="kl-history-banner" role="status">
              <div>
                <span className="release-badge history">历史版本 · 只读</span>
                <strong>正在查看 {selectedRelease.versionLabel}</strong>
                <span>（发布于 {formatKnowledgeDate(selectedRelease.createdAt)}）</span>
              </div>
              <div className="kl-history-banner-actions">
                <button
                  type="button"
                  onClick={() => void openRelease(activeReleaseId)}
                  disabled={busy}
                >
                  返回当前生效版
                </button>
                <button
                  type="button"
                  onClick={() => void createRevision(selectedRelease.id)}
                  disabled={busy}
                >
                  基于此版修订
                </button>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => activate(selectedRelease.id)}
                  disabled={busy}
                >
                  恢复为当前版本
                </button>
              </div>
            </div>
          )}

          {selectedRelease ? (
            <div className={`knowledge-browser kl-browser${treeCollapsed ? " is-tree-collapsed" : ""}`}>
              <KnowledgeDocumentTree
                entries={releaseTree}
                selectedPath={releasePath}
                query={treeQuery}
                editable={false}
                busy={busy}
                collapsed={treeCollapsed}
                onToggleCollapse={toggleTreeCollapsed}
                onQueryChange={setTreeQuery}
                onSelect={(path) =>
                  void readReleaseFile(courseId, selectedRelease.id, path).catch((error: Error) => {
                    if (path === releasePathRef.current) showError(error.message);
                  })
                }
              />
              <article className="document-preview kl-reader-pane">
                <div className="document-heading">
                  <div>
                    <span>{isViewingHistory ? `历史快照 · ${selectedRelease.versionLabel}` : `生效讲义 · ${selectedRelease.versionLabel}`}</span>
                    {!previewRepeatsTitle(releaseContent, releaseTitle) && (
                      <h2>{releaseTitle ?? "选择一篇资料"}</h2>
                    )}
                  </div>
                  <code title={releasePath}>{releasePath}</code>
                </div>
                {releaseContent ? (
                  <RichMarkdown>{releaseContent}</RichMarkdown>
                ) : (
                  <div className="knowledge-empty">
                    <h3>选择左侧资料开始预览</h3>
                    <p>已发布版本为不可变快照。如需增补或修改，点击右上角「+ 添加资料」或「编辑现有资料」。</p>
                  </div>
                )}
              </article>
            </div>
          ) : (
            <KnowledgeOnboarding
              courseName={currentCourse?.name}
              busy={busy}
              converterStatus={converterStatus}
              onPickFiles={() => directoryInput.current?.click()}
              onOpenNewDoc={() => openAddModal("create")}
            />
          )}
        </section>
      )}

      <VersionHistoryDrawer
        open={historyOpen}
        releases={releases}
        activeReleaseId={activeReleaseId}
        selectedReleaseId={selectedReleaseId}
        busy={busy}
        onPreview={(releaseId) => void openRelease(releaseId)}
        onActivate={activate}
        onCreateRevision={(releaseId) => void createRevision(releaseId)}
        onClose={() => setHistoryOpen(false)}
      />

      <MaterialAddModal
        open={addModalOpen}
        initialTab={addModalTab}
        busy={busy}
        hasActiveRelease={Boolean(activeRelease)}
        hasDraft={hasDraft}
        activeVersionLabel={activeRelease?.versionLabel}
        draftVersion={draft?.version}
        existingPathsForAppend={existingPathsForAppend}
        converterStatus={converterStatus}
        newDocName={newDocName}
        newDocContent={newDocContent}
        onNewDocNameChange={setNewDocName}
        onNewDocContentChange={setNewDocContent}
        onSubmitFiles={async (files, strategy) => Boolean(await upload(files, strategy))}
        onSubmitNewDoc={submitNewDoc}
        onClose={() => setAddModalOpen(false)}
      />

      <StudentSyncModal
        open={syncDialogOpen}
        busy={busy}
        configured={syncConfigured}
        serverUrl={syncServerUrl}
        tokenInput={syncTokenInput}
        onServerUrlChange={setSyncServerUrl}
        onTokenInputChange={setSyncTokenInput}
        onSave={() => void saveStudentSyncSettings()}
        onClose={() => setSyncDialogOpen(false)}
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

      <PromptDialog
        open={Boolean(promptState)}
        title={promptState?.title ?? ""}
        label={promptState?.label ?? ""}
        description={promptState?.description}
        value={promptState?.value ?? ""}
        placeholder={promptState?.placeholder}
        suggestions={promptState?.suggestions}
        busy={busy}
        error={promptState?.error}
        onChange={(value) => setPromptState((current) => (current ? { ...current, value, error: undefined } : current))}
        onConfirm={() => {
          const action = promptState?.onConfirm;
          const val = promptState?.value ?? "";
          if (!action) {
            setPromptState(undefined);
            return;
          }
          void Promise.resolve(action(val)).then((shouldClose) => {
            if (shouldClose !== false) setPromptState(undefined);
          });
        }}
        onCancel={() => setPromptState(undefined)}
      />
    </div>
  );
}
