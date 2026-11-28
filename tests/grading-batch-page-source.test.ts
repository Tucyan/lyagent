import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("batch grading table source", () => {
  it("shows score, confidence, review navigation, retry, and formal confirmation", () => {
    const source = readFileSync(new URL("../web/src/pages/GradingBatchPage.tsx", import.meta.url), "utf8");
    expect(source).toContain("<th>分数</th>");
    expect(source).toContain("<th>置信度</th>");
    expect(source).toContain("batchReviewHref");
    expect(source).toContain("batchExportHref");
    expect(source).toContain(">导出成绩</a>");
    expect(source).not.toContain("/export.csv");
    expect(source).toContain(">进入复核</a>");
    expect(source).toContain("重试中…");
    expect(source).toContain("retryingItemId");
    expect(source).toContain("retryingJobId");
    expect(source).toContain('confirmJob(job)}>确认</button>');
    expect(source).toContain("/jobs/batch-confirm`");
  });

  it("keeps the create button neutral while a selected batch loads and offers an immediate start", () => {
    const source = readFileSync(new URL("../web/src/pages/GradingBatchPage.tsx", import.meta.url), "utf8");
    expect(source).toContain("creatingBatch || (!detail && !selectedId)");
    expect(source).toContain("创建并启动批改");
    expect(source).toContain("仅创建批次");
    expect(source).toContain("批量确认已选");
    expect(source).toContain("存在复核提示，请进入复核工作台确认");
  });

  it("serializes polling and ignores stale list, detail, and draft responses", () => {
    const source = readFileSync(new URL("../web/src/pages/GradingBatchPage.tsx", import.meta.url), "utf8");

    expect(source).toContain("LatestRequestGate");
    expect(source).toContain("startSerialPolling");
    expect(source).not.toContain("setInterval");
    expect(source).toContain("listGate");
    expect(source).toContain("detailGate");
    expect(source).toContain("draftGate");
    expect(source).toContain("selectedIdRef");
    expect(source).toContain("uploadDraftIdRef");
    expect(source).toContain("lease.isCurrent()");
  });
});
