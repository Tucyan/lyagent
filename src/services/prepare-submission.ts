import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { RubricService } from "./rubric-service.js";
import {
  GradingSessionError,
  UnsupportedSubmissionTypeError,
  SubmissionAssetError,
  SubmissionConverterNotConfiguredError,
} from "./grading-session-model.js";
import {
  supportedExtensions,
  validateFileSignature,
  isDirectImageExtension,
  buildDirectImageSubmission,
  validateSubmissionAssets,
  validateMarkdown,
  sha256,
} from "./submission-validation.js";

export interface CreateSessionInput {
  assignmentId: string;
  rubricVersion: number;
  studentName: string;
  studentNumber: string;
  submissionTitle?: string;
  originalPath: string;
  originalFilename: string;
  autoStartAfterConversion: boolean;
  autoConfirmHighConfidence?: boolean | undefined;
  autoConfirmOverallThreshold?: number | undefined;
  autoConfirmMinimumThreshold?: number | undefined;
  converterAvailable?: boolean;
  revisionAssets?: Array<{ path: string; bytes: Uint8Array }>;
}

export async function prepareSubmission(
  input: CreateSessionInput,
  rubrics: RubricService,
  maxUploadBytes: number,
) {
  const studentName = input.studentName.trim();
  const studentNumber = input.studentNumber.trim();
  if (!studentName || !studentNumber) throw new GradingSessionError("Both student name and number are required");
  if (studentName.length > 120 || studentNumber.length > 80)
    throw new GradingSessionError("Student identity is too long");
  const submissionTitle = input.submissionTitle?.trim() || undefined;
  if (submissionTitle && submissionTitle.length > 200)
    throw new GradingSessionError("Submission title is too long");
  const filename = path.basename(input.originalFilename.trim());
  if (!filename || filename !== input.originalFilename.trim() || filename.length > 240)
    throw new GradingSessionError("Original filename is invalid");
  const extension = path.extname(filename).toLowerCase();
  if (!supportedExtensions.has(extension)) throw new UnsupportedSubmissionTypeError(extension);
  if (extension !== ".md" && (input.revisionAssets?.length ?? 0) > 0)
    throw new SubmissionAssetError(
      "SUBMISSION_ASSET_MANIFEST_INVALID",
      "只有 Markdown 报告可以上传图片附件",
      "assetManifest",
    );
  const sourceStat = await stat(input.originalPath);
  if (!sourceStat.isFile() || sourceStat.size === 0 || sourceStat.size > maxUploadBytes)
    throw new GradingSessionError("Submission file is empty or exceeds the upload limit");
  const assignment = await rubrics.getAssignment(input.assignmentId);
  if (!assignment.courseId) throw new GradingSessionError("Rubric assignment is not bound to a course");
  const frozen = await rubrics.getVersion(input.assignmentId, input.rubricVersion);
  const originalBytes = await readFile(input.originalPath);
  validateFileSignature(extension, originalBytes);
  const isPlainTextSubmission = extension === ".md" || extension === ".txt";
  const isDirectImageSubmission = isDirectImageExtension(extension);
  const isDirectSubmission = isPlainTextSubmission || isDirectImageSubmission;
  if (!isDirectSubmission && input.converterAvailable === false) throw new SubmissionConverterNotConfiguredError();
  const directImage = isDirectImageSubmission ? buildDirectImageSubmission(extension, originalBytes) : undefined;
  const markdown = isPlainTextSubmission ? originalBytes.toString("utf8") : directImage?.markdown;
  const directAssets = extension === ".md" ? (input.revisionAssets ?? []) : (directImage?.assets ?? []);
  if (markdown !== undefined) {
    validateSubmissionAssets(directAssets);
    validateMarkdown(
      markdown,
      directAssets.map(({ path: assetPath }) => assetPath),
    );
  }
  const originalHash = sha256(originalBytes);
  return {
    studentName,
    studentNumber,
    submissionTitle,
    filename,
    extension,
    size: sourceStat.size,
    courseId: assignment.courseId,
    frozen,
    isDirectSubmission,
    markdown,
    directAssets,
    originalHash,
  };
}
