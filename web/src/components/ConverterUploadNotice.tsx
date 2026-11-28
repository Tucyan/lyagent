import { useConverterStatus } from "../lib/use-converter-status";

export function ConverterUploadNotice() {
  const { converter } = useConverterStatus();
  if (converter?.status !== "unavailable") return null;
  return <p className="model-routing-note converter-upload-notice" role="status">PDF / Word 解析暂不可用。当前可直接上传 Markdown（.md）或 TXT 报告，也可前往<a href="/settings/models">模型设置</a>重新检测。</p>;
}
