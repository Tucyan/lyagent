import type { ComponentProps } from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

type PluggableList = NonNullable<Options["remarkPlugins"]>;

export interface RichMarkdownProps {
  children: string;
  remarkPlugins?: PluggableList;
  components?: Components;
  urlTransform?: ComponentProps<typeof Markdown>["urlTransform"];
}

export function RichMarkdown({
  children,
  remarkPlugins,
  components,
  urlTransform,
}: RichMarkdownProps) {
  const activeRemarkPlugins: PluggableList = [
    remarkGfm,
    remarkMath,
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
