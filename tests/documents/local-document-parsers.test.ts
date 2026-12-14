import { readFile } from "node:fs/promises";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import * as mupdf from "mupdf";
import { describe, expect, it } from "vitest";
import { importConversionResult } from "../../src/services/conversion-result.js";
import { ConversionResultError } from "../../src/services/document-conversion-client.js";
import {
  LOW_TEXT_PAGE_THRESHOLD,
  parseDocxDocument,
  parsePdfDocument,
  parsePptxDocument,
  renderPdfPageToPng,
} from "../../src/services/local-document-parsers.js";

const FIXTURE_DIR = path.resolve("tests/fixtures/single-grading/ai-life-report");
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function buildBlankPdfBytes(): Uint8Array {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

describe("local-document-parsers", () => {
  it("visits paragraphs and tables in order across XML whitespace and similarly named tags", () => {
    const xml = "<w:body><w:p\nw:id=\"1\"><w:pPr/><w:r><w:t>before</w:t></w:r></w:p><w:tbl\tw:id=\"2\"><w:tr><w:tc><w:p><w:r><w:t>middle</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>after</w:t></w:r></w:p></w:body>";
    const parsed = parseDocxDocument(zipSync({"word/document.xml": strToU8(xml)}));
    expect(parsed.markdown).toMatch(/before[\s\S]*\| middle \|[\s\S]*after/);
  });

  it("parses the real DOCX fixture with headings, tables, and Chinese body text", async () => {
    const bytes = new Uint8Array(await readFile(path.join(FIXTURE_DIR, "20260001_张晓明_生成式AI生活助手报告.docx")));
    const result = parseDocxDocument(bytes);

    expect(result.documentMeta).toEqual({ format: "docx" });
    expect(result.assets).toEqual([]);
    expect(result.markdown).toContain("生成式 AI 生活助手的设计与实现报告");
    expect(result.markdown).toContain("# 一、问题背景、待解决问题与意义");
    expect(result.markdown).toContain("| 场景 | 主要输入 | 主要结果 | 风险控制 |");
    expect(result.markdown).toContain("未保留模型的实际系统输出");
  });

  it("extracts embedded images from DOCX relationships into controlled assets/*", () => {
    const docx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "word/document.xml": strToU8(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>实验报告</w:t></w:r></w:p><w:p><w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:r></w:p></w:body></w:document>`,
      ),
      "word/_rels/document.xml.rels": strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId5" Target="media/diagram.png"/></Relationships>`,
      ),
      "word/media/diagram.png": PNG_BYTES,
    });

    const result = parseDocxDocument(docx);
    expect(result.markdown).toContain("# 实验报告");
    expect(result.markdown).toContain("![附图](assets/diagram.png)");
    expect(result.assets).toEqual([{ path: "assets/diagram.png", bytes: PNG_BYTES }]);
  });

  it("parses PPTX slides in numeric order with embedded images", () => {
    const pptx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "ppt/slides/slide2.xml": strToU8(`<p:sld><a:p><a:r><a:t>第二页总结</a:t></a:r></a:p></p:sld>`),
      "ppt/slides/slide1.xml": strToU8(`<p:sld><a:p><a:r><a:t>第一页封面</a:t></a:r></a:p><a:blip r:embed="rId1"/></p:sld>`),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(
        `<Relationships><Relationship Id="rId1" Target="../media/cover.png"/></Relationships>`,
      ),
      "ppt/media/cover.png": PNG_BYTES,
    });

    const result = parsePptxDocument(pptx);
    expect(result.documentMeta).toEqual({ format: "pptx", pageCount: 2 });
    expect(result.markdown.indexOf("第一页封面")).toBeLessThan(result.markdown.indexOf("第二页总结"));
    expect(result.markdown).toContain("![幻灯片附图](assets/cover.png)");
    expect(result.assets).toEqual([{ path: "assets/cover.png", bytes: PNG_BYTES }]);
  });

  it("handles encoded/case-mismatched rels targets, unsafe media names, AlternateContent dedup, and slide image labels", () => {
    const pngTwo = new Uint8Array([...PNG_BYTES, 0x01]);
    const pngThree = new Uint8Array([...PNG_BYTES, 0x02]);
    const pptx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "ppt/presentation.xml": strToU8("<p:presentation/>"),
      "ppt/slides/slide1.xml": strToU8(
        [
          "<p:sld>",
          "<a:p><a:r><a:t>图文页</a:t></a:r></a:p>",
          '<p:pic><p:nvPicPr><p:cNvPr id="2" name="Pic 1" descr="系统架构图 [v1]"/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/></p:blipFill></p:pic>',
          '<mc:AlternateContent><mc:Choice><a:blip r:embed="rId1"/></mc:Choice><mc:Fallback><a:blip r:embed="rId1"/></mc:Fallback></mc:AlternateContent>',
          '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Pic 2"/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>',
          '<a:blip r:embed="rId3"/>',
          "</p:sld>",
        ].join(""),
      ),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(
        [
          "<Relationships>",
          '<Relationship Id="rId1" Target="../media/fig%20(1)%25.png"/>',
          '<Relationship Id="rId2" Target="../media/%E5%9B%BE#2.PNG"/>',
          '<Relationship Id="rId3" Target="../media/Chart_3.PNG"/>',
          "</Relationships>",
        ].join(""),
      ),
      "ppt/media/fig (1)%.png": PNG_BYTES,
      "ppt/media/图#2.PNG": pngTwo,
      "ppt/media/chart_3.png": pngThree,
    });

    const parsed = parsePptxDocument(pptx);
    const imported = importConversionResult({ kind: "document", ...parsed });
    expect(imported.assets).toHaveLength(3);
    expect(imported.markdown.match(/!\[[^\]]*\]\(assets\/[^)]+\)/g)).toHaveLength(3);
    expect(imported.markdown).toContain("![系统架构图 v1](assets/");
    expect(imported.markdown).toContain("![幻灯片附图 2](assets/");
    expect(imported.markdown).toContain("![幻灯片附图 3](assets/");

    const docx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "word/document.xml": strToU8(
        '<w:document><w:body><w:p><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p></w:body></w:document>',
      ),
      "word/_rels/document.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Target="media/chart%20(1).png"/></Relationships>',
      ),
      "word/media/chart (1).png": PNG_BYTES,
    });
    const docxImported = importConversionResult({ kind: "document", ...parseDocxDocument(docx) });
    expect(docxImported.assets).toHaveLength(1);
    expect(docxImported.markdown).toMatch(/!\[附图\]\(assets\/[A-Za-z0-9._-]+\.png\)/);
  });

  it("strips backslashes and preserves surrogate pairs in PPTX descr, and deduplicates DOCX AlternateContent with case-insensitive paths", () => {
    const pngTwo = new Uint8Array([...PNG_BYTES, 0x03]);
    const pngThree = new Uint8Array([...PNG_BYTES, 0x04]);
    const longEmoji = "😀".repeat(85);
    const pptx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "ppt/presentation.xml": strToU8("<p:presentation/>"),
      "ppt/slides/slide1.xml": strToU8(
        [
          "<p:sld>",
          '<p:pic><p:nvPicPr><p:cNvPr id="2" name="P1" descr="目录\\"/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/></p:blipFill></p:pic>',
          `<p:pic><p:nvPicPr><p:cNvPr id="3" name="P2" descr="${longEmoji}"/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/></p:blipFill></p:pic>`,
          "</p:sld>",
        ].join(""),
      ),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(
        [
          "<Relationships>",
          '<Relationship Id="rId1" Target="../media/a.png"/>',
          '<Relationship Id="rId2" Target="../media/b.png"/>',
          "</Relationships>",
        ].join(""),
      ),
      "ppt/media/a.png": PNG_BYTES,
      "ppt/media/b.png": pngTwo,
    });

    const pptxRes = parsePptxDocument(pptx);
    expect(pptxRes.markdown).toContain("![目录](assets/a.png)");
    expect(pptxRes.markdown).not.toContain("\\]");
    const altMatch = /!\[([^\]]+)\]\(assets\/b\.png\)/.exec(pptxRes.markdown);
    expect(altMatch).not.toBeNull();
    expect(altMatch![1]).toBe("😀".repeat(80));

    // DOCX: AlternateContent with Choice PNG + Fallback PNG (keep Choice only) and Choice SVG + Fallback PNG (keep Fallback)
    const docx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "Word/Document.xml": strToU8(
        [
          "<w:document><w:body><w:p>",
          '<mc:AlternateContent><mc:Choice><w:drawing><a:blip r:embed="rId1"/></w:drawing></mc:Choice><mc:Fallback><w:drawing><a:blip r:embed="rId2"/></w:drawing></mc:Fallback></mc:AlternateContent>',
          '<mc:AlternateContent><mc:Choice><w:drawing><a:blip r:embed="rId3"/></w:drawing></mc:Choice><mc:Fallback><w:drawing><a:blip r:embed="rId4"/></w:drawing></mc:Fallback></mc:AlternateContent>',
          "</w:p></w:body></w:document>",
        ].join(""),
      ),
      "word/_rels/document.xml.rels": strToU8(
        [
          "<Relationships>",
          '<Relationship Id="rId1" Target="media/choice.png"/>',
          '<Relationship Id="rId2" Target="media/fallback-dup.png"/>',
          '<Relationship Id="rId3" Target="media/vector.svg"/>',
          '<Relationship Id="rId4" Target="media/fallback-needed.png"/>',
          "</Relationships>",
        ].join(""),
      ),
      "word/media/choice.png": PNG_BYTES,
      "word/media/fallback-dup.png": pngTwo,
      "word/media/vector.svg": strToU8("<svg/>"),
      "word/media/fallback-needed.png": pngThree,
    });

    const docxRes = parseDocxDocument(docx);
    expect(docxRes.assets.map((asset) => asset.path)).toEqual(["assets/choice.png", "assets/fallback-needed.png"]);
    expect(docxRes.markdown.match(/!\[附图\]\(assets\/[^)]+\)/g)).toHaveLength(2);

    // DOCX fallback media scan with uppercase Word/Media/
    const docxMediaOnly = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "Word/Document.xml": strToU8("<w:document><w:body/></w:document>"),
      "Word/Media/Cover.PNG": PNG_BYTES,
    });
    expect(parseDocxDocument(docxMediaOnly).assets).toHaveLength(1);
  });

  it("parses the real PDF fixture page-by-page and renders valid PNG pages via MuPDF WASM", async () => {
    const bytes = new Uint8Array(await readFile(path.join(FIXTURE_DIR, "20260001_张晓明_生成式AI生活助手报告.pdf")));
    const result = parsePdfDocument(bytes);

    expect(result.documentMeta?.format).toBe("pdf");
    expect(result.documentMeta?.pageCount).toBe(3);
    expect(result.documentMeta?.perPageChars).toHaveLength(3);
    expect(result.markdown).toContain("## 第 1 页");
    expect(result.markdown).toContain("## 第 3 页");
    expect(result.markdown).toContain("未保留模型的实际系统输出");

    const page1Png = renderPdfPageToPng(bytes, 1);
    expect(Array.from(page1Png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(page1Png.byteLength).toBeGreaterThan(1_000);

    expect(() => renderPdfPageToPng(bytes, 0)).toThrow(ConversionResultError);
    expect(() => renderPdfPageToPng(bytes, 99)).toThrow(ConversionResultError);
  });

  it("escapes PDF cell pipes, keeps raw character counts and leaves inconsistent columns untouched", () => {
    const doc = new mupdf.PDFDocument();
    try {
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      const resources = doc.addObject({ Font: { F1: font } });
      for (const columns of [[145, 145, 145], [145, 100, 145]]) {
        const content = columns.flatMap((x, row) => [20, x].map((left) =>
          `BT /F1 10 Tf ${left} ${200 - row * 16} Td (A|B) Tj ET`)).join("\n");
        doc.insertPage(-1, doc.addPage([0, 0, 320, 250], 0, resources, content));
      }
      const result = parsePdfDocument(doc.saveToBuffer("").asUint8Array());
      expect(result.documentMeta?.perPageChars).toEqual([18, 18]);
      expect(result.documentMeta?.lowTextPages).toEqual([1, 2]);
      expect(result.markdown).toContain("| A\\|B | A\\|B |\n| --- | --- |");
      expect(result.markdown.split("## 第 2 页")[1]).toContain("A|B\nA|B\n\nA|B\nA|B\n\nA|B\nA|B");
    } finally {
      doc.destroy();
    }
  });

  it("preserves PDF tables with boundary cell whitespace, blank blocks, and backslash-pipe cells", () => {
    const doc = new mupdf.PDFDocument();
    try {
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      const resources = doc.addObject({ Font: { F1: font } });
      const drawTable = (rows: Array<[string, string]>, startY = 200) =>
        rows.flatMap((pair, row) =>
          pair.map((cell, col) =>
            `BT /F1 10 Tf ${col === 0 ? 20 : 145} ${startY - row * 16} Td (${cell.replace(/([\\()])/g, "\\$1")}) Tj ET`),
        ).join("\n");

      // Page 1: 4-row table at page top with leading space on header cell and trailing space on last cell
      doc.insertPage(
        -1,
        doc.addPage(
          [0, 0, 320, 260],
          0,
          resources,
          drawTable([
            [" Header1", "Header2"],
            ["Row1A", "Row1B"],
            ["Row2A", "Row2B"],
            ["Row3A", "Row3B "],
          ]),
        ),
      );

      // Page 2: leading whitespace-only text block followed by a 3-row table containing \|x\|
      doc.insertPage(
        -1,
        doc.addPage(
          [0, 0, 320, 260],
          0,
          resources,
          [
            "BT /F1 10 Tf 20 230 Td (   ) Tj ET",
            drawTable(
              [
                ["Expr", "Desc"],
                ["\\|x\\|", "norm"],
                ["C:\\dir", "path"],
              ],
              180,
            ),
          ].join("\n"),
        ),
      );

      const result = parsePdfDocument(doc.saveToBuffer("").asUint8Array());
      const pages = result.markdown.split(/^## 第 \d+ 页$/m);
      expect(pages[1]).toContain(
        [
          "| Header1 | Header2 |",
          "| --- | --- |",
          "| Row1A | Row1B |",
          "| Row2A | Row2B |",
          "| Row3A | Row3B |",
        ].join("\n"),
      );
      expect(pages[2]).toContain(
        [
          "| Expr | Desc |",
          "| --- | --- |",
          "| \\\\\\|x\\\\\\| | norm |",
          "| C:\\dir | path |",
        ].join("\n"),
      );
    } finally {
      doc.destroy();
    }
  });

  it("flags blank/scanned PDF pages in lowTextPages and emits render_document_page guidance", () => {
    const blankPdf = buildBlankPdfBytes();
    const result = parsePdfDocument(blankPdf);

    expect(result.documentMeta).toEqual({
      format: "pdf",
      pageCount: 1,
      perPageChars: [0],
      lowTextPages: [1],
    });
    expect(LOW_TEXT_PAGE_THRESHOLD).toBeGreaterThan(0);
    expect(result.markdown).toContain("render_document_page");
  });

  it("rejects invalid or zip-traversal archives", () => {
    const traversal = zipSync({
      "../evil.xml": strToU8("<bad/>"),
      "word/document.xml": strToU8("<w:document><w:body/></w:document>"),
    });
    expect(() => parseDocxDocument(traversal)).toThrow(ConversionResultError);
    expect(() => parsePdfDocument(new TextEncoder().encode("not-a-pdf"))).toThrow(ConversionResultError);
  });
});
