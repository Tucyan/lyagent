import { useEffect } from "react";
import { createPortal } from "react-dom";

interface StudentSyncModalProps {
  open: boolean;
  busy: boolean;
  configured: boolean;
  serverUrl: string;
  tokenInput: string;
  onServerUrlChange: (value: string) => void;
  onTokenInputChange: (value: string) => void;
  onSave: () => void;
  onClose: () => void;
}

export function StudentSyncModal({
  open,
  busy,
  configured,
  serverUrl,
  tokenInput,
  onServerUrlChange,
  onTokenInputChange,
  onSave,
  onClose,
}: StudentSyncModalProps) {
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
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <section className="session-modal confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="student-sync-modal-title">
        <div className="modal-header">
          <h2 id="student-sync-modal-title">学生端服务器同步设置</h2>
          <button type="button" className="modal-close" aria-label="关闭弹窗" disabled={busy} onClick={onClose}>×</button>
        </div>
        <div className="modal-description">
          <p>配置学生端服务器地址与后台生成的同步令牌，保存后即可一键推送当前课程的已发布资料。</p>
        </div>
        <div className="kl-modal-fields">
          <label>
            <span>学生端服务器地址</span>
            <input
              autoFocus
              value={serverUrl}
              onChange={(event) => onServerUrlChange(event.target.value)}
              placeholder="https://qa.example.edu.cn 或 http://127.0.0.1:3010"
            />
          </label>
          <label>
            <span>同步令牌（{configured ? "留空则保留现有令牌" : "必填"}）</span>
            <input
              type="password"
              value={tokenInput}
              onChange={(event) => onTokenInputChange(event.target.value)}
              placeholder="stsync_..."
            />
          </label>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="primary-button" onClick={onSave} disabled={busy || !serverUrl.trim()}>
            保存配置
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
