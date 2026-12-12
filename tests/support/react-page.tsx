import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vitest";

/** One fresh DOM root per test. Call render inside act, including rerenders of the same page. */
export function useTestPage() {
  let container: HTMLDivElement;
  let root: Root;
  let initialUrl: string;
  beforeEach(() => {
    initialUrl = window.location.href;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      window.history.replaceState(null, "", initialUrl);
    }
  });
  return {
    get container() {
      return container;
    },
    render(node: ReactNode) {
      root.render(node);
    },
  };
}
