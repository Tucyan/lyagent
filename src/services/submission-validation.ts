import { createHash } from "node:crypto";
import path from "node:path";
import { Unzip } from "fflate";
import { GradingSessionError, SubmissionAssetError, SubmissionContentMismatchError } from "./grading-session-model.js";

export const supportedExtensions = new Set([
  ".pdf",
  ".docx",
  ".pptx",
  ".png",
  ".jpg",
  ".jpeg",
  ".md",
  ".txt",
]);
const directImageExtensions = new Set([".png", ".jpg", ".jpeg"]);
export const submissionAssetExtensions = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
]);

export function isDirectImageExtension(extension: string): boolean {
  return directImageExtensions.has(extension.toLowerCase());
}

export function buildDirectImageSubmission(
  extension: string,
  bytes: Uint8Array,
): { markdown: string; assets: Array<{ path: string; bytes: Uint8Array }> } {
  const normalizedExt = extension.toLowerCase();
  const assetPath = `assets/original${normalizedExt}`;
  return {
    markdown: `![学生原始提交图片](${assetPath})\n`,
    assets: [{ path: assetPath, bytes }],
  };
}
const maxSubmissionAssets = 100;
const maxSubmissionAssetBytes = 10 * 1024 * 1024;
const maxSubmissionAssetTotalBytes = 50 * 1024 * 1024;

export function validateMarkdown(
  markdown: string,
  allowedAssets: string[] = [],
): void {
  if (!markdown.trim() || Buffer.byteLength(markdown) > 10 * 1024 * 1024)
    throw new GradingSessionError("Converted Markdown is empty or too large");
  const htmlForValidation = decodeNumericHtmlEntities(markdown);
  if (
    /<\s*\/?\s*(?:svg|image|object|embed|iframe|video|audio|source|script|link|base|track|portal)\b/i
      .test(htmlForValidation)
  )
    throw new GradingSessionError(
      "Markdown contains resource-bearing raw HTML",
    );
  const unsafeLink = /!?(?:\[[^\]]*\])\((?<target>[^)]+)\)/g;
  for (const match of markdown.matchAll(unsafeLink)) {
    const target = match.groups?.target?.trim() ?? "";
    if (
      target.startsWith("/") ||
      target.startsWith("\\") ||
      /^[A-Za-z]:/.test(target) ||
      target.split(/[\\/]/).includes("..")
    ) {
      throw new GradingSessionError(
        "Markdown contains an unsafe cross-directory reference",
      );
    }
  }
  if (/!\[[^\]]*\]\[[^\]]*\]|<\s*img\b/i.test(markdown))
    throw new GradingSessionError(
      "Markdown images must use controlled inline asset references",
    );
  for (const match of markdown.matchAll(
    /!\[[^\]]*\]\((?<target>[^)\s]+)(?:\s+["'][^"']*["'])?\)/g,
  )) {
    const target = match.groups?.target ?? "";
    if (!allowedAssets.includes(target))
      throw new SubmissionAssetError(
        "SUBMISSION_ASSET_MISSING",
        "Markdown 图片引用的附件不存在",
        target,
      );
  }
}

export function validateSubmissionAssets(
  assets: Array<{ path: string; bytes: Uint8Array }>,
): void {
  if (assets.length > maxSubmissionAssets)
    throw new SubmissionAssetError(
      "SUBMISSION_ASSET_COUNT_EXCEEDED",
      `附件数量不能超过 ${maxSubmissionAssets} 个`,
    );
  let totalBytes = 0;
  const seen = new Set<string>();
  for (const asset of assets) {
    validateSubmissionAssetPath(asset.path);
    if (seen.has(asset.path))
      throw new SubmissionAssetError(
        "SUBMISSION_ASSET_DUPLICATE_PATH",
        "附件清单包含重复路径",
        asset.path,
      );
    seen.add(asset.path);
    if (asset.bytes.byteLength > maxSubmissionAssetBytes)
      throw new SubmissionAssetError(
        "SUBMISSION_ASSET_TOO_LARGE",
        "单个附件不能超过 10 MiB",
        asset.path,
      );
    totalBytes += asset.bytes.byteLength;
    if (totalBytes > maxSubmissionAssetTotalBytes)
      throw new SubmissionAssetError(
        "SUBMISSION_ASSET_TOTAL_TOO_LARGE",
        "附件总量不能超过 50 MiB",
      );
    validateSubmissionAssetSignature(asset.path, asset.bytes);
  }
}

