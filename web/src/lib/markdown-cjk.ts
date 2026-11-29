const PUNCT_CHAR_RE = /[\p{P}\p{S}]/u;
const WORD_OR_CJK_RE = /[\p{L}\p{N}]/u;

/**
 * Inserts a hair space around `**` / `__` delimiters when CommonMark flanking
 * rules would otherwise reject CJK bold spans adjacent to punctuation and
 * inline code (e.g. `**包含（`<<include>>`）**关系`).
 * Fenced code blocks and inline code spans are left untouched.
 */
export function normalizeCjkMarkdownEmphasis(markdown: string): string {
  if (!markdown.includes("**") && !markdown.includes("__")) return markdown;
  const lines = markdown.split("\n");
  const out: string[] = [];
  let activeFence: { marker: "`" | "~"; length: number } | undefined;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0] as "`" | "~";
      const length = fenceMatch[1]!.length;
      if (!activeFence) {
        activeFence = { marker, length };
        out.push(line);
        continue;
      }
      if (activeFence.marker === marker && length >= activeFence.length && trimmed.slice(length).trim() === "") {
        activeFence = undefined;
        out.push(line);
        continue;
      }
    }
    if (activeFence) {
      out.push(line);
      continue;
    }
    out.push(normalizeInlineLine(line));
  }
  return out.join("\n");
}

function normalizeInlineLine(line: string): string {
  let result = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\") {
      result += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      let tickLen = 1;
      while (line[i + tickLen] === "`") tickLen += 1;
      const closeIdx = findClosingBackticks(line, i + tickLen, tickLen);
      if (closeIdx !== -1) {
        result += line.slice(i, closeIdx + tickLen);
        i = closeIdx + tickLen;
        continue;
      }
    }
    if ((line[i] === "*" && line[i + 1] === "*") || (line[i] === "_" && line[i + 1] === "_")) {
      const delim = line.slice(i, i + 2);
      const prev = result.length > 0 ? result[result.length - 1]! : "";
      const next = i + 2 < line.length ? line[i + 2]! : "";
      const needsSpaceBefore = Boolean(prev && WORD_OR_CJK_RE.test(prev) && PUNCT_CHAR_RE.test(next));
      const needsSpaceAfter = Boolean(prev && PUNCT_CHAR_RE.test(prev) && next && WORD_OR_CJK_RE.test(next));
      if (needsSpaceBefore) result += "\u200A";
      result += delim;
      if (needsSpaceAfter) result += "\u200A";
      i += 2;
      continue;
    }
    result += line[i]!;
    i += 1;
  }
  return result;
}

function findClosingBackticks(line: string, start: number, tickLen: number): number {
  let i = start;
  while (i < line.length) {
    if (line[i] === "`") {
      let len = 1;
      while (line[i + len] === "`") len += 1;
      if (len === tickLen) return i;
      i += len;
      continue;
    }
    i += 1;
  }
  return -1;
}

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
};

const PHRASING_PARENTS = new Set([
  "paragraph",
  "heading",
  "tableCell",
  "delete",
  "emphasis",
  "strong",
  "link",
  "linkReference",
]);

/**
 * Remark plugin that repairs unclosed CJK `**...**` spans left as literal text
 * by CommonMark flanking rules (for example `**包含（`<<include>>`）**关系`).
 */
export function remarkCjkStrong() {
  return (tree: MdastNode) => {
    visitNode(tree);
  };
}

function visitNode(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) visitNode(child);
  if (PHRASING_PARENTS.has(node.type)) {
    node.children = repairStrongMarkers(node.children);
  }
}

type Segment =
  | { kind: "node"; node: MdastNode }
  | { kind: "marker"; value: "**" };

function repairStrongMarkers(children: MdastNode[]): MdastNode[] {
  const expanded: MdastNode[] = [];
  for (const child of children) {
    if (
      child.type === "strong"
      && Array.isArray(child.children)
      && child.children.some((grand) => grand.type === "text" && grand.value?.includes("**"))
    ) {
      expanded.push({ type: "text", value: "**" }, ...child.children, { type: "text", value: "**" });
    } else {
      expanded.push(child);
    }
  }

  const segments: Segment[] = [];
  for (const child of expanded) {
    if (child.type === "text" && typeof child.value === "string" && child.value.includes("**")) {
      const parts = child.value.split("**");
      parts.forEach((part, index) => {
        if (part.length > 0) segments.push({ kind: "node", node: { type: "text", value: part } });
        if (index < parts.length - 1) segments.push({ kind: "marker", value: "**" });
      });
    } else {
      segments.push({ kind: "node", node: child });
    }
  }

  const markerIndices: number[] = [];
  segments.forEach((seg, idx) => {
    if (seg.kind === "marker") markerIndices.push(idx);
  });
  if (markerIndices.length < 2) return children;

  const result: MdastNode[] = [];
  let cursor = 0;
  let pairIdx = 0;
  while (pairIdx + 1 < markerIndices.length) {
    const openAt = markerIndices[pairIdx]!;
    const closeAt = markerIndices[pairIdx + 1]!;
    while (cursor < openAt) {
      const seg = segments[cursor]!;
      result.push(seg.kind === "node" ? seg.node : { type: "text", value: seg.value });
      cursor += 1;
    }
    const inner: MdastNode[] = [];
    for (let k = openAt + 1; k < closeAt; k += 1) {
      const seg = segments[k]!;
      inner.push(seg.kind === "node" ? seg.node : { type: "text", value: seg.value });
    }
    if (inner.length > 0) {
      result.push({ type: "strong", children: inner });
    } else {
      result.push({ type: "text", value: "****" });
    }
    cursor = closeAt + 1;
    pairIdx += 2;
  }
  while (cursor < segments.length) {
    const seg = segments[cursor]!;
    result.push(seg.kind === "node" ? seg.node : { type: "text", value: seg.value });
    cursor += 1;
  }
  return result;
}
