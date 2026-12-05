import { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api";

export type ConverterAvailability = "unknown" | "ready" | "unavailable";

const CONVERTIBLE_EXTENSION_RE = /\.(?:pdf|docx|pptx)$/i;

/** Polls runtime converter readiness while an upload form is active. */
export function useConverterStatus(enabled: boolean): ConverterAvailability {
  const [status, setStatus] = useState<ConverterAvailability>("unknown");

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void apiFetch("/api/system/runtime", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { converter?: { status?: string } } | null) => {
        if (cancelled || !data?.converter?.status) return;
        setStatus(data.converter.status === "ready" ? "ready" : "unavailable");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return status;
}

/** Shows a pre-upload warning when the document conversion engine is unavailable. */
export function ConverterOfflineNotice({
  status,
  selectedFilenames,
  mode,
}: {
  status: ConverterAvailability;
  selectedFilenames: readonly string[];
  mode: "single" | "batch";
}) {
  if (status !== "unavailable") return null;

  const convertibleFiles = selectedFilenames.filter((name) => CONVERTIBLE_EXTENSION_RE.test(name));
  let message: string;
  if (convertibleFiles.length === 1 && mode === "single") {
    message = `检测到需解析的文档（${convertibleFiles[0]}），但内置文档解析引擎当前不可用。可先改用 Markdown（.md）/ 纯文本（.txt）或图片报告，或检查服务配置后重试。`;
  } else if (convertibleFiles.length > 0) {
    message = `检测到 ${convertibleFiles.length} 份需解析的文档，但内置文档解析引擎当前不可用。请先检查服务配置，或改选 Markdown（.md）、纯文本（.txt）与图片报告。`;
  } else {
    message = "内置文档解析引擎当前不可用：当前可直接上传 Markdown（.md）、纯文本（.txt）与图片（PNG/JPG）；解析 DOCX、PDF、PPTX 需启用文档解析服务。";
  }

  return (
    <div className="grading-converter-notice is-warning" role="status">
      <p>{message}</p>
    </div>
  );
}
