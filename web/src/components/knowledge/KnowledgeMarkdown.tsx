import { defaultUrlTransform } from "react-markdown";
import { RichMarkdown } from "../RichMarkdown.js";

export function KnowledgeMarkdown({ courseId, children }: { courseId: string; children: string }) {
  return (
    <RichMarkdown urlTransform={(url, key) => {
      const slide = /^#slide-([a-f0-9]{64}\.(?:png|jpe?g|gif|webp))$/.exec(url);
      if (key === "src" && slide) return `/api/courses/${encodeURIComponent(courseId)}/slide-images/${slide[1]}`;
      return defaultUrlTransform(url);
    }}>
      {children}
    </RichMarkdown>
  );
}
