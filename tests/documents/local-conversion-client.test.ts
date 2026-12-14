import { createHash } from "node:crypto";
import { freezeDeductiveRubric } from "../support/rubric.js";
import { useTempDirs } from "../support/workspace.js";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import * as mupdf from "mupdf";
import { describe, expect, it } from "vitest";
import { createServer } from "../../src/api/server.js";
import { GradingSessionService } from "../../src/services/grading-session-service.js";
import { LocalDocumentConversionClient } from "../../src/services/local-conversion-client.js";
import { SubmissionConversionService } from "../../src/services/submission-conversion-service.js";

const tempDir = useTempDirs();
const FIXTURE_DIR = path.resolve("tests/fixtures/single-grading/ai-life-report");

function buildRasterImageOnlyPdfBytes(): Buffer {
  const png = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 120, 120], false);
  try {
    png.clear(240);
    const image = new mupdf.Image(png);
    const doc = new mupdf.PDFDocument();
    try {
      const res = doc.addObject({ XObject: { Im0: doc.addImage(image) } });
      const page = doc.addPage([0, 0, 200, 200], 0, res, "q 200 0 0 200 0 0 cm /Im0 Do Q");
      doc.insertPage(-1, page);
      return Buffer.from(doc.saveToBuffer("").asUint8Array());
    } finally {
      doc.destroy();
    }
  } finally {
    png.destroy();
  }
}

