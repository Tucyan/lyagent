import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { withJsonHeaders, apiFetch, apiErrorFromResponse } from "../lib/api";
import { navigateWithinApp } from "../lib/app-navigation";
import {
  COURSE_CHANGED_EVENT,
  readCourseFromUrl,
  resolveActiveCourseId,
  withCourseQuery,
} from "../lib/course-context";
import { LatestRequestGate } from "../lib/async-state";
import { ConfirmDialog, ModalDialog, PromptDialog } from "../components/ConfirmDialog";
import { useUnsavedGuard } from "../lib/use-unsaved-guard";
import type { KnowledgeSearchResult } from "../../../src/schemas/knowledge.js";
import type { DraftOperation } from "../../../src/services/material-service.js";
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
type OpenDraftMenu = { path: string; anchor: HTMLButtonElement; top: number; right: number; opensUp: boolean };
type NewHandout = { path: string; content: string; error?: string | undefined };
type SearchResponse = { releaseId: string; query: string; totalDocuments: number; results: KnowledgeSearchResult[] };
const firstReleaseHint = "发布首个知识版本后即可使用";

function publishedDocumentFromUrl() {
  const query = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
  return { documentPath: query.get("path") ?? "", releaseId: query.get("release") ?? "" };
}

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
  const queryCourseId = readCourseFromUrl();
  const { documentPath: queryDocumentPath, releaseId: queryReleaseId } = publishedDocumentFromUrl();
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
  const [syncDialogError, setSyncDialogError] = useState("");
  const [newHandout, setNewHandout] = useState<NewHandout>();
  const [openMenu, setOpenMenu] = useState<OpenDraftMenu>();
  const openMenuPath = openMenu?.path;
  const menuRef = useRef<HTMLDivElement>(null);
  const [fileDrag, setFileDrag] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [syncConfigured, setSyncConfigured] = useState(false);
  const [syncServerUrl, setSyncServerUrl] = useState("");
  const [syncTokenInput, setSyncTokenInput] = useState("");
  const [syncCsrfToken, setSyncCsrfToken] = useState("");
  const directoryInput = useRef<HTMLInputElement>(null);
  const workspaceGate = useRef(new LatestRequestGate());
  const releaseGate = useRef(new LatestRequestGate());
  const releaseContentGate = useRef(new LatestRequestGate());
  const draftGate = useRef(new LatestRequestGate());
  const draftContentGate = useRef(new LatestRequestGate());
  const courseIdRef = useRef(courseId);
  const selectedReleaseIdRef = useRef(selectedReleaseId);
  const releasePathRef = useRef(releasePath);
  const currentImportIdRef = useRef(currentImport?.id);
  const draftPathRef = useRef(draftPath);
  courseIdRef.current = courseId;
  selectedReleaseIdRef.current = selectedReleaseId;
  releasePathRef.current = releasePath;
  currentImportIdRef.current = currentImport?.id;
  draftPathRef.current = draftPath;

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
    setNewHandout(undefined);
    setOpenMenu(undefined);
    setShowSearch(false);
    setConfirmState(undefined);
    setPromptState(undefined);
    setTreeQuery("");
    setTab("current");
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
      setShowSearch(false);
      setSelectedReleaseId("");
      setReleaseTree([]);
      setReleasePath("");
      setReleaseContent("");
      return;
    }
    const tree = await api<TreeEntry[]>(`/api/courses/${targetCourseId}/releases/${releaseId}/tree`);
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return;
    const targetPath = preferredPath ? (tree.some((entry) => entry.path === preferredPath) ? preferredPath : "") : tree[0]?.path ?? "";
    if (selectedReleaseIdRef.current !== releaseId) setShowSearch(false);
    selectedReleaseIdRef.current = releaseId;
    setSelectedReleaseId(releaseId);
    setReleaseTree(tree);
    await readReleaseFile(targetCourseId, releaseId, targetPath);
    return !preferredPath || Boolean(targetPath);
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
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return;
    setDraftContent(result.content);
    setSavedDraftContent(result.content);
  };

  const loadDraft = async (targetCourseId: string, imported: ImportSummary, preferredPath = "") => {
    const lease = draftGate.current.begin();
    setOpenMenu(undefined);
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

  const refreshWorkspace = async (targetCourseId: string, preferredReleaseId = "", preferredDraftId = "", followDocumentLink = false) => {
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
    const link = followDocumentLink && readCourseFromUrl() === targetCourseId ? publishedDocumentFromUrl() : undefined;
    const pinnedRelease = link?.documentPath ? link.releaseId : "";
    const releaseId = pinnedRelease || (numbered.some((release) => release.id === preferredReleaseId) ? preferredReleaseId : active?.id ?? numbered[0]?.id ?? "");
    const missingRelease = Boolean(pinnedRelease && !numbered.some((release) => release.id === pinnedRelease));
    const foundDocument = await loadRelease(targetCourseId, missingRelease ? "" : releaseId, link?.documentPath);
    const documentLinkError = link?.documentPath && !foundDocument ? "该链接指定的讲义或发布版本已不可用。" : "";
    if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return undefined;
    const selectedDraft = nextDrafts.find((candidate) => candidate.id === preferredDraftId) ?? nextDrafts[0];
    if (selectedDraft) await loadDraft(targetCourseId, selectedDraft);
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
      documentLinkError,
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
    refreshWorkspace(requestCourseId, "", "", true)
      .then((summary) => {
        if (requestCourseId !== courseIdRef.current || !summary) return;
        if (summary.documentLinkError) {
          showNotice(summary.documentLinkError, "error");
        } else if (summary.activeError) {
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

  useEffect(() => {
    if (!queryDocumentPath || !courseId || courseId !== queryCourseId || !releases.length) return;
    setTab("current");
    setTreeQuery("");
    const releaseId = queryReleaseId || activeReleaseId;
    if (selectedReleaseIdRef.current === releaseId && releasePathRef.current === queryDocumentPath) return;
    const matchingRelease = releases.some((release) => release.id === releaseId);
    void loadRelease(courseId, matchingRelease ? releaseId : "", queryDocumentPath).then((found) => {
      if (found === false || !matchingRelease) showNotice("该链接指定的讲义或发布版本已不可用。", "error");
      else if (found) showNotice(releaseId === activeReleaseId ? "正在预览当前使用版本" : "正在只读预览历史版本");
    }).catch((error: Error) => {
      if (courseId === courseIdRef.current) showNotice(error.message, "error");
    });
  }, [queryCourseId, queryDocumentPath, queryReleaseId]);

  useEffect(() => {
    if (!openMenu) return;
    const close = () => setOpenMenu(undefined);
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !openMenu.anchor.contains(event.target) && !menuRef.current?.contains(event.target)) close();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
      openMenu.anchor.focus();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    window.addEventListener("keydown", closeOnEscape);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [openMenu]);

  const confirmDiscard = (description: string, action: () => void) => {
    if (!dirty) {
      action();
      return;
    }
    setConfirmState({
      title: "放弃未保存的正文修改？",
      description,
      confirmLabel: "放弃修改并继续",
      tone: "danger",
      onConfirm: action,
    });
  };

  const upload = async (files: File[]) => {
    if (!courseId || busy || !files.length) return;
    const requestCourseId = courseId;
    const supported = files.filter((file) => /\.md$/i.test(file.name));
    const ignored = files.length - supported.length;
    if (!supported.length) {
      showNotice("已忽略非 Markdown 文件。请拖入或选择扩展名为 .md 的讲义。", "error");
      return;
    }
    try {
      setBusy(true);
      showNotice("正在读取并整理资料…");
      const payload = {
        files: await Promise.all(supported.map(async (file) => ({
          relativePath: file.webkitRelativePath || file.name,
          content: await file.text(),
        }))),
      };
      const imported = await api<ImportSummary>(`/api/courses/${requestCourseId}/imports`, { method: "POST", body: JSON.stringify(payload) });
      if (requestCourseId !== courseIdRef.current) return;
      await loadDraft(requestCourseId, imported);
      const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
      if (requestCourseId !== courseIdRef.current) return;
      setDrafts(nextDrafts);
      setTab("draft");
      showNotice(`已从 ${supported.length} 个源文件生成修订草稿${ignored ? `，已忽略 ${ignored} 个非 .md 文件` : ""}`);
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const beginUpload = (files: FileList | null) => {
    const selection = Array.from(files ?? []);
    if (directoryInput.current) directoryInput.current.value = "";
    if (selection.length) confirmDiscard("导入到新草稿前，当前尚未保存的正文修改将被丢弃。", () => void upload(selection));
  };

  const dragOver = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = courseId && !busy ? "copy" : "none";
    if (courseId && !busy) setFileDrag(true);
  };

  const dropFiles = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setFileDrag(false);
    if (courseId && !busy) beginUpload(event.dataTransfer.files);
  };

  const performCreateRevision = async (releaseId: string) => {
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

  const createRevision = (releaseId: string) =>
    confirmDiscard("创建独立修订前，当前尚未保存的正文修改将被丢弃。", () => void performCreateRevision(releaseId));

  const persistDraft = async (): Promise<Draft | undefined> => {
    if (!courseId || !currentImport || !draft || !draftPath) return draft;
    if (!dirty) return draft;
    const targetCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    const content = draftContent;
    const updated = await api<Draft>(`/api/courses/${targetCourseId}/imports/${importId}/content`, {
      method: "PATCH",
      body: JSON.stringify({ expectedVersion: draft.version, path: targetPath, content }),
    });
    if (targetCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return updated;
    setDraft(updated);
    setCurrentImport({ ...currentImport, draftVersion: updated.version, manifestHash: updated.manifestHash });
    setSavedDraftContent(content);
    const nextDrafts = await api<ImportSummary[]>(`/api/courses/${targetCourseId}/drafts`);
    if (targetCourseId === courseIdRef.current && importId === currentImportIdRef.current && targetPath === draftPathRef.current) setDrafts(nextDrafts);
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

  const patchDraftTree = async (operation: DraftOperation, version: number, preferredPath: string) => {
    if (!courseId || !currentImport) return false;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    const next = await api<Draft>(`/api/courses/${requestCourseId}/imports/${importId}/tree`, {
      method: "PATCH",
      body: JSON.stringify({ expectedVersion: version, operations: [operation] }),
    });
    if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current || targetPath !== draftPathRef.current) return false;
    setDraft(next);
    setCurrentImport({ ...currentImport, draftVersion: next.version, manifestHash: next.manifestHash });
    const selected = next.tree.some(({ path }) => path === preferredPath) ? preferredPath : next.tree[0]?.path ?? "";
    await readDraftFile(requestCourseId, importId, selected);
    const nextDrafts = await api<ImportSummary[]>(`/api/courses/${requestCourseId}/drafts`);
    if (requestCourseId !== courseIdRef.current || importId !== currentImportIdRef.current) return false;
    setDrafts(nextDrafts);
    return true;
  };

  const performEditTree = async (operation: Exclude<DraftOperation, { type: "create" }>) => {
    if (!courseId || !currentImport || !draft) return;
    const requestCourseId = courseId;
    const pathParts = operation.path.split("/");
    const fileName = pathParts.pop();
    const parent = pathParts.join("/");
    let preferredPath = draftPath;
    if (operation.path === draftPath && operation.type === "rename")
      preferredPath = parent ? `${parent}/${operation.name}` : operation.name;
    if (operation.path === draftPath && operation.type === "move")
      preferredPath = operation.directory === "." ? draftPath.split("/").at(-1)! : `${operation.directory}/${fileName}`;
    try {
      setBusy(true);
      if (await patchDraftTree(operation, draft.version, preferredPath)) {
        showNotice(operation.type === "delete" ? "已从草稿移出讲义" : "草稿目录已更新");
      }
    } catch (error) {
      if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const editTree = (operation: Exclude<DraftOperation, { type: "create" }>) =>
    confirmDiscard("调整目录结构前，当前尚未保存的正文修改将被丢弃。", () => void performEditTree(operation));

  const confirmRemoveDocument = (entry: TreeEntry) => {
    setOpenMenu(undefined);
    setConfirmState({
      title: "从草稿移出这篇讲义？",
      description: `将从当前草稿移出「${entry.title}」。已发布版本保持原样。${dirty ? "当前尚未保存的正文修改会丢失。" : ""}`,
      confirmLabel: "移出草稿",
      tone: "danger",
      onConfirm: () => performEditTree({ type: "delete", path: entry.path }),
    });
  };

  const createHandout = async () => {
    if (!courseId || busy || !newHandout) return;
    const requestCourseId = courseId;
    const path = newHandout.path.trim().replaceAll("\\", "/");
    const content = newHandout.content;
    if (!/\.md$/i.test(path)) {
      setNewHandout({ ...newHandout, error: "请输入以 .md 结尾的文件名。" });
      return;
    }
    try {
      setBusy(true);
      if (currentImport && draft) {
        const readyDraft = await persistDraft();
        if (!readyDraft || requestCourseId !== courseIdRef.current || currentImport.id !== currentImportIdRef.current) return;
        if (!await patchDraftTree({ type: "create", path, content }, readyDraft.version, path)) return;
      } else {
        const base = `/api/courses/${requestCourseId}`;
        const imported = await api<ImportSummary>(`${base}/imports`, {
          method: "POST",
          body: JSON.stringify({ manual: true, files: [{ relativePath: path, content }] }),
        });
        if (requestCourseId !== courseIdRef.current) return;
        await loadDraft(requestCourseId, imported, path);
        const nextDrafts = await api<ImportSummary[]>(`${base}/drafts`);
        if (requestCourseId !== courseIdRef.current) return;
        setDrafts(nextDrafts);
      }
      if (requestCourseId !== courseIdRef.current) return;
      setTreeQuery("");
      setTab("draft");
      setNewHandout(undefined);
      showNotice("已新建讲义，可继续编辑正文");
    } catch (error) {
      if (requestCourseId === courseIdRef.current) setNewHandout((current) => current ? { ...current, error: (error as Error).message } : current);
    } finally {
      if (requestCourseId === courseIdRef.current) setBusy(false);
    }
  };

  const deleteDraft = () => {
    if (!courseId || !currentImport) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    setConfirmState({
      title: "删除整份修订草稿？",
      description: "草稿正文、未保存的编辑和本次导入原稿将被清理。已发布版本保持原样。",
      confirmLabel: "删除草稿",
      tone: "danger",
      onConfirm: async () => {
        try {
          setBusy(true);
          await api(`/api/courses/${requestCourseId}/imports/${importId}`, { method: "DELETE" });
          if (requestCourseId !== courseIdRef.current) return;
          await refreshWorkspace(requestCourseId, selectedReleaseId);
          if (requestCourseId === courseIdRef.current) showNotice("已删除修订草稿");
        } catch (error) {
          if (requestCourseId === courseIdRef.current) showNotice((error as Error).message, "error");
        } finally {
          if (requestCourseId === courseIdRef.current) setBusy(false);
        }
      },
    });
  };

  const performRerun = async (expectedVersion: number) => {
    if (!courseId || !currentImport) return;
    const requestCourseId = courseId;
    const importId = currentImport.id;
    const targetPath = draftPath;
    try {
      setBusy(true);
      showNotice("正在重新整理资料…");
      const next = await api<Draft>(`/api/courses/${requestCourseId}/imports/${importId}/rerun`, {
        method: "POST",
        body: JSON.stringify({ expectedVersion }),
      });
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
    if (!draft) return;
    setConfirmState({
      title: "重新整理资料？",
      description: "系统将根据原始导入资料重建草稿，覆盖正文、文件名和目录的所有修改，并还原文件的增删。",
      confirmLabel: "继续重新整理",
      tone: "danger",
      onConfirm: () => performRerun(draft.version),
    });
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

  const closeSyncDialog = () => {
    setSyncTokenInput("");
    setSyncDialogError("");
    setSyncDialogOpen(false);
  };

  const saveStudentSyncSettings = async () => {
    try {
      setBusy(true);
      setSyncDialogError("");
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
      setSyncConfigured(true);
      closeSyncDialog();
      showNotice("学生端同步配置已保存");
    } catch (error) {
      setSyncDialogError((error as Error).message);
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

  const openPublishedDocument = (releaseId: string, path: string) => {
    const requestCourseId = courseId;
    void readReleaseFile(requestCourseId, releaseId, path).catch((error: Error) => {
      if (requestCourseId === courseIdRef.current && releaseId === selectedReleaseIdRef.current && path === releasePathRef.current)
        showNotice(error.message, "error");
    });
  };

  const toggleDraftMenu = (entry: TreeEntry, anchor: HTMLButtonElement) => {
    if (openMenuPath === entry.path) {
      setOpenMenu(undefined);
      return;
    }
    const bounds = anchor.getBoundingClientRect();
    const opensUp = window.innerHeight - bounds.top < 126 && bounds.bottom > 126;
    setOpenMenu({
      path: entry.path,
      anchor,
      top: opensUp ? bounds.bottom : bounds.top,
      right: window.innerWidth - bounds.left + 6,
      opensUp,
    });
  };
  const menuEntry = draft?.tree.find(({ path }) => path === openMenuPath);
  const startHandout = () => setNewHandout({ path: "", content: "" });

  return <div
    className={fileDrag ? "knowledge-page is-file-drop-target" : "knowledge-page"}
    onDragOver={dragOver}
    onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFileDrag(false);
    }}
    onDrop={dropFiles}
  >
    <header className="workspace-header knowledge-header">
      <div>
        <p className="eyebrow">课程资料库</p>
        <h1>{currentCourse?.name ?? "导入、整理并发布课程知识"}</h1>
        <p>{activeRelease ? `当前使用 ${activeRelease.versionLabel} · ${formatDate(activeRelease.createdAt)}` : "尚未发布课程知识"}</p>
      </div>
      <div className="knowledge-header-actions">
        <button className="knowledge-upload-button" type="button" title="也可拖入 .md 文件" onClick={() => directoryInput.current?.click()} disabled={!courseId || busy}>导入资料</button>
        <button className="primary-button" type="button" title={!activeReleaseId ? firstReleaseHint : undefined} onClick={() => createRevision(activeReleaseId)} disabled={!activeReleaseId || busy}>创建修订</button>
        <button type="button" title={!activeReleaseId ? firstReleaseHint : undefined} onClick={() => void pushToStudentServer()} disabled={!activeReleaseId || busy}>
          {syncConfigured ? "同步到学生端" : "配置学生端同步"}
        </button>
        {syncConfigured && (
          <button type="button" onClick={() => { void refreshStudentSync(); setSyncDialogOpen(true); }} disabled={busy}>
            同步设置
          </button>
        )}
      </div>
    </header>

    <input ref={directoryInput} className="visually-hidden" type="file" multiple accept=".md,text/markdown" aria-hidden="true" tabIndex={-1} onChange={(event) => beginUpload(event.target.files)} />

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
          <div>
            {selectedRelease.id === activeReleaseId && <button type="button" aria-expanded={showSearch} onClick={() => setShowSearch(!showSearch)}>检索调试</button>}
            <button type="button" onClick={() => createRevision(selectedRelease.id)} disabled={busy}>基于此版本创建修订</button>
            {selectedRelease.id !== activeReleaseId && <button className="primary-button" type="button" onClick={() => void activate(selectedRelease.id)} disabled={busy}>切换为当前版本</button>}
          </div>
        </div>
        {showSearch && selectedRelease.id === activeReleaseId && <KnowledgeSearchPanel
          key={selectedRelease.id}
          courseId={courseId}
          release={selectedRelease}
          documentCount={releaseTree.length}
          onSelect={(path) => {
            setTreeQuery("");
            openPublishedDocument(selectedRelease.id, path);
          }}
        />}
        <div className="knowledge-browser">
          <aside className="document-tree"><label>查找资料<input type="search" value={treeQuery} onChange={(event) => setTreeQuery(event.target.value)} placeholder="搜索标题或路径" /></label><p>{filteredReleaseTree.length} / {releaseTree.length} 篇</p><nav>{filteredReleaseTree.map((entry) => <button key={entry.path} type="button" className={entry.path === releasePath ? "selected" : ""} onClick={() => openPublishedDocument(selectedRelease.id, entry.path)}><strong>{entry.title}</strong><small>{entry.path}</small></button>)}</nav></aside>
          <article className="document-preview"><div className="document-heading"><div><span>只读预览</span>{!previewRepeatsTitle(releaseContent, releaseTitle) && <h2>{releaseTitle ?? "选择一篇资料"}</h2>}</div><code title={releasePath}>{releasePath}</code></div>{releaseContent ? <Markdown remarkPlugins={[remarkGfm]}>{releaseContent}</Markdown> : <div className="knowledge-empty"><h3>选择左侧资料开始预览</h3><p>发布版本为不可变快照。如需修改，请先创建修订草稿。</p></div>}</article>
        </div>
      </> : !courseId ? <div className="knowledge-empty prominent"><h2>还没有课程</h2><p>请先在课程总览创建课程，再回到这里导入 Markdown 资料并发布。</p><a className="primary-button" href="/">前往课程总览创建课程</a></div> : <div className="knowledge-empty prominent"><h2>还没有正式课程资料</h2><p>选择或拖入 Markdown（.md）讲义文件，也可以在线新建。确认内容后发布为首个知识版本。</p><div><button className="primary-button knowledge-upload-button" type="button" onClick={() => directoryInput.current?.click()} disabled={busy}>导入 Markdown 资料</button><button type="button" onClick={startHandout} disabled={busy || Boolean(currentImport && !draft)}>＋ 新建讲义</button></div></div>}
    </section>}

    {tab === "draft" && <section className="knowledge-workspace">
      {draft && currentImport ? <>
        <div className="workspace-titlebar">
          <div><span className="release-badge draft">可编辑草稿</span><h2>修订草稿 v{draft.version}</h2><p>{currentImport.baseReleaseId ? `基于 ${releases.find((release) => release.id === currentImport.baseReleaseId)?.versionLabel ?? "历史版本"}` : "来自新导入资料"} · {draft.tree.length} 篇资料</p></div>
          <div>
            {drafts.length > 1 && <select aria-label="切换修订草稿" value={currentImport.id} disabled={busy} onChange={(event) => {
              const selected = drafts.find((item) => item.id === event.target.value);
              if (!selected || selected.id === currentImport.id) return;
              confirmDiscard("切换草稿前，当前尚未保存的正文修改将被丢弃。", () => void loadDraft(courseId, selected).catch((error: Error) => {
                if (selected.id === currentImportIdRef.current) showNotice(error.message, "error");
              }));
            }}>
              {drafts.map((item, index) => <option key={item.id} value={item.id}>草稿 {drafts.length - index}{item.baseReleaseId ? ` · 基于 ${releases.find((release) => release.id === item.baseReleaseId)?.versionLabel ?? "历史版本"}` : " · 新导入"}</option>)}
            </select>}
            <button type="button" onClick={deleteDraft} disabled={busy}>删除草稿</button>
            <button type="button" onClick={rerun} disabled={busy}>重新整理</button>
            <button className="primary-button" type="button" onClick={publish} disabled={busy}>发布并启用</button>
          </div>
        </div>
        <div className="knowledge-browser draft-browser">
          <aside className="document-tree">
            <label>查找草稿<input type="search" value={treeQuery} onChange={(event) => setTreeQuery(event.target.value)} placeholder="搜索标题或路径" /></label>
            <div className="draft-tree-tools"><small>{filteredDraftTree.length} / {draft.tree.length} 篇</small><button type="button" onClick={startHandout} disabled={busy}>＋ 新建讲义</button></div>
            <nav>
              {filteredDraftTree.map((entry) => <div
                className={`draft-tree-row${entry.path === draftPath ? " selected" : ""}${entry.path === openMenuPath ? " menu-open" : ""}`}
                key={entry.path}
              >
                <button type="button" disabled={busy} onClick={() => {
                  if (entry.path === draftPath) return;
                  confirmDiscard(`当前文件「${draftPath}」有尚未保存的修改，切换后这些修改将丢失。`, () =>
                    void readDraftFile(courseId, currentImport.id, entry.path).catch((error: Error) => {
                      if (entry.path === draftPathRef.current) showNotice(error.message, "error");
                    }));
                }}><strong>{entry.title}</strong><small>{entry.path}</small></button>
                <button
                  className="draft-tree-menu-trigger"
                  type="button"
                  aria-label={`管理 ${entry.title}`}
                  aria-expanded={entry.path === openMenuPath}
                  disabled={busy}
                  onClick={(event) => toggleDraftMenu(entry, event.currentTarget)}
                >···</button>
              </div>)}
            </nav>
          </aside>
          <div className="document-workspace"><div className="draft-file-toolbar"><div><span>编辑 Markdown</span><strong>{draftPath || "选择一篇资料"}</strong></div><div><span className={dirty ? "save-state dirty" : "save-state"}>{dirty ? "有未保存修改" : "已保存"}</span><button type="button" onClick={() => void saveDraft()} disabled={!dirty || busy}>保存修改</button></div></div>{draftPath ? <div className="draft-editor-grid"><label>Markdown 源文<textarea value={draftContent} onChange={(event) => setDraftContent(event.target.value)} spellCheck={false} aria-label="Markdown 源文" /></label><article className="document-preview"><div className="document-heading"><div><span>实时预览</span>{!previewRepeatsTitle(draftContent, draftTitle) && <h2>{draftTitle}</h2>}</div></div><Markdown remarkPlugins={[remarkGfm]}>{draftContent}</Markdown></article></div> : <div className="knowledge-empty"><h3>选择左侧草稿开始编辑</h3></div>}</div>
        </div>
      </> : <div className="knowledge-empty prominent">
        <h2>当前没有修订草稿</h2><p>可拖入 .md 讲义、在线新建，或从当前正式版本创建独立修订。</p>
        <div>
          <button className="knowledge-upload-button" type="button" onClick={() => directoryInput.current?.click()} disabled={!courseId || busy}>导入新资料</button>
          <button type="button" onClick={startHandout} disabled={!courseId || busy}>＋ 新建讲义</button>
          <button className="primary-button" type="button" onClick={() => createRevision(activeReleaseId)} disabled={!activeReleaseId || busy}>基于当前版本创建修订</button>
        </div>
      </div>}
    </section>}

    {tab === "history" && <section className="knowledge-workspace version-history">
      <div className="workspace-titlebar"><div><h2>版本记录</h2><p>每次发布都会生成不可变快照。切换当前版本不会修改或删除历史。</p></div></div>
      {releases.length ? <div className="release-list">{releases.map((release) => <article key={release.id} className={release.id === activeReleaseId ? "current" : ""}><div className="release-version"><strong>{release.versionLabel}</strong><span className={`release-badge ${release.id === activeReleaseId ? "active" : "history"}`}>{release.id === activeReleaseId ? "当前使用" : "历史版本"}</span></div><div><time>{formatDate(release.createdAt)}</time><code title={release.id}>{release.id.slice(0, 8)}</code></div><div className="release-actions"><button type="button" onClick={() => void openRelease(release.id)}>预览</button><button type="button" onClick={() => createRevision(release.id)} disabled={busy}>创建修订</button>{release.id !== activeReleaseId && <button type="button" onClick={() => void activate(release.id)} disabled={busy}>切换为当前</button>}</div></article>)}</div> : <div className="knowledge-empty"><h3>尚未发布版本</h3><p>发布草稿后，版本记录会显示在这里。</p></div>}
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
    <ModalDialog open={Boolean(newHandout)} title="新建 Markdown 讲义" busy={busy} onCancel={() => setNewHandout(undefined)}>
      {newHandout && <form className="knowledge-modal-form" onSubmit={(event) => { event.preventDefault(); void createHandout(); }}>
        <label>文件名
          <input value={newHandout.path} onChange={(event) => setNewHandout({ ...newHandout, path: event.target.value, error: undefined })} placeholder="例如：week03-faq.md" maxLength={240} autoFocus disabled={busy} />
        </label>
        <label>初始正文（可选）
          <textarea value={newHandout.content} onChange={(event) => setNewHandout({ ...newHandout, content: event.target.value })} rows={6} disabled={busy} />
        </label>
        {newHandout.error && <p className="modal-error" role="alert">{newHandout.error}</p>}
        <div className="modal-actions">
          <button type="button" onClick={() => setNewHandout(undefined)} disabled={busy}>取消</button>
          <button type="submit" className="primary-button" disabled={busy || !newHandout.path.trim()}>{busy ? "正在新建…" : "新建讲义"}</button>
        </div>
      </form>}
    </ModalDialog>
    <ModalDialog open={syncDialogOpen} title="学生端服务器同步设置" busy={busy} onCancel={closeSyncDialog}>
      <p className="modal-hint">保存学生端服务器地址与后台生成的同步令牌，即可推送当前课程的已发布资料。</p>
      <form className="knowledge-modal-form" onSubmit={(event) => { event.preventDefault(); void saveStudentSyncSettings(); }}>
        <label>学生端服务器地址
          <input value={syncServerUrl} onChange={(event) => setSyncServerUrl(event.target.value)} placeholder="https://qa.example.edu.cn 或 http://127.0.0.1:3010" autoFocus disabled={busy} />
        </label>
        <label>同步令牌（{syncConfigured ? "留空则保留现有令牌" : "必填"}）
          <input type="password" value={syncTokenInput} onChange={(event) => setSyncTokenInput(event.target.value)} placeholder="stsync_..." disabled={busy} />
        </label>
        {syncDialogError && <p className="modal-error" role="alert">{syncDialogError}</p>}
        <div className="modal-actions">
          <button type="button" onClick={closeSyncDialog} disabled={busy}>取消</button>
          <button type="submit" className="primary-button" disabled={busy || !syncServerUrl.trim() || (!syncConfigured && !syncTokenInput.trim())}>
            {busy ? "正在保存…" : "保存配置"}
          </button>
        </div>
      </form>
    </ModalDialog>
    {tab === "draft" && openMenu && menuEntry && createPortal(
      <div
        ref={menuRef}
        className={openMenu.opensUp ? "draft-tree-menu opens-up" : "draft-tree-menu"}
        style={{ top: openMenu.top, right: openMenu.right }}
        role="group"
        aria-label={`管理 ${menuEntry.title}`}
      >
        <button type="button" onClick={() => {
          setOpenMenu(undefined);
          setPromptState({
            title: "重命名文件",
            label: "新文件名",
            description: "文件名必须以 .md 结尾。",
            value: menuEntry.path.split("/").at(-1) ?? "",
            placeholder: "例如：lecture-01.md",
            onConfirm: (name) => editTree({ type: "rename", path: menuEntry.path, name: name.trim() }),
          });
        }}>重命名</button>
        <button type="button" onClick={() => {
          setOpenMenu(undefined);
          setPromptState({
            title: "移动文件到其他目录",
            label: "目标目录",
            description: "输入相对目录路径。移到根目录请输入「.」。",
            value: menuEntry.path.split("/").slice(0, -1).join("/"),
            placeholder: "例如：chapters/week1",
            suggestions: [".", ...draftDirectories],
            onConfirm: (directory) => editTree({ type: "move", path: menuEntry.path, directory: directory.trim() }),
          });
        }}>移动</button>
        <button type="button" className="draft-tree-remove" disabled={(draft?.tree.length ?? 0) <= 1} title={(draft?.tree.length ?? 0) <= 1 ? "草稿至少保留一篇资料" : undefined} onClick={() => confirmRemoveDocument(menuEntry)}>
          移出草稿
        </button>
      </div>, document.body
    )}
  </div>;
}

function KnowledgeSearchPanel({ courseId, release, documentCount, onSelect }: {
  courseId: string;
  release: NumberedRelease;
  documentCount: number;
  onSelect(path: string): void;
}) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [response, setResponse] = useState<SearchResponse>();
  const [error, setError] = useState("");
  const pending = useRef<AbortController>(undefined);

  useEffect(() => () => pending.current?.abort(), []);

  const search = async () => {
    const keyword = query.trim();
    if (!keyword) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setResponse(undefined);
    setError("");
    setSearching(true);
    try {
      const result = await api<SearchResponse>(`/api/courses/${courseId}/active/search?q=${encodeURIComponent(keyword)}`, { signal: controller.signal, cache: "no-store" });
      if (controller.signal.aborted) return;
      if (result.releaseId !== release.id) throw new Error("当前生效版本已切换，请刷新资料库后重新检索。");
      setResponse(result);
    } catch (error) {
      if (!controller.signal.aborted) setError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  };

  return <section className="knowledge-search-panel" aria-label="生效资料检索">
    <form onSubmit={(event) => { event.preventDefault(); void search(); }}>
      <label>检索当前资料
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="输入关键词" maxLength={120} />
      </label>
      <button type="submit" disabled={!query.trim() || searching}>{searching ? "检索中…" : "检索"}</button>
    </form>
    <p>{release.versionLabel} · <code title={release.id}>{release.id.slice(0, 8)}</code> · {response?.totalDocuments ?? documentCount} 篇资料</p>
    {error && <p className="modal-error" role="alert">{error}</p>}
    {response && (response.results.length ? <ul className="knowledge-search-results" aria-label="检索结果">
      {response.results.map((result) => <li key={`${result.path}:${result.startLine}`}>
        <button type="button" onClick={() => onSelect(result.path)}>
          <strong>{result.title}</strong>
          <small>{result.path} · L{result.startLine}{result.endLine !== result.startLine ? `–L${result.endLine}` : ""}</small>
          <span>{result.excerpt}</span>
        </button>
      </li>)}
    </ul> : <p role="status">未找到与「{response.query}」匹配的段落。</p>)}
  </section>;
}
