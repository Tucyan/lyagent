import { type FormEvent, useState } from "react";
import { ApiError, apiErrorFromResponse, apiFetch } from "../../lib/api.js";
import {
  HighConfidenceAutoConfirmControl,
  readInitialAutoConfirmControlState,
  type AutoConfirmControlState,
} from "./HighConfidenceAutoConfirmControl.js";
import {
  ConverterOfflineNotice,
  useConverterStatus,
} from "./ConverterOfflineNotice.js";
import { buildAssetManifest } from "../../pages/grading-page-model.js";
import type { FrozenRubric } from "./session-types.js";

export function NewSessionPanel({
  rubric,
  close,
  created,
}: {
  rubric?: FrozenRubric;
  close(): void;
  created(id: string): void;
}) {
  const [error, setError] = useState<{ message: string; fields: string[]; missingReport?: true }>(),
    [submitting, setSubmitting] = useState(false),
    [selectedFileName, setSelectedFileName] = useState(""),
    [assetFiles, setAssetFiles] = useState<File[]>([]),
    [autoConfirmState, setAutoConfirmState] = useState<AutoConfirmControlState>(() =>
      readInitialAutoConfirmControlState("grading-auto-confirm"),
    );
  const converterStatus = useConverterStatus(true);
  const errorFields = error?.fields ?? [];
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(undefined);
    let reportFilename = "";
    try {
      const form = new FormData(event.currentTarget);
      if (!rubric) throw new Error("请选择冻结评分表");
      const file = form.get("file");
      if (!(file instanceof File) || file.size === 0) {
        setError({ message: "请先选择学生报告文件", fields: ["file"], missingReport: true });
        return;
      }
      reportFilename = file.name;
      setSubmitting(true);
      form.set("assignmentId", rubric.assignmentId);
      form.set("rubricVersion", String(rubric.version));
      form.delete("assetDirectory");
      const assetManifest = buildAssetManifest(assetFiles);
      for (const asset of assetFiles) form.append("asset", asset);
      form.set("assetManifest", JSON.stringify(assetManifest));
      if (!form.has("autoStartAfterConversion"))
        form.set("autoStartAfterConversion", "false");
      form.set("autoConfirmHighConfidence", String(autoConfirmState.enabled));
      form.set("autoConfirmOverallThreshold", String(autoConfirmState.overallThreshold));
      form.set("autoConfirmMinimumThreshold", String(autoConfirmState.minimumThreshold));
      const response = await apiFetch("/api/grading/sessions", {
        method: "POST",
        body: form,
      });
      if (!response.ok) throw await apiErrorFromResponse(response, "创建失败");
      const body = await response.json();
      created(String(body.id));
    } catch (cause) {
      const apiError = cause instanceof ApiError ? cause : undefined;
      let message = (cause as Error).message;
      let fields = apiError?.issuePaths ?? [];
      switch (apiError?.code) {
        case "CONVERTER_NOT_CONFIGURED":
          message = "转换服务尚未就绪。请使用发布包启动器启动并等待就绪，再点击“创建会话”。也可改用 Markdown 报告。";
          break;
        case "SUBMISSION_ASSET_MISSING":
          if (reportFilename.toLowerCase().endsWith(".txt")) {
            message = "TXT 报告不支持图片附件。请将报告另存为 .md 并附带 assets 目录，或移除图片引用后重新上传 TXT。";
            fields = ["file"];
          } else {
            message = "Markdown 引用的图片未包含在附件中。请确认引用以 assets/ 开头，在“Markdown 图片目录（可选）”补选包含图片的 assets 目录，再点击“创建会话”。";
            fields = ["assetManifest"];
          }
          break;
      }
      setError({ message, fields });
      setSubmitting(false);
    }
  };
  return (
    <div className="grading-inline-create">
      <form
        className="grading-new-dialog"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <h2>新建批改会话</h2>
        <p className="grading-selected-rubric">
          评分标准：
          {rubric ? `${rubric.title} · v${rubric.version}` : "请先在左侧选择"}
        </p>
        <div className="grading-create-row">
          <label>
            学生姓名
            <input
              name="studentName"
              placeholder="与学号同留空时自动从文件名识别"
              aria-invalid={errorFields.includes("studentName") || undefined}
            />
          </label>
          <label>
            学号
            <input
              name="studentNumber"
              placeholder="需与学生姓名同时填写"
              aria-invalid={errorFields.includes("studentNumber") || undefined}
            />
          </label>
        </div>
        <label>
          作业名称（可选）
          <input
            name="submissionTitle"
            maxLength={200}
            placeholder="留空时自动从正文或文件名识别（冲突时以正文为准）"
          />
        </label>
        <div className="grading-create-row">
          <label className="grading-file-field">
            学生报告
            <input
              name="file"
              type="file"
              required
              accept=".md,.txt,.pdf,.docx,.pptx,.png,.jpg,.jpeg"
              aria-invalid={errorFields.includes("file") || undefined}
              onChange={(event) => {
                const report = event.currentTarget.files?.[0];
                setSelectedFileName(report?.name ?? "");
                if (report && report.size > 0) {
                  setError((current) => current?.missingReport ? undefined : current);
                }
              }}
            />
            <small>支持 Markdown、TXT、DOCX、PDF、PPTX 与图片</small>
          </label>
          <label className="grading-file-field">
            Markdown 图片目录（可选）
            <input
              name="assetDirectory"
              type="file"
              multiple
              accept=".png,.jpg,.jpeg,.gif,.webp"
              aria-invalid={errorFields.includes("assetManifest") || undefined}
              onChange={(event) => setAssetFiles(Array.from(event.target.files ?? []))}
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            />
            <small>{assetFiles.length ? `已选择 ${assetFiles.length} 个附件` : "仅 Markdown 引用本地图片时选择 assets 目录"}</small>
          </label>
        </div>
        <ConverterOfflineNotice
          status={converterStatus}
          selectedFilenames={selectedFileName ? [selectedFileName] : []}
          mode="single"
        />
        <label className="inline-check inline-check-with-hint">
          <input
            name="autoStartAfterConversion"
            type="checkbox"
            value="true"
            defaultChecked={
              localStorage.getItem("grading-auto-start") === "true"
            }
            onChange={(event) =>
              localStorage.setItem(
                "grading-auto-start",
                String(event.target.checked),
              )
            }
          />
          <span>
            <strong>转换完成后自动开始批改</strong>
            <small>
              作业正文转换就绪后立即触发评分，无需再手动点击“开始批改”。
            </small>
          </span>
        </label>
        <HighConfidenceAutoConfirmControl
          scopeHintPrefix="仅作用于本次会话：Agent 批改完成且"
          enabledStorageKey="grading-auto-confirm"
          checkboxName="autoConfirmHighConfidence"
          value={autoConfirmState}
          onChange={setAutoConfirmState}
        />
        {error?.message && <p className="modal-error">{error.message}</p>}
        <div className="modal-actions">
          <button type="button" onClick={close}>
            取消
          </button>
          <button className="primary-button" type="submit" disabled={submitting || !rubric}>
            {submitting ? "正在创建…" : "创建会话"}
          </button>
        </div>
      </form>
    </div>
  );
}
