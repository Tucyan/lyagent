import type { ComponentProps } from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCjkStrong } from "../lib/markdown-cjk";

type PluggableList = NonNullable<Options["remarkPlugins"]>;

const SLIDE_IMAGE_REF = /^#slide-[a-f0-9]{64}\.(?:png|jpe?g|gif|webp)$/;

const fallbackSlideImg: NonNullable<Components["img"]> = ({ node: _node, ...props }) => {
  const src = typeof props.src === "string" ? props.src : "";
  if (!src || src.startsWith("#")) {
    const label = props.alt?.trim();
    if (SLIDE_IMAGE_REF.test(src)) {
      return <span>{label ? `[附图：${label}]` : "[附图]"}</span>;
    }
    return <span>{label ? `[附图不可用：${label}]` : "[附图不可用]"}</span>;
  }
  return <img {...props} />;
};

export interface RichMarkdownProps {
  children: string;
  cjkStrong?: boolean;
  remarkPlugins?: PluggableList;
  components?: Components;
  urlTransform?: ComponentProps<typeof Markdown>["urlTransform"];
}

export function RichMarkdown({
  children,
  cjkStrong = false,
  remarkPlugins,
  components,
  urlTransform,
}: RichMarkdownProps) {
  const activeRemarkPlugins: PluggableList = [
    remarkGfm,
    remarkMath,
    ...(cjkStrong ? [remarkCjkStrong] : []),
    ...(remarkPlugins ?? []),
  ];

  return (
    <Markdown
      remarkPlugins={activeRemarkPlugins}
      rehypePlugins={[[rehypeKatex, { strict: false }]]}
      components={{ img: fallbackSlideImg, ...components }}
      urlTransform={urlTransform}
    >
      {children}
    </Markdown>
  );
}
