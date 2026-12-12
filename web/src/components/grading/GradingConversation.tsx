import { useEffect, useState } from "react";
import { RichMarkdown } from "../RichMarkdown.js";
import type { GradingToolStep, LiveGradingMessage } from "../../pages/grading-page-model.js";

export type ConversationMessage = {
  role: "user" | "assistant";
  content: string;
  runId: string;
  process?: string;
  tools?: GradingToolStep[];
  options?: string[];
};

function parseDraftScoreUpdate(content: string): { score: string; total: string } | undefined {
  const match = /^批改草稿已更新[：:]\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)[。.]?\s*$/.exec(content.trim());
  if (!match) return undefined;
  return { score: match[1]!, total: match[2]! };
}

function formatElapsedSeconds(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function GradingRunTimeline({
  process,
  tools,
  streaming,
  defaultOpen,
}: {
  process?: string;
  tools?: GradingToolStep[];
  streaming: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen ?? streaming));
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (streaming) {
      setOpen(true);
    } else if (defaultOpen === false) {
      setOpen(false);
    }
  }, [streaming, defaultOpen]);

  useEffect(() => {
    if (!streaming) return;
    setElapsed(0);
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsed(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [streaming]);

  const stepList = tools ?? [];
  const runningTool = stepList.find((item) => item.status === "running");
  const failedCount = stepList.filter((item) => item.status === "failed").length;
  const completedCount = stepList.filter((item) => item.status === "completed").length;

  const summaryTitle = streaming
    ? runningTool
      ? `正在${runningTool.label}…`
      : "正在核查评分标准与作业内容…"
    : stepList.length > 0
      ? failedCount > 0
        ? `已完成 ${completedCount}/${stepList.length} 步核查（${failedCount} 项异常）`
        : `已完成 ${stepList.length} 步核查`
      : "已完成评分分析";

  return (
    <div className={`grading-timeline-card ${streaming ? "is-streaming" : "is-complete"} ${open ? "is-open" : ""}`}>
      <button
        type="button"
        className="grading-timeline-toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="grading-timeline-status-icon" aria-hidden="true">
          {streaming ? (
            <span className="grading-spinner" />
          ) : failedCount > 0 ? (
            <span className="grading-check-badge is-warn">!</span>
          ) : (
            <span className="grading-check-badge">✓</span>
          )}
        </span>
        <span className="grading-timeline-title">{summaryTitle}</span>
        {streaming && (
          <span className="grading-timeline-timer" aria-label="已运行时间">
            {formatElapsedSeconds(elapsed)}
          </span>
        )}
        <span className="grading-timeline-chevron" aria-hidden="true">
          {open ? "收起 ▴" : "查看过程 ▾"}
        </span>
      </button>

      {open && (
        <div className="grading-timeline-body">
          {process && (
            <p className="grading-timeline-process">
              {streaming ? process : process.replace(/^正在分析/, "已分析")}
            </p>
          )}
          {stepList.length > 0 && <ToolList tools={stepList} />}
          {!process && stepList.length === 0 && (
            <p className="grading-timeline-process">
              {streaming ? "正在建立受控批改上下文并读取评分标准…" : "已完成受控评分分析。"}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function ConversationBubble({
  message,
  onOption,
  canAnswer,
}: {
  message: ConversationMessage;
  onOption(option: string): void;
  canAnswer: boolean;
}) {
  const scoreUpdate = message.role === "assistant" ? parseDraftScoreUpdate(message.content) : undefined;
  return (
    <article className={`grading-message ${message.role}`}>
      <div className="grading-message-body">
        {message.role === "assistant" && (
          <GradingRunTimeline
            process={message.process}
            tools={message.tools}
            streaming={false}
            defaultOpen={false}
          />
        )}
        {scoreUpdate ? (
          <div className="grading-score-reply-card">
            <div className="grading-score-reply-head">
              <span className="grading-score-reply-label">批改草稿已更新</span>
              <strong className="grading-score-reply-value">
                {scoreUpdate.score}
                <small> / {scoreUpdate.total}</small>
              </strong>
            </div>
            <p className="grading-score-reply-hint">
              可在右侧「评分概览」核对逐项依据，或点击「进入复核」对照学生原文。
            </p>
          </div>
        ) : (
          <RichMarkdown>{message.content}</RichMarkdown>
        )}
        {message.options && message.options.length > 0 && (canAnswer ? (
          <div className="preview-actions">
            {message.options.map((option) => (
              <button
                type="button"
                onClick={() => onOption(option)}
                key={option}
              >
                {option}
              </button>
            ))}
          </div>
        ) : <section className="grading-question-history"><small>历史提问选项，仅作记录；请使用当前对话中的操作。</small><ul>{message.options.map(option => <li key={option}>{option}</li>)}</ul></section>)}
      </div>
    </article>
  );
}
export function LiveBubble({ message }: { message: LiveGradingMessage }) {
  return (
    <article className="grading-message assistant live">
      <div className="grading-message-body">
        <GradingRunTimeline
          process={message.process}
          tools={message.tools}
          streaming={!message.complete}
          defaultOpen={!message.complete}
        />
        {message.content ? (
          <div className={!message.complete ? "grading-streaming-reply" : undefined}>
            <RichMarkdown>{message.content}</RichMarkdown>
            {!message.complete && <span className="grading-stream-cursor" aria-hidden="true" />}
          </div>
        ) : !message.complete ? (
          <p className="grading-live-waiting">
            Agent 正在逐项对照评分标准与作业原文，完成后将自动生成评分草稿…
          </p>
        ) : null}
      </div>
    </article>
  );
}
function ToolList({ tools }: { tools: GradingToolStep[] }) {
  return (
    <ol className="grading-tools grading-timeline-list">
      {tools.map((tool) => (
        <li className={`grading-timeline-item is-${tool.status}`} key={tool.id}>
          <span className="grading-timeline-node" aria-hidden="true">
            {tool.status === "running" ? (
              <span className="grading-node-pulse" />
            ) : tool.status === "failed" ? (
              "!"
            ) : (
              "✓"
            )}
          </span>
          <div className="grading-timeline-content">
            <strong>{tool.label}</strong>
            <span>{tool.summary}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}
