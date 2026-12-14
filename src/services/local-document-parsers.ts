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
    const existing = this.byArchivePath.get(archivePath);
    if (existing) return existing;
    const extension = path.posix.extname(archivePath).toLowerCase();
    if (!imageExtensions.has(extension) || !isImageContent(extension, bytes)) {
      return undefined;
    }
    const rawName = path.posix.basename(archivePath);
    const stem = path.posix.basename(rawName, path.posix.extname(rawName)) || "image";
    let candidate = `assets/${rawName}`;
    let suffix = 1;
    while (this.usedNames.has(candidate.toLowerCase())) {
      candidate = `assets/${stem}-${suffix}${extension}`;
      suffix += 1;
    }
    this.usedNames.add(candidate.toLowerCase());
    this.byArchivePath.set(archivePath, candidate);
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

function parseRelationships(
  entries: Map<string, Uint8Array>,
  relsPath: string,
  baseDir: string,
): Map<string, string> {
  const relsBytes = entries.get(relsPath);
  const rels = new Map<string, string>();
  if (!relsBytes) return rels;
  const xml = decodeUtf8(relsBytes, relsPath);
  for (const match of xml.matchAll(/<Relationship\b([^>]+?)\/?>/g)) {
    const attrs = match[1] ?? "";
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    const targetMode = /\bTargetMode="([^"]+)"/i.exec(attrs)?.[1];
    if (!id || !target || targetMode?.toLowerCase() === "external") continue;
    const normalizedTarget = target.replaceAll("\\", "/");
    const resolved = normalizedTarget.startsWith("/")
      ? normalizedTarget.slice(1)
      : path.posix.normalize(path.posix.join(baseDir, normalizedTarget));
    if (!resolved.startsWith("..")) rels.set(id, resolved);
  }
  return rels;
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
  for (const match of paragraphXml.matchAll(/r:embed="([^"]+)"/g)) {
    const relId = match[1];
    const archivePath = relId ? rels.get(relId) : undefined;
    const assetBytes = archivePath ? entries.get(archivePath) : undefined;
    if (archivePath && assetBytes) {
      const assetPath = collector.add(archivePath, assetBytes);
      if (assetPath) images.push(assetPath);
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
  const documentBytes = entries.get("word/document.xml");
  if (!documentBytes) {
    throw new ConversionResultError("DOCX archive is missing word/document.xml");
  }
  const xml = decodeUtf8(documentBytes, "word/document.xml");
  const rels = parseRelationships(entries, "word/_rels/document.xml.rels", "word");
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
      if (!archivePath.startsWith("word/media/")) continue;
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
    const rels = parseRelationships(entries, `ppt/slides/_rels/${slideName}.rels`, "ppt/slides");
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

    for (const blipMatch of xml.matchAll(/r:embed="([^"]+)"/g)) {
      const relId = blipMatch[1];
      const archivePath = relId ? rels.get(relId) : undefined;
      const assetBytes = archivePath ? entries.get(archivePath) : undefined;
      if (archivePath && assetBytes) {
        const assetPath = collector.add(archivePath, assetBytes);
        if (assetPath) {
          slideLines.push(`![幻灯片附图](${assetPath})`, "");
          hasSlideBody = true;
        }
      }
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
