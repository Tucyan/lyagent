import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/api/server.js";
import { GradingSessionService } from "../src/services/grading-session-service.js";
import { LocalDocumentConversionClient } from "../src/services/local-conversion-client.js";
import { RubricService } from "../src/services/rubric-service.js";
import { SubmissionConversionService } from "../src/services/submission-conversion-service.js";

const roots: string[] = [];
const FIXTURE_DIR = path.resolve("tests/fixtures/single-grading/ai-life-report");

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
          Buffer.from(`--${boundary2}\r\nContent-Disposition: form-data; name="files"; filename="scanned.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
          buildBlankPdfBytes(),
          Buffer.from(`\r\n--${boundary2}--\r\n`),
        ]),
      });
      expect(scannedRes.statusCode).toBe(422);
      expect(scannedRes.json()).toMatchObject({ message: expect.stringContaining("纯扫描版 PDF") });
    } finally {
      await app.close();
    }
  });
});
