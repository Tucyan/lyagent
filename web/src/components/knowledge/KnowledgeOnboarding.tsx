import type { ConverterStatus } from "./types";

interface KnowledgeOnboardingProps {
  courseName?: string;
  busy: boolean;
  converterStatus: ConverterStatus;
  onPickFiles: () => void;
  onOpenNewDoc: () => void;
}

export function KnowledgeOnboarding({
  courseName,
  busy,
  converterStatus,
  onPickFiles,
  onOpenNewDoc,
}: KnowledgeOnboardingProps) {
  return (
    <section className="kl-onboarding" aria-label="首次导入课程资料引导">
      <div className="kl-onboarding-steps" aria-label="资料发布三步流程">
        <div className="kl-step-card is-current">
          <span className="kl-step-num">1</span>
          <div>
            <strong>导入讲义</strong>
            <p>上传本地文档，或直接在线新建内容</p>
          </div>
        </div>
        <span className="kl-step-arrow" aria-hidden="true">→</span>
        <div className="kl-step-card">
          <span className="kl-step-num">2</span>
          <div>
            <strong>核对排版</strong>
            <p>预览目录、正文与公式，随时微调</p>
          </div>
        </div>
        <span className="kl-step-arrow" aria-hidden="true">→</span>
        <div className="kl-step-card">
          <span className="kl-step-num">3</span>
          <div>
            <strong>发布生效</strong>
            <p>立即用于课程答疑与学生端同步</p>
          </div>
        </div>
      </div>

      <div className="kl-dropzone-card">
        <div className="kl-dropzone-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 16V4m0 0-4 4m4-4 4 4" />
            <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
        </div>
        <h2>为「{courseName ?? "当前课程"}」添加第一批课程资料</h2>
        <p className="kl-dropzone-lead">
          点击选择文件，或直接将讲义文件拖拽到此处。支持一次导入多篇资料，导入后先生成草稿供核对。
        </p>

        <div className="kl-dropzone-actions">
          <button
            type="button"
            className="primary-button kl-lg-button"
            onClick={onPickFiles}
            disabled={busy}
          >
            选择本地文件导入
          </button>
          <button
            type="button"
            className="kl-lg-button"
            onClick={onOpenNewDoc}
            disabled={busy}
          >
            新建文档
          </button>
        </div>

        <div className="kl-format-hints">
          <span className="kl-format-chip">Markdown (.md)</span>
          <span className="kl-format-chip">纯文本 (.txt)</span>
          <span className={`kl-format-chip ${converterStatus === "unavailable" ? "is-muted" : ""}`}>
            Word (.docx)
          </span>
          <span className={`kl-format-chip ${converterStatus === "unavailable" ? "is-muted" : ""}`}>
            PDF (.pdf)
          </span>
        </div>

        {converterStatus === "unavailable" && (
          <p className="kl-converter-hint is-warning">
            本地文档转换服务（Docling）暂未就绪：当前可直接导入 <code>.md</code> / <code>.txt</code>；如需自动转换 Word 或 PDF，请先启动转换服务。
          </p>
        )}
        {converterStatus === "ready" && (
          <p className="kl-converter-hint is-ready">
            文档转换服务已就绪，上传 Word（.docx）与 PDF（.pdf）时将自动转为可编辑 Markdown 草稿。
          </p>
        )}
      </div>
    </section>
  );
}
