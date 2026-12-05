import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import * as mupdf from "mupdf";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/api/server.js";
import { GradingSessionService } from "../src/services/grading-session-service.js";
import { LocalDocumentConversionClient } from "../src/services/local-conversion-client.js";
import { RubricService } from "../src/services/rubric-service.js";
import { SubmissionConversionService } from "../src/services/submission-conversion-service.js";

const roots: string[] = [];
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

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("LocalDocumentConversionClient", () => {
  it("converts PDF and DOCX grading sessions in-process, stores documentMeta, and renders PDF pages", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-conv-client-"));
    roots.push(root);
    const rubrics = new RubricService(root);
    const assignment = await rubrics.createAssignment({
      courseId: "11111111-1111-4111-8111-111111111111",
      title: "本地引擎测试",
      totalScore: 100,
      requirements: "评分",
      sources: [],
    });
    await rubrics.selectMode(assignment.id, "deductive");
    await rubrics.createDraft(assignment.id, {
      schemaVersion: "1.0",
      mode: "deductive",
      totalScore: 100,
      overlapGroups: [],
      rules: [{ id: "r1", name: "缺失", condition: "缺失", deduction: 10, maxDeduction: 10, occurrence: "once", evidenceRequired: true }],
    });
    const frozen = await rubrics.freeze(assignment.id, 1, []);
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
    const root = await mkdtemp(path.join(os.tmpdir(), "local-conv-knowledge-"));
    roots.push(root);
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
    const root = await mkdtemp(path.join(os.tmpdir(), "local-conv-scanned-grading-"));
    roots.push(root);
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
