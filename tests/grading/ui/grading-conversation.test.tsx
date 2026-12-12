// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { ConversationBubble } from "../../../web/src/components/grading/GradingConversation.js";
it("opens the saved grading timeline without activating old question options", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onOption = vi.fn();
  const message = {
    role: "assistant" as const,
    runId: "test",
    content: "批改草稿已更新：8/10",
    process: "正在分析评分标准",
    options: ["继续"],
  };
  try {
    const render = (canAnswer: boolean) =>
      act(async () => root.render(createElement(ConversationBubble, { message, onOption, canAnswer })));
    await render(false);
    expect(host.querySelector(".grading-score-reply-value")?.textContent).toContain("8");
    expect(host.querySelector(".preview-actions")).toBeNull();
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("已分析评分标准");
    await render(true);
    host.querySelector<HTMLButtonElement>(".preview-actions button")!.click();
    expect(onOption).toHaveBeenCalledWith("继续");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
