import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { normalizeCjkMarkdownEmphasis } from "../web/src/lib/markdown-cjk-fix.js";

describe("CJK Markdown emphasis", () => {
  it("closes strong text containing full-width punctuation and inline code before adjacent Chinese text", () => {
    const markdown = "**包含（`<<include>>`）**关系，**后续加粗**";
    const normalized = normalizeCjkMarkdownEmphasis(markdown);
    const rendered = renderToStaticMarkup(createElement(Markdown, { children: normalized })).replaceAll("\u200B", "");
    expect(rendered).toBe("<p><strong>包含（<code>&lt;&lt;include&gt;&gt;</code>）</strong>关系，<strong>后续加粗</strong></p>");
    expect(normalizeCjkMarkdownEmphasis(normalized)).toBe(normalized);
  });

  it("opens strong text before full-width punctuation without changing already valid strong text", () => {
    const markdown = "可见**（强关联）**关系，与 **（普通）** 并列。";
    const rendered = renderToStaticMarkup(createElement(Markdown, { children: normalizeCjkMarkdownEmphasis(markdown) })).replaceAll("\u200B", "");
    expect(rendered).toBe("<p>可见<strong>（强关联）</strong>关系，与 <strong>（普通）</strong> 并列。</p>");
    expect(normalizeCjkMarkdownEmphasis("可见 **（普通）**，例：**standard**。")).toBe("可见 **（普通）**，例：**standard**。");
  });

  it("preserves escapes, unmatched delimiters, fenced code and inline code", () => {
    const examples = [
      "\\**结尾。**关系",
      "**不完整\n\n结尾。**关系",
      "前文 ``**包含（`<<include>>`）**关系``，后续",
      "```md\n**示例。**关系\n```",
      "> ~~~md\n> **示例。**关系\n> ~~~",
      "    **示例。**关系",
      "[链接](https://example.com/资料**（路径）**详情)",
      "https://example.com/资料**（路径）**详情",
      "<https://example.com/资料**（路径）**详情>",
    ];
    examples.forEach((example) => expect(normalizeCjkMarkdownEmphasis(example)).toBe(example));
  });
});
