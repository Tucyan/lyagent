import { useRef, useState, type MutableRefObject } from "react";
import { LatestRequestGate } from "../../lib/async-state.js";
import { knowledgeRequest as api } from "./knowledge-requests.js";
import type { KnowledgeView, NumberedRelease, TreeEntry } from "./types.js";

export interface ConfirmDialogState {
  title: string;
  description: string;
  details?: string[];
  confirmLabel?: string;
  tone?: "default" | "danger";
  onConfirm: () => Promise<void> | void;
}

export function useKnowledgeReleases(options: {
  courseId: string;
  courseIdRef: MutableRefObject<string>;
  currentImportIdRef: MutableRefObject<string | undefined>;
  setBusy(value: boolean): void;
  setView(view: KnowledgeView): void;
  clearBanner(): void;
  showError(message: string): void;
  setConfirmState(state: ConfirmDialogState | undefined): void;
  toast: { success(message: string): void };
  refreshWorkspace(
    targetCourseId: string,
    preferredReleaseId?: string,
    preferredDraftId?: string,
    preferredPath?: string,
  ): Promise<unknown>;
}) {
  const {
    courseId,
    courseIdRef,
    currentImportIdRef,
    setBusy,
    setView,
    clearBanner,
    showError,
    setConfirmState,
    toast,
    refreshWorkspace,
  } = options;

  const [releases, setReleases] = useState<NumberedRelease[]>([]);
  const [activeReleaseId, setActiveReleaseId] = useState("");
  const [selectedReleaseId, setSelectedReleaseId] = useState("");
  const [releaseTree, setReleaseTree] = useState<TreeEntry[]>([]);
  const [releasePath, setReleasePath] = useState("");
  const [releaseContent, setReleaseContent] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);

  const releaseGate = useRef(new LatestRequestGate());
  const releaseContentGate = useRef(new LatestRequestGate());
  const selectedReleaseIdRef = useRef(selectedReleaseId);
  const releasePathRef = useRef(releasePath);
  selectedReleaseIdRef.current = selectedReleaseId;
  releasePathRef.current = releasePath;

  const activeRelease = releases.find((release) => release.id === activeReleaseId);
  const selectedRelease = releases.find((release) => release.id === selectedReleaseId);
  const releaseTitle = releaseTree.find((entry) => entry.path === releasePath)?.title;

  const resetReleases = () => {
    releaseGate.current.invalidate();
    releaseContentGate.current.invalidate();
    selectedReleaseIdRef.current = "";
    releasePathRef.current = "";
    setReleases([]);
    setActiveReleaseId("");
    setSelectedReleaseId("");
    setReleaseTree([]);
    setReleasePath("");
    setReleaseContent("");
    setHistoryOpen(false);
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
    if (
      !lease.isCurrent() ||
      targetCourseId !== courseIdRef.current ||
      releaseId !== selectedReleaseIdRef.current ||
      targetPath !== releasePathRef.current
    ) {
      return;
    }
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
    const targetPath = tree.some((entry) => entry.path === preferredPath) ? preferredPath : (tree[0]?.path ?? "");
    selectedReleaseIdRef.current = releaseId;
    setSelectedReleaseId(releaseId);
    setReleaseTree(tree);
    await readReleaseFile(targetCourseId, releaseId, targetPath);
  };

  const performActivate = async (releaseId: string) => {
    if (!courseId || releaseId === activeReleaseId) return;
    const requestCourseId = courseId;
    const label = releases.find((release) => release.id === releaseId)?.versionLabel ?? "所选版本";
    try {
      setBusy(true);
      await api(`/api/courses/${requestCourseId}/active`, { method: "POST", body: JSON.stringify({ releaseId }) });
      if (requestCourseId !== courseIdRef.current) return;
      await refreshWorkspace(requestCourseId, releaseId, currentImportIdRef.current);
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

  const handleSelectReleaseEntry = (path: string) => {
    if (!selectedRelease) return;
    void readReleaseFile(courseId, selectedRelease.id, path).catch((error: Error) => {
      if (path === releasePathRef.current) showError(error.message);
    });
  };

  return {
    releases,
    setReleases,
    activeReleaseId,
    setActiveReleaseId,
    selectedReleaseId,
    selectedRelease,
    activeRelease,
    releaseTree,
    releasePath,
    releaseContent,
    releaseTitle,
    historyOpen,
    setHistoryOpen,
    resetReleases,
    loadRelease,
    openRelease,
    activate,
    handleSelectReleaseEntry,
  };
}
