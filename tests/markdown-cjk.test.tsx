// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeCjkMarkdownEmphasis, remarkCjkStrong } from "../web/src/lib/markdown-cjk.js";

let root: Root;
let container: HTMLDivElement;

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

async function renderMarkdown(source: string): Promise<HTMLDivElement> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(Markdown, { remarkPlugins: [remarkGfm, remarkCjkStrong] }, normalizeCjkMarkdownEmphasis(source)));
  });
  return container;
}

describe("CJK Markdown bold with nested inline code", () => {
  it("renders **包含（`<<include>>`）**关系 with a closed <strong> element", async () => {
    const el = await renderMarkdown("3. **包含（`<<include>>`）**关系说明后续文字不应加粗。");
    const strongs = Array.from(el.querySelectorAll("strong"));
    expect(strongs).toHaveLength(1);
    expect(strongs[0]?.textContent).toBe("包含（<<include>>）");
    expect(strongs[0]?.querySelector("code")?.textContent).toBe("<<include>>");
    expect(el.textContent).toContain("关系说明后续文字不应加粗。");
  });

  it("handles multiple CJK bold segments with punctuation and leaves fenced/inline code untouched", async () => {
    const md = [
      "支持**扩展（`<<extend>>`）**与**泛化（`generalization`）**两种关系。",
      "",
      "行内代码 `**包含（a）**` 不应转换。",
      "",
      "```md",
      "**包含（`<<include>>`）**代码段保持原样",
      "```",
    ].join("\n");
    const el = await renderMarkdown(md);
    const strongTexts = Array.from(el.querySelectorAll("strong")).map((node) => node.textContent);
    expect(strongTexts).toEqual(["扩展（<<extend>>）", "泛化（generalization）"]);
    const preCode = el.querySelector("pre code")?.textContent ?? "";
    expect(preCode).toContain("**包含（`<<include>>`）**");
  });
});
