import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { strFromU8 } from "fflate";
import { z } from "zod";
import { SafeFilesystem } from "../../core/safe-filesystem.js";
import { MaterialService, type Course } from "../../services/material-service.js";

export const MAX_SYNC_BUNDLE_BYTES = 100 * 1024 * 1024;
const MAX_ENTRY_COUNT = 2_000;
const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const inflateZipEntry = promisify(inflateRaw);
const ALLOWED_SYNC_EXTENSIONS = new Set([".json", ".md", ".markdown", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

const uuidSchema = z.string().uuid();
const courseMetaSchema = z.object({
  id: uuidSchema,
  name: z.string().trim().min(1).max(100),
  createdAt: z.string().min(1),
});
const activePointerSchema = z.object({
  releaseId: uuidSchema,
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/u),
});

export class KnowledgeSyncError extends Error {
  constructor(
    public readonly code:
      | "INVALID_BUNDLE"
      | "HASH_MISMATCH"
      | "UNSAFE_ENTRY"
      | "INTEGRITY_FAILED",
    message: string,
    public readonly statusCode = 422,
  ) {
    super(message);
    this.name = "KnowledgeSyncError";
  }
}

export interface SyncedReleaseResult {
  courseId: string;
  courseName: string;
  releaseId: string;
  manifestHash: string;
  deduplicated: boolean;
}

const courseSyncs = new Map<string, Promise<void>>();

export class KnowledgeSyncService {
  private readonly filesystem: SafeFilesystem;
  private readonly materials: MaterialService;

  constructor(workspaceRoot: string) {
    this.filesystem = new SafeFilesystem(workspaceRoot);
    this.materials = new MaterialService(workspaceRoot);
  }

  async importReleaseBundle(input: {
    courseId: string;
    bundleBytes: Uint8Array;
    expectedSha256?: string;
  }): Promise<SyncedReleaseResult> {
    if (!uuidSchema.safeParse(input.courseId).success) {
      throw new KnowledgeSyncError("INVALID_BUNDLE", "课程 ID 格式无效", 400);
    }
    if (input.bundleBytes.byteLength === 0 || input.bundleBytes.byteLength > MAX_SYNC_BUNDLE_BYTES) {
      throw new KnowledgeSyncError("INVALID_BUNDLE", "资料包大小超出允许范围", 413);
    }
    const actualBundleHash = createHash("sha256").update(input.bundleBytes).digest("hex");
    if (input.expectedSha256 && input.expectedSha256.trim().toLowerCase() !== actualBundleHash) {
      throw new KnowledgeSyncError("HASH_MISMATCH", "资料包 SHA-256 校验不匹配", 422);
    }

    const files = await extractSyncFiles(input.bundleBytes);

    const courseBytes = files.get("course.json");
    const activeBytes = files.get("active.json");
    if (!courseBytes || !activeBytes) {
      throw new KnowledgeSyncError("INVALID_BUNDLE", "资料包缺少 course.json 或 active.json", 422);
    }

    const courseMeta = parseJson(courseBytes, courseMetaSchema, "course.json") as Course;
    if (courseMeta.id !== input.courseId) {
      throw new KnowledgeSyncError("INVALID_BUNDLE", "资料包课程 ID 与目标课程不一致", 422);
    }
    const activePointer = parseJson(activeBytes, activePointerSchema, "active.json");
    const releasePrefix = `releases/${activePointer.releaseId}/`;

    for (const entryPath of files.keys()) {
      if (entryPath !== "course.json" && entryPath !== "active.json" && !entryPath.startsWith(releasePrefix)) {
        throw new KnowledgeSyncError("UNSAFE_ENTRY", `资料包包含非预期路径: ${entryPath}`, 422);
      }
    }

    const requiredIndexes = ["index/release.json", "index/manifest.json", "index/tree.json"];
    if (requiredIndexes.some((indexPath) => !files.has(`${releasePrefix}${indexPath}`))) {
      throw new KnowledgeSyncError("INVALID_BUNDLE", "资料包缺少 release 索引文件", 422);
    }

    const courseDirectory = `knowledge/${courseMeta.id}`;
    const workspaceCourse = path.join(this.filesystem.root, courseDirectory);
    const syncKey = process.platform === "win32" ? workspaceCourse.toLowerCase() : workspaceCourse;
    const previous = courseSyncs.get(syncKey) ?? Promise.resolve();
    const operation = previous.then(() => this.commitRelease(courseMeta, activePointer, releasePrefix, files));
    const tail = operation.then(() => undefined, () => undefined);
    courseSyncs.set(syncKey, tail);
    try {
      return await operation;
    } finally {
      if (courseSyncs.get(syncKey) === tail) courseSyncs.delete(syncKey);
    }
  }

  private async commitRelease(
    course: Course,
    activePointer: z.infer<typeof activePointerSchema>,
    releasePrefix: string,
    files: ReadonlyMap<string, Uint8Array>,
  ): Promise<SyncedReleaseResult> {
    const { releaseId, manifestHash } = activePointer;
    const courseDirectory = `knowledge/${course.id}`;
    const targetReleaseDir = `${courseDirectory}/releases/${releaseId}`;
    const stagingRelative = `inbox/sync-staging/${course.id}/${randomUUID()}`;
    let moved = false;
    try {
      for (const [entryPath, bytes] of files) {
        if (entryPath.startsWith(releasePrefix)) {
          await this.filesystem.writeBytes(`${stagingRelative}/${entryPath.slice(releasePrefix.length)}`, bytes);
        }
      }

      const candidate = await this.materials.verifyReleaseForSync(course.id, releaseId, stagingRelative);
      if (candidate.release.manifestHash !== manifestHash) {
        throw new KnowledgeSyncError("INTEGRITY_FAILED", "release 元数据与 active 指针不一致");
      }

      const deduplicated = await this.filesystem.directoryExists(targetReleaseDir);
      if (deduplicated) {
        const stored = await this.materials.verifyReleaseForSync(course.id, releaseId);
        if (stored.release.manifestHash !== manifestHash
          || stored.release.createdAt !== candidate.release.createdAt
          || stored.release.importId !== candidate.release.importId
          || stored.release.treeHash !== candidate.release.treeHash
          || (!candidate.release.treeHash && JSON.stringify(stored.tree) !== JSON.stringify(candidate.tree))) {
          throw new KnowledgeSyncError("INTEGRITY_FAILED", "相同 release ID 已存在不同的发布版本", 409);
        }
      } else {
        await this.filesystem.moveDirectory(stagingRelative, targetReleaseDir);
        moved = true;
      }

      await this.filesystem.writeText(`${courseDirectory}/course.json`, `${JSON.stringify(course, null, 2)}\n`);
      await this.filesystem.writeText(`${courseDirectory}/active.json`, `${JSON.stringify(activePointer, null, 2)}\n`);
      return { courseId: course.id, courseName: course.name, releaseId, manifestHash, deduplicated };
    } catch (error) {
      if (error instanceof KnowledgeSyncError) throw error;
      throw new KnowledgeSyncError("INTEGRITY_FAILED", "资料同步校验或提交失败");
    } finally {
      if (!moved) await this.filesystem.removeDirectory(stagingRelative).catch(() => undefined);
    }
  }

  async listSyncedCourses(): Promise<Array<{ id: string; name: string; activeReleaseId?: string; releasedAt?: string }>> {
    const courses = await this.materials.listCourses();
    const out: Array<{ id: string; name: string; activeReleaseId?: string; releasedAt?: string }> = [];
    for (const course of courses) {
      try {
        const snapshot = await this.materials.getActiveReleaseSnapshot(course.id);
        out.push({
          id: course.id,
          name: course.name,
          ...(snapshot ? { activeReleaseId: snapshot.release.id, releasedAt: snapshot.release.createdAt } : {}),
        });
      } catch {
        out.push({ id: course.id, name: course.name });
      }
    }
    return out;
  }
}

async function extractSyncFiles(zip: Uint8Array): Promise<Map<string, Uint8Array>> {
  const invalidZip = () => new KnowledgeSyncError("INVALID_BUNDLE", "无法解压资料包，请确认格式为有效 ZIP", 400);
  const invalidEntryCount = () => new KnowledgeSyncError("INVALID_BUNDLE", "资料包文件数量异常", 422);
  try {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const u16 = (offset: number) => view.getUint16(offset, true);
    const u32 = (offset: number) => view.getUint32(offset, true);

    // The 22-byte end record can be followed by a 16-bit-length comment.
    let end = zip.byteLength - 22;
    const earliestEnd = Math.max(0, end - 0xffff);
    for (; end >= earliestEnd; end -= 1) {
      if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === zip.byteLength) break;
    }
    if (end < earliestEnd || u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== u16(end + 10)) {
      throw invalidZip();
    }
    const entryCount = u16(end + 10);
    if (entryCount === 0 || entryCount > MAX_ENTRY_COUNT) throw invalidEntryCount();
    const directoryStart = u32(end + 16);
    if (directoryStart + u32(end + 12) !== end) throw invalidZip();

    const entries: Array<{
      path: string | undefined;
      compression: number;
      checksum: number;
      originalSize: number;
      localOffset: number;
      dataStart: number;
      dataEnd: number;
      recordEnd: number;
    }> = [];
    const paths = new Set<string>();
    let expandedBytes = 0;
    let offset = directoryStart;
    for (let count = 0; count < entryCount; count += 1) {
      // Read sizes from the central directory, including for files with a data descriptor.
      if (offset + 46 > end || u32(offset) !== 0x02014b50) throw invalidZip();
      const flags = u16(offset + 8);
      const compression = u16(offset + 10);
      const checksum = u32(offset + 16);
      const compressedSize = u32(offset + 20);
      const originalSize = u32(offset + 24);
      const nameLength = u16(offset + 28);
      const localOffset = u32(offset + 42);
      const next = offset + 46 + nameLength + u16(offset + 30) + u16(offset + 32);
      if (next > end || u16(offset + 34) !== 0 || !nameLength || (flags & 1) !== 0
        || (compression !== 0 && compression !== 8) || (compression === 0 && originalSize !== compressedSize)) {
        throw invalidZip();
      }

      const name = zip.subarray(offset + 46, offset + 46 + nameLength);
      const rawPath = strFromU8(name, (flags & 0x800) === 0);
      const entryPath = rawPath.endsWith("/") ? undefined : validateEntryPath(rawPath);
      if (entryPath !== undefined) {
        const pathKey = process.platform === "win32" ? entryPath.toLowerCase() : entryPath;
        if (paths.has(pathKey)) throw new KnowledgeSyncError("UNSAFE_ENTRY", `资料包包含重复路径: ${entryPath}`);
        paths.add(pathKey);
      }
      if (originalSize > MAX_SINGLE_FILE_BYTES) {
        throw new KnowledgeSyncError("INVALID_BUNDLE", `文件 ${entryPath ?? rawPath} 超过单文件大小上限`, 413);
      }
      expandedBytes += originalSize;
      if (expandedBytes > MAX_SYNC_BUNDLE_BYTES) {
        throw new KnowledgeSyncError("INVALID_BUNDLE", "资料包解压后总大小超限", 413);
      }

      // Match the local header and bound the compressed data to its span before inflation.
      if (localOffset + 30 + nameLength > directoryStart || u32(localOffset) !== 0x04034b50
        || u16(localOffset + 6) !== flags || u16(localOffset + 8) !== compression || u16(localOffset + 26) !== nameLength
        || !name.every((byte, index) => byte === zip[localOffset + 30 + index])) {
        throw invalidZip();
      }
      const dataStart = localOffset + 30 + nameLength + u16(localOffset + 28);
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > directoryStart) throw invalidZip();
      let recordEnd = dataEnd;
      if ((flags & 8) !== 0) {
        const matchesDescriptor = (at: number) => at + 12 <= directoryStart
          && u32(at) === checksum && u32(at + 4) === compressedSize && u32(at + 8) === originalSize;
        if (matchesDescriptor(dataEnd)) {
          recordEnd += 12;
        } else if (matchesDescriptor(dataEnd + 4) && u32(dataEnd) === 0x08074b50) {
          recordEnd += 16;
        } else {
          throw invalidZip();
        }
      } else if (u32(localOffset + 14) !== checksum || u32(localOffset + 18) !== compressedSize || u32(localOffset + 22) !== originalSize) {
        throw invalidZip();
      }
      entries.push({ path: entryPath, compression, checksum, originalSize, localOffset, dataStart, dataEnd, recordEnd });
      offset = next;
    }
    if (offset !== end) throw invalidZip();
    if (paths.size === 0) throw invalidEntryCount();

    entries.sort((left, right) => left.localOffset - right.localOffset);
    let previousRecordEnd = 0;
    const files = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.localOffset < previousRecordEnd) throw invalidZip();
      previousRecordEnd = entry.recordEnd;
    }
    for (const entry of entries) {
      const compressed = zip.subarray(entry.dataStart, entry.dataEnd);
      // Node's inflater stops buffering output beyond the size validated during preflight.
      const bytes = entry.compression === 0
        ? Uint8Array.from(compressed)
        : await inflateZipEntry(compressed, { maxOutputLength: Math.max(1, entry.originalSize) });
      if (bytes.byteLength !== entry.originalSize || crc32(bytes) !== entry.checksum) throw invalidZip();
      if (entry.path !== undefined) files.set(entry.path, bytes);
    }
    return files;
  } catch (error) {
    if (error instanceof KnowledgeSyncError) throw error;
    throw invalidZip();
  }
}

function validateEntryPath(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized) || normalized.includes("\0") || normalized.includes(":")) {
    throw new KnowledgeSyncError("UNSAFE_ENTRY", `非法路径: ${rawPath}`, 422);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new KnowledgeSyncError("UNSAFE_ENTRY", `非法路径段: ${rawPath}`, 422);
  }
  const ext = path.posix.extname(normalized).toLowerCase();
  if (!ALLOWED_SYNC_EXTENSIONS.has(ext)) {
    throw new KnowledgeSyncError("UNSAFE_ENTRY", `不支持的文件扩展名: ${rawPath}`, 422);
  }
  return normalized;
}

function parseJson<T>(bytes: Uint8Array, schema: z.ZodType<T>, label: string): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
  } catch {
    throw new KnowledgeSyncError("INVALID_BUNDLE", `${label} 格式无效`, 422);
  }
}
