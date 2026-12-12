import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../../lib/api";

const PREVIEWABLE_ORIGINAL_EXTENSIONS = new Set([".pdf", ".docx", ".png", ".jpg", ".jpeg"]);

export function supportsOriginalPreview(extension?: string): boolean {
  return Boolean(extension && PREVIEWABLE_ORIGINAL_EXTENSIONS.has(extension.toLowerCase()));
}

export function OriginalDocumentPreview({
  sessionId,
  originalFilename,
  originalExtension,
}: {
  sessionId: string;
  originalFilename?: string | undefined;
  originalExtension?: string | undefined;
}) {
  const ext = (originalExtension ?? "").toLowerCase();
  const inlineUrl = `/api/grading/sessions/${encodeURIComponent(sessionId)}/original?inline=1`;
  const downloadUrl = `/api/grading/sessions/${encodeURIComponent(sessionId)}/original`;
  const docxHostRef = useRef<HTMLDivElement>(null);
  const [docxState, setDocxState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [docxError, setDocxError] = useState("");

  useEffect(() => {
    if (ext !== ".docx") return;
    let cancelled = false;
    setDocxState("loading");
    setDocxError("");
    const host = docxHostRef.current;
    if (host) host.innerHTML = "";

    void apiFetch(downloadUrl)
      .then(async (response) => {
        if (!response.ok) throw new Error(`原件加载失败（${response.status}）`);
        return response.arrayBuffer();
      })
      .then(async (buffer) => {
        if (cancelled) return;
        const { renderAsync } = await import("docx-preview");
        if (cancelled || !docxHostRef.current) return;
        docxHostRef.current.innerHTML = "";
        await renderAsync(buffer, docxHostRef.current, undefined, {
          inWrapper: true,
          ignoreWidth: false,
          breakPages: true,
        });
        if (!cancelled) setDocxState("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setDocxState("error");
        setDocxError(error instanceof Error ? error.message : "DOCX 原件渲染失败");
      });

    return () => {
      cancelled = true;
      if (host) host.innerHTML = "";
    };
  }, [sessionId, ext, downloadUrl]);

  return (
    <div className="original-document-preview" aria-label="作业原件预览">
      <div className="original-preview-bar">
        <span className="original-preview-filename" title={originalFilename}>
          {originalFilename ?? "原始提交文件"}
        </span>
        <div className="original-preview-links">
          {ext === ".pdf" && (
            <a href={inlineUrl} target="_blank" rel="noreferrer">
              新窗口打开
            </a>
          )}
          <a href={downloadUrl} download>
            下载原件
          </a>
        </div>
      </div>

      {ext === ".pdf" ? (
        <iframe
          className="original-pdf-frame"
          title={originalFilename ? `PDF 原件预览：${originalFilename}` : "PDF 原件预览"}
          src={inlineUrl}
        />
      ) : ext === ".docx" ? (
        <div className="original-docx-scroll">
          {docxState === "loading" && <p className="muted original-preview-status">正在渲染 Word 原件…</p>}
          {docxState === "error" && (
            <div className="original-preview-error" role="alert">
              <p>{docxError || "无法渲染此 Word 原件，请下载后查看。"}</p>
            </div>
          )}
          <div ref={docxHostRef} className="original-docx-host" />
        </div>
      ) : (
        <div className="original-image-scroll">
          <img
            className="original-image-preview"
            src={inlineUrl}
            alt={originalFilename ?? "原始作业图片"}
          />
        </div>
      )}
    </div>
  );
}
