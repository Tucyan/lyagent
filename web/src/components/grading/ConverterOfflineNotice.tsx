import { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api";

export type ConverterAvailability = "unknown" | "ready" | "unavailable";

const CONVERTIBLE_EXTENSION_RE = /\.(?:pdf|docx|pptx|png|jpe?g)$/i;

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

/** Shows a pre-upload warning when Docling is offline in single or batch grading. */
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
    message = `检测到需转换的文件（${convertibleFiles[0]}），但本地文档转换服务（Docling）暂未就绪。请先启动转换服务，或改用 Markdown（.md）/ 纯文本（.txt）报告；若继续创建，任务将暂存为等待转换状态。`;
  } else if (convertibleFiles.length > 0) {
    message = `检测到 ${convertibleFiles.length} 份需转换的文件，但本地文档转换服务（Docling）暂未就绪。请先启动转换服务后再上传，或仅选择 Markdown（.md）/ 纯文本（.txt）报告。`;
  } else {
    message = "本地文档转换服务（Docling）暂未就绪：当前可直接上传 Markdown（.md）与纯文本（.txt）；上传 DOCX、PDF、PPTX 与图片需先启动转换服务。";
  }

  return (
    <div className="grading-converter-notice is-warning" role="status">
      <p>{message}</p>
    </div>
  );
}
