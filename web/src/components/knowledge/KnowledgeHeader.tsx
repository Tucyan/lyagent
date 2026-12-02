import { useEffect, useRef, useState } from "react";
import { withCourseQuery } from "../../lib/course-context";
import {
  formatKnowledgeDate,
  type Course,
  type KnowledgeView,
  type NumberedRelease,
} from "./types";

interface KnowledgeHeaderProps {
  course?: Course;
  courseId: string;
  activeRelease?: NumberedRelease;
  releaseDocCount: number;
  releaseCount: number;
  draftCount: number;
  hasDraft: boolean;
  view: KnowledgeView;
  isOnboarding: boolean;
  busy: boolean;
  syncConfigured: boolean;
  onOpenAddModal: (tab?: "files" | "create") => void;
  onStartRevision: () => void;
  onSwitchToDraft: () => void;
  onOpenHistory: () => void;
  onPushToStudent: () => void;
  onOpenSyncSettings: () => void;
}

export function KnowledgeHeader({
  course,
  courseId,
  activeRelease,
  releaseDocCount,
  releaseCount,
  draftCount,
  hasDraft,
  view,
  isOnboarding,
  busy,
  syncConfigured,
  onOpenAddModal,
  onStartRevision,
  onSwitchToDraft,
  onOpenHistory,
  onPushToStudent,
  onOpenSyncSettings,
}: KnowledgeHeaderProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  return (
    <header className="kl-header">
      <div className="kl-header-title">
        <div className="kl-header-heading-row">
          <h1>{course?.name ?? "课程资料库"}</h1>
          {activeRelease ? (
            <span className="kl-status-pill is-active">
              <span className="kl-status-dot" aria-hidden="true" />
              生效中 {activeRelease.versionLabel}
            </span>
          ) : (
            <span className="kl-status-pill is-empty">尚未发布</span>
          )}
          {hasDraft && view !== "draft" && (
            <button
              type="button"
              className="kl-status-pill is-draft is-clickable"
              onClick={onSwitchToDraft}
              title="继续编辑未发布的修订草稿"
            >
              有待发布草稿{draftCount > 1 ? ` (${draftCount})` : ""}
            </button>
          )}
        </div>
        <p className="kl-header-subtitle">
          {activeRelease
            ? `共 ${releaseDocCount} 篇生效讲义 · 更新于 ${formatKnowledgeDate(activeRelease.createdAt)}`
            : courseId
              ? "尚未发布课程资料，导入讲义并发布后即可用于课程答疑"
              : "请先在课程总览创建或选择一门课程"}
        </p>
      </div>

      <div className="kl-header-actions">
        {!isOnboarding && courseId && view === "current" && (
          hasDraft ? (
            <button
              type="button"
              className="primary-button"
              onClick={onSwitchToDraft}
              disabled={busy}
            >
              继续编辑草稿
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onStartRevision}
                disabled={!activeRelease || busy}
                title={!activeRelease ? "请先导入并发布课程资料后再编辑" : "基于当前生效版本创建修订草稿并编辑现有讲义"}
              >
                编辑现有资料
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => onOpenAddModal("files")}
                disabled={busy}
                title="上传本地讲义或在线新建文档（默认保留现有资料并追加）"
              >
                + 添加资料
              </button>
            </>
          )
        )}

        {releaseCount > 0 && (
          <button
            type="button"
            className="kl-ghost-button"
            onClick={onOpenHistory}
            disabled={busy}
          >
            版本历史 ({releaseCount})
          </button>
        )}

        <div className="kl-more-menu-wrap" ref={moreRef}>
          <button
            type="button"
            className="kl-ghost-button"
            aria-expanded={moreOpen}
            aria-haspopup="menu"
            onClick={() => setMoreOpen((open) => !open)}
          >
            更多 ▾
          </button>
          {moreOpen && (
            <div className="kl-dropdown-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                disabled={!activeRelease || busy}
                title={!activeRelease ? "请先导入并发布课程资料后再配置或同步到学生端" : undefined}
                onClick={() => {
                  setMoreOpen(false);
                  onPushToStudent();
                }}
              >
                {syncConfigured ? "同步当前资料到学生端" : "配置学生端同步"}
              </button>
              {syncConfigured && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setMoreOpen(false);
                    onOpenSyncSettings();
                  }}
                >
                  学生端同步设置
                </button>
              )}
              <div className="kl-dropdown-divider" role="separator" />
              <a
                role="menuitem"
                href={withCourseQuery("/", courseId)}
                onClick={() => setMoreOpen(false)}
              >
                在总览管理课程
              </a>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
