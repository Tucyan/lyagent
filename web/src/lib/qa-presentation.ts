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

/**
 * Marks failed tool calls as self-check retried when a subsequent call with the
 * same label in the same turn completed successfully.
 */
export function annotateRetriedToolSteps<T extends CollapsibleToolStep>(steps: T[]): Array<T & { retried: boolean }> {
  return steps.map((step, index) => {
    if (step.status !== "failed") return { ...step, retried: false };
    const recoveredLater = steps.slice(index + 1).some((later) => later.label === step.label && later.status === "completed");
    return { ...step, retried: recoveredLater };
  });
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
