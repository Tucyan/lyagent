// @vitest-environment happy-dom
import { act, createElement } from "react";
import { useTestPage } from "../support/react-page.js";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../../web/src/components/ChatComposer.js";

const page = useTestPage();

describe("ChatComposer IME and keyboard behavior", () => {
  it("blocks Enter during IME composition and allows Shift+Enter newline without sending", async () => {
    const onSend = vi.fn();

    await act(async () => {
      page.render(createElement(ChatComposer, {
        value: "什么是反向传播",
        onChange: () => undefined,
        onSend,
        onStop: () => undefined,
        allowWebSearch: true,
        onAllowWebSearchChange: () => undefined,
        disabled: false,
        placeholder: "请输入问题",
        streaming: false,
      }));
    });

    const textarea = page.container.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(0);

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});
