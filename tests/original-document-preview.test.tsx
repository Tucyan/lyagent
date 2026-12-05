// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OriginalDocumentPreview, supportsOriginalPreview } from "../web/src/components/grading/OriginalDocumentPreview";

const renderAsyncMock = vi.fn(async (_buffer: ArrayBuffer, container: HTMLElement) => {
  const el = document.createElement("div");
  el.className = "docx-wrapper";
  el.textContent = "DOCX RENDERED";
  container.append(el);
});

vi.mock("docx-preview", () => ({
  renderAsync: (...args: unknown[]) => renderAsyncMock(...(args as [ArrayBuffer, HTMLElement])),
}));

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  renderAsyncMock.mockClear();
  vi.unstubAllGlobals();
});

describe("OriginalDocumentPreview", () => {
  it("detects previewable original extensions", () => {
    expect(supportsOriginalPreview(".pdf")).toBe(true);
    expect(supportsOriginalPreview(".docx")).toBe(true);
    expect(supportsOriginalPreview(".png")).toBe(true);
    expect(supportsOriginalPreview(".jpg")).toBe(true);
    expect(supportsOriginalPreview(".md")).toBe(false);
    expect(supportsOriginalPreview(".txt")).toBe(false);
  });

  it("renders inline PDF iframe and download link", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(OriginalDocumentPreview, {
        sessionId: "sess-1",
        originalFilename: "report.pdf",
        originalExtension: ".pdf",
      }));
    });

    const iframe = container.querySelector("iframe");
    expect(iframe?.getAttribute("src")).toBe("/api/grading/sessions/sess-1/original?inline=1");
    expect(container.textContent).toContain("report.pdf");
    expect(container.querySelector('a[download]')?.getAttribute("href")).toBe("/api/grading/sessions/sess-1/original");
  });

  it("fetches DOCX binary and invokes docx-preview renderAsync", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(OriginalDocumentPreview, {
        sessionId: "sess-2",
        originalFilename: "report.docx",
        originalExtension: ".docx",
      }));
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/grading/sessions/sess-2/original");
    expect(renderAsyncMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("DOCX RENDERED");
  });

  it("renders direct image preview for PNG submissions", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(OriginalDocumentPreview, {
        sessionId: "sess-3",
        originalFilename: "chart.png",
        originalExtension: ".png",
      }));
    });

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/grading/sessions/sess-3/original?inline=1");
  });
});
