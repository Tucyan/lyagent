// @vitest-environment happy-dom
import { act, createElement } from "react";
import { useTestPage } from "../support/react-page.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OriginalDocumentPreview, supportsOriginalPreview } from "../../web/src/components/grading/OriginalDocumentPreview";

const renderAsyncMock = vi.fn(async (_buffer: ArrayBuffer, container: HTMLElement) => {
  const el = document.createElement("div");
  el.className = "docx-wrapper";
  el.textContent = "DOCX RENDERED";
  container.append(el);
});

vi.mock("docx-preview", () => ({
  renderAsync: (...args: unknown[]) => renderAsyncMock(...(args as [ArrayBuffer, HTMLElement])),
}));

const page = useTestPage();

afterEach(() => { renderAsyncMock.mockClear(); });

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

    await act(async () => {
      page.render(createElement(OriginalDocumentPreview, {
        sessionId: "sess-1",
        originalFilename: "report.pdf",
        originalExtension: ".pdf",
      }));
    });

    const iframe = page.container.querySelector("iframe");
    expect(iframe?.getAttribute("src")).toBe("/api/grading/sessions/sess-1/original?inline=1");
    expect(page.container.textContent).toContain("report.pdf");
    expect(page.container.querySelector('a[download]')?.getAttribute("href")).toBe("/api/grading/sessions/sess-1/original");
  });

  it("fetches DOCX binary and invokes docx-preview renderAsync", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      page.render(createElement(OriginalDocumentPreview, {
        sessionId: "sess-2",
        originalFilename: "report.docx",
        originalExtension: ".docx",
      }));
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/grading/sessions/sess-2/original");
    expect(renderAsyncMock).toHaveBeenCalledTimes(1);
    expect(page.container.textContent).toContain("DOCX RENDERED");
  });

  it("renders direct image preview for PNG submissions", async () => {

    await act(async () => {
      page.render(createElement(OriginalDocumentPreview, {
        sessionId: "sess-3",
        originalFilename: "chart.png",
        originalExtension: ".png",
      }));
    });

    const img = page.container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/grading/sessions/sess-3/original?inline=1");
  });
});
