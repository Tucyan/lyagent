import { userErrorMessage } from "../../lib/api.js";
import {
  batchUploadItemStatusLabel,
  canCommitBatchUpload,
  findDuplicateBatchUploadStudents,
} from "../../pages/grading-batch-page-model.js";
import { batchReportAccept } from "./BatchGuidedCreateForm.js";
import type { BatchUpload, BatchUploadItem } from "./batch-types.js";

export function BatchUploadDraftPanel({
  uploadDraft,
  uploadErrors,
  onClearUploadErrors,
  identities,
  onChangeIdentity,
  busy,
  busyItemIds,
  retryingItemId,
  onCommit,
  onCancel,
  onPatchIdentity,
  onDraftItemCommand,
  onReplaceItem,
}: {
  uploadDraft: BatchUpload;
  uploadErrors: string[];
  onClearUploadErrors(): void;
  identities: Record<string, { studentName: string; studentNumber: string }>;
  onChangeIdentity(itemId: string, next: { studentName: string; studentNumber: string }): void;
  busy: boolean;
  busyItemIds: string[];
  retryingItemId: string | undefined;
  onCommit(): void;
  onCancel(): void;
  onPatchIdentity(item: BatchUploadItem): void;
  onDraftItemCommand(item: BatchUploadItem, action: "retry" | "remove"): void;
  onReplaceItem(item: BatchUploadItem, file: File): void;
}) {
  const draftReadyCount = uploadDraft.items.filter(({ status }) => status === "ready").length;
  const draftPendingCount = uploadDraft.items.length - draftReadyCount;
  const duplicateStudents = findDuplicateBatchUploadStudents(uploadDraft.items);
  const duplicateStudentNumbers = new Set(duplicateStudents.map((item) => item.studentNumber));

  return (
    <section className="batch-detail">
      <header>
        <div>
          <p className="eyebrow">
            可恢复上传草稿
            {uploadDraft.autoConfirmHighConfidence
              ? ` · 已启用高置信度自动确认（≥ ${Math.round((uploadDraft.autoConfirmOverallThreshold ?? 0.85) * 100)}%）`
              : ""}
          </p>
          <h2>{uploadDraft.title}</h2>
          <p>每份文件独立处理；补填身份或替换失败项不会丢失其他已就绪的报告。</p>
        </div>
        <strong>
          {draftReadyCount}/{uploadDraft.items.length}
        </strong>
      </header>
      {duplicateStudents.length > 0 && (
        <div className="batch-error-summary" role="alert">
          <div>
            <strong>检测到同一批次内存在重复学号（{duplicateStudents.length}）</strong>
          </div>
          <ul>
            {duplicateStudents.map((dup) => (
              <li key={dup.studentNumber}>
                学号 <code>{dup.studentNumber}</code> 重复出现在 {dup.filenames.join("、")}
                ，请移除或替换重复文件后再创建正式批次。
              </li>
            ))}
          </ul>
        </div>
      )}
      {uploadErrors.length > 0 && (
        <div className="batch-error-summary" role="alert">
          <div>
            <strong>部分文件上传需要处理（{uploadErrors.length}）</strong>
            <button type="button" onClick={onClearUploadErrors}>
              收起
            </button>
          </div>
          <ul>
            {uploadErrors.slice(0, 5).map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="batch-controls">
        <button
          className="primary-button"
          disabled={busy || !canCommitBatchUpload(uploadDraft)}
          onClick={onCommit}
        >
          {busy ? "正在创建…" : "创建正式批次"}
        </button>
        <button disabled={busy} onClick={onCancel}>
          取消草稿
        </button>
        {!canCommitBatchUpload(uploadDraft) && (
          <span className="inline-requirement-hint">
            {draftPendingCount > 0
              ? `还有 ${draftPendingCount} 份报告未就绪，请等待转换或处理异常项`
              : duplicateStudents.length > 0
                ? `同一批次内存在重复学号（${duplicateStudents.map((item) => item.studentNumber).join("、")}），请先移除或替换重复文件`
                : "至少需要保留 1 份已就绪的报告"}
          </span>
        )}
      </div>
      <div className="batch-job-table">
        <table>
          <thead>
            <tr>
              <th>文件</th>
              <th>身份</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {uploadDraft.items.map((item) => {
              const identity = identities[item.id] ?? {
                studentName: item.studentName ?? "",
                studentNumber: item.studentNumber ?? "",
              };
              const itemBusy = busy || busyItemIds.includes(item.id);
              const normalizedStudentNumber = item.studentNumber?.trim() ?? "";
              const isDuplicateStudent = Boolean(
                normalizedStudentNumber && duplicateStudentNumbers.has(normalizedStudentNumber),
              );
              return (
                <tr key={item.id}>
                  <td>
                    {item.filename}
                    {item.sessionId && <small>会话已保留</small>}
                  </td>
                  <td>
                    {item.status === "identity_required" ? (
                      <div className="batch-answer">
                        <input
                          aria-label={`${item.filename} 姓名`}
                          placeholder="姓名"
                          value={identity.studentName}
                          onChange={(event) =>
                            onChangeIdentity(item.id, { ...identity, studentName: event.target.value })
                          }
                        />
                        <input
                          aria-label={`${item.filename} 学号`}
                          placeholder="学号"
                          value={identity.studentNumber}
                          onChange={(event) =>
                            onChangeIdentity(item.id, { ...identity, studentNumber: event.target.value })
                          }
                        />
                        <button
                          disabled={itemBusy || !identity.studentName.trim() || !identity.studentNumber.trim()}
                          onClick={() => onPatchIdentity(item)}
                        >
                          {busyItemIds.includes(item.id) ? "保存中…" : "保存身份"}
                        </button>
                      </div>
                    ) : (
                      <>
                        {item.studentName ?? "—"}
                        <small>{item.studentNumber}</small>
                      </>
                    )}
                  </td>
                  <td>
                    <span className={`batch-status ${item.status}`}>
                      {batchUploadItemStatusLabel(item.status)}
                    </span>
                    {isDuplicateStudent && (
                      <>
                        <span className="batch-status failed">学号重复</span>
                        <small>学号 {normalizedStudentNumber} 与本批次其他文件重复，请移除或替换</small>
                      </>
                    )}
                    {(item.errorCode || item.status === "failed") && (
                      <small>{userErrorMessage(item.errorCode ?? "GRADING_BATCH_ERROR")}</small>
                    )}
                  </td>
                  <td>
                    <div className="batch-answer">
                      {["failed", "identity_required"].includes(item.status) && (
                        <button disabled={itemBusy} onClick={() => onDraftItemCommand(item, "retry")}>
                          {retryingItemId === item.id ? "重试中…" : "重试"}
                        </button>
                      )}
                      <label className="button-link">
                        替换
                        <input
                          hidden
                          type="file"
                          accept={batchReportAccept}
                          onChange={(event) => {
                            const replacement = event.target.files?.[0];
                            if (replacement) onReplaceItem(item, replacement);
                          }}
                        />
                      </label>
                      <button disabled={itemBusy} onClick={() => onDraftItemCommand(item, "remove")}>
                        移除
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
