import path from "node:path";
import { z } from "zod";
import { modelApiProtocol, modelRequestUrl } from "../config/model-base-url.js";

const identitySchema = z.object({
  studentName: z.string().trim().min(1).max(120),
  studentNumber: z.string().trim().min(1).max(80),
}).strict();

export type StudentIdentity = z.infer<typeof identitySchema>;

export interface StudentIdentityClient {
  identify(filename: string, bodyExcerpt?: string): Promise<StudentIdentity>;
}

export type StudentIdentityErrorCode =
  | "STUDENT_IDENTITY_FIELDS_REQUIRED"
  | "STUDENT_IDENTITY_NOT_FOUND"
  | "STUDENT_IDENTITY_TIMEOUT"
  | "STUDENT_IDENTITY_REQUEST_FAILED"
  | "STUDENT_IDENTITY_INVALID_JSON";

export class StudentIdentityError extends Error {
  constructor(
    message: string,
    readonly code: StudentIdentityErrorCode = "STUDENT_IDENTITY_NOT_FOUND",
  ) {
    super(message);
    this.name = "StudentIdentityError";
  }
}

export async function resolveStudentIdentity(input: {
  studentName: string;
  studentNumber: string;
  filename: string;
  bodyExcerpt?: string;
  client?: StudentIdentityClient;
}): Promise<StudentIdentity> {
  const studentName = input.studentName.trim();
  const studentNumber = input.studentNumber.trim();
  if (Boolean(studentName) !== Boolean(studentNumber))
    throw new StudentIdentityError(
      "姓名与学号必须同时填写",
      "STUDENT_IDENTITY_FIELDS_REQUIRED",
    );
  if (studentName && studentNumber) return parseIdentity({ studentName, studentNumber });
  const filename = boundedBasename(input.filename);
  const local = parseStandardFilename(filename);
  if (local) return local;
  const excerpt = boundedExcerpt(input.bodyExcerpt);
  if (excerpt) {
    const fromBody = parseBodyIdentity(excerpt);
    if (fromBody) return fromBody;
  }
  if (!input.client)
    throw new StudentIdentityError(
      excerpt ? "无法从文件名或正文提取完整学生身份，请补填姓名和学号" : "无法从标准文件名识别学生，请补填姓名和学号",
      "STUDENT_IDENTITY_NOT_FOUND",
    );
  try {
    return parseIdentity(await input.client.identify(filename, excerpt));
  } catch (error: unknown) {
    if (error instanceof StudentIdentityError) throw error;
    throw new StudentIdentityError(
      "学生身份识别请求失败，请补填姓名和学号后重试",
      "STUDENT_IDENTITY_REQUEST_FAILED",
    );
  }
}

