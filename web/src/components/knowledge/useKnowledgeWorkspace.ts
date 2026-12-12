import { useEffect, useRef, useState } from "react";
import { useToast } from "../ToastProvider.js";
import {
  type Course,
  type Draft,
  type ImportSummary,
  type KnowledgeView,
  type NumberedRelease,
  type Release,
  type TreeEntry,
} from "./types.js";
import { navigateWithinApp } from "../../lib/app-navigation.js";
import { LatestRequestGate } from "../../lib/async-state.js";
import { COURSE_CHANGED_EVENT, readCourseFromUrl, resolveActiveCourseId } from "../../lib/course-context.js";
import { useUnsavedGuard } from "../../lib/use-unsaved-guard.js";
import {
  buildPublishSummary,
  numberReleases,
  resolveInitialKnowledgeView,
  validateDraftRenameFilename,
  type ImportStrategyMode,
} from "../../pages/knowledge-library-model.js";
import { knowledgeRequest as api, prepareMaterials } from "./knowledge-requests.js";

export function useKnowledgeWorkspace() {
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

  const [treeQuery, setTreeQuery] = useState("");
  const [bannerMessage, setBannerMessage] = useState("");
  const [bannerKind, setBannerKind] = useState<"info" | "error">("info");
  const [busy, setBusy] = useState(false);

  const [justPublished, setJustPublished] = useState<{ versionLabel: string; docCount: number }>();

  const [historyOpen, setHistoryOpen] = useState(false);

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
      const payload = await prepareMaterials(files, requestCourseId, showProgress);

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

  const handleSelectReleaseEntry = (path: string) => {
    if (!selectedRelease) return;
    void readReleaseFile(courseId, selectedRelease.id, path).catch((error: Error) => {
      if (path === releasePathRef.current) showError(error.message);
    });
  };

  return {
    courseId, currentCourse, view, setView, busy, setBusy,
    bannerMessage, bannerKind, clearBanner, showError,
    treeQuery, setTreeQuery, confirmState, setConfirmState, promptState, setPromptState,
    directoryInput, appendInput, upload,
    drafts, currentImport, draft, draftPath, draftContent, setDraftContent, dirty,
    handleSelectDraftEntry, handleSwitchDraft, saveDraft, performDeleteCurrentDraft,
    editTree, performEditTree, rerun, publish, justPublished, setJustPublished,
    historyOpen, setHistoryOpen, releases, selectedReleaseId, selectedRelease,
    activeReleaseId, activeRelease, releaseTree, releasePath, releaseContent, releaseTitle,
    createRevision, openRelease, activate, handleSelectReleaseEntry,
  };
}
