import {
  ConversionError,
  ConversionTaskFailedError,
  ConversionUnavailableError,
  type ImportedConversionResult,
  type DocumentConversionClient,
} from "./document-conversion-client.js";
import { importConversionResult } from "./conversion-result.js";

export interface ConvertDocumentOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

export async function convertBinaryDocumentToMarkdownWithMeta(
  client: DocumentConversionClient,
  input: { filename: string; bytes: Uint8Array },
  options: ConvertDocumentOptions = {},
): Promise<ImportedConversionResult> {
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowMs = options.nowMs ?? Date.now;

  const { taskId } = await client.submit(input);
  const startedAt = nowMs();

  while (true) {
    if (nowMs() - startedAt > timeoutMs) {
      throw new ConversionUnavailableError("文档转换超时，请稍后重试");
    }
    const status = await client.status(taskId);
    if (status.status === "failed") {
      throw new ConversionTaskFailedError(
        status.failure ?? {
          category: "inference_failure",
          message: "文档转换失败",
          retryable: false,
          phase: "execution",
          details: {},
        },
      );
    }
    if (status.status === "completed") {
      const result = await client.result(taskId);
      return importConversionResult(result);
    }
    if (status.status !== "queued" && status.status !== "running") {
      throw new ConversionError("文档转换服务返回了无效任务状态");
    }
    await sleep(pollIntervalMs);
  }
}

export async function convertBinaryDocumentToMarkdown(
  client: DocumentConversionClient,
  input: { filename: string; bytes: Uint8Array },
  options: ConvertDocumentOptions = {},
): Promise<string> {
  const { markdown } = await convertBinaryDocumentToMarkdownWithMeta(client, input, options);
  return markdown;
}

/**
 * Use course-local preview references when available, otherwise keep a readable label.
 */
export function sanitizeKnowledgeConvertedMarkdown(markdown: string, slideImages?: ReadonlyMap<string, string>): string {
  return markdown.replace(
    /!\[([^\]]*)\]\(\s*(?:<(assets\/[^>\r\n]+)>|(assets\/[^\s)>]+))(?:\s+[^)]*)?\)/gi,
    (_match, alt: string, angled: string | undefined, bare: string) => {
      const label = alt.trim();
      const key = slideImages?.get(angled ?? bare);
      if (key) return `![${label || "附图"}](#slide-${key})`;
      return label ? `[附图：${label}]` : "[附图]";
    },
  );
}
