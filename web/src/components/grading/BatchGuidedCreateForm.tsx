import type { FormEvent } from "react";
import { ConverterOfflineNotice, type useConverterStatus } from "./ConverterOfflineNotice.js";
import {
  HighConfidenceAutoConfirmControl,
  type AutoConfirmControlState,
} from "./HighConfidenceAutoConfirmControl.js";
import type { BatchFrozenRubric } from "./batch-types.js";

export const batchReportAccept = ".md,.txt,.docx,.pdf,.pptx,.png,.jpg,.jpeg";

export function BatchGuidedCreateForm({
  rubrics,
  rubricKey,
  selectedRubric,
  onChooseRubric,
  files,
  onChangeFiles,
  assetFiles,
  onChangeAssetFiles,
  title,
  onChangeTitle,
  concurrency,
  onChangeConcurrency,
  autoConfirmState,
  onChangeAutoConfirmState,
  converterStatus,
  busy,
  onSubmit,
}: {
  rubrics: BatchFrozenRubric[];
  rubricKey: string;
  selectedRubric: BatchFrozenRubric | undefined;
  onChooseRubric(key: string): void;
  files: File[];
  onChangeFiles(files: File[]): void;
  assetFiles: File[];
  onChangeAssetFiles(files: File[]): void;
  title: string;
  onChangeTitle(title: string): void;
  concurrency: number;
  onChangeConcurrency(concurrency: number): void;
  autoConfirmState: AutoConfirmControlState;
  onChangeAutoConfirmState(state: AutoConfirmControlState): void;
  converterStatus: ReturnType<typeof useConverterStatus>;
  busy: boolean;
  onSubmit(event: FormEvent): void;
}) {
  const step1Done = Boolean(selectedRubric);
  const step2Done = files.length >= 1 && files.length <= 120;

  return (
    <form className="batch-create-card batch-guided-card" onSubmit={onSubmit}>
      <div className="batch-guided-header">
        <h2>开始批量批改</h2>
        <p>选择评分标准，上传并核对报告，然后创建批次并启动批改。</p>
      </div>
      <ol className="batch-stepper" aria-label="批量批改步骤">
        <li className={step1Done ? "done" : "current"}>
          <span>{step1Done ? "✓" : "1"}</span>选择评分标准
        </li>
        <li className={step2Done ? "done" : step1Done ? "current" : ""}>
          <span>{step2Done ? "✓" : "2"}</span>上传学生报告
        </li>
        <li className={step1Done && step2Done ? "current" : ""}>
          <span>3</span>确认并开始批改
        </li>
      </ol>

      <section className={`batch-step-block ${step1Done ? "completed" : "active"}`}>
        <div className="batch-step-title">
          <strong>1. 选择冻结评分标准</strong>
          {step1Done && <span className="batch-step-badge">已就绪</span>}
        </div>
        {rubrics.length === 0 ? (
          <div className="batch-no-rubric">
            <p>还没有已冻结的评分量表，请先设计并冻结一份评分标准后再开展批量批改。</p>
            <a className="secondary-link-button" href="/rubrics">
              前往设计评分量表
            </a>
          </div>
        ) : (
          <select
            aria-label="批量评分标准"
            value={rubricKey}
            onChange={(event) => onChooseRubric(event.target.value)}
          >
            <option value="">请选择一份已冻结的评分标准…</option>
            {rubrics.map((rubric) => (
              <option
                key={`${rubric.assignmentId}:${rubric.version}`}
                value={`${rubric.assignmentId}:${rubric.version}`}
              >
                {rubric.title} · v{rubric.version}
              </option>
            ))}
          </select>
        )}
      </section>

      <section className={`batch-step-block ${step2Done ? "completed" : step1Done ? "active" : ""}`}>
        <div className="batch-step-title">
          <strong>2. 上传学生报告（1–120 份）</strong>
          {step2Done && <span className="batch-step-badge">已选 {files.length} 份</span>}
        </div>
        <label className="batch-dropzone">
          <input
            aria-label="选择学生报告"
            type="file"
            multiple
            accept={batchReportAccept}
            onChange={(event) => onChangeFiles(Array.from(event.target.files ?? []))}
          />
          <strong>
            {files.length ? `已选择 ${files.length} 份学生报告（点击可重新选择）` : "点击选择学生报告文件"}
          </strong>
          <span>支持 DOCX、PDF、PPTX、Markdown、TXT 与图片，单批最多 120 份</span>
          {files.length > 0 && (
            <small className="batch-file-preview">
              {files
                .slice(0, 3)
                .map((file) => file.name)
                .join("、")}
              {files.length > 3 ? ` 等 ${files.length} 份` : ""}
            </small>
          )}
        </label>
        <p className="batch-naming-hint">
          推荐文件命名格式：<code>学号_姓名_作业名.docx</code>（例如 <code>20230105_陈七_需求分析报告.docx</code>
          ）。若文件名缺少学号或姓名，系统将自动读取正文补充识别。
        </p>
        <ConverterOfflineNotice
          status={converterStatus}
          selectedFilenames={files.map((file) => file.name)}
          mode="batch"
        />
      </section>

      <section className="batch-step-block compact">
        <label className="batch-title-field">
          批次名称
          <input
            value={title}
            maxLength={120}
            onChange={(event) => onChangeTitle(event.target.value)}
            placeholder="例如：2026 春季班第一次作业"
          />
        </label>
        <details className="batch-advanced-options">
          <summary>
            更多设置（并发数：{concurrency}
            {autoConfirmState.enabled
              ? ` · 高置信度自动确认（≥ ${Math.round(autoConfirmState.overallThreshold * 100)}%）`
              : ""}
            {assetFiles.length ? ` · 已选 ${assetFiles.length} 个图片附件` : ""}）
          </summary>
          <div className="batch-advanced-grid">
            <label>
              同时批改并发数
              <select
                aria-label="并发数"
                value={concurrency}
                onChange={(event) => onChangeConcurrency(Number(event.target.value))}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8].map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </select>
            </label>
            <label className="batch-file-input">
              Markdown 共享 assets 目录（可选）
              <input
                aria-label="选择共享 assets 目录"
                type="file"
                multiple
                {...({ webkitdirectory: "" } as object)}
                onChange={(event) => onChangeAssetFiles(Array.from(event.target.files ?? []))}
              />
              <span>
                {assetFiles.length ? `已选择 ${assetFiles.length} 个附件` : "仅 Markdown 引用本地图片时需要选择"}
              </span>
            </label>
            <HighConfidenceAutoConfirmControl
              scopeHintPrefix="作用于本批次全部作业："
              enabledStorageKey="batch-auto-confirm"
              value={autoConfirmState}
              onChange={onChangeAutoConfirmState}
              className="batch-auto-confirm-check"
            />
          </div>
        </details>
      </section>

      <footer className="batch-guided-footer">
        {!selectedRubric || files.length < 1 || files.length > 120 ? (
          <span className="inline-requirement-hint">
            {!selectedRubric
              ? "请先在第 1 步选择冻结评分标准"
              : files.length > 120
                ? "单批次最多支持 120 份报告，请减少文件数"
                : "请在第 2 步选择至少 1 份学生报告"}
          </span>
        ) : (
          <span className="batch-ready-hint">已就绪，点击后将上传并自动从文件名或正文提取学生姓名与学号</span>
        )}
        <button
          className="primary-button"
          disabled={busy || !selectedRubric || files.length < 1 || files.length > 120}
          type="submit"
        >
          {busy ? "正在上传报告…" : "下一步：上传并准备批次"}
        </button>
      </footer>
    </form>
  );
}
