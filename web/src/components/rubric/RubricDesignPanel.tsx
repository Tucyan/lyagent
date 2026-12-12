import { RichMarkdown } from "../RichMarkdown.js";
import { ToolActivity } from "../ToolActivity.js";
import { withCourseQuery } from "../../lib/course-context.js";
import { shouldFollowRubricStream } from "../../pages/rubric-page-model.js";
import type { RubricDesigner } from "./useRubricDesigner.js";

export function RubricDesignPanel({
  courses,
  courseId,
  title,
  totalScore,
  requirements,
  source,
  retainedExtraSources,
  assignment,
  selectedMode,
  modeLabel,
  messageListRef,
  followStreamRef,
  messages,
  frozenWithoutDraft,
  submitting,
  chooseMode,
  streamingMessageId,
  setChatInput,
  versions,
  selectedAssignmentId,
  createRevision,
  sendMessage,
  chatInput,
  returnToStepOne,
  startFreshStepOne,
  recommendations,
  createAssignment,
  setTitle,
  setTotalScore,
  setRequirements,
  readSourceFile,
  sourceName,
  sourceRole,
  setSourceRole,
  setSource,
  setSourceName,
}: RubricDesigner["design"]) {
  const currentCourse = courses.find((course) => course.id === courseId);
  const titleReady = Boolean(title.trim());
  const scoreReady = Number(totalScore) > 0;
  const reqReady = Boolean(requirements.trim());
  const sourceReady = Boolean(source.trim()) || retainedExtraSources.length > 0;
  const requirementOrSourceReady = reqReady || sourceReady;
  return assignment && selectedMode ? (
    <section className="rubric-chat">
      <div className="rubric-chat-heading">
        <div>
          <h2>{assignment.title}</h2>
          <p>
            {assignment.totalScore} 分 · {modeLabel[selectedMode]}
          </p>
        </div>
      </div>
      <details className="rubric-context">
        <summary>作业要求与参考资料</summary>
        {assignment.requirements ? (
          <p>{assignment.requirements}</p>
        ) : (
          <p>未单独填写作业要求，将以参考资料为设计依据。</p>
        )}
        {assignment.sources.length > 0 && (
          <ul>
            {assignment.sources.map((item) => (
              <li key={item.id}>
                {item.role === "rubric_draft" ? "评分草稿" : "设计备注"}：{item.name}
              </li>
            ))}
          </ul>
        )}
      </details>
      <div
        className="rubric-message-list"
        ref={messageListRef}
        aria-live="polite"
        onScroll={(event) => {
          const list = event.currentTarget;
          followStreamRef.current = shouldFollowRubricStream(
            list.scrollHeight - list.scrollTop - list.clientHeight,
          );
        }}
      >
        {messages.length === 0 ? (
          <div className="rubric-chat-welcome">
            <h3>{frozenWithoutDraft ? "当前评分表已冻结" : "继续设计评分表"}</h3>
            <p>
              {frozenWithoutDraft
                ? "如需继续修改评分标准，请先基于当前冻结版本创建修订草稿。"
                : "可以直接生成第一版，也可以先补充希望采用的评分维度。"}
            </p>
            {!frozenWithoutDraft && (
              <button
                className="primary-button"
                type="button"
                disabled={submitting}
                onClick={() => void chooseMode(selectedMode)}
              >
                直接生成第一版评分表
              </button>
            )}
          </div>
        ) : (
          messages.map((message, index) => {
            const isActionableQuestion =
              Boolean(message.options?.length) &&
              index === messages.length - 1 &&
              !submitting &&
              !frozenWithoutDraft;
            return (
              <article className={`rubric-chat-message ${message.role}`} key={message.id}>
                {message.role === "assistant" && (
                  <>
                    <ToolActivity
                      steps={message.tools ?? []}
                      streaming={streamingMessageId === message.id}
                      title="处理步骤"
                      streamingTitle="正在设计评分表"
                    />
                    {streamingMessageId === message.id && message.process && (
                      <details className="assistant-process" open>
                        <summary>处理过程</summary>
                        <p>{message.process}</p>
                      </details>
                    )}
                  </>
                )}
                <div className="rubric-message-content">
                  {message.role === "assistant" ? (
                    <RichMarkdown>{message.content}</RichMarkdown>
                  ) : (
                    <p>{message.content}</p>
                  )}
                </div>
                {message.options &&
                  message.options.length > 0 &&
                  (isActionableQuestion ? (
                    <div className="rubric-question-options">
                      {message.options.map((option) => (
                        <button type="button" key={option} onClick={() => setChatInput(option)}>
                          {option}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="rubric-question-history">
                      <small>历史提问选项</small>
                      <ul>
                        {message.options.map((option) => (
                          <li key={option}>{option}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
              </article>
            );
          })
        )}
      </div>
      {frozenWithoutDraft && versions[0] ? (
        <div className="rubric-frozen-bar" role="status">
          <div>
            <strong>当前评分表已定稿（v{versions[0].version}）</strong>
            <p>可直接前往批改作业，或基于当前版本创建修订草稿。</p>
          </div>
          <div className="rubric-frozen-actions">
            <a
              className="primary-button"
              href={withCourseQuery(
                `/grading?rubric=${encodeURIComponent(`${selectedAssignmentId}:${versions[0].version}`)}`,
                courseId,
              )}
            >
              前往单份批改
            </a>
            <a
              className="secondary-link-button"
              href={withCourseQuery(
                `/grading/batches?rubric=${encodeURIComponent(`${selectedAssignmentId}:${versions[0].version}`)}`,
                courseId,
              )}
            >
              前往批量批改
            </a>
            <button type="button" disabled={submitting} onClick={() => void createRevision(versions[0]!.version)}>
              基于 v{versions[0].version} 创建修订
            </button>
          </div>
        </div>
      ) : (
        <form className="rubric-composer" onSubmit={(event) => void sendMessage(event)}>
          <textarea
            value={chatInput}
            disabled={submitting || frozenWithoutDraft}
            onChange={(event) => setChatInput(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                !(event.ctrlKey || event.metaKey) ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              )
                return;
              event.preventDefault();
              if (!submitting && !frozenWithoutDraft && chatInput.trim())
                event.currentTarget.form?.requestSubmit();
            }}
            placeholder="告诉 Agent 需要调整的评分项目、分值、等级或扣分规则…（Ctrl+Enter 发送）"
          />
          <button
            className="primary-button"
            disabled={submitting || frozenWithoutDraft || !chatInput.trim()}
            type="submit"
          >
            发送
          </button>
        </form>
      )}
    </section>
  ) : assignment ? (
    <section className="rubric-mode-gate">
      <div className="rubric-session-heading">
        <div>
          <p className="eyebrow">第 2 步 · 选择评分方式</p>
          <h2>{assignment.title}</h2>
          <p>
            {assignment.totalScore} 分 · {assignment.sources.length} 份参考资料
          </p>
        </div>
        <div className="rubric-step2-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={submitting}
            onClick={() => void returnToStepOne()}
          >
            ← 返回上一步
          </button>
          <a href={withCourseQuery("/rubrics", courseId)} onClick={() => startFreshStepOne()}>
            新建评分表
          </a>
        </div>
      </div>
      <details className="rubric-context">
        <summary>查看作业要求与参考资料</summary>
        {assignment.requirements ? (
          <p>{assignment.requirements}</p>
        ) : (
          <p>未单独填写作业要求，将以参考资料为设计依据。</p>
        )}
        {assignment.sources.length > 0 && (
          <ul>
            {assignment.sources.map((item) => (
              <li key={item.id}>{item.name}</li>
            ))}
          </ul>
        )}
      </details>
      <h3>先选择评分制度</h3>
      <p>选择后会直接调用 Agent 生成第一版草稿，无需填写额外备注。</p>
      <div className="rubric-mode-grid">
        {recommendations.length === 0 ? (
          <p>正在生成评分制度建议…</p>
        ) : (
          recommendations.map((item) => (
            <article key={item.mode} className={item.recommended ? "recommended" : ""}>
              <div>
                <strong>
                  {modeLabel[item.mode]}
                  {item.recommended ? "（推荐）" : ""}
                </strong>
                <p>{item.reason ?? item.benefit ?? "适用于当前评分场景。"}</p>
              </div>
              <button
                type="button"
                className={item.recommended ? "primary-button" : ""}
                disabled={submitting}
                onClick={() => void chooseMode(item.mode)}
              >
                选择并开始
              </button>
            </article>
          ))
        )}
      </div>
    </section>
  ) : (
    <section className="rubric-create-panel">
      <div className="rubric-step-strip" aria-label="设计步骤">
        <span className="active">
          <b>1</b> 填写作业信息
        </span>
        <span className="step-sep" aria-hidden="true">
          →
        </span>
        <span>
          <b>2</b> AI 生成评分草稿
        </span>
        <span className="step-sep" aria-hidden="true">
          →
        </span>
        <span>
          <b>3</b> 调整并定稿
        </span>
      </div>
      <div className="rubric-create-heading">
        <h2>新建评分标准</h2>
        <p>
          {currentCourse
            ? `当前课程「${currentCourse.name}」：填写名称、满分，并补充作业要求或参考资料（至少一项）。`
            : "请先在课程总览创建或选择课程。"}
        </p>
      </div>
      {!courseId ? (
        <a className="primary-button" href="/">
          前往课程总览创建课程
        </a>
      ) : (
        <form onSubmit={(event) => void createAssignment(event)} className="rubric-create-form">
          <div className="rubric-create-top-row">
            <label className={`rubric-guided-field ${titleReady ? "is-ready" : "is-missing"}`}>
              <span>
                评分标准名称 <em>{titleReady ? "已就绪" : "必填"}</em>
              </span>
              <input
                required
                value={title}
                maxLength={120}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="例如：第 3 章栈与队列作业评分标准"
              />
            </label>
            <label className={`rubric-guided-field ${scoreReady ? "is-ready" : "is-missing"}`}>
              <span>
                满分 <em>{scoreReady ? "已就绪" : "必填"}</em>
              </span>
              <input
                required
                type="number"
                min="0.01"
                step="0.01"
                value={totalScore}
                onChange={(event) => setTotalScore(event.target.value)}
              />
            </label>
          </div>
          <div className="rubric-create-content-grid">
            <label
              className={`rubric-guided-field rubric-panel-field ${reqReady ? "is-ready" : requirementOrSourceReady ? "is-optional" : "is-missing"}`}
            >
              <span>
                作业要求{" "}
                <em>{reqReady ? "已就绪" : requirementOrSourceReady ? "可选补充" : "与右侧至少填一项"}</em>
              </span>
              <textarea
                value={requirements}
                onChange={(event) => setRequirements(event.target.value)}
                placeholder="说明作业考察重点、提交格式、字数或代码规范要求；若右侧参考资料已包含，可留空。"
              />
            </label>
            <fieldset
              className={`rubric-source-fieldset rubric-guided-field ${sourceReady ? "is-ready" : "is-optional"}`}
            >
              <div className="rubric-source-header">
                <span>参考资料</span>
                <em>{sourceReady ? "已就绪" : "可选补充"}</em>
              </div>
              <div className="rubric-source-file-row">
                <label className="rubric-file-button">
                  导入文件
                  <input
                    className="visually-hidden"
                    type="file"
                    accept=".txt,.md,.csv,.json,text/plain,text/markdown"
                    onChange={(event) => void readSourceFile(event.target.files?.[0])}
                  />
                </label>
                <span title={sourceName || undefined}>{sourceName || "支持 .txt / .md / .csv / .json"}</span>
                {source.trim() && (
                  <select
                    className="rubric-source-role-select"
                    aria-label="资料类型"
                    value={sourceRole}
                    onChange={(event) => setSourceRole(event.target.value as "rubric_draft" | "note")}
                  >
                    <option value="rubric_draft">评分标准草稿</option>
                    <option value="note">设计备注</option>
                  </select>
                )}
              </div>
              <textarea
                value={source}
                onChange={(event) => {
                  setSource(event.target.value);
                  if (!event.target.value) setSourceName("");
                }}
                placeholder="直接粘贴现有评分标准草稿或设计说明…"
              />
              {retainedExtraSources.length > 0 && (
                <p className="inline-requirement-hint">
                  将一并保留其余 {retainedExtraSources.length} 份参考资料：
                  {retainedExtraSources.map((item) => item.name).join("、")}
                </p>
              )}
            </fieldset>
          </div>
          <div className="rubric-form-actions">
            {(!titleReady || !scoreReady || !requirementOrSourceReady) && (
              <small className="inline-requirement-hint">完成红框必填项即可进入下一步</small>
            )}
            <button
              className="primary-button"
              type="submit"
              disabled={submitting || !courseId || !titleReady || !scoreReady || !requirementOrSourceReady}
            >
              下一步：选择评分方式
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
