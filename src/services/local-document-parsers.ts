import path from "node:path";
import * as mupdf from "mupdf";
import {
  imageExtensions,
  isImageContent,
  unzipWithLimits,
} from "./conversion-result.js";
import {
  ConversionResultError,
  type ImportedConversionResult,
} from "./document-conversion-client.js";

export const LOW_TEXT_PAGE_THRESHOLD = 30;
const MAX_PDF_PAGES = 500;
const DEFAULT_PDF_RENDER_DPI = 150;
const DEFAULT_PDF_MAX_DIMENSION_PX = 2400;
const DEFAULT_PDF_MAX_PNG_BYTES = 10 * 1024 * 1024;

interface ExtractedMedia {
  path: string;
  bytes: Uint8Array;
}

class MediaCollector {
  private readonly byArchivePath = new Map<string, string>();
  private readonly usedNames = new Set<string>();
  private readonly items: ExtractedMedia[] = [];

  add(archivePath: string, bytes: Uint8Array): string | undefined {
    const cacheKey = archivePath.toLowerCase();
    const existing = this.byArchivePath.get(cacheKey);
    if (existing) return existing;
    const extension = path.posix.extname(archivePath).toLowerCase();
    if (!imageExtensions.has(extension) || !isImageContent(extension, bytes)) {
      return undefined;
    }
    const rawName = path.posix.basename(archivePath);
    const rawStem = path.posix.basename(rawName, path.posix.extname(rawName));
    const stem = rawStem.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || "image";
    let candidate = `assets/${stem}${extension}`;
    let suffix = 1;
    while (this.usedNames.has(candidate.toLowerCase())) {
      candidate = `assets/${stem}-${suffix}${extension}`;
      suffix += 1;
    }
    this.usedNames.add(candidate.toLowerCase());
    this.byArchivePath.set(cacheKey, candidate);
    this.items.push({ path: candidate, bytes });
    return candidate;
  }

