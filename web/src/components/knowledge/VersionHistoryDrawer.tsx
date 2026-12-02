import { useEffect } from "react";
import { createPortal } from "react-dom";
import { formatKnowledgeDate, type NumberedRelease } from "./types";

interface VersionHistoryDrawerProps {
  open: boolean;
  releases: NumberedRelease[];
  activeReleaseId: string;
  selectedReleaseId: string;
  busy: boolean;
  onPreview: (releaseId: string) => void;
  onActivate: (releaseId: string) => void;
  onCreateRevision: (releaseId: string) => void;
  onClose: () => void;
}

export function VersionHistoryDrawer({
  open,
  releases,
  activeReleaseId,
  selectedReleaseId,
  busy,
  onPreview,
  onActivate,
  onCreateRevision,
  onClose,
}: VersionHistoryDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="kl-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <aside
        className="kl-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="kl-history-drawer-title"
      >
        <div className="kl-drawer-header">
          <div>
            <h2 id="kl-history-drawer-title">版本历史</h2>
            <p>每次发布都会保留完整快照，可随时只读预览或安全回退。</p>
          </div>
          <button
            type="button"
            className="modal-close"
            aria-label="关闭版本历史"
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="kl-drawer-body">
          {releases.length === 0 ? (
            <div className="knowledge-empty">
              <h3>尚未发布版本</h3>
              <p>发布草稿后，历史版本记录会显示在这里。</p>
            </div>
          ) : (
            <div className="kl-history-list">
              {releases.map((release) => {
                const isActive = release.id === activeReleaseId;
                const isViewing = release.id === selectedReleaseId;
                return (
                  <article
                    key={release.id}
                    className={`kl-history-item ${isActive ? "is-active" : ""} ${isViewing ? "is-viewing" : ""}`}
                  >
                    <div className="kl-history-item-head">
                      <div className="kl-history-version">
                        <strong>{release.versionLabel}</strong>
                        <span className={`release-badge ${isActive ? "active" : "history"}`}>
                          {isActive ? "当前生效" : "历史版本"}
                        </span>
                      </div>
                      <code title={release.id}>{release.id.slice(0, 8)}</code>
                    </div>
                    <time className="kl-history-time">{formatKnowledgeDate(release.createdAt)}</time>
                    <div className="kl-history-actions">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          onPreview(release.id);
                          onClose();
                        }}
                      >
                        只读预览
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          onCreateRevision(release.id);
                          onClose();
                        }}
                      >
                        基于此版修订
                      </button>
                      {!isActive && (
                        <button
                          type="button"
                          className="primary-button"
                          disabled={busy}
                          onClick={() => onActivate(release.id)}
                        >
                          恢复为当前
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
