import type { RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const cjkPunctuation = /[（）【】《》“”‘’、，。！？：；]/u;
const possibleRepair = new RegExp(`\\*\\*${cjkPunctuation.source}|${cjkPunctuation.source}\\*\\*`, "u");
const punctuation = /[\p{P}\p{S}]/u;
const markdownParser = unified().use(remarkParse).use(remarkGfm);

type OffsetRange = { start: number; end: number };

function collectProtectedRanges(node: RootContent, ranges: OffsetRange[]): void {
  if (node.type === "inlineCode" || node.type === "html" || node.type === "link" ||
      node.type === "linkReference" || node.type === "image" || node.type === "imageReference") {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) ranges.push({ start, end });
  } else if ("children" in node) {
    for (const child of node.children) collectProtectedRanges(child, ranges);
  }
}

function collectInsertions(node: RootContent, markdown: string, insertions: number[]): void {
  if (node.type !== "paragraph" && node.type !== "heading" && node.type !== "tableCell") {
    if ("children" in node)
      for (const child of node.children) collectInsertions(child, markdown, insertions);
    return;
  }
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const block = markdown.slice(start, end);
  const protectedRanges: OffsetRange[] = [];
  collectProtectedRanges(node, protectedRanges);
  let opening: { end: number; needsRepair: boolean } | undefined;
  let protectedIndex = 0;
  for (const marker of block.matchAll(/\*+/g)) {
    const index = marker.index;
    while (protectedRanges[protectedIndex] && protectedRanges[protectedIndex]!.end <= start + index) protectedIndex++;
    const range = protectedRanges[protectedIndex];
    if (marker[0] !== "**" || (range && range.start <= start + index)) continue;
    const backslashes = /\\+$/.exec(block.slice(0, index))?.[0].length ?? 0;
    if (backslashes % 2 !== 0) continue;
    const next = index + 2;
    const before = /.$/us.exec(block.slice(Math.max(0, index - 2), index))?.[0] ?? "";
    const after = /^./us.exec(block.slice(next, next + 2))?.[0] ?? "";
    const beforeWhitespace = !before || /\s/u.test(before);
    const afterWhitespace = !after || /\s/u.test(after);
    const beforePunctuation = punctuation.test(before);
    const afterPunctuation = punctuation.test(after);
    const canOpen = !afterWhitespace && (!afterPunctuation || beforeWhitespace || beforePunctuation);
    const canClose = !beforeWhitespace && (!beforePunctuation || afterWhitespace || afterPunctuation);
    const repairOpen = !canOpen && cjkPunctuation.test(after);
    const repairClose = !canClose && cjkPunctuation.test(before);
    if (opening && (canClose || repairClose)) {
      // A zero-width character on the inner edge makes the delimiter flank a word.
      if (opening.needsRepair) insertions.push(opening.end);
      if (repairClose) insertions.push(start + index);
      opening = undefined;
    } else if (canOpen || repairOpen) {
      opening = { end: start + next, needsRepair: repairOpen };
    }
  }
}

export function normalizeCjkMarkdownEmphasis(markdown: string): string {
  if (!possibleRepair.test(markdown)) return markdown;
  const insertions: number[] = [];
  for (const child of markdownParser.parse(markdown).children)
    collectInsertions(child, markdown, insertions);
  let normalized = "";
  let previous = 0;
  for (const index of insertions) {
    normalized += markdown.slice(previous, index) + "\u200B";
    previous = index;
  }
  return normalized + markdown.slice(previous);
}