export function referencedMarkdownAssetPaths(markdown: string): string[] {
  const paths: string[] = [];
  for (const match of markdown.matchAll(
    /!\[[^\]]*\]\((?<target>[^)\s]+)(?:\s+["'][^"']*["'])?\)/g,
  )) {
    const target = match.groups?.target ?? "";
    if (target.startsWith("assets/") && !paths.includes(target)) paths.push(target);
  }
  return paths;
}

export function validateSubmissionAssetPath(assetPath: string): void {
  if (
    typeof assetPath !== "string" ||
    assetPath.length > 240 ||
    assetPath.includes("\\") ||
    path.posix.isAbsolute(assetPath) ||
    path.win32.isAbsolute(assetPath)
  )
    throw new SubmissionAssetError(
      "SUBMISSION_ASSET_PATH_INVALID",
      "附件路径必须是 assets/ 下的安全相对路径",
      String(assetPath),
    );
  const segments = assetPath.split("/");
  if (
    segments.length < 2 ||
    segments[0] !== "assets" ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes(":"),
    )
  )
    throw new SubmissionAssetError(
      "SUBMISSION_ASSET_PATH_INVALID",
      "附件路径必须是 assets/ 下的安全相对路径",
      assetPath,
    );
  const extension = path.posix.extname(assetPath).toLowerCase();
  if (!submissionAssetExtensions.has(extension))
    throw new SubmissionAssetError(
      "SUBMISSION_ASSET_TYPE_UNSUPPORTED",
      "附件只支持 PNG、JPEG、GIF 或 WebP 图片",
      assetPath,
    );
}

function validateSubmissionAssetSignature(
  assetPath: string,
  bytes: Uint8Array,
): void {
  const extension = path.posix.extname(assetPath).toLowerCase();
  const starts = (...values: number[]) =>
    values.every((value, index) => bytes[index] === value);
  const ascii = (start: number, end: number) =>
    Buffer.from(bytes.subarray(start, end)).toString("ascii");
  const valid =
    (extension === ".png" &&
      starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) ||
    ([".jpg", ".jpeg"].includes(extension) && starts(0xff, 0xd8, 0xff)) ||
    (extension === ".gif" && ["GIF87a", "GIF89a"].includes(ascii(0, 6))) ||
    (extension === ".webp" &&
      ascii(0, 4) === "RIFF" &&
      ascii(8, 12) === "WEBP");
  if (!valid)
    throw new SubmissionAssetError(
      "SUBMISSION_ASSET_CONTENT_MISMATCH",
      "附件内容与图片扩展名不匹配",
      assetPath,
    );
}

function decodeNumericHtmlEntities(value: string): string {
  return value.replace(
    /&#(?:x([0-9a-f]+)|([0-9]+));?/gi,
    (entity, hexadecimal: string | undefined, decimal: string | undefined) => {
      const codePoint = Number.parseInt(hexadecimal ?? decimal ?? "", hexadecimal ? 16 : 10);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff)
        return entity;
      try { return String.fromCodePoint(codePoint); }
      catch { return entity; }
    },
  );
}

export function validateFileSignature(extension: string, bytes: Uint8Array): void {
  const starts = (...values: number[]) =>
    values.every((value, index) => bytes[index] === value);
  const zipNames =
    [".docx", ".pptx"].includes(extension) && starts(0x50, 0x4b)
      ? readZipEntryNames(bytes)
      : new Set<string>();
  const valid =
    extension === ".md" ||
    extension === ".markdown" ||
    extension === ".txt" ||
    (extension === ".pdf" && starts(0x25, 0x50, 0x44, 0x46, 0x2d)) ||
    (extension === ".docx" &&
      zipNames.has("[Content_Types].xml") &&
      zipNames.has("word/document.xml")) ||
    (extension === ".pptx" &&
      zipNames.has("[Content_Types].xml") &&
      zipNames.has("ppt/presentation.xml")) ||
    (extension === ".png" &&
      starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) ||
    ([".jpg", ".jpeg"].includes(extension) && starts(0xff, 0xd8, 0xff));
  if (!valid) throw new SubmissionContentMismatchError();
}

function readZipEntryNames(bytes: Uint8Array): Set<string> {
  const names = new Set<string>();
  try {
    const unzipper = new Unzip((file) => {
      names.add(file.name.replaceAll("\\", "/"));
    });
    unzipper.push(bytes, true);
  } catch {
    return new Set();
  }
  return names;
}

export function hashSubmission(
  originalHash: string,
  markdown: string,
  assets: string[],
): string {
  return sha256(
    Buffer.from(
      `${originalHash}\n${sha256(Buffer.from(markdown))}\n${assets.sort().join("\n")}`,
    ),
  );
}

export function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
