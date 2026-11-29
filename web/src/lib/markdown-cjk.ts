const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const MARKERS = /(?<!\*)\*\*(?!\*)|(?<!_)__(?!_)/g;

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

type Marker = { offset: number; value: string };
type Segment = MdastNode | Marker;

const PHRASING_PARENTS = new Set(["paragraph", "heading", "tableCell", "delete", "emphasis", "strong", "link", "linkReference"]);

/** Repair CJK emphasis in parsed prose while leaving code and Markdown destinations intact. */
export function remarkCjkStrong() {
  return (tree: MdastNode, file: { toString(): string }) => {
    const source = file.toString();
    if (!CJK.test(source) || (!source.includes("**") && !source.includes("__"))) return;
    visit(tree, source);
  };
}

function visit(node: MdastNode, source: string): void {
  if (!node.children) return;
  if (PHRASING_PARENTS.has(node.type)) node.children = repair(node.children, source);
  for (const child of node.children) visit(child, source);
}

function repair(children: MdastNode[], source: string): MdastNode[] {
  const segments: Segment[] = [];
  let sawLiteralMarker = false;
  for (const child of children) {
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    if (start === undefined || end === undefined) {
      segments.push(child);
      continue;
    }
    const raw = source.slice(start, end);
    if (child.type === "text" && raw === child.value) {
      let cursor = 0;
      for (const marker of raw.matchAll(MARKERS)) {
        if (marker.index > cursor) segments.push({ type: "text", value: raw.slice(cursor, marker.index) });
        segments.push({ offset: start + marker.index, value: marker[0] });
        cursor = marker.index + marker[0].length;
        sawLiteralMarker = true;
      }
      if (cursor < raw.length) segments.push(cursor ? { type: "text", value: raw.slice(cursor) } : child);
      continue;
    }
    // CommonMark can pair the intended closer of one span with the intended
    // opener of the next and render the connecting word as strong instead.
    const value = raw.slice(0, 2);
    if (sawLiteralMarker && child.type === "strong" && child.children
      && (value === "**" || value === "__") && raw.endsWith(value)
      && PUNCTUATION.test(source[start - 1] ?? "") && CJK.test(raw[2] ?? "")
      && CJK.test(source[end] ?? "")) {
      segments.push({ offset: start, value }, ...child.children, { offset: end - 2, value });
    } else segments.push(child);
  }
  if (!sawLiteralMarker) return children;

  const output: MdastNode[] = [];
  let opener: Marker | undefined;
  let inner: MdastNode[] = [];
  let repaired = false;
  for (const segment of segments) {
    if (!("offset" in segment)) {
      (opener ? inner : output).push(segment);
      continue;
    }
    if (opener) {
      const start = opener.offset + 2;
      const end = segment.offset;
      const content = source.slice(start, end);
      if (opener.value === segment.value && inner.length > 0 && content === content.trim() && CJK.test(content)
        && (hasCjkFlanking(opener, source) || hasCjkFlanking(segment, source))) {
        output.push({ type: "strong", children: inner });
        opener = undefined;
        inner = [];
        repaired = true;
        continue;
      }
      output.push({ type: "text", value: opener.value }, ...inner);
      inner = [];
    }
    opener = segment;
  }
  if (opener) output.push({ type: "text", value: opener.value }, ...inner);
  return repaired ? output : children;
}

function hasCjkFlanking(marker: Marker, source: string): boolean {
  const before = source[marker.offset - 1] ?? "";
  const after = source[marker.offset + 2] ?? "";
  return (CJK.test(before) && PUNCTUATION.test(after)) || (PUNCTUATION.test(before) && CJK.test(after))
    || (marker.value === "__" && CJK.test(before) && CJK.test(after));
}
