import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import * as mupdf from "mupdf";
import { afterEach, describe, expect, it } from "vitest";
import { buildGraderSystemPrompt, buildSubmissionNamingPrompt, createPiAssignmentGrader } from "../src/agents/assignment-grader/agent.js";
import { GradingResultService } from "../src/services/grading-result-service.js";
import { GradingSessionService } from "../src/services/grading-session-service.js";
import { LocalDocumentConversionClient } from "../src/services/local-conversion-client.js";
import { RubricService } from "../src/services/rubric-service.js";
import { SubmissionConversionService } from "../src/services/submission-conversion-service.js";

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "assignment-grader-"));
  roots.push(root);
  const rubrics = new RubricService(root);
  const assignment = await rubrics.createAssignment({ courseId: "11111111-1111-4111-8111-111111111111", title: "报告", totalScore: 100, requirements: "评分", sources: [] });
  await rubrics.selectMode(assignment.id, "deductive");
  await rubrics.createDraft(assignment.id, { schemaVersion: "1.0", mode: "deductive", totalScore: 100, overlapGroups: [], rules: [{ id: "missing", name: "缺失", condition: "缺失", deduction: 20, maxDeduction: 20, occurrence: "once", evidenceRequired: true }] });
  const frozen = await rubrics.freeze(assignment.id, 1, []);
  const source = path.join(root, "report.md");
  await writeFile(source, "# 报告\n\n内容完整\n\n![图表](assets/chart.png)\n", "utf8");
  const sessions = new GradingSessionService(root, rubrics);
  const session = await sessions.createSession({ assignmentId: assignment.id, rubricVersion: 1, studentName: "张晓明", studentNumber: "20260001", originalPath: source, originalFilename: "report.md", autoStartAfterConversion: false, revisionAssets: [{ path: "assets/chart.png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }] });
  await sessions.lockSubmissionForGrading(session.id);
  const results = new GradingResultService(root, sessions, rubrics);
  const knowledge = { listDirectory: async () => [], search: async () => [], readLines: async () => ({ path: "course.md", startLine: 1, endLine: 1, content: "course" }) };
  return { root, sessions, results, rubrics, frozen, session, knowledge };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const gradingDraft = {
  schemaVersion: "1.0", mode: "deductive",
  deductions: [{ ruleId: "missing", triggered: false, deduction: 0, reason: "内容完整", evidence: [{ kind: "text", path: "submission-v1.md", heading: "报告", startLine: 1, endLine: 3, quote: "内容完整" }], confidence: 0.9 }],
  strengths: ["内容完整"], improvements: [], warnings: [],
};

describe("assignment grader Agent", () => {
  it("injects the frozen rubric into the system prompt without adding a rubric-read tool", async () => {
    const { frozen, sessions } = await fixture();
    const prompt = buildGraderSystemPrompt(frozen);
    expect(prompt).toContain('"mode":"deductive"');
    expect(prompt).toContain('"id":"missing"');
    expect(prompt).toContain("program code recalculates");
    expect(prompt).toContain("choose a justified step-aligned amount within the allowed interval");
    expect(prompt).toContain("Full credit is exceptional");
    expect(prompt).toContain("Do not turn fixed or per-occurrence rules into ranges");
    expect(prompt).toContain("structured grading argument");
    expect(prompt).toContain("not hidden chain-of-thought");
    expect(prompt).toContain("VISION_MODEL_NOT_CONFIGURED");
    expect(prompt).toContain("render_document_page");
    expect(prompt).toContain("zero embedded images");
    expect(prompt).toContain("evidenceInsufficient");
    expect(prompt).toContain("ask_grading_question");
    expect(prompt).toContain("Teacher-facing options must describe the consequence");
    expect(prompt).toContain("Upload time is not an assignment deadline");
    sessions.close();
  });

  it("switches from primary to vision on the next turn after an image is returned, once per run", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({
      tokensPerSecond: 10_000,
      models: [
        { id: "primary", input: ["text"] },
        { id: "vision", input: ["text", "image"] },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const usedModels: string[] = [];
    faux.setResponses([
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxToolCall("read_submission_image", { path: "assets/chart.png" })], { stopReason: "toolUse" }); },
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxToolCall("read_submission_lines", { path: "submission-v1.md", startLine: 1, endLine: 3 })], { stopReason: "toolUse" }); },
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxToolCall("submit_grading_draft", { expectedVersion: 0, draft: gradingDraft })], { stopReason: "toolUse" }); },
    ]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel("primary")!, visionModel: faux.getModel("vision")!, sessions, results, rubrics, sessionId: session.id, runId: "vision-run", knowledge: knowledge as any });
    await grader.run({ kind: "grade", message: "检查图片" }, (event) => events.push(event));
    expect(usedModels).toEqual(["primary", "vision", "vision"]);
    expect(events.filter((event: any) => event.type === "model_switch")).toEqual([{ type: "model_switch", model: "vision", capability: "vision" }]);
    sessions.close();
  });

  it("resets to primary for every run and does not retry vision failures on primary", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000, models: [{ id: "primary", input: ["text"] }, { id: "vision", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const usedModels: string[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel("primary")!, visionModel: faux.getModel("vision")!, sessions, results, rubrics, sessionId: session.id, runId: "reset-run", knowledge: knowledge as any });
    faux.setResponses([
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxToolCall("read_submission_image", { path: "assets/chart.png" })], { stopReason: "toolUse" }); },
      (_context, _options, _state, model) => { usedModels.push(model.id); throw new Error("vision failed"); },
    ]);
    await expect(grader.run({ kind: "chat", message: "检查图片" })).rejects.toThrow();
    expect(usedModels).toEqual(["primary", "vision"]);

    faux.setResponses([(_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxText("新运行")], { stopReason: "stop" }); }]);
    await expect(grader.run({ kind: "chat", message: "新问题" })).resolves.toEqual({ kind: "reply", reply: "新运行" });
    expect(usedModels).toEqual(["primary", "vision", "primary"]);
    sessions.close();
  });

  it("switches when a successful image read shares a batch with a successful terminal tool", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000, models: [{ id: "primary", input: ["text"] }, { id: "vision", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const usedModels: string[] = [];
    faux.setResponses([
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([
        fauxToolCall("read_submission_image", { path: "assets/chart.png" }),
        fauxToolCall("ask_grading_question", { question: "请确认图表含义" }),
      ], { stopReason: "toolUse" }); },
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxText("已提问")], { stopReason: "stop" }); },
    ]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel("primary")!, visionModel: faux.getModel("vision")!, sessions, results, rubrics, sessionId: session.id, runId: "terminal-image", knowledge: knowledge as any });
    await expect(grader.run({ kind: "grade", message: "检查图片" }, (event) => events.push(event))).resolves.toMatchObject({ kind: "question" });
    expect(events.filter((event: any) => event.type === "model_switch")).toEqual([{ type: "model_switch", model: "vision", capability: "vision" }]);
    expect(usedModels).toEqual(["primary", "vision"]);
    sessions.close();
  });

  it("does not announce a vision switch for a terminal-only batch", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000, models: [{ id: "primary", input: ["text"] }, { id: "vision", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_grading_question", { question: "请补充说明" })], { stopReason: "toolUse" })]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel("primary")!, visionModel: faux.getModel("vision")!, sessions, results, rubrics, sessionId: session.id, runId: "terminal-only", knowledge: knowledge as any });
    await expect(grader.run({ kind: "grade", message: "开始" }, (event) => events.push(event))).resolves.toMatchObject({ kind: "question" });
    expect(events).not.toContainEqual(expect.objectContaining({ type: "model_switch" }));
    sessions.close();
  });

  it("switches after a successful image read when a terminal tool in the same turn fails", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000, models: [{ id: "primary", input: ["text"] }, { id: "vision", input: ["text", "image"] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const usedModels: string[] = [];
    faux.setResponses([
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([
        fauxToolCall("read_submission_image", { path: "assets/chart.png" }),
        fauxToolCall("submit_grading_draft", { expectedVersion: 99, draft: {} }),
      ], { stopReason: "toolUse" }); },
      (_context, _options, _state, model) => { usedModels.push(model.id); return fauxAssistantMessage([fauxToolCall("ask_grading_question", { question: "请确认图表内容" })], { stopReason: "toolUse" }); },
    ]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel("primary")!, visionModel: faux.getModel("vision")!, sessions, results, rubrics, sessionId: session.id, runId: "failed-terminal", knowledge: knowledge as any });
    await expect(grader.run({ kind: "grade", message: "检查图片" }, (event) => events.push(event))).resolves.toMatchObject({ kind: "question" });
    expect(usedModels).toEqual(["primary", "vision"]);
    expect(events.filter((event: any) => event.type === "model_switch")).toHaveLength(1);
    sessions.close();
  });

  it("keeps image bytes away from the primary model and emits no switch without available vision credentials", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000, models: [{ id: "primary", input: ["text"] }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (context) => {
        expect(JSON.stringify(context.messages)).not.toContain("AQID");
        return fauxAssistantMessage([fauxToolCall("read_submission_image", { path: "assets/chart.png" })], { stopReason: "toolUse" });
      },
      (context) => {
        expect(JSON.stringify(context.messages)).toContain("VISION_MODEL_NOT_CONFIGURED");
        expect(JSON.stringify(context.messages)).not.toContain("AQID");
        return fauxAssistantMessage([fauxToolCall("ask_grading_question", { question: "请提供图表文字说明" })], { stopReason: "toolUse" });
      },
    ]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel("primary")!, sessions, results, rubrics, sessionId: session.id, runId: "missing-vision-key", knowledge: knowledge as any });
    await expect(grader.run({ kind: "grade", message: "检查图片" }, (event) => events.push(event))).resolves.toMatchObject({ kind: "question" });
    expect(events).not.toContainEqual(expect.objectContaining({ type: "model_switch" }));
    sessions.close();
  });

  it("submits a validated grading draft and streams only safe process/tool events", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxText("I will inspect the report."), fauxToolCall("read_submission_lines", { path: "submission-v1.md", startLine: 1, endLine: 3 })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("submit_grading_draft", { expectedVersion: 0, draft: gradingDraft })], { stopReason: "toolUse" }),
    ]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel(), sessions, results, rubrics, sessionId: session.id, runId: "run-1", knowledge: knowledge as any });
    const outcome = await grader.run({ kind: "grade", message: "开始批改" }, (event) => events.push(event));
    expect(outcome).toMatchObject({ kind: "draft", draft: { version: 1 } });
    expect(events).toContainEqual(expect.objectContaining({ type: "process_delta", delta: expect.stringContaining("正在分析") }));
    expect(events).toContainEqual(expect.objectContaining({ type: "tool_start", name: "read_submission_lines", label: "阅读作业内容" }));
    expect(JSON.stringify(events)).not.toContain("内容完整");
    expect(JSON.stringify(events)).not.toContain("submission-v1.md");
    sessions.close();
  });

  it("allows a conversational teacher reply without changing the draft", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage([fauxText("该项未扣分，因为正文已经提供了对应内容。")], { stopReason: "stop" })]);
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel(), sessions, results, rubrics, sessionId: session.id, runId: "run-2", knowledge: knowledge as any });
    await expect(grader.run({ kind: "chat", message: "为什么没有扣分？" })).resolves.toEqual({ kind: "reply", reply: "该项未扣分，因为正文已经提供了对应内容。" });
    expect(await results.readDraft(session.id)).toBeUndefined();
    sessions.close();
  });

  it("requires the naming tool and prefers a body title over the original filename", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    expect(buildSubmissionNamingPrompt()).toContain("document body wins");
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("list_submission_files", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read_submission_lines", { path: "submission-v1.md", startLine: 1, endLine: 3 })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("set_submission_title", { title: "报告" })], { stopReason: "toolUse" }),
    ]);
    const grader = createPiAssignmentGrader({ models, primaryModel: faux.getModel(), sessions, results, rubrics, sessionId: session.id, runId: "name-1", knowledge: knowledge as any });
    await expect(grader.run({ kind: "name", message: "识别作业名称" })).resolves.toEqual({ kind: "title", title: "报告" });
    expect(await sessions.getSession(session.id)).toMatchObject({ submissionTitle: "报告", submissionTitleStatus: "resolved" });
    sessions.close();
  });

  it("allows naming to inspect a direct image submission with the vision model", async () => {
    const { sessions, results, rubrics, session, knowledge } = await fixture();
    expect(buildSubmissionNamingPrompt()).toContain("read_submission_image");
    const faux = fauxProvider({
      tokensPerSecond: 10_000,
      models: [
        { id: "primary", input: ["text"] },
        { id: "vision", input: ["text", "image"] },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const usedModels: string[] = [];
    faux.setResponses([
      (_context, _options, _state, model) => {
        usedModels.push(model.id);
        return fauxAssistantMessage([fauxToolCall("read_submission_image", { path: "assets/chart.png" })], { stopReason: "toolUse" });
      },
      (_context, _options, _state, model) => {
        usedModels.push(model.id);
        return fauxAssistantMessage([fauxToolCall("set_submission_title", { title: "系统架构图作业" })], { stopReason: "toolUse" });
      },
    ]);
    const grader = createPiAssignmentGrader({
      models,
      primaryModel: faux.getModel("primary")!,
      visionModel: faux.getModel("vision")!,
      sessions,
      results,
      rubrics,
      sessionId: session.id,
      runId: "name-vision",
      knowledge: knowledge as any,
    });
    await expect(grader.run({ kind: "name", message: "识别作业名称" })).resolves.toEqual({ kind: "title", title: "系统架构图作业" });
    expect(usedModels).toEqual(["primary", "vision"]);
    sessions.close();
  });

  it("switches to vision when render_document_page returns a rendered PDF page", async () => {
    const { sessions, results, rubrics, frozen, knowledge } = await fixture();
    const assignmentId = (await rubrics.listAssignments())[0]!.id;
    const pdfSession = await sessions.createSession({
      assignmentId,
      rubricVersion: frozen.version,
      studentName: "李华",
      studentNumber: "20260002",
      originalPath: path.resolve("tests/fixtures/single-grading/ai-life-report/20260001_张晓明_生成式AI生活助手报告.pdf"),
      originalFilename: "20260001_张晓明_生成式AI生活助手报告.pdf",
      autoStartAfterConversion: false,
      converterAvailable: true,
    });
    await sessions.completeConversion(pdfSession.id, {
      markdown: "## 第 1 页\n\n（扫描页占位）\n",
      assets: [],
      documentMeta: { format: "pdf", pageCount: 3, perPageChars: [0, 0, 0], lowTextPages: [1, 2, 3] },
    });
    await sessions.lockSubmissionForGrading(pdfSession.id);

    const faux = fauxProvider({
      tokensPerSecond: 10_000,
      models: [
        { id: "primary", input: ["text"] },
        { id: "vision", input: ["text", "image"] },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const usedModels: string[] = [];
    faux.setResponses([
      (_context, _options, _state, model) => {
        usedModels.push(model.id);
        return fauxAssistantMessage([fauxToolCall("render_document_page", { page: 1 })], { stopReason: "toolUse" });
      },
      (_context, _options, _state, model) => {
        usedModels.push(model.id);
        return fauxAssistantMessage([fauxToolCall("set_submission_title", { title: "生成式 AI 生活助手报告" })], { stopReason: "toolUse" });
      },
    ]);
    const events: unknown[] = [];
    const grader = createPiAssignmentGrader({
      models,
      primaryModel: faux.getModel("primary")!,
      visionModel: faux.getModel("vision")!,
      sessions,
      results,
      rubrics,
      sessionId: pdfSession.id,
      runId: "name-pdf-vision",
      knowledge: knowledge as any,
    });
    await expect(grader.run({ kind: "name", message: "识别作业名称" }, (event) => events.push(event))).resolves.toEqual({ kind: "title", title: "生成式 AI 生活助手报告" });
    expect(usedModels).toEqual(["primary", "vision"]);
    expect(events.filter((event: any) => event.type === "model_switch")).toHaveLength(1);
    sessions.close();
  });

  it("converts a 0-text scanned PDF, calls render_document_page with vision, and degrades safely without vision", async () => {
    const { root, sessions, results, rubrics, frozen, knowledge } = await fixture();
    const assignmentId = (await rubrics.listAssignments())[0]!.id;
    const pdfPath = path.join(root, "scanned-zero-text.pdf");
    const png = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 120, 120], false);
    png.clear(245);
    const img = new mupdf.Image(png);
    const pdfDoc = new mupdf.PDFDocument();
    const res = pdfDoc.addObject({ XObject: { Im0: pdfDoc.addImage(img) } });
    const page = pdfDoc.addPage([0, 0, 200, 200], 0, res, "q 200 0 0 200 0 0 cm /Im0 Do Q");
    pdfDoc.insertPage(-1, page);
    await writeFile(pdfPath, pdfDoc.saveToBuffer("").asUint8Array());
    pdfDoc.destroy();
    png.destroy();

    const converter = new SubmissionConversionService(sessions, new LocalDocumentConversionClient());
    const withVision = await sessions.createSession({
      assignmentId,
      rubricVersion: frozen.version,
      studentName: "王扫描",
      studentNumber: "20260101",
      submissionTitle: "扫描作业一",
      originalPath: pdfPath,
      originalFilename: "scanned_zero_text.pdf",
      autoStartAfterConversion: false,
      converterAvailable: true,
    });
    await converter.process(withVision.id);
    expect((await sessions.getSession(withVision.id)).conversionStatus).toBe("ready");
    await sessions.lockSubmissionForGrading(withVision.id);

    const fauxVision = fauxProvider({
      tokensPerSecond: 10_000,
      models: [
        { id: "primary", input: ["text"] },
        { id: "vision", input: ["text", "image"] },
      ],
    });
    const visionModels = createModels();
    visionModels.setProvider(fauxVision.provider);
    const seenLowTextPages: unknown[] = [];
    const usedVisionModels: string[] = [];
    fauxVision.setResponses([
      (_ctx, _opts, _state, model) => {
        usedVisionModels.push(model.id);
        return fauxAssistantMessage([fauxToolCall("list_submission_files", {})], { stopReason: "toolUse" });
      },
      (ctx, _opts, _state, model) => {
        usedVisionModels.push(model.id);
        const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
        seenLowTextPages.push((toolResults.at(-1)?.content?.[0] as { text?: string } | undefined)?.text);
        return fauxAssistantMessage([fauxToolCall("render_document_page", { page: 1 })], { stopReason: "toolUse" });
      },
      (_ctx, _opts, _state, model) => {
        usedVisionModels.push(model.id);
        return fauxAssistantMessage([fauxToolCall("submit_grading_draft", {
          expectedVersion: 0,
          draft: {
            schemaVersion: "1.0",
            mode: "deductive",
            deductions: [{
              ruleId: "missing",
              triggered: false,
              deduction: 0,
              reason: "通过第 1 页原图核验，核心内容完整。",
              evidence: [{ kind: "analysis", observation: "第 1 页图像完整", rubricBasis: "无缺失项", scoreJustification: "不扣分" }],
              confidence: 0.9,
            }],
            strengths: ["图像清晰"],
            improvements: [],
            warnings: [],
          },
        })], { stopReason: "toolUse" });
      },
    ]);
    const visionGrader = createPiAssignmentGrader({
      models: visionModels,
      primaryModel: fauxVision.getModel("primary")!,
      visionModel: fauxVision.getModel("vision")!,
      sessions,
      results,
      rubrics,
      sessionId: withVision.id,
      runId: "grade-scanned-vision",
      knowledge: knowledge as any,
    });
    const visionOutcome = await visionGrader.run({ kind: "grade", message: "请批改扫描作业" });
    expect(visionOutcome.kind).toBe("draft");
    expect(usedVisionModels).toEqual(["primary", "primary", "vision"]);
    expect(String(seenLowTextPages[0])).toContain('"lowTextPages":[1]');

    const withoutVision = await sessions.createSession({
      assignmentId,
      rubricVersion: frozen.version,
      studentName: "赵扫描",
      studentNumber: "20260102",
      submissionTitle: "扫描作业二",
      originalPath: pdfPath,
      originalFilename: "scanned_zero_text_2.pdf",
      autoStartAfterConversion: false,
      converterAvailable: true,
    });
    await converter.process(withoutVision.id);
    await sessions.lockSubmissionForGrading(withoutVision.id);
    const fauxNoVision = fauxProvider({
      tokensPerSecond: 10_000,
      models: [{ id: "primary", input: ["text"] }],
    });
    const noVisionModels = createModels();
    noVisionModels.setProvider(fauxNoVision.provider);
    let renderResultText = "";
    fauxNoVision.setResponses([
      () => fauxAssistantMessage([fauxToolCall("render_document_page", { page: 1 })], { stopReason: "toolUse" }),
      (ctx) => {
        const lastTool = ctx.messages.filter((m) => m.role === "toolResult").at(-1);
        renderResultText = (lastTool?.content?.[0] as { text?: string } | undefined)?.text ?? "";
        return fauxAssistantMessage([fauxToolCall("submit_grading_draft", {
          expectedVersion: 0,
          draft: {
            schemaVersion: "1.0",
            mode: "deductive",
            deductions: [{
              ruleId: "missing",
              triggered: false,
              deduction: 0,
              reason: "未启用视觉模型，无法核验扫描页。",
              evidence: [{ kind: "analysis", observation: "纯扫描页无文字", rubricBasis: "缺少视觉模型", scoreJustification: "标记证据不足待教师复核" }],
              evidenceInsufficient: true,
              confidence: 0.2,
            }],
            strengths: [],
            improvements: ["请教师复核扫描原件"],
            warnings: ["未配置视觉模型"],
          },
        })], { stopReason: "toolUse" });
      },
    ]);
    const noVisionGrader = createPiAssignmentGrader({
      models: noVisionModels,
      primaryModel: fauxNoVision.getModel("primary")!,
      sessions,
      results,
      rubrics,
      sessionId: withoutVision.id,
      runId: "grade-scanned-no-vision",
      knowledge: knowledge as any,
    });
    const noVisionOutcome = await noVisionGrader.run({ kind: "grade", message: "请批改扫描作业" });
    expect(noVisionOutcome.kind).toBe("draft");
    expect(renderResultText).toContain("VISION_MODEL_NOT_CONFIGURED");
    sessions.close();
  });
});
