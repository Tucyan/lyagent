import { strToU8, zipSync } from "fflate";
import * as mupdf from "mupdf";
import {
  parseDocxDocument,
  parsePdfDocument,
  parsePptxDocument,
} from "../../src/services/local-document-parsers.js";

const lines = ["Trial Alpha 314 recorded 12 observations", "Trial Beta 271 recorded 18 observations"];
function pdf() {
  const doc = new mupdf.PDFDocument();
  try {
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    const page = doc.addPage(
      [0, 0, 600, 800],
      0,
      { Font: { F1: font } },
      "BT /F1 12 Tf 60 700 Td (" + lines[0] + ") Tj 0 -20 Td (" + lines[1] + ") Tj ET",
    );
    doc.insertPage(-1, page);
    return doc.saveToBuffer("").asUint8Array().slice();
  } finally {
    doc.destroy();
  }
}

export const formats = {
  pdf: () => parsePdfDocument(pdf()),
  docx: () =>
    parseDocxDocument(
      zipSync({
        "word/document.xml": strToU8(
          "<w:body>" + lines.map((s) => "<w:p><w:r><w:t>" + s + "</w:t></w:r></w:p>").join("") + "</w:body>",
        ),
      }),
    ),
  pptx: () =>
    parsePptxDocument(
      zipSync(
        Object.fromEntries(
          lines.map((s, i) => [
            "ppt/slides/slide" + (i + 1) + ".xml",
            strToU8("<a:p><a:r><a:t>" + s + "</a:t></a:r></a:p>"),
          ]),
        ),
      ),
    ),
};
export function matchesSource(markdown: string) {
  const text = markdown.replace(/\s+/g, " ");
  return lines.every((line) => text.split(line).length === 2) && text.indexOf(lines[0]!) < text.indexOf(lines[1]!);
}
