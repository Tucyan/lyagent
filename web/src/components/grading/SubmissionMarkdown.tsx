import type { Nodes } from "mdast";
import Markdown, { defaultUrlTransform, type Components, type ExtraProps } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

const ASSET_PREFIX = "assets/";
type HastElement = NonNullable<ExtraProps["node"]>;
interface HastContainer {
  children: Array<{ type: string; children?: unknown[] }>;
}

function classListOf(node: HastElement): string[] {
  const raw: unknown = node.properties?.className;
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") return raw.split(/\s+/);
  return [];
}

function isBlockMathElement(node: { type: string }): node is HastElement {
  if (node.type !== "element") return false;
  const el = node as HastElement;
  if (el.tagName === "pre") {
    return (el.children ?? []).some(
      (child) =>
        child.type === "element"
        && (child as HastElement).tagName === "code"
        && (classListOf(child as HastElement).includes("language-math")
          || classListOf(child as HastElement).includes("math-display")),
    );
  }
  return el.tagName === "div" && classListOf(el).includes("math-display");
}

function preserveBlockMathLineWrapper() {
  return function transform(tree: HastContainer): void {
    const walk = (container: HastContainer) => {
      if (!Array.isArray(container.children)) return;
      for (let i = 0; i < container.children.length; i += 1) {
        const child = container.children[i]!;
        if (isBlockMathElement(child)) {
          if (child.tagName === "div" && classListOf(child).includes("math-block-wrapper")) continue;
          const wrapper: HastElement = {
            type: "element",
            tagName: "div",
            properties: { className: ["math-block-wrapper"] },
            children: [child as NonNullable<HastElement["children"]>[number]],
            ...(child.position ? { position: child.position } : {}),
          };
          container.children[i] = wrapper;
          continue;
        }
        if ("children" in child && Array.isArray(child.children)) {
          walk(child as HastContainer);
        }
      }
    };
    walk(tree);
  };
}

function preserveSubmissionAssetPaths() {
  return function visit(node: Nodes): void {
    if (node.type === "image" && node.url.startsWith(ASSET_PREFIX)) {
      node.data ??= {};
      node.data.hProperties = { ...node.data.hProperties, dataAssetPath: node.url };
    }
    if ("children" in node) node.children.forEach(visit);
  };
}

export function SubmissionMarkdown({ sessionId, children, components }: {
  sessionId: string;
  children: string;
  components?: Components;
}) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm, remarkMath, preserveSubmissionAssetPaths]}
      rehypePlugins={[preserveBlockMathLineWrapper, [rehypeKatex, { strict: false }]]}
      components={components}
      urlTransform={(url, key, node) => {
        const assetPath = node.properties.dataAssetPath;
        if (key === "src" && typeof assetPath === "string") {
          return `/api/grading/sessions/${sessionId}/assets/${encodeURIComponent(assetPath.slice(ASSET_PREFIX.length))}`;
        }
        return defaultUrlTransform(url);
      }}
    >
      {children}
    </Markdown>
  );
}
