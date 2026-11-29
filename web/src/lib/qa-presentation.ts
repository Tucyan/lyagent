const VISIBLE_TOOL_STEP_COUNT = 5;

export function visibleToolSteps<T>(steps: T[], expanded: boolean): T[] {
  return expanded || steps.length <= VISIBLE_TOOL_STEP_COUNT ? steps : steps.slice(-VISIBLE_TOOL_STEP_COUNT);
}

export interface CollapsibleToolStep {
  id: string;
  label: string;
  summary: string;
  status: "running" | "completed" | "failed";
  retried?: boolean;
}

export interface CollapsedToolStep extends CollapsibleToolStep {
  count: number;
}

const DRAFT_WRITE_LABELS = new Set(["更新批改草稿", "创建评分表草稿", "更新评分表草稿"]);

/** The draft write tools act on a single draft throughout each turn. */
export function annotateRetriedToolSteps<T extends CollapsibleToolStep>(steps: T[]): Array<T & { retried: boolean }> {
  const successfulWrites = new Set<string>();
  const annotated = steps.map((step) => ({ ...step, retried: false }));
  for (const step of annotated.slice().reverse()) {
    if (!DRAFT_WRITE_LABELS.has(step.label)) continue;
    if (step.status === "completed") successfulWrites.add(step.label);
    if (step.status === "failed") step.retried = successfulWrites.has(step.label);
  }
  return annotated;
}

/**
 * Merges consecutive identical tool calls (same label, summary, status, and retry state)
 * into a single step with an execution count badge, keeping chronological order.
 */
export function collapseConsecutiveToolSteps<T extends CollapsibleToolStep>(steps: T[]): CollapsedToolStep[] {
  const collapsed: CollapsedToolStep[] = [];
  for (const step of steps) {
    const previous = collapsed.at(-1);
    if (
      previous &&
      previous.label === step.label &&
      previous.summary === step.summary &&
      previous.status === step.status &&
      Boolean(previous.retried) === Boolean(step.retried)
    ) {
      previous.count += 1;
      previous.id = step.id;
    } else {
      collapsed.push({
        id: step.id,
        label: step.label,
        summary: step.summary,
        status: step.status,
        ...(step.retried ? { retried: true } : {}),
        count: 1,
      });
    }
  }
  return collapsed;
}

export function appendProcessText(current: string | undefined, delta: string): string {
  return `${current ?? ""}${delta}`;
}

export function shouldOpenProcess(isStreamingMessage: boolean): boolean {
  return isStreamingMessage;
}
