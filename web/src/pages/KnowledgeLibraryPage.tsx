import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RichMarkdown } from "../components/RichMarkdown";
import { withJsonHeaders, apiFetch, apiErrorFromResponse, userErrorMessage, reviewReasonLabel, rubricProblemMessage } from "../lib/api";
import { navigateWithinApp } from "../lib/app-navigation";
import {
  COURSE_CHANGED_EVENT,
  readCourseFromUrl,
  resolveActiveCourseId,
  withCourseQuery,
} from "../lib/course-context";
import { LatestRequestGate } from "../lib/async-state";
import { ConfirmDialog, PromptDialog } from "../components/ConfirmDialog";
import { useToast } from "../components/ToastProvider";
import { useUnsavedGuard } from "../lib/use-unsaved-guard";
import { numberReleases, previewRepeatsTitle } from "./knowledge-library-model";

type Course = { id: string; name: string };
type TreeEntry = { path: string; title: string };
type ImportSummary = {
  id: string;
  draftVersion: number;
  manifestHash: string;
  status: string;
  updatedAt?: string;
  baseReleaseId?: string;
};
type Draft = { version: number; manifestHash: string; tree: TreeEntry[] };
type Release = { id: string; createdAt: string; manifestHash: string };
type NumberedRelease = Release & { versionNumber: number; versionLabel: string };
type ViewTab = "current" | "draft" | "history";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, withJsonHeaders(init));
  if (!response.ok) throw await apiErrorFromResponse(response);
  const body = await response.text();
  return (body ? JSON.parse(body) : null) as T;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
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
  const [tab, setTab] = useState<ViewTab>("current");
  const [treeQuery, setTreeQuery] = useState("");
  const [notice, setNotice] = useState("正在加载课程…");
  const [noticeKind, setNoticeKind] = useState<"info" | "error">("info");
  const [busy, setBusy] = useState(false);
  const [confirmState, setConfirmState] = useState<{ title: string; description: string; confirmLabel?: string; tone?: "default" | "danger"; onConfirm: () => Promise<void> | void }>();
  const [promptState, setPromptState] = useState<{ title: string; label: string; description?: string; value: string; placeholder?: string; suggestions?: string[]; onConfirm: (value: string) => Promise<void> | void }>();
  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [syncConfigured, setSyncConfigured] = useState(false);
  const [syncServerUrl, setSyncServerUrl] = useState("");
  const [syncTokenInput, setSyncTokenInput] = useState("");
  const [syncCsrfToken, setSyncCsrfToken] = useState("");
  const [openDraftMenuPath, setOpenDraftMenuPath] = useState("");
  const [openDraftMenuAnchor, setOpenDraftMenuAnchor] = useState<{ top: number; left: number; openUp: boolean }>();
  const [dragOver, setDragOver] = useState(false);
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [newDocName, setNewDocName] = useState("");
  const [newDocContent, setNewDocContent] = useState("");
  const [newDocTarget, setNewDocTarget] = useState<"current" | "new">("new");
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
  const draftTitle = draft?.tree.find((entry) => entry.path === draftPath)?.title;
  const dirty = Boolean(draft && draftPath && draftContent !== savedDraftContent);
  useUnsavedGuard(dirty);
  const draftDirectories = useMemo(() => {
    const dirs = new Set<string>();
    for (const entry of draft?.tree ?? []) {
      const dir = entry.path.split("/").slice(0, -1).join("/");
      if (dir) dirs.add(dir);
    }
    return [...dirs].sort();
  }, [draft]);
  const filteredReleaseTree = useMemo(() => releaseTree.filter((entry) => `${entry.title} ${entry.path}`.toLowerCase().includes(treeQuery.trim().toLowerCase())), [releaseTree, treeQuery]);
  const filteredDraftTree = useMemo(() => (draft?.tree ?? []).filter((entry) => `${entry.title} ${entry.path}`.toLowerCase().includes(treeQuery.trim().toLowerCase())), [draft, treeQuery]);

  const showNotice = (message: string, kind: "info" | "error" = "info") => {
    setNotice(message);
    setNoticeKind(kind);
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
    setBusy(false);
  };

  const refreshCourses = async (preferredCourseId = courseId) => {
    const next = await api<Course[]>("/api/courses");
    setCourses(next);
    const selected = resolveActiveCourseId(next, preferredCourseId);
    courseIdRef.current = selected;
    setCourseId(selected);
    const currentQuery = readCourseFromUrl();
    if (selected !== currentQuery) navigateWithinApp(selected ? `/knowledge?course=${encodeURIComponent(selected)}` : "/knowledge", true);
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
    const result = await api<{ content: string }>(`/api/courses/${targetCourseId}/releases/${releaseId}/content?path=${encodeURIComponent(targetPath)}`);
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
    const result = await api<{ content: string }>(`/api/courses/${targetCourseId}/imports/${importId}/content?path=${encodeURIComponent(targetPath)}`);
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
    const releaseId = numbered.some((release) => release.id === preferredReleaseId) ? preferredReleaseId : active?.id ?? numbered[0]?.id ?? "";
    await loadRelease(targetCourseId, releaseId, preferredPath);
    const selectedDraft = nextDrafts.find((candidate) => candidate.id === preferredDraftId) ?? nextDrafts[0];
    if (selectedDraft) await loadDraft(targetCourseId, selectedDraft, preferredPath);
    else {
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
    refreshCourses(queryCourseId).catch((error: Error) => showNotice(error.message, "error"));
  }, []);

  useEffect(() => {
    resetCourseState(queryCourseId);
  }, [queryCourseId]);

  useEffect(() => {
    const syncRoute = () => {
      const nextCourseId = readCourseFromUrl();
      if (nextCourseId && nextCourseId !== courseIdRef.current) {
        setTreeQuery("");
        setTab("current");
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
    if (!courseId) {
      setNotice("创建或选择一门课程后开始整理资料");
      return;
    }
    setBusy(true);
    const requestCourseId = courseId;
    refreshWorkspace(requestCourseId, "", "", queryDocPath)
      .then((summary) => {
        if (requestCourseId !== courseIdRef.current || !summary) return;
        if (summary.activeError) {
          showNotice(
            summary.releaseCount > 0
              ? "当前课程资料未通过校验，请在「版本记录」中切换可用的历史版本，或重新导入并发布资料。"
              : "当前课程资料未通过校验，请重新导入 Markdown 讲义并发布。",
            "error",
          );
        } else if (summary.hasActiveRelease) {
          showNotice("课程资料已就绪");
        } else if (summary.draftCount > 0) {
          showNotice("已有修订草稿，确认内容后即可发布为正式资料");
        } else {
          showNotice("尚未发布课程资料，请先导入 Markdown 讲义");
        }
      })
      .catch((error: Error) => {
        if (requestCourseId === courseIdRef.current) showNotice(error.message, "error");
      })
      .finally(() => {
        if (requestCourseId === courseIdRef.current) setBusy(false);
      });
  }, [courseId]);

  const upload = async (files: FileList | File[] | null, mode: "auto" | "append" | "new" = "auto") => {
    if (!courseId || !files?.length) return;
    const requestCourseId = courseId;
    const appendToCurrent = Boolean(
      (mode === "append" || (mode === "auto" && tab === "draft")) && currentImport && draft,
    );
    try {
      setBusy(true);
      const selected = [...files];
      const directMdFiles = selected.filter((file) => /\.(?:md|markdown)$/i.test(file.name));
      const convertibleFiles = selected.filter((file) => /\.(?:docx|pdf|txt)$/i.test(file.name));
      if (!directMdFiles.length && !convertibleFiles.length) {
        throw new Error("未选择有效的资料文件（支持 .md、.markdown、.txt、.docx、.pdf）");
      }
      showNotice(convertibleFiles.length ? "正在转换文档并整理资料…" : "正在读取并整理资料…");
      const preparedFiles = await Promise.all(directMdFiles.map(async (file) => ({
        relativePath: ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).replaceAll("\\", "/"),
        content: await file.text(),
      })));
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

      if (appendToCurrent && currentImport && draftRef.current) {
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
            setTab("draft");
            showNotice(
              stillHasUnsavedCurrent
                ? `已向当前草稿追加 ${payload.files.length} 篇资料；当前文件仍有未保存修改，已保留编辑器内容。`
                : `已向当前草稿追加 ${payload.files.length} 篇资料`,
            );
          }
        }
        return currentImport;
      }

      const imported = await api<ImportSummary>(`/api/courses/${requestCourseId}/imports`, { method: "POST", body: JSON.stringify(payload) });
      if (requestCourseId === courseIdRef.current) {
        try {
          await loadDraft(requestCourseId, imported);
          const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
          if (requestCourseId === courseIdRef.current) {
            setDrafts(nextDrafts);
            setTab("draft");
            showNotice(`已从 ${payload.files.length} 个源文件生成修订草稿`);
          }
        } catch {
          if (requestCourseId === courseIdRef.current) showNotice("草稿已创建，暂时无法打开，请刷新页面。", "error");
        }
      }
      return imported;
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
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
      }
      showNotice("已删除修订草稿，已发布的正式版本不受影响");
      toast.info("已删除修订草稿。");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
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
      setTab("draft");
      showNotice(`已基于 ${releases.find((release) => release.id === releaseId)?.versionLabel ?? "所选版本"} 创建独立修订草稿，当前线上版本不受影响`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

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
    setCurrentImport((prev) => prev && prev.id === importId ? { ...prev, draftVersion: updated.version, manifestHash: updated.manifestHash } : prev);
    savedDraftContentRef.current = content;
    setSavedDraftContent(content);
    const nextDrafts = await api<ImportSummary[]>(`/api/courses/${activeCourseId}/drafts`);
    if (activeCourseId === courseIdRef.current && importId === currentImportIdRef.current && targetPath === draftPathRef.current) setDrafts(nextDrafts);
    return updated;
  };

  const saveDraft = async () => {
    const requestCourseId = courseId;
    const importId = currentImport?.id;
    const targetPath = draftPath;
    try {
      setBusy(true);
      await persistDraft();
      if (requestCourseId === courseIdRef.current && importId === currentImportIdRef.current && targetPath === draftPathRef.current) showNotice("Markdown 修改已保存到修订草稿");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const performEditTree = async (
    operation:
      | { type: "rename"; path: string; name: string }
      | { type: "move"; path: string; directory: string }
      | { type: "delete"; path: string },
  ) => {
    if (!courseId || !currentImport || !draft) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    try {
      setBusy(true);
      const next = await api<Draft>(`/api/courses/${requestCourseId}/imports/${importId}/tree`, {
        method: "PATCH",
        body: JSON.stringify({ expectedVersion: draft.version, operations: [operation] }),
      });
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return;
      setDraft(next);
      setCurrentImport({ ...currentImport, draftVersion: next.version, manifestHash: next.manifestHash });
      const keepCurrentFile = operation.type === "delete" && targetPath !== operation.path
        && next.tree.some((entry) => entry.path === targetPath);
      if (!keepCurrentFile) await readDraftFile(requestCourseId, importId, next.tree[0]?.path ?? "");
      const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current) return;
      setDrafts(nextDrafts);
      showNotice(operation.type === "delete" ? "已从当前草稿删除文件" : "草稿目录已更新");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const editTree = (
    operation:
      | { type: "rename"; path: string; name: string }
      | { type: "move"; path: string; directory: string }
      | { type: "delete"; path: string },
  ) => {
    if (dirty) {
      setConfirmState({
        title: "放弃未保存的正文修改？",
        description: "调整目录结构前，当前尚未保存的正文修改将被丢弃。",
        confirmLabel: "放弃修改并继续",
        tone: "danger",
        onConfirm: () => performEditTree(operation),
      });
      return;
    }
    void performEditTree(operation);
  };

  const performRerun = async () => {
    if (!courseId || !currentImport) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    try {
      setBusy(true);
      showNotice("正在重新整理资料…");
      const next = await api<Draft>(`/api/courses/${requestCourseId}/imports/${importId}/rerun`, { method: "POST" });
      if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return;
      setDraft(next);
      setCurrentImport({ ...currentImport, draftVersion: next.version, manifestHash: next.manifestHash });
      await readDraftFile(requestCourseId, importId, next.tree[0]?.path ?? "");
      showNotice("已生成新的草稿版本");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const rerun = () => {
    if (dirty) {
      setConfirmState({
        title: "重新整理资料？",
        description: "重新整理会覆盖当前未保存的正文修改，但不会影响已发布的正式版本。",
        confirmLabel: "继续重新整理",
        tone: "danger",
        onConfirm: () => performRerun(),
      });
      return;
    }
    void performRerun();
  };

  const performPublish = async () => {
    if (!courseId || !currentImport || !draft) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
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
      setTab("current");
      showNotice(`已发布并启用 v${releases.length + 1}，历史版本仍可预览和切换`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const publish = () => {
    if (!courseId || !currentImport || !draft) return;
    setConfirmState({
      title: "发布并启用新版本？",
      description: "发布后将生成新的不可变知识版本，并立即用于新建的课程答疑会话；历史版本仍可随时预览与切换。",
      confirmLabel: "确认发布",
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
      setTab("current");
      showNotice(`已切换当前知识版本为 ${label}`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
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
      setTab("current");
      showNotice(releaseId === activeReleaseId ? "正在预览当前使用版本" : "正在只读预览历史版本");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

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
      // ignore
    }
  };

  useEffect(() => {
    void refreshStudentSync();
  }, []);

  useEffect(() => {
    if (!openDraftMenuPath) return;
    const close = () => {
      setOpenDraftMenuPath("");
      setOpenDraftMenuAnchor(undefined);
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".draft-row-actions") && !target?.closest(".draft-row-menu")) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [openDraftMenuPath]);

  useEffect(() => {
    if (!syncDialogOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        setSyncDialogOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [syncDialogOpen, busy]);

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
      showNotice("学生端同步配置已保存");
    } catch (error) {
      showNotice((error as Error).message, "error");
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
      showNotice(res.deduplicated ? "学生端已是当前最新资料版本" : "已成功同步当前课程资料到学生端服务器");
    } catch (error) {
      showNotice((error as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const openNewDocDialog = () => {
    setNewDocName("");
    setNewDocContent("");
    setNewDocTarget(tab === "draft" && currentImport && draft ? "current" : "new");
    setNewDocOpen(true);
  };

  const createNewDocument = async () => {
    if (!courseId || busy) return;
    const rawName = newDocName.trim();
    if (!rawName) return;
    const filename = /\.(?:md|markdown)$/i.test(rawName) ? rawName : `${rawName}.md`;
    const body = newDocContent.trim() ? newDocContent : `# ${rawName.replace(/\.(?:md|markdown)$/i, "")}\n\n`;
    const mode = newDocTarget === "current" && currentImport && draft ? "append" : "new";
    const imported = await upload([new File([body], filename, { type: "text/markdown" })], mode);
    if (imported) {
      setNewDocOpen(false);
      setNewDocName("");
      setNewDocContent("");
    }
  };

  return <div
    className={`knowledge-page${dragOver ? " is-drag-over" : ""}`}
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
        void upload(event.dataTransfer.files);
      }
    }}
  >
    <header className="workspace-header knowledge-header">
      <div>
        <p className="eyebrow">课程资料库</p>
        <h1>{currentCourse?.name ?? "导入、整理并发布课程知识"}</h1>
        <p>{activeRelease ? `当前使用 ${activeRelease.versionLabel} · ${formatDate(activeRelease.createdAt)}` : "尚未发布课程知识"}</p>
      </div>
      <div className="knowledge-header-actions">
        <button type="button" onClick={() => directoryInput.current?.click()} disabled={!courseId || busy} title={!courseId ? "请先在总览创建或选择课程" : tab === "draft" && currentImport ? "将本地 .md / .docx / .pdf 文件追加到当前草稿" : "导入本地 .md / .docx / .pdf 讲义文件（也支持直接拖拽到页面）"}>导入资料</button>
        <button type="button" onClick={openNewDocDialog} disabled={!courseId || busy} title={!courseId ? "请先在总览创建或选择课程" : "在线粘贴或新建一篇 Markdown 文档"}>新建文档</button>
        <button className="primary-button" type="button" onClick={() => void createRevision(activeReleaseId)} disabled={!activeReleaseId || busy} title={!activeReleaseId ? "请先导入并发布课程资料后再创建修订" : "基于当前发布版本创建独立草稿"}>创建修订</button>
        <button type="button" onClick={() => void pushToStudentServer()} disabled={!activeReleaseId || busy} title={!activeReleaseId ? "请先发布课程资料后再配置或同步到学生端" : undefined}>
          {syncConfigured ? "同步到学生端" : "配置学生端同步"}
        </button>
        {syncConfigured && (
          <button type="button" onClick={() => { void refreshStudentSync(); setSyncDialogOpen(true); }} disabled={busy}>
            同步设置
          </button>
        )}
      </div>
    </header>

    <input ref={directoryInput} className="visually-hidden" type="file" multiple accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" aria-hidden="true" tabIndex={-1} onChange={(event) => void upload(event.target.files)} />
    <input ref={appendInput} className="visually-hidden" type="file" multiple accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" aria-hidden="true" tabIndex={-1} onChange={(event) => void upload(event.target.files, "append")} />

    <section className="knowledge-toolbar" aria-label="课程与版本概览">
      <div className="knowledge-stat">
        <span>当前课程</span>
        <strong>{currentCourse?.name ?? "尚未创建课程"}</strong>
      </div>
      <div className="knowledge-stat"><span>发布版本</span><strong>{releases.length}</strong></div>
      <div className="knowledge-stat"><span>修订草稿</span><strong>{drafts.length}</strong></div>
      <a className="secondary-link-button" href={withCourseQuery("/", courseId)}>在总览管理课程</a>
    </section>

    <div className={`knowledge-notice ${noticeKind}`} role={noticeKind === "error" ? "alert" : "status"}>{busy && <span className="busy-dot" aria-hidden="true" />}{notice}</div>

    <nav className="knowledge-tabs" aria-label="资料库视图">
      <button type="button" className={tab === "current" ? "active" : ""} onClick={() => { setTreeQuery(""); setTab("current"); }}>当前版本</button>
      <button type="button" className={tab === "draft" ? "active" : ""} onClick={() => { setTreeQuery(""); setTab("draft"); }}>修订草稿 {drafts.length > 0 && <span>{drafts.length}</span>}</button>
      <button type="button" className={tab === "history" ? "active" : ""} onClick={() => { setTreeQuery(""); setTab("history"); }}>版本记录</button>
    </nav>

    {tab === "current" && <section className="knowledge-workspace">
      {selectedRelease ? <>
        <div className="workspace-titlebar">
          <div><span className={`release-badge ${selectedRelease.id === activeReleaseId ? "active" : "history"}`}>{selectedRelease.id === activeReleaseId ? "当前使用" : "历史版本"}</span><h2>{selectedRelease.versionLabel}</h2><p>{formatDate(selectedRelease.createdAt)} · {releaseTree.length} 篇资料</p></div>
          <div><button type="button" onClick={() => void createRevision(selectedRelease.id)} disabled={busy}>基于此版本创建修订</button>{selectedRelease.id !== activeReleaseId && <button className="primary-button" type="button" onClick={() => void activate(selectedRelease.id)} disabled={busy}>切换为当前版本</button>}</div>
        </div>
        <div className="knowledge-browser">
          <aside className="document-tree"><label>查找资料<input type="search" value={treeQuery} onChange={(event) => setTreeQuery(event.target.value)} placeholder="搜索标题或路径" /></label><p>{filteredReleaseTree.length} / {releaseTree.length} 篇</p><nav>{filteredReleaseTree.map((entry) => <button key={entry.path} type="button" className={entry.path === releasePath ? "selected" : ""} onClick={() => void readReleaseFile(courseId, selectedRelease.id, entry.path).catch((error: Error) => { if (entry.path === releasePathRef.current) showNotice(error.message, "error"); })}><strong>{entry.title}</strong><small>{entry.path}</small></button>)}</nav></aside>
          <article className="document-preview"><div className="document-heading"><div><span>只读预览</span>{!previewRepeatsTitle(releaseContent, releaseTitle) && <h2>{releaseTitle ?? "选择一篇资料"}</h2>}</div><code title={releasePath}>{releasePath}</code></div>{releaseContent ? <RichMarkdown>{releaseContent}</RichMarkdown> : <div className="knowledge-empty"><h3>选择左侧资料开始预览</h3><p>发布版本为不可变快照。如需修改，请先创建修订草稿。</p></div>}</article>
        </div>
      </> : !courseId ? <div className="knowledge-empty prominent"><h2>还没有课程</h2><p>请先在课程总览创建课程，再回到这里导入资料并发布。</p><a className="primary-button" href="/">前往课程总览创建课程</a></div> : <div className="knowledge-empty prominent"><h2>还没有正式课程资料</h2><p>选择一个或多个 Markdown（.md）、Word（.docx）或 PDF（.pdf）讲义文件（支持直接拖拽到页面），或在线新建文档导入草稿后发布。</p><div className="knowledge-empty-actions"><button className="primary-button" type="button" onClick={() => directoryInput.current?.click()} disabled={!courseId || busy}>导入资料文件</button><button type="button" onClick={openNewDocDialog} disabled={!courseId || busy}>在线新建文档</button></div></div>}
    </section>}

    {tab === "draft" && <section className="knowledge-workspace">
      {draft && currentImport ? <>
        <div className="workspace-titlebar">
          <div><span className="release-badge draft">可编辑草稿</span><h2>修订草稿 v{draft.version}</h2><p>{currentImport.baseReleaseId ? `基于 ${releases.find((release) => release.id === currentImport.baseReleaseId)?.versionLabel ?? "历史版本"}` : "来自新导入资料"} · {draft.tree.length} 篇资料</p></div>
          <div>{drafts.length > 1 && <select aria-label="切换修订草稿" value={currentImport.id} onChange={(event) => {
            const selected = drafts.find((item) => item.id === event.target.value);
            if (!selected || selected.id === currentImport.id) return;
            const switchDraft = () => void loadDraft(courseId, selected).catch((error: Error) => { if (selected.id === currentImportIdRef.current) showNotice(error.message, "error"); });
            if (dirty) {
              setConfirmState({ title: "放弃未保存的修改并切换草稿？", description: `当前文件“${draftPath}”有尚未保存的修改，切换草稿后这些修改将丢失。`, confirmLabel: "放弃并切换", tone: "danger", onConfirm: switchDraft });
            } else switchDraft();
          }}>{drafts.map((item, index) => <option key={item.id} value={item.id}>草稿 {drafts.length - index}{item.baseReleaseId ? ` · 基于 ${releases.find((release) => release.id === item.baseReleaseId)?.versionLabel ?? "历史版本"}` : " · 新导入"}</option>)}</select>}<button type="button" onClick={() => appendInput.current?.click()} disabled={busy} title="向当前修订草稿追加 .md / .docx / .pdf 文件">向当前草稿追加文件</button><button type="button" onClick={() => void rerun()} disabled={busy}>重新整理</button><button type="button" className="danger-outline-button" onClick={() => setConfirmState({ title: "删除当前修订草稿？", description: `确定要放弃并删除当前草稿（共 ${draft.tree.length} 篇资料）吗？此操作不可撤销，但不会影响已发布的正式版本。`, confirmLabel: "删除草稿", tone: "danger", onConfirm: performDeleteCurrentDraft })} disabled={busy}>删除草稿</button><button className="primary-button" type="button" onClick={() => void publish()} disabled={busy}>发布并启用</button></div>
        </div>
        <div className="knowledge-browser draft-browser">
          <aside className="document-tree"><label>查找草稿<input type="search" value={treeQuery} onChange={(event) => setTreeQuery(event.target.value)} placeholder="搜索标题或路径" /></label><p>{filteredDraftTree.length} / {draft.tree.length} 篇</p><nav>{filteredDraftTree.map((entry) => {
            const menuOpen = openDraftMenuPath === entry.path;
            const canDelete = draft.tree.length > 1;
            return <div className={`draft-tree-row ${entry.path === draftPath ? "selected" : ""} ${menuOpen ? "menu-open" : ""}`} key={entry.path}><button type="button" onClick={() => {
              setOpenDraftMenuPath("");
              setOpenDraftMenuAnchor(undefined);
              const openEntry = () => void readDraftFile(courseId, currentImport.id, entry.path).catch((error: Error) => { if (entry.path === draftPathRef.current) showNotice(error.message, "error"); });
              if (dirty && entry.path !== draftPath) {
                setConfirmState({ title: "放弃未保存的修改并切换文件？", description: `当前文件“${draftPath}”有尚未保存的修改，切换后这些修改将丢失。`, confirmLabel: "放弃并切换", tone: "danger", onConfirm: openEntry });
              } else openEntry();
            }}><strong>{entry.title}</strong><small>{entry.path}</small></button><div className="draft-row-actions"><button type="button" className="draft-row-menu-trigger" aria-label={`管理 ${entry.title}`} aria-expanded={menuOpen} aria-haspopup="menu" onClick={(event) => {
              event.stopPropagation();
              if (menuOpen) {
                setOpenDraftMenuPath("");
                setOpenDraftMenuAnchor(undefined);
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              const openUp = rect.bottom + 114 > window.innerHeight;
              setOpenDraftMenuPath(entry.path);
              setOpenDraftMenuAnchor({
                top: openUp ? rect.top - 4 : rect.bottom + 4,
                left: Math.max(8, Math.min(rect.right - 118, window.innerWidth - 126)),
                openUp,
              });
            }}>···</button>{menuOpen && openDraftMenuAnchor && createPortal(<div className={`draft-row-menu ${openDraftMenuAnchor.openUp ? "open-up" : ""}`} style={{ position: "fixed", top: `${openDraftMenuAnchor.top}px`, left: `${openDraftMenuAnchor.left}px`, ...(openDraftMenuAnchor.openUp ? { transform: "translateY(-100%)" } : {}) }} role="menu"><button type="button" role="menuitem" onClick={() => { setOpenDraftMenuPath(""); setOpenDraftMenuAnchor(undefined); setPromptState({ title: "重命名文件", label: "新文件名", description: "文件名必须以 .md 结尾。", value: entry.path.split("/").at(-1) ?? "", placeholder: "例如：lecture-01.md", onConfirm: (name) => editTree({ type: "rename", path: entry.path, name: name.trim() }) }); }}>重命名</button><button type="button" role="menuitem" onClick={() => { setOpenDraftMenuPath(""); setOpenDraftMenuAnchor(undefined); setPromptState({ title: "移动文件到其他目录", label: "目标目录", description: "可从已有目录中选择，或输入新的相对目录路径。", value: entry.path.split("/").slice(0, -1).join("/"), placeholder: "例如：chapters/week1", suggestions: draftDirectories, onConfirm: (directory) => editTree({ type: "move", path: entry.path, directory: directory.trim() }) }); }}>移动</button><button type="button" role="menuitem" className="danger" disabled={!canDelete || busy} title={canDelete ? "从当前修订草稿删除此文件" : "草稿至少需保留一份资料"} onClick={() => { setOpenDraftMenuPath(""); setOpenDraftMenuAnchor(undefined); setConfirmState({ title: "从草稿中删除文件？", description: `确定要从当前修订草稿移除“${entry.title}”（${entry.path}）吗？此操作仅影响当前草稿。${dirty && entry.path === draftPath ? "此文件未保存的修改也会丢失。" : ""}`, confirmLabel: "删除文件", tone: "danger", onConfirm: () => performEditTree({ type: "delete", path: entry.path }) }); }}>删除文件</button></div>, document.body)}</div></div>;
          })}</nav></aside>
          <div className="document-workspace"><div className="draft-file-toolbar"><div><span>编辑 Markdown</span><strong>{draftPath || "选择一篇资料"}</strong></div><div><span className={dirty ? "save-state dirty" : "save-state"}>{dirty ? "有未保存修改" : "已保存"}</span><button type="button" onClick={() => void saveDraft()} disabled={!dirty || busy}>保存修改</button></div></div>{draftPath ? <div className="draft-editor-grid"><label>Markdown 源文<textarea value={draftContent} onChange={(event) => setDraftContent(event.target.value)} spellCheck={false} aria-label="Markdown 源文" /></label><article className="document-preview"><div className="document-heading"><div><span>实时预览</span>{!previewRepeatsTitle(draftContent, draftTitle) && <h2>{draftTitle}</h2>}</div></div><RichMarkdown>{draftContent}</RichMarkdown></article></div> : <div className="knowledge-empty"><h3>选择左侧草稿开始编辑</h3></div>}</div>
        </div>
      </> : <div className="knowledge-empty prominent"><h2>当前没有修订草稿</h2><p>可以导入一套新资料，也可以从当前正式版本创建独立修订；正式版本在发布新草稿前不会改变。</p><div><button type="button" onClick={() => directoryInput.current?.click()} disabled={!courseId || busy}>导入新资料</button><button className="primary-button" type="button" onClick={() => void createRevision(activeReleaseId)} disabled={!activeReleaseId || busy}>基于当前版本创建修订</button></div></div>}
    </section>}

    {tab === "history" && <section className="knowledge-workspace version-history">
      <div className="workspace-titlebar"><div><h2>版本记录</h2><p>每次发布都会生成不可变快照。切换当前版本不会修改或删除历史。</p></div></div>
      {releases.length ? <div className="release-list">{releases.map((release) => <article key={release.id} className={release.id === activeReleaseId ? "current" : ""}><div className="release-version"><strong>{release.versionLabel}</strong><span className={`release-badge ${release.id === activeReleaseId ? "active" : "history"}`}>{release.id === activeReleaseId ? "当前使用" : "历史版本"}</span></div><div><time>{formatDate(release.createdAt)}</time><code title={release.id}>{release.id.slice(0, 8)}</code></div><div className="release-actions"><button type="button" onClick={() => void openRelease(release.id)}>预览</button><button type="button" onClick={() => void createRevision(release.id)} disabled={busy}>创建修订</button>{release.id !== activeReleaseId && <button type="button" onClick={() => void activate(release.id)} disabled={busy}>切换为当前</button>}</div></article>)}</div> : <div className="knowledge-empty"><h3>尚未发布版本</h3><p>发布草稿后，版本记录会显示在这里。</p></div>}
    </section>}
    <ConfirmDialog
      open={Boolean(confirmState)}
      title={confirmState?.title ?? ""}
      description={confirmState?.description ?? ""}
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
      onChange={(value) => setPromptState((current) => current ? { ...current, value } : current)}
      onConfirm={() => {
        const action = promptState?.onConfirm;
        const val = promptState?.value ?? "";
        setPromptState(undefined);
        if (action) void action(val);
      }}
      onCancel={() => setPromptState(undefined)}
    />
    {syncDialogOpen && createPortal(
      <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setSyncDialogOpen(false); }}>
        <section className="session-modal confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="student-sync-modal-title">
          <div className="modal-header">
            <h2 id="student-sync-modal-title">学生端服务器同步设置</h2>
            <button type="button" className="modal-close" aria-label="关闭弹窗" disabled={busy} onClick={() => setSyncDialogOpen(false)}>×</button>
          </div>
          <div className="modal-description">
            <p>配置学生端服务器地址与后台生成的同步令牌，保存后即可一键推送当前课程的已发布资料。</p>
          </div>
          <div style={{ display: "grid", gap: 12, margin: "12px 0" }}>
            <label>
              <span>学生端服务器地址</span>
              <input
                autoFocus
                value={syncServerUrl}
                onChange={(e) => setSyncServerUrl(e.target.value)}
                placeholder="https://qa.example.edu.cn 或 http://127.0.0.1:3010"
              />
            </label>
            <label>
              <span>同步令牌（{syncConfigured ? "留空则保留现有令牌" : "必填"}）</span>
              <input
                type="password"
                value={syncTokenInput}
                onChange={(e) => setSyncTokenInput(e.target.value)}
                placeholder="stsync_..."
              />
            </label>
          </div>
          <div className="modal-actions">
            <button type="button" onClick={() => setSyncDialogOpen(false)} disabled={busy}>取消</button>
            <button type="button" className="primary-button" onClick={() => void saveStudentSyncSettings()} disabled={busy || !syncServerUrl.trim()}>
              保存配置
            </button>
          </div>
        </section>
      </div>,
      document.body,
    )}
    {newDocOpen && createPortal(
      <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setNewDocOpen(false); }}>
        <section className="session-modal confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="new-doc-modal-title">
          <div className="modal-header">
            <h2 id="new-doc-modal-title">新建 Markdown 文档</h2>
            <button type="button" className="modal-close" aria-label="关闭弹窗" disabled={busy} onClick={() => setNewDocOpen(false)}>×</button>
          </div>
          <div style={{ display: "grid", gap: 10, margin: "8px 0 12px" }}>
            <label>
              <span>文件名</span>
              <input
                autoFocus
                value={newDocName}
                disabled={busy}
                onChange={(e) => setNewDocName(e.target.value)}
                placeholder="例如：lecture-01.md"
              />
            </label>
            <label>
              <span>文档正文（Markdown）</span>
              <textarea
                rows={7}
                value={newDocContent}
                disabled={busy}
                onChange={(e) => setNewDocContent(e.target.value)}
                placeholder="# 第一章 概述&#10;&#10;在这里输入或粘贴课程讲义内容…"
                style={{ width: "100%", padding: 10, border: "1px solid #c9c9d0", borderRadius: 7, fontFamily: "inherit", resize: "vertical" }}
              />
            </label>
            {currentImport && draft && (
              <label>
                <span>导入目标</span>
                <select
                  aria-label="导入目标"
                  value={newDocTarget}
                  disabled={busy}
                  onChange={(e) => setNewDocTarget(e.target.value as "current" | "new")}
                >
                  <option value="current">追加到当前草稿（v{draft.version}）</option>
                  <option value="new">创建为新的独立草稿</option>
                </select>
              </label>
            )}
          </div>
          <div className="modal-actions">
            <button type="button" onClick={() => setNewDocOpen(false)} disabled={busy}>取消</button>
            <button type="button" className="primary-button" onClick={() => void createNewDocument()} disabled={busy || !newDocName.trim()}>
              {newDocTarget === "current" && currentImport && draft ? "追加到当前草稿" : "导入为草稿"}
            </button>
          </div>
        </section>
      </div>,
      document.body,
    )}
  </div>;
}
