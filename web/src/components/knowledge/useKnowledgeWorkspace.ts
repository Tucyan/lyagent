import { useEffect, useRef, useState } from "react";
import { useToast } from "../ToastProvider.js";
import { navigateWithinApp } from "../../lib/app-navigation.js";
import { LatestRequestGate } from "../../lib/async-state.js";
import { COURSE_CHANGED_EVENT, readCourseFromUrl, resolveActiveCourseId } from "../../lib/course-context.js";
import { numberReleases, resolveInitialKnowledgeView } from "../../pages/knowledge-library-model.js";
import { knowledgeRequest as api } from "./knowledge-requests.js";
import type { Course, ImportSummary, KnowledgeView, Release } from "./types.js";
import { useKnowledgeDraftEditor, type PromptDialogState } from "./useKnowledgeDraftEditor.js";
import { useKnowledgeReleases, type ConfirmDialogState } from "./useKnowledgeReleases.js";

export function useKnowledgeWorkspace() {
  const toast = useToast();
  const queryCourseId = readCourseFromUrl();
  const queryDocPath = new URLSearchParams(window.location.search).get("path") ?? "";

  const [courses, setCourses] = useState<Course[]>([]);
  const [courseId, setCourseId] = useState(queryCourseId);
  const [view, setView] = useState<KnowledgeView>("current");
  const [treeQuery, setTreeQuery] = useState("");
  const [bannerMessage, setBannerMessage] = useState("");
  const [bannerKind, setBannerKind] = useState<"info" | "error">("info");
  const [busy, setBusy] = useState(false);
  const [justPublished, setJustPublished] = useState<{ versionLabel: string; docCount: number }>();
  const [confirmState, setConfirmState] = useState<ConfirmDialogState>();
  const [promptState, setPromptState] = useState<PromptDialogState>();

  const workspaceGate = useRef(new LatestRequestGate());
  const courseIdRef = useRef(courseId);
  const currentImportIdProxyRef = useRef<string | undefined>(undefined);
  const refreshWorkspaceRef = useRef<
    (
      targetCourseId: string,
      preferredReleaseId?: string,
      preferredDraftId?: string,
      preferredPath?: string,
    ) => Promise<unknown>
  >(async () => undefined);
  courseIdRef.current = courseId;

  const currentCourse = courses.find((course) => course.id === courseId);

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

  const releaseState = useKnowledgeReleases({
    courseId,
    courseIdRef,
    currentImportIdRef: currentImportIdProxyRef,
    setBusy,
    setView,
    clearBanner,
    showError,
    setConfirmState,
    toast,
    refreshWorkspace: (...args) => refreshWorkspaceRef.current(...args),
  });

  const draftState = useKnowledgeDraftEditor({
    courseId,
    courseIdRef,
    releases: releaseState.releases,
    activeReleaseId: releaseState.activeReleaseId,
    setBusy,
    setView,
    setJustPublished,
    clearBanner,
    showError,
    showProgress,
    setConfirmState,
    setPromptState,
    toast,
    refreshWorkspace: (...args) => refreshWorkspaceRef.current(...args),
  });
  currentImportIdProxyRef.current = draftState.currentImport?.id;

  const resetCourseState = (nextCourseId: string) => {
    courseIdRef.current = nextCourseId;
    workspaceGate.current.invalidate();
    setCourseId(nextCourseId);
    releaseState.resetReleases();
    draftState.resetDrafts();
    setJustPublished(undefined);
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

  const refreshWorkspace = async (
    targetCourseId: string,
    preferredReleaseId = "",
    preferredDraftId = "",
    preferredPath = "",
  ) => {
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
    releaseState.setReleases(numbered);
    releaseState.setActiveReleaseId(active?.id ?? "");
    draftState.setDrafts(nextDrafts);
    const releaseId = numbered.some((release) => release.id === preferredReleaseId)
      ? preferredReleaseId
      : (active?.id ?? numbered[0]?.id ?? "");
    await releaseState.loadRelease(targetCourseId, releaseId, preferredPath);
    const selectedDraft = nextDrafts.find((candidate) => candidate.id === preferredDraftId) ?? nextDrafts[0];
    if (selectedDraft) {
      await draftState.loadDraft(targetCourseId, selectedDraft, preferredPath);
    } else {
      if (!lease.isCurrent() || targetCourseId !== courseIdRef.current) return undefined;
      draftState.clearActiveDraft();
    }
    return {
      hasActiveRelease: Boolean(active?.id),
      releaseCount: numbered.length,
      draftCount: nextDrafts.length,
      activeError,
    };
  };
  refreshWorkspaceRef.current = refreshWorkspace;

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
      window.removeEventListener("COURSE_CHANGED_EVENT", syncRoute);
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

  return {
    courseId,
    currentCourse,
    view,
    setView,
    busy,
    setBusy,
    bannerMessage,
    bannerKind,
    clearBanner,
    showError,
    treeQuery,
    setTreeQuery,
    confirmState,
    setConfirmState,
    promptState,
    setPromptState,
    directoryInput: draftState.directoryInput,
    appendInput: draftState.appendInput,
    upload: draftState.upload,
    drafts: draftState.drafts,
    currentImport: draftState.currentImport,
    draft: draftState.draft,
    draftPath: draftState.draftPath,
    draftContent: draftState.draftContent,
    setDraftContent: draftState.setDraftContent,
    dirty: draftState.dirty,
    handleSelectDraftEntry: draftState.handleSelectDraftEntry,
    handleSwitchDraft: draftState.handleSwitchDraft,
    saveDraft: draftState.saveDraft,
    performDeleteCurrentDraft: draftState.performDeleteCurrentDraft,
    editTree: draftState.editTree,
    performEditTree: draftState.performEditTree,
    rerun: draftState.rerun,
    publish: draftState.publish,
    justPublished,
    setJustPublished,
    historyOpen: releaseState.historyOpen,
    setHistoryOpen: releaseState.setHistoryOpen,
    releases: releaseState.releases,
    selectedReleaseId: releaseState.selectedReleaseId,
    selectedRelease: releaseState.selectedRelease,
    activeReleaseId: releaseState.activeReleaseId,
    activeRelease: releaseState.activeRelease,
    releaseTree: releaseState.releaseTree,
    releasePath: releaseState.releasePath,
    releaseContent: releaseState.releaseContent,
    releaseTitle: releaseState.releaseTitle,
    createRevision: draftState.createRevision,
    openRelease: releaseState.openRelease,
    activate: releaseState.activate,
    handleSelectReleaseEntry: releaseState.handleSelectReleaseEntry,
  };
}
