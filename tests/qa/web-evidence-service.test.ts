import { describe, expect, it, vi } from "vitest";
import { createWebEvidenceFactory } from "../../src/services/web-evidence-factory.js";
import { WebEvidenceService, type WebPageFetcher } from "../../src/services/web-evidence-service.js";
import type { DdgsSearchService } from "../../src/services/ddgs-search-service.js";
import type { DdgsProcessExecutor } from "../../src/services/ddgs-process-runner.js";

describe("optional search at startup", () => {
  it("never launches a helper for a disabled configuration", async () => {
    const execute = vi.fn<DdgsProcessExecutor>();
    await expect(createWebEvidenceFactory({ enabled: false, maxResults: 3 }, execute)).resolves.toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it("uses the probed interpreter, keeping each answer's evidence separate", async () => {
    const execute = vi.fn<DdgsProcessExecutor>(async (_command, args) => args.includes("--probe")
      ? "ddgs-ready"
      : JSON.stringify([{ title: "合成结果", href: "https://example.edu" }]));
    const factory = await createWebEvidenceFactory({ enabled: true, maxResults: 3, pythonCommand: "python-test" }, execute);
    if (!factory) throw new Error("Expected search to be available");
    await factory().search({ query: "process" });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.map(([command]) => command)).toEqual(["python-test", "python-test"]);
    expect(JSON.parse(execute.mock.calls[1]![2])).toMatchObject({ count: 3 });
    await expect(factory().read("web-1")).rejects.toThrow("Web result was not found");
  });
});

describe("WebEvidenceService", () => {
  it("reads only a result found in this answer and records its cited lines", async () => {
    const search: Pick<DdgsSearchService, "search"> = {
      search: async () => [{ title: "Official document", url: "https://example.edu/doc", snippet: "A summary" }],
    };
    const fetch = async (url: string) => ({ url, title: "Official document", content: "First line\nSecond line\nThird line" });
    const evidence = new WebEvidenceService(search, fetch);

    const [result] = await evidence.search({ query: "process" });
    expect(result).toMatchObject({ resultId: "web-1", title: "Official document", url: "https://example.edu/doc" });
    if (!result) throw new Error("Expected a search result");
    await expect(evidence.read("unknown")).rejects.toThrow("Web result was not found");

    await expect(evidence.read(result.resultId)).resolves.toEqual({
      sourceId: "web-1",
      title: "Official document",
      url: "https://example.edu/doc",
      startLine: 1,
      endLine: 3,
      content: "First line\nSecond line\nThird line",
    });
    expect(evidence.hasRead({ sourceId: "web-1", startLine: 2, endLine: 3 })).toBe(true);
    expect(evidence.hasRead({ sourceId: "web-1", startLine: 4, endLine: 4 })).toBe(false);
  });

  it("does not let one result ID fetch a different URL", async () => {
    const search: Pick<DdgsSearchService, "search"> = { search: async () => [] };
    const fetch = async () => ({ url: "https://example.edu", title: "", content: "" });
    const evidence = new WebEvidenceService(search, fetch as WebPageFetcher);

    await expect(evidence.read("https://127.0.0.1/secret")).rejects.toThrow("Web result was not found");
  });
});
