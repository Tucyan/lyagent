import { readPolishStyles } from "../../support/teacher-styles.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("grading page state synchronization", () => {
  it("guards detail writes, preserves active edits, and uses serial preparation polling", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");

    expect(source).toContain("LatestRequestGate");
    expect(source).toContain("startSerialPolling");
    expect(source).toMatch(/if \(!editing\)[\s\S]*setMarkdown/);
    expect(source).toContain("lease.isCurrent()");
  });

  it("shows and disables the title retry operation immediately", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");

    expect(source).toContain("retryingTitle");
    expect(source).toContain("submissionTitlePresentation");
    expect(source).toContain("titlePresentation.retryDisabled");
    expect(source).toContain("titlePresentation.retryLabel");
    expect(source).toMatch(/setDetail\(\(current\)[\s\S]*\{ \.\.\.current, \.\.\.next \}/);
  });

  it("serializes session actions and surfaces rejected promises in the page notice", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");

    expect(source).toContain("operationKeysRef");
    expect(source).toContain("runSessionOperation");
    expect(source).toContain("isSessionOperationBusy");
    expect(source).toMatch(/runSessionOperation[\s\S]*setNotice\(\(error as Error\)\.message\)/);
    expect(source).toContain("operationBusy=");
  });

  it("does not treat an event-stream EOF as a successful grading run", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");

    expect(source).toContain("terminalEvent");
    expect(source).toContain("批改连接已中断，请重试");
  });

  it("points review guidance upward above the confirm button, hides send help when confirmed, provides original download, and hides permanent restore notice", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");
    expect(source).not.toContain("请先勾选下方全部复核原因");
    expect(source).toContain("请先勾选上方全部复核原因");
    expect(source).toContain('detail.gradingStatus !== "confirmed" && <p className="grading-send-help"');
    expect(source).toContain("/original");
    expect(source).toContain("下载原始文件");
    expect(source).toContain('detail.gradingStatus === "confirmed"');
    expect(source).not.toContain('setNotice("会话状态已恢复；不会自动重新调用模型。")');
  });

  it("renders a vertically centered, pill-badged left title layout in single-grading fullscreen toolbar", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");
    const styles = await readFile(path.resolve("web/src/styles/legacy/grading.css"), "utf8");
    const polish = readPolishStyles();

    expect(source).toContain("grading-fullscreen-mode");
    expect(source).toContain("grading-fullscreen-student");
    expect(source).toContain("grading-fullscreen-assignment");
    expect(styles).toMatch(/\.grading-preview-toolbar\s*\{[^}]*align-items:\s*center/s);
    expect(styles).toMatch(/\.grading-preview-toolbar button\s*\{[^}]*margin:\s*0/s);
    expect(polish).toMatch(/\.grading-fullscreen-title\s*\{[^}]*align-items:\s*center/s);
  });

  it("uses clear copy-based revision button labels in single-grading UI", async () => {
    const source = await readFile(path.resolve("web", "src", "pages", "GradingPage.tsx"), "utf8");

    expect(source).toContain("创建副本重批");
    expect(source).toContain("创建副本以编辑");
    expect(source).not.toContain("创建结果修订");
    expect(source).not.toContain("创建提交修订");
  });
});
