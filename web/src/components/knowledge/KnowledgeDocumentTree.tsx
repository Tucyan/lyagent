import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { groupTreeEntries } from "../../pages/knowledge-library-model";
import type { TreeEntry } from "./types";

interface KnowledgeDocumentTreeProps {
  entries: TreeEntry[];
  selectedPath: string;
  query: string;
  editable: boolean;
  busy: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onQueryChange: (value: string) => void;
  onSelect: (path: string) => void;
  onAddFiles?: () => void;
  onNewDocument?: () => void;
  onRename?: (entry: TreeEntry) => void;
  onMove?: (entry: TreeEntry) => void;
  onDelete?: (entry: TreeEntry) => void;
}

export function KnowledgeDocumentTree({
  entries,
  selectedPath,
  query,
  editable,
  busy,
  collapsed,
  onToggleCollapse,
  onQueryChange,
  onSelect,
  onAddFiles,
  onNewDocument,
  onRename,
  onMove,
  onDelete,
}: KnowledgeDocumentTreeProps) {
  const [openMenuPath, setOpenMenuPath] = useState("");
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; left: number; openUp: boolean }>();
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  const normalizedQuery = query.trim().toLowerCase();
  const filteredEntries = useMemo(
    () => (normalizedQuery
      ? entries.filter((entry) => `${entry.title} ${entry.path}`.toLowerCase().includes(normalizedQuery))
      : entries),
    [entries, normalizedQuery],
  );
  const groups = useMemo(() => groupTreeEntries(filteredEntries), [filteredEntries]);
  const hasSubdirectories = groups.some((group) => group.directory !== "");
  const canDelete = entries.length > 1;

  useEffect(() => {
    if (!openMenuPath) return;
    const close = () => {
      setOpenMenuPath("");
      setMenuAnchor(undefined);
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
  }, [openMenuPath]);

  const toggleDir = (directory: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [directory]: !prev[directory] }));
  };

  if (collapsed) {
    return (
      <button
        type="button"
        className="kl-tree-floating-toggle"
        aria-label="展开资料目录"
        aria-expanded={false}
        title={`展开资料目录（共 ${entries.length} 篇）`}
        onClick={onToggleCollapse}
      >
        <svg
          className="kl-tree-floating-icon"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="14" height="12" rx="2" />
          <path d="M7.5 4v12" />
          <path d="m11 8 2 2-2 2" />
        </svg>
        <span>目录</span>
      </button>
    );
  }

  const renderEntry = (entry: TreeEntry, grouped = false) => {
    const displayPath = grouped ? (entry.path.split("/").at(-1) ?? entry.path) : entry.path;
    if (!editable) {
      return (
        <button
          key={entry.path}
          type="button"
          className={`kl-tree-entry${entry.path === selectedPath ? " selected" : ""}`}
          onClick={() => onSelect(entry.path)}
          title={`${entry.title} (${entry.path})`}
        >
          <strong>{entry.title}</strong>
          <small>{displayPath}</small>
        </button>
      );
    }

    const menuOpen = openMenuPath === entry.path;
    return (
      <div
        className={`draft-tree-row ${entry.path === selectedPath ? "selected" : ""} ${menuOpen ? "menu-open" : ""}`}
        key={entry.path}
      >
        <button
          type="button"
          className="kl-tree-entry"
          title={`${entry.title} (${entry.path})`}
          onClick={() => {
            setOpenMenuPath("");
            setMenuAnchor(undefined);
            onSelect(entry.path);
          }}
        >
          <strong>{entry.title}</strong>
          <small>{displayPath}</small>
        </button>
        <div className="draft-row-actions">
          <button
            type="button"
            className="draft-row-menu-trigger"
            aria-label={`管理 ${entry.title}`}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            onClick={(event) => {
              event.stopPropagation();
              if (menuOpen) {
                setOpenMenuPath("");
                setMenuAnchor(undefined);
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              const openUp = rect.bottom + 118 > window.innerHeight;
              setOpenMenuPath(entry.path);
              setMenuAnchor({
                top: openUp ? rect.top - 4 : rect.bottom + 4,
                left: Math.max(8, Math.min(rect.right - 124, window.innerWidth - 132)),
                openUp,
              });
            }}
          >
            ···
          </button>
          {menuOpen && menuAnchor && createPortal(
            <div
              className={`draft-row-menu ${menuAnchor.openUp ? "open-up" : ""}`}
              style={{
                position: "fixed",
                top: `${menuAnchor.top}px`,
                left: `${menuAnchor.left}px`,
                ...(menuAnchor.openUp ? { transform: "translateY(-100%)" } : {}),
              }}
              role="menu"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpenMenuPath("");
                  setMenuAnchor(undefined);
                  onRename?.(entry);
                }}
              >
                重命名
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpenMenuPath("");
                  setMenuAnchor(undefined);
                  onMove?.(entry);
                }}
              >
                移动目录
              </button>
              <button
                type="button"
                role="menuitem"
                className="danger"
                disabled={!canDelete || busy}
                title={canDelete ? "从当前草稿删除此文件" : "草稿至少需保留一份资料"}
                onClick={() => {
                  setOpenMenuPath("");
                  setMenuAnchor(undefined);
                  onDelete?.(entry);
                }}
              >
                删除文件
              </button>
            </div>,
            document.body,
          )}
        </div>
      </div>
    );
  };

  return (
    <aside className="document-tree kl-tree" aria-label={editable ? "草稿资料目录" : "课程资料目录"}>
      <div className="kl-tree-topbar">
        <span className="kl-tree-heading">
          目录 <small>{filteredEntries.length}/{entries.length}</small>
        </span>
        <button
          type="button"
          className="kl-tree-collapse-btn"
          aria-label="收起资料目录"
          aria-expanded={true}
          title="收起资料目录以扩大阅读与编辑区域"
          onClick={onToggleCollapse}
        >
          «
        </button>
      </div>

      {editable && (
        <div className="kl-tree-quick-actions">
          <button
            type="button"
            className="kl-tree-add-btn"
            onClick={onAddFiles}
            disabled={busy}
            title="向当前草稿追加 .md / .markdown / .docx / .pptx / .pdf / .txt 文件"
          >
            ＋ 添加文件
          </button>
          <button
            type="button"
            className="kl-tree-new-btn"
            onClick={onNewDocument}
            disabled={busy}
            title="在线新建一篇 Markdown 文档并加入当前草稿"
          >
            ＋ 新建文档
          </button>
        </div>
      )}

      <div className="kl-tree-search">
        <input
          type="search"
          aria-label={editable ? "查找草稿" : "查找资料"}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="搜索讲义…"
        />
      </div>

      <nav className="kl-tree-list">
        {filteredEntries.length === 0 ? (
          <p className="kl-tree-empty">没有匹配的资料</p>
        ) : !hasSubdirectories ? (
          filteredEntries.map((entry) => renderEntry(entry, false))
        ) : (
          groups.map((group) => {
            const isCollapsed = !normalizedQuery && Boolean(collapsedDirs[group.directory]);
            return (
              <div className="kl-tree-group" key={group.directory || "__root__"}>
                <button
                  type="button"
                  className="kl-tree-group-header"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleDir(group.directory)}
                >
                  <span className="kl-tree-chevron" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
                  <span className="kl-tree-group-label">{group.label}</span>
                  <span className="kl-tree-group-count">{group.entries.length}</span>
                </button>
                {!isCollapsed && (
                  <div className="kl-tree-group-items">
                    {group.entries.map((entry) => renderEntry(entry, group.directory !== ""))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </nav>
    </aside>
  );
}
