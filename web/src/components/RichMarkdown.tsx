import type { ComponentProps } from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCjkStrong } from "../lib/markdown-cjk";

type PluggableList = NonNullable<Options["remarkPlugins"]>;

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
      components={components}
      urlTransform={urlTransform}
    >
      {children}
    </Markdown>
  );
}