export class OpenAICompatibleStudentIdentityClient implements StudentIdentityClient {
  private readonly apiKey: string;
  private readonly requestUrl: string;
  private readonly useResponses: boolean;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: { apiKey: string; providerId?: string; baseUrl?: string; model?: string; fetchImpl?: typeof fetch; timeoutMs?: number }) {
    if (!options.apiKey.trim()) throw new StudentIdentityError("Student identity model is not configured");
    this.apiKey = options.apiKey;
    const baseUrl = options.baseUrl ?? "https://api.deepseek.com";
    const providerId = options.providerId ?? "deepseek";
    this.requestUrl = modelRequestUrl(baseUrl, providerId);
    this.useResponses = modelApiProtocol(baseUrl, providerId) === "openai-responses";
    this.model = options.model ?? "deepseek-chat";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async identify(filename: string, bodyExcerpt?: string): Promise<StudentIdentity> {
    const excerpt = boundedExcerpt(bodyExcerpt);
    const messages = excerpt
      ? [
          {
            role: "system",
            content:
              "Extract studentName and studentNumber from the filename or report body excerpt. Return only strict JSON with exactly those two string fields. Leave missing fields as empty string without guessing.",
          },
          { role: "user", content: `Filename: ${boundedBasename(filename)}\n\nReport excerpt:\n${excerpt}` },
        ]
      : [
          {
            role: "system",
            content: "Extract studentName and studentNumber from the filename. Return only strict JSON with exactly those two string fields.",
          },
          { role: "user", content: boundedBasename(filename) },
        ];
    let response: Response;
    try {
      response = await this.fetchImpl(this.requestUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(this.useResponses
          ? { model: this.model, input: messages, text: { format: { type: "json_object" } }, store: false }
          : { model: this.model, temperature: 0, response_format: { type: "json_object" }, messages }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error: unknown) {
      const timedOut = error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name);
      throw new StudentIdentityError(
        timedOut
          ? "学生身份识别超时，请补填姓名和学号后重试"
          : "学生身份识别请求失败，请稍后重试或补填姓名和学号",
        timedOut ? "STUDENT_IDENTITY_TIMEOUT" : "STUDENT_IDENTITY_REQUEST_FAILED",
      );
    }
    if (!response.ok)
      throw new StudentIdentityError(
        "学生身份识别请求失败，请稍后重试或补填姓名和学号",
        "STUDENT_IDENTITY_REQUEST_FAILED",
      );
    try {
      const payload: unknown = await response.json();
      const content = this.useResponses
        ? responsesIdentityText(payload)
        : (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new Error("missing content");
      const decoded = JSON.parse(content) as unknown;
      return parseIdentity(decoded);
    } catch (error: unknown) {
      if (error instanceof StudentIdentityError) throw error;
      throw new StudentIdentityError(
        "学生身份识别返回了无效数据，请补填姓名和学号",
        "STUDENT_IDENTITY_INVALID_JSON",
      );
    }
  }
}

/** @deprecated Use OpenAICompatibleStudentIdentityClient. */
export const DeepSeekStudentIdentityClient = OpenAICompatibleStudentIdentityClient;

function responsesIdentityText(payload: unknown): string {
  const response = z.object({
    status: z.literal("completed").optional(),
    output: z.array(z.object({ type: z.string(), content: z.unknown().optional() })),
  }).parse(payload);
  const messages = response.output.filter((item) => item.type === "message");
  if (messages.length !== 1) throw new Error("Expected one identity message");
  const parts = z.array(z.object({ type: z.literal("output_text"), text: z.string() })).min(1).parse(messages[0]!.content);
  return parts.map((part) => part.text).join("");
}

function parseIdentity(value: unknown): StudentIdentity {
  const parsed = identitySchema.safeParse(value);
  if (!parsed.success)
    throw new StudentIdentityError(
      "无法从文件名提取完整学生身份，请补填姓名和学号",
      "STUDENT_IDENTITY_NOT_FOUND",
    );
  return parsed.data;
}

function parseStandardFilename(filename: string): StudentIdentity | undefined {
  const stem = filename.slice(0, filename.length - path.extname(filename).length);
  const match = /^([A-Za-z0-9]{3,80})[_-]([^_-]{1,120})[_-].+$/u.exec(stem);
  if (!match) return undefined;
  return parseIdentity({
    studentNumber: match[1],
    studentName: match[2]?.trim(),
  });
}

export function parseBodyIdentity(bodyExcerpt: string): StudentIdentity | undefined {
  const normalized = bodyExcerpt
    .slice(0, 4000)
    .replace(/\r/g, "")
    .replace(/[*_`]/g, "");
  const nameMatch =
    /(?:^|[\n|])\s*(?:[-•·+]\s*|\d+[.)、]\s*)?(?:学生姓名|姓\s*名|Student\s*Name)\s*(?:[:：|]\s*|\s{2,})([^\n|;；,，]{1,40})/iu.exec(normalized)
    ?? /(?:^|[\n|])\s*(?:[-•·+]\s*|\d+[.)、]\s*)?Name\s*(?:[:：|]\s*|\s{2,})([^\n|;；,，]{1,40})/iu.exec(normalized);
  const numberMatch =
    /(?:^|[\n|])\s*(?:[-•·+]\s*|\d+[.)、]\s*)?(?:学生学号|学\s*号|Student\s*(?:ID|No\.?|Number))\s*(?:[:：|]\s*|\s{2,})([A-Za-z0-9][A-Za-z0-9_-]{2,40})/iu.exec(normalized)
    ?? /(?:^|[\n|])\s*(?:[-•·+]\s*|\d+[.)、]\s*)?ID\s*(?:[:：|]\s*|\s{2,})(\d{5,20})(?=\s*(?:$|[|\n;；,，]))/iu.exec(normalized);
  if (!nameMatch || !numberMatch) return undefined;
  const studentName = cleanBodyField(nameMatch[1] ?? "");
  const studentNumber = cleanBodyField(numberMatch[1] ?? "");
  if (!isPlausibleStudentName(studentName) || !isPlausibleStudentNumber(studentNumber)) {
    return undefined;
  }
  return parseIdentity({ studentName, studentNumber });
}

function cleanBodyField(value: string): string {
  return value
    .replace(/\s*(?:学\s*号|姓\s*名|班\s*级|专\s*业|学\s*院|日\s*期|成\s*绩).*$/iu, "")
    .replace(/^[:：|\-\s]+|[:：|\s]+$/g, "")
    .trim();
}

function isPlausibleStudentName(value: string): boolean {
  if (!value || value.length > 30) return false;
  if (/^(?:无|未填|待填|空|n\/a|none|null|xxx+|[-—]+|姓名|学生姓名|学号)$/iu.test(value)) return false;
  if (/^\d+$/.test(value)) return false;
  return true;
}

function isPlausibleStudentNumber(value: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,40}$/.test(value)) return false;
  return /\d/.test(value);
}

function boundedExcerpt(bodyExcerpt?: string): string | undefined {
  if (typeof bodyExcerpt !== "string") return undefined;
  const cleaned = bodyExcerpt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 3000);
}

function boundedBasename(filename: string): string {
  const basename = path.win32.basename(filename.trim()).replace(/[\u0000-\u001f]/g, "");
  if (!basename) throw new StudentIdentityError("Filename is required for identity inference");
  if (basename.length <= 200) return basename;
  const extension = path.extname(basename).slice(0, 16);
  return `${basename.slice(0, 200 - extension.length)}${extension}`;
}
