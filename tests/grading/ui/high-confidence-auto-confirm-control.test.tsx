// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY,
  HighConfidenceAutoConfirmControl,
  readInitialAutoConfirmControlState,
  type AutoConfirmControlState,
} from "../../../web/src/components/grading/HighConfidenceAutoConfirmControl.js";
import { GradingPage } from "../../../web/src/pages/GradingPage.js";
import { GradingBatchPage } from "../../../web/src/pages/GradingBatchPage.js";
import { ToastProvider } from "../../../web/src/components/ToastProvider.js";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function Harness({ storageKey }: { storageKey: string }) {
  const [state, setState] = React.useState<AutoConfirmControlState>(() =>
    readInitialAutoConfirmControlState(storageKey),
  );
  return createElement(HighConfidenceAutoConfirmControl, {
    scopeHintPrefix: "仅作用于本次会话：Agent 批改完成且",
    enabledStorageKey: storageKey,
    checkboxName: "autoConfirmHighConfidence",
    value: state,
    onChange: setState,
  });
}

import React from "react";

describe("HighConfidenceAutoConfirmControl", () => {
  it("renders a custom fold SVG icon, updates collapsed values dynamically, and supports once vs persistent modes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => root!.render(createElement(Harness, { storageKey: "grading-auto-confirm" })));

    const foldButton = container.querySelector<HTMLButtonElement>(".auto-confirm-fold-toggle")!;
    expect(foldButton).toBeTruthy();
    expect(foldButton.getAttribute("aria-expanded")).toBe("false");
    expect(foldButton.querySelector("svg.auto-confirm-fold-icon")).toBeTruthy();
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 85%、单项 ≥ 70%");

    // Expand via custom SVG fold icon
    await act(async () => foldButton.click());
    expect(foldButton.getAttribute("aria-expanded")).toBe("true");

    const getPanelEls = () => ({
      overallInput: container!.querySelector<HTMLInputElement>('input[aria-label="整体置信度下限（%）"]')!,
      minimumInput: container!.querySelector<HTMLInputElement>('input[aria-label="单项置信度下限（%）"]')!,
      saveCheck: container!.querySelector<HTMLInputElement>(".auto-confirm-save-check input[type='checkbox']")!,
      onceRadio: container!.querySelector<HTMLInputElement>("input[type='radio'][value='once']")!,
      persistentRadio: container!.querySelector<HTMLInputElement>("input[type='radio'][value='persistent']")!,
    });
    const mainCheck = container.querySelector<HTMLInputElement>("input[name='autoConfirmHighConfidence']")!;

    // Modify inputs without checking save-and-enable: collapsed display still shows active 85% / 70%
    await act(async () => {
      const { overallInput, minimumInput } = getPanelEls();
      setInputValue(overallInput, "92");
      setInputValue(minimumInput, "78");
    });
    expect(mainCheck.checked).toBe(false);
    expect(getPanelEls().saveCheck.checked).toBe(false);
    await act(async () => foldButton.click());
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 85%、单项 ≥ 70%");

    // Re-expand, check save-and-enable with "仅一次"
    await act(async () => foldButton.click());
    expect(getPanelEls().onceRadio.checked).toBe(true);
    await act(async () => getPanelEls().saveCheck.click());
    expect(getPanelEls().saveCheck.checked).toBe(true);
    expect(mainCheck.checked).toBe(true);
    expect(storage.store.has(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY)).toBe(false);
    expect(storage.store.get("grading-auto-confirm")).toBeUndefined();

    // Collapse and verify actual values 92% / 78% are displayed
    await act(async () => foldButton.click());
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 92%、单项 ≥ 78%");
    expect(container.querySelector(".auto-confirm-custom-badge")?.textContent).toContain("仅一次");

    // Re-expand and switch to "持续应用", then edit to 90% / 75%
    await act(async () => foldButton.click());
    await act(async () => getPanelEls().persistentRadio.click());
    await act(async () => {
      const { overallInput, minimumInput } = getPanelEls();
      setInputValue(overallInput, "90");
      setInputValue(minimumInput, "75");
    });
    expect(storage.store.get(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY)).toBe(
      JSON.stringify({ overallPercent: 90, minimumPercent: 75 }),
    );
    expect(storage.store.get("grading-auto-confirm")).toBe("true");

    // Collapse and confirm 90% / 75% displayed
    await act(async () => foldButton.click());
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 90%、单项 ≥ 75%");
    expect(container.querySelector(".auto-confirm-custom-badge")?.textContent).toContain("持续应用");

    // Remount fresh component and verify persistent config is loaded automatically
    await act(async () => root!.unmount());
    root = createRoot(container);
    await act(async () => root!.render(createElement(Harness, { storageKey: "grading-auto-confirm" })));
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 90%、单项 ≥ 75%");
    expect(container.querySelector<HTMLInputElement>("input[name='autoConfirmHighConfidence']")!.checked).toBe(true);

    // Expand, uncheck save-and-enable -> clears persisted custom config and restores 85% / 70%
    await act(async () => container!.querySelector<HTMLButtonElement>(".auto-confirm-fold-toggle")!.click());
    await act(async () => container!.querySelector<HTMLInputElement>(".auto-confirm-save-check input[type='checkbox']")!.click());
    expect(storage.store.has(AUTO_CONFIRM_CUSTOM_CONFIG_STORAGE_KEY)).toBe(false);
    await act(async () => container!.querySelector<HTMLButtonElement>(".auto-confirm-fold-toggle")!.click());
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 85%、单项 ≥ 70%");
  });

  it("shows validation error on out-of-range input and avoids corrupting active thresholds", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Harness, { storageKey: "grading-auto-confirm" })));

    const foldButton = container.querySelector<HTMLButtonElement>(".auto-confirm-fold-toggle")!;
    await act(async () => foldButton.click());
    const overallInput = container.querySelector<HTMLInputElement>('input[aria-label="整体置信度下限（%）"]')!;
    const saveCheck = container.querySelector<HTMLInputElement>(".auto-confirm-save-check input[type='checkbox']")!;

    await act(async () => setInputValue(overallInput, "120"));
    expect(container.querySelector(".auto-confirm-error")?.textContent).toContain("0 到 100");
    await act(async () => saveCheck.click());
    expect(saveCheck.checked).toBe(false);
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 85%");
  });

  it("submits custom thresholds from GradingPage NewSessionPanel and resets once-mode in GradingBatchPage", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    window.history.replaceState(null, "", "/grading?rubric=assignment%3A1");

    let capturedSessionForm: FormData | undefined;
    let capturedBatchPayload: Record<string, unknown> | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/courses") return Response.json([]);
        if (url === "/api/grading/rubrics") {
          return Response.json([{ assignmentId: "assignment", title: "模拟评分表", version: 1 }]);
        }
        if (url.startsWith("/api/grading/sessions?")) return Response.json([]);
        if (url === "/api/grading/sessions" && init?.method === "POST") {
          capturedSessionForm = init.body as FormData;
          return Response.json({ id: "session-new" }, { status: 201 });
        }
        if (url === "/api/grading/sessions/session-new") {
          return Response.json({
            id: "session-new",
            courseId: "course-1",
            assignmentId: "assignment",
            rubricVersion: 1,
            studentName: "张三",
            studentNumber: "20260001",
            title: "张三 · 作业",
            submissionTitleStatus: "provided",
            conversionStatus: "ready",
            conversionAttemptCount: 0,
            gradingStatus: "not_started",
            autoConfirmHighConfidence: true,
            autoConfirmOverallThreshold: 0.91,
            autoConfirmMinimumThreshold: 0.77,
            rubric: { schemaVersion: "1.0", mode: "deductive", totalScore: 100, overlapGroups: [], rules: [] },
            submission: { markdown: "# 报告", locked: false },
            draft: null,
            confirmed: null,
            conversation: { messages: [] },
          });
        }
        if (url.startsWith("/api/grading/batches?")) return Response.json([]);
        if (url === "/api/grading/batch-uploads" && init?.method === "POST") {
          capturedBatchPayload = JSON.parse(String(init.body));
          return Response.json({
            id: "upload-1",
            title: "模拟评分表 · 批量批改",
            assignmentId: "assignment",
            rubricVersion: 1,
            concurrency: 4,
            autoConfirmHighConfidence: true,
            autoConfirmOverallThreshold: 0.93,
            autoConfirmMinimumThreshold: 0.76,
            status: "draft",
            items: [{ id: "item-1", filename: "20260001_张三_报告.md", status: "ready", sessionId: "s1" }],
          }, { status: 201 });
        }
        if (url.includes("/items/") && init?.method === "PUT") {
          return Response.json({ id: "item-1", filename: "20260001_张三_报告.md", status: "ready", sessionId: "s1" }, { status: 202 });
        }
        if (url === "/api/grading/batch-uploads/upload-1") {
          return Response.json({
            id: "upload-1",
            title: "模拟评分表 · 批量批改",
            assignmentId: "assignment",
            rubricVersion: 1,
            concurrency: 4,
            autoConfirmHighConfidence: true,
            autoConfirmOverallThreshold: 0.93,
            autoConfirmMinimumThreshold: 0.76,
            status: "draft",
            items: [{ id: "item-1", filename: "20260001_张三_报告.md", status: "ready", sessionId: "s1" }],
          });
        }
        throw new Error(`Unexpected API request: ${url}`);
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(GradingPage)));

    const uploadButton = [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("上传作业"))!;
    await act(async () => uploadButton.click());

    const foldButton = container.querySelector<HTMLButtonElement>(".auto-confirm-fold-toggle")!;
    await act(async () => foldButton.click());
    await act(async () => {
      setInputValue(container!.querySelector<HTMLInputElement>('input[aria-label="整体置信度下限（%）"]')!, "91");
      setInputValue(container!.querySelector<HTMLInputElement>('input[aria-label="单项置信度下限（%）"]')!, "77");
    });
    await act(async () => container!.querySelector<HTMLInputElement>(".auto-confirm-save-check input[type='checkbox']")!.click());
    await act(async () => foldButton.click());

    const form = container.querySelector<HTMLFormElement>(".grading-new-dialog")!;
    const fileInput = form.querySelector<HTMLInputElement>("input[name='file']")!;
    const selection = new DataTransfer();
    selection.items.add(new File(["# 报告"], "20260001_张三_报告.md"));
    fileInput.files = selection.files;
    await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

    expect(capturedSessionForm?.get("autoConfirmHighConfidence")).toBe("true");
    expect(capturedSessionForm?.get("autoConfirmOverallThreshold")).toBe("0.91");
    expect(capturedSessionForm?.get("autoConfirmMinimumThreshold")).toBe("0.77");
    expect(container.textContent).toContain("高置信度自动确认（≥ 91%）");

    // Test GradingBatchPage integration
    await act(async () => root!.unmount());
    window.history.replaceState(null, "", "/grading/batches");
    root = createRoot(container);
    await act(async () => root!.render(createElement(ToastProvider, null, createElement(GradingBatchPage))));

    const batchFold = container.querySelector<HTMLButtonElement>(".auto-confirm-fold-toggle")!;
    await act(async () => batchFold.click());
    await act(async () => {
      setInputValue(container!.querySelector<HTMLInputElement>('input[aria-label="整体置信度下限（%）"]')!, "93");
      setInputValue(container!.querySelector<HTMLInputElement>('input[aria-label="单项置信度下限（%）"]')!, "76");
    });
    await act(async () => container!.querySelector<HTMLInputElement>(".auto-confirm-save-check input[type='checkbox']")!.click());
    await act(async () => batchFold.click());

    expect(container.querySelector(".batch-advanced-options summary")?.textContent).toContain("高置信度自动确认（≥ 93%）");
    expect(container.querySelector(".auto-confirm-summary-hint")?.textContent).toContain("整体置信度 ≥ 93%、单项 ≥ 76%");

    const batchFileInput = container.querySelector<HTMLInputElement>('input[aria-label="选择学生报告"]')!;
    const batchFiles = new DataTransfer();
    batchFiles.items.add(new File(["# 报告"], "20260001_张三_报告.md"));
    batchFileInput.files = batchFiles.files;
    await act(async () => batchFileInput.dispatchEvent(new Event("change", { bubbles: true })));
    await act(async () => container!.querySelector<HTMLFormElement>("form.batch-guided-card")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

    expect(capturedBatchPayload).toMatchObject({
      autoConfirmHighConfidence: true,
      autoConfirmOverallThreshold: 0.93,
      autoConfirmMinimumThreshold: 0.76,
    });
    expect(container.textContent).toContain("已启用高置信度自动确认（≥ 93%）");
  });
});
