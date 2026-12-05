import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  ConversionError,
  ConversionResultError,
  ConversionTaskFailedError,
  ConversionTaskMissingError,
  type ConversionTaskStatus,
  type DocumentConversionClient,
  type DocumentConversionResult,
  type ImportedConversionResult,
} from "./document-conversion-client.js";
import { buildDirectImageSubmission, isDirectImageExtension } from "./grading-session-service.js";
import {
  parseDocxDocument,
  parsePdfDocument,
  parsePptxDocument,
} from "./local-document-parsers.js";

interface StoredLocalTask {
  createdAt: number;
  outcome:
    | { ok: true; result: ImportedConversionResult }
    | { ok: false; error: ConversionTaskFailedError };
}

const MAX_RETAINED_TASKS = 200;
const TASK_TTL_MS = 10 * 60_000;

/**
 * In-process DocumentConversionClient backed by MuPDF WASM and fflate XML parsers.
 */
export class LocalDocumentConversionClient implements DocumentConversionClient {
  private readonly tasks = new Map<string, StoredLocalTask>();

  async health(): Promise<{ version?: string }> {
    return { version: "local-mupdf-fflate" };
  }

  async submit(input: { filename: string; bytes: Uint8Array }): Promise<{ taskId: string; queuedAhead?: number }> {
    this.pruneTasks();
    const taskId = randomUUID();
    const extension = path.extname(input.filename).toLowerCase();
    try {
      const parsed = this.parseByExtension(extension, input.bytes);
      this.tasks.set(taskId, {
        createdAt: Date.now(),
        outcome: { ok: true, result: parsed },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "文档解析失败";
      this.tasks.set(taskId, {
        createdAt: Date.now(),
        outcome: {
          ok: false,
          error: new ConversionTaskFailedError({
            category: "backend_failure",
            message,
            retryable: false,
            phase: "execution",
            details: {},
          }),
        },
      });
    }
    return { taskId, queuedAhead: 0 };
  }

  async status(taskId: string): Promise<ConversionTaskStatus> {
    const task = this.tasks.get(taskId);
    if (!task) throw new ConversionTaskMissingError();
    if (!task.outcome.ok) {
      return {
        status: "failed",
        failure: {
          category: task.outcome.error.category,
          message: task.outcome.error.message,
          retryable: task.outcome.error.retryable,
          phase: task.outcome.error.phase,
          details: {},
        },
      };
    }
    return { status: "completed" };
  }

  async result(taskId: string): Promise<DocumentConversionResult> {
    const task = this.tasks.get(taskId);
    if (!task) throw new ConversionTaskMissingError();
    this.tasks.delete(taskId);
    if (!task.outcome.ok) throw task.outcome.error;
    return {
      kind: "document",
      ...task.outcome.result,
    };
  }

  private parseByExtension(extension: string, bytes: Uint8Array): ImportedConversionResult {
    if (extension === ".pdf") return parsePdfDocument(bytes);
    if (extension === ".docx") return parseDocxDocument(bytes);
    if (extension === ".pptx") return parsePptxDocument(bytes);
    if (isDirectImageExtension(extension)) {
      const direct = buildDirectImageSubmission(extension, bytes);
      return { ...direct, documentMeta: { format: "image" } };
    }
    if (extension === ".md" || extension === ".markdown" || extension === ".txt") {
      try {
        const markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (!markdown.trim()) throw new ConversionResultError("Document content is empty");
        return { markdown, assets: [] };
      } catch (error: unknown) {
        if (error instanceof ConversionResultError) throw error;
        throw new ConversionResultError("Text document is not valid UTF-8");
      }
    }
    throw new ConversionError(`Unsupported document extension: ${extension || "(none)"}`);
  }

  private pruneTasks(): void {
    const cutoff = Date.now() - TASK_TTL_MS;
    for (const [id, entry] of this.tasks) {
      if (entry.createdAt < cutoff || this.tasks.size > MAX_RETAINED_TASKS) {
        this.tasks.delete(id);
      } else {
        break;
      }
    }
  }
}