function buildBlankPdfBytes(): Buffer {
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
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

describe("LocalDocumentConversionClient", () => {
  it("converts PPTX with course-scoped slide images that survive draft creation", async () => {
    const root = await tempDir("knowledge-slide-");
    const app = await createServer({ workspaceRoot: root, conversionClient: new LocalDocumentConversionClient() });
    try {
      const createCourse = async (name: string) =>
        (await app.inject({ method: "POST", url: "/api/courses", payload: { name } })).json().id as string;
      const course = await createCourse("课件");
      const other = await createCourse("其他");
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
      const key = createHash("sha256").update(png).digest("hex") + ".png";
      const pptx = zipSync({
        "[Content_Types].xml": strToU8("<Types/>"),
        "ppt/presentation.xml": strToU8("<p:presentation/>"),
        "ppt/slides/slide1.xml": strToU8('<p:sld><a:p><a:r><a:t>课程导论</a:t></a:r></a:p><a:blip r:embed="rId1"/></p:sld>'),
        "ppt/slides/_rels/slide1.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="../media/a.png"/></Relationships>'),
        "ppt/media/a.png": png,
      });
      const url = `/api/courses/${course}`;
      const response = await app.inject({
        method: "POST", url: `${url}/convert-documents`,
        headers: { "content-type": "multipart/form-data; boundary=slides" },
        payload: Buffer.concat([
          Buffer.from('--slides\r\nContent-Disposition: form-data; name="file"; filename="lesson.PPTX"\r\nContent-Type: application/octet-stream\r\n\r\n'),
          pptx, Buffer.from("\r\n--slides--\r\n"),
        ]),
      });
      expect(response.statusCode).toBe(200);
      const { files } = response.json();
      expect(files[0].relativePath).toBe("lesson.md");
      expect(files[0].content).toContain("课程导论");
      expect(files[0].content).toContain(`![幻灯片附图](#slide-${key})`);
      expect(files[0].content).not.toContain("base64");
      const draft = await app.inject({ method: "POST", url: `${url}/imports`, payload: { files } });
      expect(draft.statusCode).toBe(201);
      const { id, draftVersion, manifestHash } = draft.json();
      const published = await app.inject({
        method: "POST", url: `${url}/imports/${id}/publish`,
        payload: { expectedVersion: draftVersion, expectedManifestHash: manifestHash },
      });
      expect(published.statusCode).toBe(201);
      const image = await app.inject({ method: "GET", url: `${url}/slide-images/${key}` });
      expect(image.headers["content-type"]).toBe("image/png");
      expect(image.headers["x-content-type-options"]).toBe("nosniff");
      expect(image.headers["cache-control"]).toBe("no-cache");
      expect(image.headers.etag).toBe(`"${key}"`);
      expect(image.rawPayload.equals(png)).toBe(true);

      const notModified = await app.inject({
        method: "GET",
        url: `${url}/slide-images/${key}`,
        headers: { "if-none-match": `"${key}"` },
      });
      expect(notModified.statusCode).toBe(304);
      expect(notModified.rawPayload.byteLength).toBe(0);
      expect(notModified.headers["x-content-type-options"]).toBe("nosniff");

      expect((await app.inject({ method: "GET", url: `/api/courses/${other}/slide-images/${key}` })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: `${url}/slide-images/course.json` })).statusCode).toBe(404);

      const storedImagePath = path.join(root, "knowledge", course, "slide-images", key);
      await writeFile(storedImagePath, Buffer.concat([png, Buffer.from("tampered")]));
      expect((await app.inject({ method: "GET", url: `${url}/slide-images/${key}`, headers: { "if-none-match": `"${key}"` } })).statusCode).toBe(404);
      await writeFile(storedImagePath, png);
      expect((await app.inject({ method: "GET", url: `${url}/slide-images/${key}` })).statusCode).toBe(200);

      expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(204);
      expect((await app.inject({ method: "GET", url: `${url}/slide-images/${key}`, headers: { "if-none-match": `"${key}"` } })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("converts PDF and DOCX grading sessions in-process, stores documentMeta, and renders PDF pages", async () => {
    const root = await tempDir("local-conv-client-");
    const { rubrics, assignment, frozen } = await freezeDeductiveRubric(root, {
      title: "本地引擎测试",
      id: "r1",
      deduction: 10,
    });
    const sessions = new GradingSessionService(root, rubrics);
    const client = new LocalDocumentConversionClient();
    const converter = new SubmissionConversionService(sessions, client);

    try {
      const pdfSession = await sessions.createSession({
        assignmentId: assignment.id,
        rubricVersion: frozen.version,
        studentName: "张晓明",
        studentNumber: "20260001",
        originalPath: path.join(FIXTURE_DIR, "20260001_张晓明_生成式AI生活助手报告.pdf"),
        originalFilename: "20260001_张晓明_生成式AI生活助手报告.pdf",
        autoStartAfterConversion: false,
      });
      await converter.process(pdfSession.id);

      const readyPdf = await sessions.getSession(pdfSession.id);
      expect(readyPdf.conversionStatus).toBe("ready");
      const lockedPdf = await sessions.getLockedSubmission(pdfSession.id);
      expect(lockedPdf.originalExtension).toBe(".pdf");
      expect(lockedPdf.pageCount).toBe(3);
      const renderedPng = await sessions.renderSubmissionPdfPage(pdfSession.id, 1);
      expect(Array.from(renderedPng.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

      const docxPath = path.join(root, "sample.docx");
      await writeFile(
        docxPath,
        zipSync({
          "[Content_Types].xml": strToU8("<Types/>"),
          "word/document.xml": strToU8(`<w:document><w:body><w:p><w:r><w:t>Word 内容</w:t></w:r></w:p></w:body></w:document>`),
        }),
      );
      const docxSession = await sessions.createSession({
        assignmentId: assignment.id,
        rubricVersion: frozen.version,
        studentName: "李华",
        studentNumber: "20260002",
        originalPath: docxPath,
        originalFilename: "20260002_李华_报告.docx",
        autoStartAfterConversion: false,
      });
      await converter.process(docxSession.id);
      expect((await sessions.getSession(docxSession.id)).conversionStatus).toBe("ready");
      expect(await sessions.readSubmission(docxSession.id)).toContain("Word 内容");
    } finally {
      sessions.close();
    }
  });

  it("converts digital PDFs and rejects pure scanned PDFs cleanly in knowledge convert-documents", async () => {
    const root = await tempDir("local-conv-knowledge-");
    const app = await createServer({
      workspaceRoot: root,
      conversionClient: new LocalDocumentConversionClient(),
    });
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "本地解析课程" } })).json() as { id: string };
      const digitalPdf = await readFile(path.join(FIXTURE_DIR, "20260001_张晓明_生成式AI生活助手报告.pdf"));
      const boundary1 = "----vitest-digital-pdf";
      const okRes = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/convert-documents`,
        headers: { "content-type": `multipart/form-data; boundary=${boundary1}` },
        payload: Buffer.concat([
          Buffer.from(`--${boundary1}\r\nContent-Disposition: form-data; name="files"; filename="lecture.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
          digitalPdf,
          Buffer.from(`\r\n--${boundary1}--\r\n`),
        ]),
      });
      expect(okRes.statusCode, okRes.body).toBe(200);
      expect((okRes.json() as { files: Array<{ content: string }> }).files[0]!.content).toContain("生活助手的设计与实现报告");
      const pages = okRes.json().files[0].content.split(/^## 第 \d+ 页$/m) as string[];
      expect(pages[2]).toContain("| 场景 | 主要输入 | 主要结果 | 风险控制 |\n| --- | --- | --- | --- |");
      expect(pages[2]!.match(/^\|.*\|$/gm)).toHaveLength(5);
      expect(pages[1]! + pages[3]!).not.toMatch(/^\|.*\|$/m);

      const boundary2 = "----vitest-scanned-pdf";
      const scannedRes = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/convert-documents`,
        headers: { "content-type": `multipart/form-data; boundary=${boundary2}` },
        payload: Buffer.concat([
          Buffer.from(`--${boundary2}\r\nContent-Disposition: form-data; name="files"; filename="changed-scanned.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
          buildBlankPdfBytes(),
          Buffer.from(`\r\n--${boundary2}--\r\n`),
        ]),
      });
      expect(scannedRes.statusCode).toBe(422);
      expect(scannedRes.json()).toMatchObject({
        code: "KNOWLEDGE_SCANNED_PDF_UNSUPPORTED",
        message: expect.stringContaining("纯扫描版 PDF"),
      });
    } finally {
      await app.close();
    }
  });

  it("converts a 0-text raster scanned PDF in grading API under concurrent polling without RESULT_REJECTED", async () => {
    const root = await tempDir("local-conv-scanned-grading-");
    const app = await createServer({
      workspaceRoot: root,
      conversionClient: new LocalDocumentConversionClient(),
      submissionConversionOptions: { pollIntervalMs: 5 },
    });
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "扫描件批改课" } })).json() as { id: string };
      const assignmentRes = await app.inject({
        method: "POST",
        url: "/api/rubrics/assignments",
        payload: { courseId: course.id, title: "实验报告", totalScore: 100, requirements: "评分", sources: [] },
      });
      expect(assignmentRes.statusCode, assignmentRes.body).toBe(201);
      const assignment = assignmentRes.json() as { id: string };
      expect((await app.inject({ method: "PUT", url: `/api/rubrics/assignments/${assignment.id}/mode`, payload: { mode: "deductive" } })).statusCode).toBe(200);
      expect((await app.inject({
        method: "PUT",
        url: `/api/rubrics/assignments/${assignment.id}/draft`,
        payload: {
          expectedVersion: 0,
          rubric: {
            schemaVersion: "1.0",
            mode: "deductive",
            totalScore: 100,
            overlapGroups: [],
            rules: [{ id: "r1", name: "缺失", condition: "缺失", deduction: 10, maxDeduction: 10, occurrence: "once", evidenceRequired: true }],
          },
        },
      })).statusCode).toBe(200);
      expect((await app.inject({
        method: "POST",
        url: `/api/rubrics/assignments/${assignment.id}/freeze`,
        payload: { expectedVersion: 1, acknowledgedWarningCodes: [] },
      })).statusCode).toBe(201);

      const boundary = "----vitest-scanned-grading";
      const scannedPdf = buildRasterImageOnlyPdfBytes();
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="assignmentId"\r\n\r\n${assignment.id}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="rubricVersion"\r\n\r\n1\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="studentName"\r\n\r\n李四\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="studentNumber"\r\n\r\n20260088\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="submissionTitle"\r\n\r\n扫描实验报告\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="scanned_no_text.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
        ),
        scannedPdf,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const createRes = await app.inject({
        method: "POST",
        url: "/api/grading/sessions",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        payload,
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const sessionId = (createRes.json() as { id: string }).id;

      // Immediately issue concurrent session detail and original file reads while async conversion completes.
      let detail: Record<string, any> | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const [sessionRes, originalRes] = await Promise.all([
          app.inject({ method: "GET", url: `/api/grading/sessions/${sessionId}` }),
          app.inject({ method: "GET", url: `/api/grading/sessions/${sessionId}/original?inline=1` }),
        ]);
        expect(sessionRes.statusCode).toBe(200);
        expect(originalRes.statusCode).toBe(200);
        detail = sessionRes.json<Record<string, any>>();
        if (["ready", "conversion_failed", "result_rejected"].includes(detail.conversionStatus)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(detail?.conversionStatus).toBe("ready");
      expect(detail?.submission?.markdown).toContain("render_document_page");
    } finally {
      await app.close();
    }
  });
});
