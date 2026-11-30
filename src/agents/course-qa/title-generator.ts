import { Agent } from "@earendil-works/pi-agent-core";
import type { Model, Models } from "@earendil-works/pi-ai";
import { AgentExecutionBudget, type AgentExecutionLimits } from "../../core/agent-execution-budget.js";
import type { CourseQaTokenUsage } from "./agent.js";

export interface CourseQaTitleInput {
  question: string;
  answer: string;
  signal?: AbortSignal;
  onUsage?: (usage: CourseQaTokenUsage) => void;
}

export type CourseQaTitleGenerator = (input: CourseQaTitleInput) => Promise<string | undefined>;

export interface PiCourseQaTitleGeneratorOptions {
  executionLimits?: Partial<AgentExecutionLimits>;
  models: Models;
  model: Model<any>;
  getApiKey?: () => string | undefined;
}

const DEFAULT_TITLE_LIMITS: Partial<AgentExecutionLimits> = {
  maxTurns: 2,
  maxToolCalls: 1,
  timeoutMs: 12_000,
};

export function createPiCourseQaTitleGenerator(options: PiCourseQaTitleGeneratorOptions): CourseQaTitleGenerator {
  return async ({ question, answer, signal, onUsage }) => {
    const budget = new AgentExecutionBudget({ ...DEFAULT_TITLE_LIMITS, ...options.executionLimits }, signal);
    const agent = new Agent({
      initialState: {
        systemPrompt: [
          "You generate a concise title for a course Q&A conversation.",
          "Summarize the core topic of the student's question in 4 to 18 Chinese characters (or up to 40 characters if English technical terms are needed).",
          "Output ONLY the title text on a single line. Do not include quotes, brackets, prefixes, markdown formatting, or trailing punctuation.",
        ].join("\n"),
        model: options.model,
        thinkingLevel: "off",
        tools: [],
      },
      streamFn: options.models.streamSimple.bind(options.models),
      ...(options.getApiKey ? { getApiKey: () => options.getApiKey?.() } : {}),
      toolExecution: "sequential",
      beforeToolCall: async () => ({ block: true, reason: "Tools are not allowed" }),
    });

    const totalUsage: CourseQaTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let sawUsage = false;
    agent.subscribe((event) => {
      if (event.type === "message_end" && "usage" in event.message && event.message.usage && typeof event.message.usage === "object") {
        const u = event.message.usage as { input?: number; output?: number; totalTokens?: number };
        totalUsage.promptTokens += typeof u.input === "number" ? u.input : 0;
        totalUsage.completionTokens += typeof u.output === "number" ? u.output : 0;
        totalUsage.totalTokens += typeof u.totalTokens === "number" ? u.totalTokens : 0;
        sawUsage = true;
      }
    });

    const abort = () => agent.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const questionSnippet = question.trim().slice(0, 800);
      const answerSnippet = answer.trim().slice(0, 800);
      const prompt = answerSnippet
        ? `用户问题：${questionSnippet}\n回答摘要：${answerSnippet}\n请生成该对话的简短标题：`
        : `用户问题：${questionSnippet}\n请生成该对话的简短标题：`;
      await budget.run(agent, () => agent.prompt(prompt));
    } finally {
      signal?.removeEventListener("abort", abort);
    }

    if (sawUsage) onUsage?.(totalUsage);

    const lastAssistant = [...agent.state.messages]
      .reverse()
      .find((message) => message.role === "assistant");
    if (!lastAssistant || lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted") {
      return undefined;
    }
    const rawText = lastAssistant.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    return sanitizeGeneratedQaTitle(rawText);
  };
}

export function sanitizeGeneratedQaTitle(raw: string): string | undefined {
  const firstLine = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;

  let cleaned = firstLine
    .replace(/^(?:[-*>#]+\s+|\d+[.)]\s+|\d+、\s*)/u, "")
    .replace(/^(?:标题|会话标题|对话标题|title)\s*[:：]\s*/iu, "")
    .replace(/\s+/gu, " ")
    .replace(/[。！？.!?]+$/u, "")
    .trim();

  const pairs: Array<[string, string]> = [
    ["\"", "\""],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["《", "》"],
    ["【", "】"],
    ["`", "`"],
  ];
  let stripped = true;
  while (stripped && cleaned.length >= 2) {
    stripped = false;
    for (const [open, close] of pairs) {
      if (cleaned.startsWith(open) && cleaned.endsWith(close)) {
        cleaned = cleaned.slice(open.length, cleaned.length - close.length).trim();
        stripped = true;
        break;
      }
    }
  }

  cleaned = cleaned.replace(/[。！？.!?]+$/u, "").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 48).trim() || undefined;
}