  assets(): ExtractedMedia[] {
    return this.items;
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isSafeInteger(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isSafeInteger(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ConversionResultError(`${label} is not valid UTF-8`);
  }
}

function buildCaseInsensitiveIndex(
  entries: ReadonlyMap<string, Uint8Array>,
): Map<string, { path: string; bytes: Uint8Array }> {
  const index = new Map<string, { path: string; bytes: Uint8Array }>();
  for (const [entryPath, bytes] of entries) {
    const key = entryPath.toLowerCase();
    if (!index.has(key)) index.set(key, { path: entryPath, bytes });
  }
  return index;
}

function lookupArchiveEntry(
  entries: ReadonlyMap<string, Uint8Array>,
  index: ReadonlyMap<string, { path: string; bytes: Uint8Array }>,
  targetPath: string,
): { path: string; bytes: Uint8Array } | undefined {
  const direct = entries.get(targetPath);
  if (direct) return { path: targetPath, bytes: direct };
  return index.get(targetPath.toLowerCase());
}

function resolveRelationshipTargets(baseDir: string, rawTarget: string): string[] {
  let decoded = rawTarget;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    decoded = rawTarget;
  }
  const candidates: string[] = [];
  for (const candidate of decoded === rawTarget ? [rawTarget] : [decoded, rawTarget]) {
    const normalized = candidate.replaceAll("\\", "/");
    const resolved = normalized.startsWith("/")
      ? path.posix.normalize(normalized.slice(1))
      : path.posix.normalize(path.posix.join(baseDir, normalized));
    if (resolved && !resolved.startsWith("..") && !resolved.split("/").includes("..")) {
      candidates.push(resolved);
    }
  }
  return candidates;
}

function parseRelationships(
  entries: ReadonlyMap<string, Uint8Array>,
  entryIndex: ReadonlyMap<string, { path: string; bytes: Uint8Array }>,
  relsPath: string,
  baseDir: string,
): Map<string, string> {
  const relsEntry = lookupArchiveEntry(entries, entryIndex, relsPath);
  const rels = new Map<string, string>();
  if (!relsEntry) return rels;
  const xml = decodeUtf8(relsEntry.bytes, relsEntry.path);
  for (const match of xml.matchAll(/<Relationship\b([^>]+?)\/?>/g)) {
    const attrs = match[1] ?? "";
    const id = /\bId=(["'])([^"']+)\1/.exec(attrs)?.[2];
    const target = /\bTarget=(["'])([^"']+)\1/.exec(attrs)?.[2];
    const targetMode = /\bTargetMode=(["'])([^"']+)\1/i.exec(attrs)?.[2];
    if (!id || !target || targetMode?.toLowerCase() === "external") continue;
    for (const candidate of resolveRelationshipTargets(baseDir, decodeXmlEntities(target))) {
      const hit = lookupArchiveEntry(entries, entryIndex, candidate);
      if (hit) {
        rels.set(id, hit.path);
        break;
      }
    }
  }
  return rels;
}

function extractSlideImageLabels(xml: string): Map<string, string> {
  const labels = new Map<string, string>();
  for (const picMatch of xml.matchAll(/<p:pic\b[^>]*>([\s\S]*?)<\/p:pic>/g)) {
    const picXml = picMatch[1] ?? "";
    const rawDescr = /<p:cNvPr\b[^>]*\bdescr=(["'])([^"']*)\1/.exec(picXml)?.[2];
    if (!rawDescr) continue;
    const cleaned = decodeXmlEntities(rawDescr)
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[[\]\\]/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    const label = Array.from(cleaned).slice(0, 80).join("").trim();
    if (!label) continue;
    for (const embedMatch of picXml.matchAll(/r:embed=(["'])([^"']+)\1/g)) {
      const relId = embedMatch[2];
      if (relId && !labels.has(relId)) labels.set(relId, label);
    }
  }
  return labels;
}

function hasSupportedEmbeddedImage(
  xmlFragment: string,
  rels: Map<string, string>,
  entries: Map<string, Uint8Array>,
): boolean {
  for (const match of xmlFragment.matchAll(/r:embed=(["'])([^"']+)\1/g)) {
    const relId = match[2];
    const archivePath = relId ? rels.get(relId) : undefined;
    const assetBytes = archivePath ? entries.get(archivePath) : undefined;
    if (!archivePath || !assetBytes) continue;
    const extension = path.posix.extname(archivePath).toLowerCase();
    if (imageExtensions.has(extension) && isImageContent(extension, assetBytes)) return true;
  }
  return false;
}

function stripRedundantFallbacks(
  xml: string,
  rels: Map<string, string>,
  entries: Map<string, Uint8Array>,
): string {
  return xml.replace(
    /<mc:AlternateContent\b[^>]*>([\s\S]*?)<\/mc:AlternateContent>/g,
    (whole, inner: string) => {
      const choice = /<mc:Choice\b[^>]*>([\s\S]*?)<\/mc:Choice>/.exec(inner)?.[1];
      if (choice && hasSupportedEmbeddedImage(choice, rels, entries)) return choice;
      return whole;
    },
  );
}

function extractParagraphContent(
  paragraphXml: string,
  rels: Map<string, string>,
  entries: Map<string, Uint8Array>,
  collector: MediaCollector,
  textTag: "w:t" | "a:t",
): { text: string; images: string[] } {
  const withBreaks = paragraphXml
    .replace(/<(?:w|a):tab\b[^>]*\/>/g, "\t")
    .replace(/<(?:w|a):br\b[^>]*\/>/g, "\n");
  const textParts: string[] = [];
  const textPattern = new RegExp(`<${textTag}\\b[^>]*>([\\s\\S]*?)<\\/${textTag}>`, "g");
  for (const match of withBreaks.matchAll(textPattern)) {
    textParts.push(decodeXmlEntities(match[1] ?? ""));
  }

  const images: string[] = [];
  const seenImages = new Set<string>();
  const imageXml = stripRedundantFallbacks(paragraphXml, rels, entries);
  for (const match of imageXml.matchAll(/r:embed=(["'])([^"']+)\1/g)) {
    const relId = match[2];
    const archivePath = relId ? rels.get(relId) : undefined;
    const assetBytes = archivePath ? entries.get(archivePath) : undefined;
    if (archivePath && assetBytes) {
      const assetPath = collector.add(archivePath, assetBytes);
      if (assetPath && !seenImages.has(assetPath)) {
        seenImages.add(assetPath);
        images.push(assetPath);
      }
    }
  }

  return { text: textParts.join("").trim(), images };
}

function headingPrefixForDocxStyle(style: string): string {
  if (/^(?:Title|Heading1)$/i.test(style) || style === "1") return "# ";
  if (/^Heading2$/i.test(style) || style === "2") return "## ";
  if (/^Heading3$/i.test(style) || style === "3") return "### ";
  if (/^Heading4$/i.test(style) || style === "4") return "#### ";
  if (/^Heading5$/i.test(style) || style === "5") return "##### ";
  if (/^Heading6$/i.test(style) || style === "6") return "###### ";
  return "";
}

function formatTableMarkdown(rows: string[][]): string[] {
  if (rows.length === 0) return [];
  const width = Math.max(...rows.map((row) => row.length));
  const pad = (row: string[]) =>
    Array.from({ length: width }, (_, index) => row[index] ?? "");
  const header = pad(rows[0]!);
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
  ];
  for (const row of rows.slice(1)) {
    lines.push(`| ${pad(row).join(" | ")} |`);
  }
  return lines;
}

/**
 * Parse a DOCX binary archive into Markdown and extracted `assets/*` images.
 */
export function parseDocxDocument(bytes: Uint8Array): ImportedConversionResult {
  const entries = unzipWithLimits(bytes);
  const entryIndex = buildCaseInsensitiveIndex(entries);
  const documentEntry = lookupArchiveEntry(entries, entryIndex, "word/document.xml");
  if (!documentEntry) {
    throw new ConversionResultError("DOCX archive is missing word/document.xml");
  }
  const xml = decodeUtf8(documentEntry.bytes, documentEntry.path);
  const rels = parseRelationships(entries, entryIndex, "word/_rels/document.xml.rels", "word");
  const collector = new MediaCollector();

  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml);
  const bodyXml = bodyMatch?.[1] ?? xml;

  const lines: string[] = [];
  // A single cursor avoids scanning the entire remaining document for a missing table on each paragraph.
  const block = /<w:(p|tbl)(?=[\s>])/g;
  let match: RegExpExecArray | null;
  while ((match = block.exec(bodyXml))) {
    const start = match.index;
    if (match[1] === "tbl") {
      const endTbl = bodyXml.indexOf("</w:tbl>", start);
      if (endTbl === -1) break;
      const tblXml = bodyXml.slice(start, endTbl + 8);
      const rows: string[][] = [];
      for (const rowMatch of tblXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells: string[] = [];
        for (const cellMatch of (rowMatch[1] ?? "").matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          const cellParts: string[] = [];
          for (const pMatch of (cellMatch[1] ?? "").matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
            const { text, images } = extractParagraphContent(
              pMatch[0],
              rels,
              entries,
              collector,
              "w:t",
            );
            if (text) cellParts.push(text);
            for (const imagePath of images) {
              cellParts.push(`![附图](${imagePath})`);
            }
          }
          cells.push(cellParts.join(" / ").replace(/\|/g, "\\|").replace(/\r?\n+/g, " "));
        }
        if (cells.length > 0) rows.push(cells);
      }
      const tableLines = formatTableMarkdown(rows);
      if (tableLines.length > 0) {
        lines.push(...tableLines, "");
      }
      block.lastIndex = endTbl + 8;
    } else {
      const endP = bodyXml.indexOf("</w:p>", start);
      if (endP === -1) break;
      const pXml = bodyXml.slice(start, endP + 6);
      const { text, images } = extractParagraphContent(pXml, rels, entries, collector, "w:t");
      if (text) {
        const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(pXml)?.[1] ?? "";
        lines.push(`${headingPrefixForDocxStyle(style)}${text}`, "");
      }
      for (const imagePath of images) {
        lines.push(`![附图](${imagePath})`, "");
      }
      block.lastIndex = endP + 6;
    }
  }

  // Fallback: collect unreferenced word/media/* images if body produced nothing
  if (lines.length === 0) {
    for (const [archivePath, assetBytes] of entries) {
      if (!archivePath.toLowerCase().startsWith("word/media/")) continue;
      const assetPath = collector.add(archivePath, assetBytes);
      if (assetPath) lines.push(`![附图](${assetPath})`, "");
    }
  }

  const markdown = lines.join("\n").trim();
  if (!markdown) {
    throw new ConversionResultError("DOCX document contains no extractable text or images");
  }
  return {
    markdown: `${markdown}\n`,
    assets: collector.assets(),
    documentMeta: { format: "docx" },
  };
}

/**
 * Parse a PPTX binary archive slide-by-slide into Markdown and `assets/*` images.
 */
export function parsePptxDocument(bytes: Uint8Array): ImportedConversionResult {
  const entries = unzipWithLimits(bytes);
  const entryIndex = buildCaseInsensitiveIndex(entries);
  const slideEntries = [...entries.entries()]
    .map(([archivePath, slideBytes]) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(archivePath);
      return match
        ? { index: Number.parseInt(match[1]!, 10), archivePath, bytes: slideBytes }
        : undefined;
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .sort((left, right) => left.index - right.index);

  if (slideEntries.length === 0) {
    throw new ConversionResultError("PPTX archive contains no slides");
  }

  const collector = new MediaCollector();
  const sections: string[] = [];

  for (const slide of slideEntries) {
    const slideName = path.posix.basename(slide.archivePath);
    const rels = parseRelationships(entries, entryIndex, `ppt/slides/_rels/${slideName}.rels`, "ppt/slides");
    const xml = decodeUtf8(slide.bytes, slide.archivePath);
    const slideLines: string[] = [`## 第 ${slide.index} 页`, ""];
    let hasSlideBody = false;

    for (const pMatch of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      const { text } = extractParagraphContent(pMatch[0], rels, entries, collector, "a:t");
      if (text) {
        slideLines.push(text, "");
        hasSlideBody = true;
      }
    }

    const slideLabels = extractSlideImageLabels(xml);
    const seenSlideAssets = new Set<string>();
    const slideImages: Array<{ path: string; label?: string }> = [];
    const imageXml = stripRedundantFallbacks(xml, rels, entries);
    for (const blipMatch of imageXml.matchAll(/r:embed=(["'])([^"']+)\1/g)) {
      const relId = blipMatch[2];
      const archivePath = relId ? rels.get(relId) : undefined;
      const assetBytes = archivePath ? entries.get(archivePath) : undefined;
      if (archivePath && assetBytes) {
        const assetPath = collector.add(archivePath, assetBytes);
        if (assetPath && !seenSlideAssets.has(assetPath)) {
          seenSlideAssets.add(assetPath);
          const label = relId ? slideLabels.get(relId) : undefined;
          slideImages.push(label ? { path: assetPath, label } : { path: assetPath });
        }
      }
    }
    for (const [imageIndex, image] of slideImages.entries()) {
      const alt = image.label ?? (slideImages.length > 1 ? `幻灯片附图 ${imageIndex + 1}` : "幻灯片附图");
      slideLines.push(`![${alt}](${image.path})`, "");
      hasSlideBody = true;
    }

    if (!hasSlideBody) {
      slideLines.push("（本页无文本内容）", "");
    }
    sections.push(slideLines.join("\n").trimEnd());
  }

  return {
    markdown: `${sections.join("\n\n")}\n`,
    assets: collector.assets(),
    documentMeta: {
      format: "pptx",
      pageCount: slideEntries.length,
    },
  };
}

interface PdfCell {
  text: string;
  wmode: number;
  bbox: { x: number; y: number; w: number; h: number };
}

// MuPDF groups the cells of a simple row into one text block with a line per cell.
// Keep the original text whenever that layout or the mapping to plain text is ambiguous.
function pdfTableMarkdown(page: mupdf.StructuredText, text: string): string {
  const body = text.endsWith("\n\n") ? text.slice(0, -2) : text.replace(/\n+$/, "");
  const paragraphs = body ? body.split("\n\n") : [];
  if (paragraphs.filter((part) => part.includes("\n")).length < 3) return text;
  const { blocks } = JSON.parse(page.asJSON()) as { blocks: Array<{ lines?: PdfCell[] }> };
  if (blocks.length !== paragraphs.length) return text;
  const output: string[] = [];
  let rows: PdfCell[][] = [];
  const flush = () => {
    if (rows.length >= 3) {
      const cells = rows.map((row) =>
        row.map(({ text }) => text.trim().replace(/(\\*)\|/g, "$1$1\\|").replace(/\r?\n+/g, " ")),
      );
      output.push(formatTableMarkdown(cells).join("\n"));
    } else {
      for (const row of rows) output.push(row.map((cell) => cell.text).join("\n"));
    }
    rows = [];
  };
  for (const [index, block] of blocks.entries()) {
    const row = block.lines;
    const original = paragraphs[index]!;
    const first = row?.[0]?.bbox;
    if (!row || !first || row.length < 2 || row.length > 32 ||
        row.map((cell) => cell.text).join("\n") !== original ||
        row.some(({ bbox, wmode, text }, column) => {
          const left = row[column - 1]?.bbox;
          return wmode !== 0 || !text.trim() || Math.abs(bbox.y - first.y) > 2 ||
            (left && bbox.x - (left.x + left.w) < 4);
        })) {
      flush();
      output.push(original);
      continue;
    }
    const header = rows[0];
    const previous = rows.at(-1)?.[0]?.bbox;
    if (header && previous && (
      row.length !== header.length ||
      row.some((cell, col) => Math.abs(cell.bbox.x - header[col]!.bbox.x) > 3) ||
      first.y <= previous.y || first.y - previous.y > previous.h * 3
    )) flush();
    rows.push(row);
  }
  flush();
  return output.join("\n\n");
}

/**
 * Parse a PDF document page-by-page using in-process MuPDF WASM.
 * Emits readable placeholders on low-text/scanned pages so vision grading can inspect them.
 */
export function parsePdfDocument(bytes: Uint8Array): ImportedConversionResult {
  let doc: mupdf.Document;
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf");
  } catch {
    throw new ConversionResultError("PDF document could not be opened");
  }

  try {
    if (doc.needsPassword()) {
      throw new ConversionResultError("Encrypted PDF documents are not supported");
    }
    const pageCount = doc.countPages();
    if (pageCount <= 0 || pageCount > MAX_PDF_PAGES) {
      throw new ConversionResultError(
        `PDF page count (${pageCount}) must be between 1 and ${MAX_PDF_PAGES}`,
      );
    }

    const perPageChars: number[] = [];
    const lowTextPages: number[] = [];
    const pageSections: string[] = [];

    for (let index = 0; index < pageCount; index += 1) {
      const pageNumber = index + 1;
      const page = doc.loadPage(index);
      let text = "";
      let nonWhitespaceCount = 0;
      try {
        const structured = page.toStructuredText("preserve-whitespace");
        try {
          const raw = structured.asText();
          nonWhitespaceCount = raw.replace(/\s+/g, "").length;
          text = pdfTableMarkdown(structured, raw).trim();
        } finally {
          structured.destroy();
        }
      } finally {
        page.destroy();
      }

      perPageChars.push(nonWhitespaceCount);
      if (nonWhitespaceCount < LOW_TEXT_PAGE_THRESHOLD) {
        lowTextPages.push(pageNumber);
      }

      const body = text.length > 0
        ? text
        : `（本页未检测到可提取文字，可能为扫描页或图表页；请调用 render_document_page 查看第 ${pageNumber} 页原图。）`;
      pageSections.push(`## 第 ${pageNumber} 页\n\n${body}`);
    }

    return {
      markdown: `${pageSections.join("\n\n")}\n`,
      assets: [],
      documentMeta: {
        format: "pdf",
        pageCount,
        perPageChars,
        lowTextPages,
      },
    };
  } finally {
    doc.destroy();
  }
}

/**
 * Render one 1-based PDF page into a bounded PNG image for controlled vision inspection.
 */
export function renderPdfPageToPng(
  bytes: Uint8Array,
  pageNumber: number,
  options: { dpi?: number; maxDimensionPx?: number; maxBytes?: number } = {},
): Uint8Array {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new ConversionResultError("PDF page number must be a positive integer");
  }
  const dpi = options.dpi ?? DEFAULT_PDF_RENDER_DPI;
  const maxDimensionPx = options.maxDimensionPx ?? DEFAULT_PDF_MAX_DIMENSION_PX;
  const maxBytes = options.maxBytes ?? DEFAULT_PDF_MAX_PNG_BYTES;

  let doc: mupdf.Document;
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf");
  } catch {
    throw new ConversionResultError("PDF document could not be opened");
  }

  try {
    if (doc.needsPassword()) {
      throw new ConversionResultError("Encrypted PDF documents are not supported");
    }
    const pageCount = doc.countPages();
    if (pageNumber > pageCount) {
      throw new ConversionResultError(
        `Requested PDF page ${pageNumber} exceeds page count (${pageCount})`,
      );
    }

    const page = doc.loadPage(pageNumber - 1);
    try {
      const bounds = page.getBounds();
      const pageWidth = Math.max(1, bounds[2]! - bounds[0]!);
      const pageHeight = Math.max(1, bounds[3]! - bounds[1]!);
      const renderWithDpi = (targetDpi: number): Uint8Array => {
        const rawScale = targetDpi / 72;
        const maxScale = maxDimensionPx / Math.max(pageWidth, pageHeight);
        const scale = Math.min(rawScale, maxScale);
        const pixmap = page.toPixmap(
          mupdf.Matrix.scale(scale, scale),
          mupdf.ColorSpace.DeviceRGB,
          false,
          true,
        );
        try {
          return new Uint8Array(pixmap.asPNG());
        } finally {
          pixmap.destroy();
        }
      };

      let png = renderWithDpi(dpi);
      if (png.byteLength > maxBytes && dpi > 96) {
        png = renderWithDpi(96);
      }
      if (png.byteLength > maxBytes) {
        throw new ConversionResultError("Rendered PDF page image exceeds size limit");
      }
      return png;
    } finally {
      page.destroy();
    }
  } finally {
    doc.destroy();
  }
}
