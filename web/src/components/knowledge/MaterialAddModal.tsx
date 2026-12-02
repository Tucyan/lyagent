import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  expectedConvertedPath,
  findConflictingPaths,
  resolveDefaultImportStrategy,
  type ImportStrategyMode,
} from "../../pages/knowledge-library-model";
import type { ConverterStatus } from "./types";

export type MaterialAddTab = "files" | "create";

interface MaterialAddModalProps {
  open: boolean;
  initialTab: MaterialAddTab;
  busy: boolean;
  hasActiveRelease: boolean;
  hasDraft: boolean;
  activeVersionLabel?: string;
  draftVersion?: number;
  existingPathsForAppend: string[];
  converterStatus: ConverterStatus;
  newDocName: string;
  newDocContent: string;
  onNewDocNameChange: (value: string) => void;
  onNewDocContentChange: (value: string) => void;
  onSubmitFiles: (files: File[], strategy: ImportStrategyMode) => Promise<boolean>;
  onSubmitNewDoc: (strategy: ImportStrategyMode) => Promise<boolean>;
  onClose: () => void;
}

export function MaterialAddModal({
  open,
  initialTab,
  busy,
  hasActiveRelease,
  hasDraft,
  activeVersionLabel,
  draftVersion,
  existingPathsForAppend,
  converterStatus,
  newDocName,
  newDocContent,
  onNewDocNameChange,
  onNewDocContentChange,
  onSubmitFiles,
  onSubmitNewDoc,
  onClose,
}: MaterialAddModalProps) {
  const [activeTab, setActiveTab] = useState<MaterialAddTab>(initialTab);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const defaultStrategy = useMemo(
    () => resolveDefaultImportStrategy({ hasActiveRelease, hasDraft, activeVersionLabel }),
    [hasActiveRelease, hasDraft, activeVersionLabel],
  );
  const [strategy, setStrategy] = useState<ImportStrategyMode>(defaultStrategy.mode);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    setStrategy(defaultStrategy.mode);
  }, [open, initialTab, defaultStrategy.mode]);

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

  const incomingPaths = useMemo(() => {
    if (activeTab === "files") {
      return selectedFiles.map((file) => expectedConvertedPath(file.name));
    }
    const trimmed = newDocName.trim();
    if (!trimmed) return [];
    const filename = /\.(?:md|markdown)$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
    return [expectedConvertedPath(filename)];
  }, [activeTab, selectedFiles, newDocName]);

  const conflictingPaths = useMemo(() => {
    if (strategy === "new") return [];
    return findConflictingPaths(existingPathsForAppend, incomingPaths);
  }, [strategy, existingPathsForAppend, incomingPaths]);

  const hasConvertibleBinary = selectedFiles.some((file) => /\.(?:docx|pdf)$/i.test(file.name));
  const showStrategyToggle = hasActiveRelease || hasDraft;

  if (!open) return null;

  const appendSelectedFiles = (fileList: FileList | File[] | null) => {
    if (!fileList?.length) return;
    const incoming = [...fileList];
    setSelectedFiles((prev) => {
      const seen = new Set(prev.map((file) => `${file.name}:${file.size}`));
      const merged = [...prev];
      for (const file of incoming) {
        const key = `${file.name}:${file.size}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(file);
        }
      }
      return merged;
    });
  };

  const handleConfirm = async () => {
    if (busy) return;
    if (activeTab === "files") {
      if (selectedFiles.length === 0) return;
      const ok = await onSubmitFiles(selectedFiles, strategy);
      if (ok) {
        setSelectedFiles([]);
        onClose();
      }
      return;
    }
    if (!newDocName.trim()) return;
    const ok = await onSubmitNewDoc(strategy);
    if (ok) {
      onClose();
    }
  };

  const submitLabel = (() => {
    if (busy) return "正在处理…";
    if (strategy === "append-draft") return "追加到当前草稿";
    if (strategy === "revise-and-append") return `基于 ${activeVersionLabel ?? "当前版本"} 追加到草稿`;
    return activeTab === "create" ? "导入为草稿" : "导入并生成草稿";
  })();

  const canSubmit = activeTab === "files"
    ? selectedFiles.length > 0 && conflictingPaths.length === 0
    : Boolean(newDocName.trim()) && conflictingPaths.length === 0;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="session-modal confirm-dialog kl-add-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-doc-modal-title"
      >
        <div className="modal-header">
          <h2 id="new-doc-modal-title">{activeTab === "create" ? "新建 Markdown 文档" : "添加课程资料"}</h2>
          <button type="button" className="modal-close" aria-label="关闭弹窗" disabled={busy} onClick={onClose}>×</button>
        </div>

        <div className="kl-modal-tabs" role="tablist" aria-label="资料添加方式">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            className={activeTab === "files" ? "active" : ""}
            disabled={busy}
            onClick={() => setActiveTab("files")}
          >
            上传本地文件
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "create"}
            className={activeTab === "create" ? "active" : ""}
            disabled={busy}
            onClick={() => setActiveTab("create")}
          >
            在线新建文档
          </button>
        </div>

        {activeTab === "files" ? (
          <div className="kl-modal-body">
            <div
              className={`kl-modal-dropzone ${dragOver ? "is-drag-over" : ""}`}
              onDragOver={(event) => {
                if (busy) return;
                if (event.dataTransfer?.types.includes("Files")) {
                  event.preventDefault();
                  setDragOver(true);
                }
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                setDragOver(false);
                if (busy) return;
                if (event.dataTransfer?.files?.length) {
                  event.preventDefault();
                  appendSelectedFiles(event.dataTransfer.files);
                }
              }}
            >
              <p><strong>拖拽讲义文件到这里</strong>，或点击下方按钮选择</p>
              <small>支持 .md、.markdown、.txt、.docx、.pdf，可一次选择多份</small>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={busy}
              >
                选择文件
              </button>
              <input
                ref={fileInputRef}
                className="visually-hidden"
                type="file"
                multiple
                accept=".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                onChange={(event) => {
                  appendSelectedFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </div>

            {selectedFiles.length > 0 && (
              <ul className="kl-selected-file-list" aria-label="已选文件列表">
                {selectedFiles.map((file, index) => (
                  <li key={`${file.name}-${index}`}>
                    <span className="kl-file-name" title={file.name}>{file.name}</span>
                    <button
                      type="button"
                      className="kl-file-remove"
                      disabled={busy}
                      aria-label={`移除 ${file.name}`}
                      onClick={() => setSelectedFiles((prev) => prev.filter((_, i) => i !== index))}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {hasConvertibleBinary && converterStatus === "unavailable" && (
              <p className="kl-inline-alert is-warning" role="status">
                检测到 Word/PDF 文件，但本地转换服务（Docling）暂未就绪，请先启动转换服务或改用 Markdown/TXT 文件。
              </p>
            )}
          </div>
        ) : (
          <div className="kl-modal-body kl-modal-fields">
            <label>
              <span>文件名</span>
              <input
                autoFocus
                value={newDocName}
                disabled={busy}
                onChange={(event) => onNewDocNameChange(event.target.value)}
                placeholder="例如：lecture-01.md"
              />
            </label>
            <label>
              <span>文档正文（Markdown）</span>
              <textarea
                rows={7}
                value={newDocContent}
                disabled={busy}
                onChange={(event) => onNewDocContentChange(event.target.value)}
                placeholder={"# 第一章 概述\n\n在这里输入或粘贴课程讲义内容…"}
              />
            </label>
          </div>
        )}

        {showStrategyToggle && (
          <div className="kl-strategy-box">
            <label>
              <span>导入方式</span>
              <select
                aria-label="导入目标"
                value={strategy}
                disabled={busy}
                onChange={(event) => setStrategy(event.target.value as ImportStrategyMode)}
              >
                <option value={defaultStrategy.mode}>
                  {hasDraft
                    ? `追加到当前草稿（v${draftVersion ?? 1}）`
                    : defaultStrategy.label}
                </option>
                <option value="new">
                  {hasDraft
                    ? "创建为新的独立草稿"
                    : "整套重新导入（仅保留本次文件，发布后替换原资料）"}
                </option>
              </select>
            </label>
            <p className="kl-strategy-desc">
              {strategy === "new"
                ? "将新建一份只包含本次文件的独立草稿；发布后会替换当前线上资料（旧版本仍可在版本历史中回退）。"
                : defaultStrategy.description}
            </p>
          </div>
        )}

        {conflictingPaths.length > 0 && (
          <div className="kl-inline-alert is-error" role="alert">
            <strong>发现同名文件冲突：</strong>
            <span>{conflictingPaths.join("、")}</span>
            <p>目标草稿中已存在同名文件，请修改文件名、移除冲突文件，或先在草稿中删除旧文件后再追加。</p>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" onClick={onClose} disabled={busy}>取消</button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void handleConfirm()}
            disabled={busy || !canSubmit}
          >
            {submitLabel}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
