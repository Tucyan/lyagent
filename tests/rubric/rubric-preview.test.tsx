import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RubricDocument, RubricEditor } from "../../web/src/components/RubricPreviewEditor.js";
import { isRubricToggleRowStuck } from "../../web/src/pages/rubric-page-model.js";

describe("rubric teacher preview", () => {
  it("renders a human-readable scorecard instead of raw JSON", () => {
    const html = renderToStaticMarkup(<RubricDocument rubric={{
      schemaVersion: "1.0",
      mode: "deductive",
      totalScore: 100,
      rules: [{ id: "late", name: "迟交", condition: "超过截止时间提交", deduction: 10, maxDeduction: 10, occurrence: "once", evidenceRequired: true }],
      overlapGroups: [],
    }} />);

    expect(html).toContain("扣分规则");
    expect(html).toContain("迟交");
    expect(html).toContain("−10 分");
    expect(html).not.toContain("&quot;schemaVersion&quot;");
  });

  it("shows score levels, evidence policy, and overlap aggregation", () => {
    const html = renderToStaticMarkup(<RubricDocument rubric={{
      schemaVersion: "1.0",
      mode: "hybrid",
      totalScore: 100,
      partialCreditAllowed: true,
      criteria: [{ id: "analysis", name: "分析", description: "分析质量", maxScore: 100, scorePolicy: "range", evidenceRequired: true, levels: [{ id: "excellent", minScore: 80, maxScore: 100, condition: "证据充分" }] }],
      bonusRules: [],
      deductionRules: [{ id: "missing", name: "缺少引用", condition: "没有来源", deduction: 5, maxDeduction: 10, occurrence: "per-occurrence", evidenceRequired: true, overlapGroup: "evidence" }],
      overlapGroups: [{ id: "evidence", aggregation: "highest-only" }],
    }} />);

    expect(html).toContain("允许部分得分");
    expect(html).toContain("excellent");
    expect(html).toContain("80–100 分");
    expect(html).toContain("重叠组：evidence");
    expect(html).toContain("仅取最高项");
  });

  it("offers all three deduction strategies per rule", () => {
    const html = renderToStaticMarkup(<RubricEditor onChange={() => undefined} rubric={{
      schemaVersion: "1.0",
      mode: "deductive",
      totalScore: 100,
      rules: [{ id: "severity", name: "Severity", condition: "By severity", amountPolicy: "range", maxDeduction: 20, occurrence: "once", evidenceRequired: true }],
      overlapGroups: [],
    }} />);

    expect(html).toContain("固定一次扣分");
    expect(html).toContain("按次累计扣分");
    expect(html).toContain("自由区间扣分");
    expect(html).toContain("步长");
  });

  it("localizes technical level ids and assigns graduated green-to-red tone tiers", () => {
    const html = renderToStaticMarkup(<RubricDocument rubric={{
      schemaVersion: "1.0",
      mode: "additive",
      totalScore: 10,
      partialCreditAllowed: true,
      criteria: [{
        id: "fmt",
        name: "格式规范",
        description: "格式与表达",
        maxScore: 10,
        scorePolicy: "continuous",
        evidenceRequired: true,
        levels: [
          { id: "fmt_excellent", minScore: 8, maxScore: 10, condition: "非常规范" },
          { id: "fmt_good", minScore: 6, maxScore: 7, condition: "较规范" },
          { id: "fmt_medium", minScore: 4, maxScore: 5, condition: "基本规范" },
          { id: "fmt_pass", minScore: 2, maxScore: 3, condition: "一般" },
          { id: "fmt_fail", minScore: 0, maxScore: 1, condition: "不合格" },
        ],
      }],
    }} />);

    expect(html).toContain("优秀");
    expect(html).toContain("良好");
    expect(html).toContain("中等");
    expect(html).toContain("合格");
    expect(html).toContain("不合格");
    expect(html).toContain("tier-high");
    expect(html).toContain("tier-good");
    expect(html).toContain("tier-mid");
    expect(html).toContain("tier-low");
    expect(html).toContain("tier-fail");
    expect(html).not.toContain("rubric-description-toggle");
    expect(html).not.toContain("查看评分说明摘要");
    expect(html).toContain('<p class="rubric-description-body">格式与表达</p>');
    expect(html).toContain('class="rubric-levels-toggle"');
    expect(html).toContain("<svg");
  });

  it("keeps description expanded when a criterion has no level breakdown", () => {
    const html = renderToStaticMarkup(<RubricDocument rubric={{
      schemaVersion: "1.0",
      mode: "additive",
      totalScore: 20,
      partialCreditAllowed: true,
      criteria: [{
        id: "clarity",
        name: "论证清晰",
        description: "按结构完整度与逻辑自洽程度连续打分",
        maxScore: 20,
        scorePolicy: "continuous",
        evidenceRequired: true,
      }],
    }} />);

    expect(html).toContain("按结构完整度与逻辑自洽程度连续打分");
    expect(html).not.toContain("rubric-description-toggle");
  });

  it("renders compact level editor with inline range check, single score for exact-level, and template action", () => {
    const html = renderToStaticMarkup(<RubricEditor onChange={() => undefined} rubric={{
      schemaVersion: "1.0",
      mode: "additive",
      totalScore: 20,
      partialCreditAllowed: true,
      criteria: [{
        id: "bg",
        name: "问题背景",
        description: "背景清晰度",
        maxScore: 20,
        scorePolicy: "continuous",
        evidenceRequired: true,
        levels: [
          { id: "bg_excellent", minScore: 16, maxScore: 20, condition: "好" },
          { id: "bg_fail", minScore: 0, maxScore: 5, condition: "差" },
        ],
      }],
    }} />);

    expect(html).toContain("分值步长");
    expect(html).toContain("套用 5 档模板");
    expect(html).toContain("＋ 添加档位");
    expect(html).toContain("条件总分封顶");
  });

  it("collapses preview level details by default, renders expand-all toggle, and shows edit-jump action in split mode", () => {
    const html = renderToStaticMarkup(<RubricDocument
      onSelectTarget={() => undefined}
      activeTargetKey="criterion:0"
      rubric={{
        schemaVersion: "1.0",
        mode: "additive",
        totalScore: 20,
        partialCreditAllowed: true,
        criteria: [{
          id: "bg",
          name: "问题背景",
          description: "背景清晰度",
          maxScore: 20,
          scorePolicy: "range",
          evidenceRequired: true,
          levels: [
            { id: "bg_excellent", minScore: 10, maxScore: 20, condition: "好" },
            { id: "bg_fail", minScore: 0, maxScore: 9.99, condition: "差" },
          ],
        }],
      }}
    />);

    expect(html).toContain("展开全部细则 (1)");
    expect(html).not.toContain("rubric-card-toggle-row");
    expect(html).toContain('class="rubric-levels-toggle" aria-expanded="false" aria-label="展开评分细则（2 档）" title="展开评分细则（2 档）"><svg');
    expect(html).not.toContain(">展开评分细则");
    expect(html).toContain('<div class="rubric-preview-levels" hidden="">');
    expect(html).toContain("✎ 编辑");
    expect(html).toContain("is-selected-target");

    const delegatedHtml = renderToStaticMarkup(<RubricDocument
      onLevelToggleStateChange={() => undefined}
      rubric={{
        schemaVersion: "1.0",
        mode: "additive",
        totalScore: 20,
        partialCreditAllowed: true,
        criteria: [{
          id: "bg",
          name: "问题背景",
          description: "背景清晰度",
          maxScore: 20,
          scorePolicy: "range",
          evidenceRequired: true,
          levels: [{ id: "bg_excellent", minScore: 10, maxScore: 20, condition: "好" }],
        }],
      }}
    />);
    expect(delegatedHtml).not.toContain("rubric-expand-all-btn");
  });

  it("pins expanded rubric toggle bars to the preview scroll top and detects stuck bounds", () => {
    // Natural position: header bottom below container top -> not stuck
    expect(
      isRubricToggleRowStuck({
        containerTop: 100,
        anchorBottom: 140,
        articleBottom: 500,
        toggleHeight: 40,
      }),
    ).toBe(false);

    // Scrolled inside tall card: header scrolled past top while card bottom still below bar -> stuck
    expect(
      isRubricToggleRowStuck({
        containerTop: 100,
        anchorBottom: 60,
        articleBottom: 500,
        toggleHeight: 40,
      }),
    ).toBe(true);

    // Scrolled past bottom of card: bar rides away with card bottom -> not stuck
    expect(
      isRubricToggleRowStuck({
        containerTop: 100,
        anchorBottom: -200,
        articleBottom: 130,
        toggleHeight: 40,
      }),
    ).toBe(false);

    const css = readFileSync(path.resolve("web", "src", "styles", "rubric-preview.css"), "utf8");
    expect(css).toContain(".rubric-scorecard-head.is-sticky-open");
    expect(css).toMatch(/\.rubric-scorecard-head\.is-sticky-open\s*\{[^}]*position:\s*sticky/s);
    expect(css).toContain(".rubric-scorecard-head.is-sticky-open.is-stuck");
    expect(css).toMatch(/\.rubric-preview-body\s*\{[^}]*padding:\s*0\s+20px\s+20px;/s);
    expect(css).not.toContain("!important");
    expect(css).toContain("interpolate-size: allow-keywords");
    expect(css).toMatch(/\.rubric-preview-panel\.fullscreen\s+\.rubric-scorecard\s*>\s*article\s*>\s*\.rubric-preview-levels\s*\{[^}]*repeat\(auto-fit,\s*minmax\(min\(100%,\s*220px\),\s*1fr\)\)/s);
  });

  it("animates expand/collapse without !important height locks or programmatic scrollTop jumps", () => {
    const componentSource = readFileSync(path.resolve("web", "src", "components", "RubricPreviewEditor.tsx"), "utf8");
    expect(componentSource).not.toContain("useScrollAnchorRestore");
    expect(componentSource).not.toMatch(/\.scrollTop\s*[+]?=/);

    const css = readFileSync(path.resolve("web", "src", "styles", "rubric-preview.css"), "utf8");
    const levelsHiddenBlock = css.match(/\.rubric-scorecard\s*>\s*article\s*>\s*\.rubric-preview-levels\[hidden\]\s*\{[^}]*\}/s)?.[0] ?? "";
    expect(levelsHiddenBlock).toContain("height: 0;");
    expect(levelsHiddenBlock).not.toContain("height: 0 !important");
    expect(css).toMatch(/\.rubric-scorecard\s*>\s*article\s*>\s*\.rubric-preview-levels\s*\{[^}]*interpolate-size:\s*allow-keywords/s);
  });
});
