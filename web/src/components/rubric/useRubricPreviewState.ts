import { type CSSProperties, type MutableRefObject, useEffect, useRef, useState } from "react";
import type { RubricDocumentHandle, RubricEditFocusTarget, RubricValue } from "../RubricPreviewEditor.js";
import { useUnsavedGuard } from "../../lib/use-unsaved-guard.js";
import { clampPreviewPercent, resolveRubricPreviewPercent } from "../../pages/rubric-page-model.js";
import {
  narrowRubricWorkspace,
  rubricApi as api,
  type FrozenRubric,
  type RubricAssignment,
  type RubricDraft,
  type RubricValidation,
} from "./rubric-types.js";

export function useRubricPreviewState(options: {
  selectedAssignmentId: string | undefined;
  selectedAssignmentIdRef: MutableRefObject<string | undefined>;
  draft: RubricDraft | undefined;
  setDraft(draft: RubricDraft | undefined): void;
  versions: FrozenRubric[];
  messageCount: number;
  hasDeleteModal: boolean;
  setSubmitting(value: boolean): void;
  setNotice(message: string): void;
  toast: { success(message: string): void };
  refreshVersions(assignmentId: string): Promise<FrozenRubric[] | undefined>;
  refreshAssignments(targetCourseId?: string): Promise<RubricAssignment[]>;
}) {
  const {
    selectedAssignmentId,
    selectedAssignmentIdRef,
    draft,
    setDraft,
    versions,
    messageCount,
    hasDeleteModal,
    setSubmitting,
    setNotice,
    toast,
    refreshVersions,
    refreshAssignments,
  } = options;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.matchMedia(narrowRubricWorkspace).matches);
  const [previewPercent, setPreviewPercent] = useState<number>();
  const [dragging, setDragging] = useState(false);
  const splitRef = useRef<HTMLElement>(null);
  const [previewFullscreen, setPreviewFullscreen] = useState(false);
  const preFullscreenSidebarRef = useRef<boolean | null>(null);
  const [previewVersion, setPreviewVersion] = useState<"draft" | number>("draft");
  const [editing, setEditing] = useState(false);
  useUnsavedGuard(editing);
  const [editedRubric, setEditedRubric] = useState<RubricValue>();
  const [editFocusTarget, setEditFocusTarget] = useState<RubricEditFocusTarget>();
  const rubricDocRef = useRef<RubricDocumentHandle | null>(null);
  const [levelToggleState, setLevelToggleState] = useState({ total: 0, allExpanded: false });
  const [validation, setValidation] = useState<RubricValidation>();
  const [freezeReady, setFreezeReady] = useState(false);

  useEffect(() => {
    const media = window.matchMedia(narrowRubricWorkspace);
    const update = (event: MediaQueryListEvent) => setSidebarCollapsed(event.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    const move = (event: PointerEvent) => {
      const bounds = splitRef.current?.getBoundingClientRect();
      if (!bounds) return;
      setPreviewPercent(clampPreviewPercent(((bounds.right - event.clientX) / bounds.width) * 100));
    };
    const stop = () => setDragging(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
    return () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging]);

  useEffect(() => {
    if (!editing && draft) setEditedRubric(structuredClone(draft.rubric));
  }, [draft, editing]);

  const setFullscreenMode = (next: boolean) => {
    setPreviewFullscreen((current) => {
      if (current === next) return current;
      if (next) {
        preFullscreenSidebarRef.current = sidebarCollapsed;
        setSidebarCollapsed(true);
      } else if (preFullscreenSidebarRef.current !== null) {
        setSidebarCollapsed(preFullscreenSidebarRef.current);
        preFullscreenSidebarRef.current = null;
      }
      return next;
    });
  };

  useEffect(() => {
    if (!previewFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !hasDeleteModal) setFullscreenMode(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewFullscreen, hasDeleteModal]);

  const saveManualDraft = async () => {
    if (!selectedAssignmentId || !draft || !editedRubric) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const saved = await api<RubricDraft>(`/api/rubrics/assignments/${requestAssignmentId}/draft`, {
        method: "PUT",
        body: JSON.stringify({ expectedVersion: draft.version, rubric: editedRubric }),
      });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setDraft(saved);
      setEditing(false);
      setValidation(undefined);
      setFreezeReady(false);
      setNotice(`人工修改已保存为草稿 v${saved.version}。`);
      toast.success(`人工修改已保存为草稿 v${saved.version}。`);
    } catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice((error as Error).message);
    } finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false);
    }
  };

  const validateForFreeze = async () => {
    if (!selectedAssignmentId || !draft) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const result = await api<RubricValidation>(`/api/rubrics/assignments/${requestAssignmentId}/validate`, {
        method: "POST",
        body: JSON.stringify({ rubric: draft.rubric }),
      });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setValidation(result);
      setFreezeReady(result.errors.length === 0);
      setNotice(result.errors.length ? "评分表仍有错误，修正后才能冻结。" : "校验通过，请确认冻结为正式版本。");
    } catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        setFreezeReady(false);
        setNotice((error as Error).message);
      }
    } finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false);
    }
  };

  const freezeDraft = async () => {
    if (!selectedAssignmentId || !draft || !validation || validation.errors.length > 0) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const frozen = await api<FrozenRubric>(`/api/rubrics/assignments/${requestAssignmentId}/freeze`, {
        method: "POST",
        body: JSON.stringify({
          expectedVersion: draft.version,
          acknowledgedWarningCodes: validation.warnings.map((warning) => warning.code),
        }),
      });
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setDraft(undefined);
      setEditing(false);
      setFreezeReady(false);
      setValidation(undefined);
      setPreviewVersion(frozen.version);
      await refreshVersions(requestAssignmentId);
      await refreshAssignments();
      if (requestAssignmentId === selectedAssignmentIdRef.current) {
        setNotice(`评分表 v${frozen.version} 已冻结，可正式应用。`);
        toast.success(`评分表 v${frozen.version} 已冻结，可用于作业批改。`);
      }
    } catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice((error as Error).message);
    } finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false);
    }
  };

  const createRevision = async (version: number) => {
    if (!selectedAssignmentId) return;
    const requestAssignmentId = selectedAssignmentId;
    setSubmitting(true);
    try {
      const revision = await api<RubricDraft>(
        `/api/rubrics/assignments/${requestAssignmentId}/versions/${version}/revisions`,
        { method: "POST" },
      );
      if (requestAssignmentId !== selectedAssignmentIdRef.current) return;
      setDraft(revision);
      setPreviewVersion("draft");
      setEditing(false);
      setValidation(undefined);
      setNotice(`已从冻结版本 v${version} 创建新的可编辑修订草稿。`);
    } catch (error) {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setNotice((error as Error).message);
    } finally {
      if (requestAssignmentId === selectedAssignmentIdRef.current) setSubmitting(false);
    }
  };

  const selectedFrozen =
    typeof previewVersion === "number"
      ? versions.find((version) => version.version === previewVersion)
      : undefined;
  const previewRubric = previewVersion === "draft" ? draft?.rubric : selectedFrozen?.rubric;
  const frozenWithoutDraft = !draft && versions.length > 0;
  const effectivePreviewPercent = resolveRubricPreviewPercent({
    customPreviewPercent: previewPercent,
    frozenWithoutDraft,
    messageCount,
  });
  const workspaceStyle = { "--rubric-preview-width": `${effectivePreviewPercent}%` } as CSSProperties;

  return {
    sidebarCollapsed,
    setSidebarCollapsed,
    splitRef,
    dragging,
    setDragging,
    previewFullscreen,
    setFullscreenMode,
    previewVersion,
    setPreviewVersion,
    editing,
    setEditing,
    editedRubric,
    setEditedRubric,
    editFocusTarget,
    setEditFocusTarget,
    rubricDocRef,
    levelToggleState,
    setLevelToggleState,
    validation,
    setValidation,
    freezeReady,
    saveManualDraft,
    validateForFreeze,
    freezeDraft,
    createRevision,
    selectedFrozen,
    previewRubric,
    frozenWithoutDraft,
    workspaceStyle,
  };
}
