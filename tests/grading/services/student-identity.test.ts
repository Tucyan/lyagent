import { describe, expect, it, vi } from "vitest";
import {
  DeepSeekStudentIdentityClient,
  OpenAICompatibleStudentIdentityClient,
  StudentIdentityError,
  parseBodyIdentity,
  resolveStudentIdentity,
  type StudentIdentityClient,
} from "../../../src/services/student-identity-service.js";

describe("student identity resolution", () => {
  it.each([
    ["openai", "/v1/chat/completions/", "/v1/chat/completions"],
    ["qwen-openai", "/compatible/v1/", "/compatible/v1/chat/completions"],
    ["openai", "/v1/", "/v1/responses"],
  ])("uses the configured %s protocol for %s without duplicating paths", async (providerId, path, target) => {
    const identity = { studentName: "张晓明", studentNumber: "20260001" };
    const text = JSON.stringify(identity);
    const responses = target.endsWith("/responses");
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(responses
      ? { output: [{ type: "reasoning" }, { type: "message", role: "assistant", content: [{ type: "output_text", text }] }] }
      : { choices: [{ message: { content: text } }] }));
    const client = new OpenAICompatibleStudentIdentityClient({ apiKey: "secret", providerId, baseUrl: "https://example.invalid" + path, fetchImpl });
    await expect(client.identify("demo.md", "摘要")).resolves.toEqual(identity);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://example.invalid" + target);
    const body = JSON.parse(String(init!.body));
    expect(body[responses ? "input" : "messages"].at(-1).content).toContain("摘要");
    expect(body[responses ? "messages" : "input"]).toBeUndefined();
    if (responses) expect(body.store).toBe(false);
  });

  it("rejects incomplete Responses output even if it contains parseable identity data", async () => {
    const client = new OpenAICompatibleStudentIdentityClient({
      apiKey: "secret", providerId: "openai", baseUrl: "https://example.invalid/v1",
      fetchImpl: async () => Response.json({ status: "incomplete", output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: '{"studentName":"示例","studentNumber":"123"}' }] },
      ] }),
    });
    await expect(client.identify("demo.md")).rejects.toMatchObject({ code: "STUDENT_IDENTITY_INVALID_JSON" });
  });

  it("uses complete manual identity without calling AI", async () => {
    const client: StudentIdentityClient = { identify: vi.fn() };
    await expect(resolveStudentIdentity({ studentName: " 张晓明 ", studentNumber: " 20260001 ", filename: "ignored.docx", client })).resolves.toEqual({ studentName: "张晓明", studentNumber: "20260001" });
    expect(client.identify).not.toHaveBeenCalled();
  });

  it("rejects a partial manual identity without calling AI", async () => {
    const client: StudentIdentityClient = { identify: vi.fn() };
    await expect(resolveStudentIdentity({ studentName: "张晓明", studentNumber: "", filename: "ignored.docx", client })).rejects.toMatchObject({
      code: "STUDENT_IDENTITY_FIELDS_REQUIRED",
    });
    expect(client.identify).not.toHaveBeenCalled();
  });

  it("parses a standard filename locally before calling AI", async () => {
    const client: StudentIdentityClient = { identify: vi.fn() };
    await expect(resolveStudentIdentity({
      studentName: "",
      studentNumber: "",
      filename: "20260001_张晓明_生成式AI生活助手报告.md",
      client,
    })).resolves.toEqual({ studentName: "张晓明", studentNumber: "20260001" });
    expect(client.identify).not.toHaveBeenCalled();
  });

  it("sends only a bounded basename to AI when both fields are empty", async () => {
    const client: StudentIdentityClient = { identify: vi.fn(async () => ({ studentName: "张晓明", studentNumber: "20260001" })) };
    await expect(resolveStudentIdentity({ studentName: "", studentNumber: "", filename: `C:\\secret\\${"x".repeat(300)}_报告.docx`, client })).resolves.toEqual({ studentName: "张晓明", studentNumber: "20260001" });
    const sent = vi.mocked(client.identify).mock.calls[0]![0];
    expect(sent).not.toContain("secret");
    expect(sent.endsWith(".docx")).toBe(true);
    expect(sent.length).toBeLessThanOrEqual(200);
  });

  it("rejects incomplete AI output", async () => {
    const client: StudentIdentityClient = { identify: vi.fn(async () => ({ studentName: "张晓明", studentNumber: "" })) };
    await expect(resolveStudentIdentity({ studentName: "", studentNumber: "", filename: "report.docx", client })).rejects.toBeInstanceOf(StudentIdentityError);
  });

  it("validates strict JSON from the direct OpenAI-compatible client", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"studentName":"张晓明","studentNumber":"20260001"}' } }] }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new DeepSeekStudentIdentityClient({ apiKey: "secret", fetchImpl });
    await expect(client.identify("20260001_张晓明_报告.docx")).resolves.toEqual({ studentName: "张晓明", studentNumber: "20260001" });
    const request = JSON.parse(fetchImpl.mock.calls[0]![1]!.body as string);
    expect(request.messages.at(-1).content).toBe("20260001_张晓明_报告.docx");
    expect(JSON.stringify(request)).not.toContain("student report body");
  });

  it("rejects non-JSON provider output", async () => {
    const client = new DeepSeekStudentIdentityClient({ apiKey: "secret", fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: "张晓明 20260001" } }] }), { status: 200 }) });
    await expect(client.identify("report.docx")).rejects.toMatchObject({
      code: "STUDENT_IDENTITY_INVALID_JSON",
    });
  });

  it("returns stable codes for model timeout and non-extractable identity", async () => {
    const timeout = new DeepSeekStudentIdentityClient({
      apiKey: "secret",
      fetchImpl: async () => { throw new DOMException("timed out", "TimeoutError"); },
    });
    await expect(timeout.identify("report.docx")).rejects.toMatchObject({
      code: "STUDENT_IDENTITY_TIMEOUT",
    });

    const client: StudentIdentityClient = {
      identify: vi.fn(async () => { throw new StudentIdentityError("cannot extract", "STUDENT_IDENTITY_NOT_FOUND"); }),
    };
    await expect(resolveStudentIdentity({
      studentName: "",
      studentNumber: "",
      filename: "report.docx",
      client,
    })).rejects.toMatchObject({ code: "STUDENT_IDENTITY_NOT_FOUND" });
  });

  it("extracts student identity from body headings or markdown tables before falling back to AI", async () => {
    const client: StudentIdentityClient = { identify: vi.fn() };
    await expect(resolveStudentIdentity({
      studentName: "",
      studentNumber: "",
      filename: "实验报告.md",
      bodyExcerpt: "# 实验报告\n\n- **姓名**：李四\n- **学号**：20240108\n\n正文开始。",
      client,
    })).resolves.toEqual({ studentName: "李四", studentNumber: "20240108" });
    expect(client.identify).not.toHaveBeenCalled();

    expect(parseBodyIdentity("| 项目 | 内容 |\n| --- | --- |\n| 学号 | S2024999 |\n| 姓名 | 王五 |")).toEqual({
      studentName: "王五",
      studentNumber: "S2024999",
    });
    expect(parseBodyIdentity("ID: GROUP-888\n姓名：张三\n学号：2026345678\n")).toEqual({
      studentName: "张三",
      studentNumber: "2026345678",
    });
    expect(parseBodyIdentity("ID: GROUP-888\n姓名：张三\n")).toBeUndefined();
    expect(parseBodyIdentity("姓名：无\n学号：待填")).toBeUndefined();
  });

  it("includes bounded body excerpt in AI identification when body regex does not match", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"studentName":"赵六","studentNumber":"20250077"}' } }],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new DeepSeekStudentIdentityClient({ apiKey: "secret", fetchImpl });
    await expect(resolveStudentIdentity({
      studentName: "",
      studentNumber: "",
      filename: "实验报告.docx",
      bodyExcerpt: "本实验报告作者为赵六，编号20250077。",
      client,
    })).resolves.toEqual({ studentName: "赵六", studentNumber: "20250077" });
    const request = JSON.parse(fetchImpl.mock.calls[0]![1]!.body as string);
    expect(request.messages.at(-1).content).toContain("实验报告.docx");
    expect(request.messages.at(-1).content).toContain("作者为赵六");
  });
});
