import { mkdtempSync, rmSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Zip, ZipDeflate, ZipPassThrough, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SafeFilesystem } from "../../src/core/safe-filesystem.js";
import { KnowledgeService } from "../../src/services/knowledge-service.js";
import { MaterialService } from "../../src/services/material-service.js";
import { packageActiveCourseRelease } from "../../src/services/student-sync-client.js";
import { KnowledgeSyncError, KnowledgeSyncService } from "../../src/student/services/knowledge-sync-service.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createPublishedTeacherCourse(teacherRoot: string) {
  const materials = new MaterialService(teacherRoot);
  const course = await materials.createCourse("计算机网络");
  return { course, ...await publishTeacherRelease(materials, course.id), materials };
}

async function publishTeacherRelease(materials: MaterialService, courseId: string) {
  const imported = await materials.createImport(courseId, [
    { relativePath: "ch1.md", content: "# 概述\n分组交换把报文划分为分组。\n" },
  ]);
  const draft = await materials.renderPlan(courseId, imported.id, {
    documents: [{ path: "01-概述/01-分组交换.md", title: "分组交换", sectionIds: ["ch1.md#0"] }],
  });
  const release = await materials.publish(courseId, imported.id, draft.version, draft.manifestHash);
  return { release, draft };
}

describe("KnowledgeSyncService & student-sync-client", () => {
  it("packages active release from teacher workspace and imports idempotently into student workspace", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course, release } = await createPublishedTeacherCourse(teacherRoot);

    const packaged = await packageActiveCourseRelease(teacherRoot, course.id);
    expect(packaged.releaseId).toBe(release.id);

    const syncService = new KnowledgeSyncService(studentRoot);
    const first = await syncService.importReleaseBundle({
      courseId: course.id,
      bundleBytes: packaged.bundleBytes,
      expectedSha256: packaged.sha256,
    });
    expect(first.deduplicated).toBe(false);
    expect(first.releaseId).toBe(release.id);

    const knowledge = new KnowledgeService(studentRoot);
    const courseKnowledge = await knowledge.forCourse(course.id);
    expect(courseKnowledge.documents).toHaveLength(1);
    expect((await courseKnowledge.readLines("01-概述/01-分组交换.md", 1, 100)).content).toContain("分组交换把报文划分为分组");

    const second = await syncService.importReleaseBundle({
      courseId: course.id,
      bundleBytes: packaged.bundleBytes,
      expectedSha256: packaged.sha256,
    });
    expect(second.deduplicated).toBe(true);
  });

  it("preserves the active release after a candidate read failure and accepts a retry", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course, release, materials } = await createPublishedTeacherCourse(teacherRoot);
    const syncService = new KnowledgeSyncService(studentRoot);
    await syncService.importReleaseBundle({ courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) });
    const activeFile = path.join(studentRoot, "knowledge", course.id, "active.json");
    const previousPointer = await readFile(activeFile, "utf8");
    const { release: nextRelease } = await publishTeacherRelease(materials, course.id);
    const input = { courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) };
    const originalRead = SafeFilesystem.prototype.readText;
    const read = vi.spyOn(SafeFilesystem.prototype, "readText").mockImplementation(function (this: SafeFilesystem, relativePath) {
      if (this.root === studentRoot && relativePath.endsWith("/index/tree.json")
        && (relativePath.startsWith("inbox/sync-staging/") || relativePath.includes(nextRelease.id))) {
        return Promise.reject(new Error("Simulated index read failure"));
      }
      return originalRead.call(this, relativePath);
    });
    try {
      await expect(syncService.importReleaseBundle(input)).rejects.toMatchObject({ code: "INTEGRITY_FAILED" });
    } finally {
      read.mockRestore();
    }
    expect(await readFile(activeFile, "utf8")).toBe(previousPointer);
    expect((await new MaterialService(studentRoot).listReleases(course.id)).map(({ id }) => id)).toEqual([release.id]);
    await expect(new SafeFilesystem(studentRoot).listDirectories(`inbox/sync-staging/${course.id}`)).resolves.toEqual([]);
    await expect(syncService.importReleaseBundle(input)).resolves.toMatchObject({ releaseId: nextRelease.id, deduplicated: false });
  });

  it("reuses a verified release after an active pointer write failure", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course, release, materials } = await createPublishedTeacherCourse(teacherRoot);
    const syncService = new KnowledgeSyncService(studentRoot);
    await syncService.importReleaseBundle({ courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) });
    const { release: nextRelease } = await publishTeacherRelease(materials, course.id);
    const input = { courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) };
    const originalWrite = SafeFilesystem.prototype.writeText;
    const write = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(function (this: SafeFilesystem, relativePath, contents) {
      if (this.root === studentRoot && relativePath === `knowledge/${course.id}/active.json`) {
        return Promise.reject(new Error("Simulated pointer write failure"));
      }
      return originalWrite.call(this, relativePath, contents);
    });
    try {
      await expect(syncService.importReleaseBundle(input)).rejects.toMatchObject({ code: "INTEGRITY_FAILED" });
    } finally {
      write.mockRestore();
    }
    await expect(new MaterialService(studentRoot).getActiveRelease(course.id)).resolves.toMatchObject({ id: release.id });
    await expect(syncService.importReleaseBundle(input)).resolves.toMatchObject({ releaseId: nextRelease.id, deduplicated: true });
  });

  it("validates persisted document bodies before reactivating a duplicate", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course, release, materials } = await createPublishedTeacherCourse(teacherRoot);
    const first = { courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) };
    const syncService = new KnowledgeSyncService(studentRoot);
    await syncService.importReleaseBundle(first);
    const { release: active } = await publishTeacherRelease(materials, course.id);
    await syncService.importReleaseBundle({ courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) });
    const missingBody = path.join(studentRoot, "knowledge", course.id, "releases", release.id, "01-概述", "01-分组交换.md");
    await unlink(missingBody);

    await expect(syncService.importReleaseBundle(first)).rejects.toMatchObject({ code: "INTEGRITY_FAILED" });
    await expect(new MaterialService(studentRoot).getActiveRelease(course.id)).resolves.toMatchObject({ id: active.id });
  });

  it("deduplicates concurrent imports of a release for the same course", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course, release } = await createPublishedTeacherCourse(teacherRoot);
    const input = { courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) };

    const results = await Promise.all([
      new KnowledgeSyncService(studentRoot).importReleaseBundle(input),
      new KnowledgeSyncService(studentRoot).importReleaseBundle(input),
    ]);
    expect(results.map(({ deduplicated }) => deduplicated).sort()).toEqual([false, true]);
    await expect(new MaterialService(studentRoot).getActiveRelease(course.id)).resolves.toMatchObject({ id: release.id });
  });

  it("imports and deduplicates a legacy release while rejecting a different manifest for its ID", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course, release, draft } = await createPublishedTeacherCourse(teacherRoot);
    const current = { courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) };
    const teacherCourseDir = path.join(teacherRoot, "knowledge", course.id);
    const indexDir = path.join(teacherCourseDir, "releases", release.id, "index");
    const { treeHash: _treeHash, ...legacyRelease } = release;
    await writeFile(path.join(indexDir, "release.json"), JSON.stringify({ ...legacyRelease, manifestHash: draft.manifestHash }));
    await writeFile(path.join(indexDir, "manifest.json"), JSON.stringify({ manifestHash: draft.manifestHash, files: draft.tree.map(({ path }) => path) }));
    await writeFile(path.join(teacherCourseDir, "active.json"), JSON.stringify({ releaseId: release.id, manifestHash: draft.manifestHash }));
    const legacy = { courseId: course.id, ...await packageActiveCourseRelease(teacherRoot, course.id) };
    const syncService = new KnowledgeSyncService(studentRoot);

    await expect(syncService.importReleaseBundle(legacy)).resolves.toMatchObject({ deduplicated: false });
    await expect(syncService.importReleaseBundle(legacy)).resolves.toMatchObject({ deduplicated: true });
    await expect(syncService.importReleaseBundle(current)).rejects.toMatchObject({ code: "INTEGRITY_FAILED", statusCode: 409 });
    await expect(new MaterialService(studentRoot).getActiveRelease(course.id)).resolves.toMatchObject({ manifestHash: draft.manifestHash });
  });

  it("rejects mismatched hashes, path traversal entries, and disallowed extensions", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const studentRoot = makeTempDir("lyagent-student-");
    const { course } = await createPublishedTeacherCourse(teacherRoot);
    const packaged = await packageActiveCourseRelease(teacherRoot, course.id);
    const syncService = new KnowledgeSyncService(studentRoot);

    await expect(
      syncService.importReleaseBundle({
        courseId: course.id,
        bundleBytes: packaged.bundleBytes,
        expectedSha256: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "HASH_MISMATCH" });

    const maliciousZip = zipSync({
      "../escape.md": Buffer.from("bad", "utf8"),
    });
    await expect(
      syncService.importReleaseBundle({ courseId: course.id, bundleBytes: maliciousZip }),
    ).rejects.toBeInstanceOf(KnowledgeSyncError);

    const exeZip = zipSync({
      "payload.exe": Buffer.from("MZ", "utf8"),
    });
    await expect(
      syncService.importReleaseBundle({ courseId: course.id, bundleBytes: exeZip }),
    ).rejects.toMatchObject({ code: "UNSAFE_ENTRY" });
  });

  it("counts directory entries toward the ZIP entry limit", async () => {
    const syncService = new KnowledgeSyncService(makeTempDir("lyagent-student-"));
    const courseId = "2a22365e-1994-4e6e-82f5-3189b3450147";
    const entries = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`folder-${index}/`, new Uint8Array()]));
    const bundleBytes = zipSync({ "course.json": new Uint8Array(), ...entries }, { level: 0 });

    await expect(syncService.importReleaseBundle({ courseId, bundleBytes })).rejects.toMatchObject({
      code: "INVALID_BUNDLE",
      message: "资料包文件数量异常",
      statusCode: 422,
    });
  });

  it("imports small streamed ZIPs and rejects missing end records", async () => {
    const teacherRoot = makeTempDir("lyagent-teacher-");
    const syncService = new KnowledgeSyncService(makeTempDir("lyagent-student-"));
    const { course, release } = await createPublishedTeacherCourse(teacherRoot);
    const packaged = await packageActiveCourseRelease(teacherRoot, course.id);
    const localOnly = packaged.bundleBytes.subarray(0, packaged.bundleBytes.byteLength - 22);
    await expect(syncService.importReleaseBundle({ courseId: course.id, bundleBytes: localOnly })).rejects.toMatchObject({
      code: "INVALID_BUNDLE",
      statusCode: 400,
    });

    const teacherCourse = path.join(teacherRoot, "knowledge", course.id);
    const documents = [
      "course.json", "active.json", `releases/${release.id}/index/release.json`,
      `releases/${release.id}/index/manifest.json`, `releases/${release.id}/index/tree.json`,
      `releases/${release.id}/01-概述/01-分组交换.md`,
    ];
    const chunks: Uint8Array[] = [];
    const zip = new Zip((error, data) => {
      if (error) throw error;
      chunks.push(data);
    });
    for (const [index, filename] of documents.entries()) {
      const file = index === 0 ? new ZipPassThrough(filename) : new ZipDeflate(filename);
      zip.add(file);
      file.push(await readFile(path.join(teacherCourse, filename)), true);
    }
    zip.end();
    const bundleBytes = Buffer.concat(chunks);
    const contents = await readFile(path.join(teacherCourse, "course.json"));
    const dataOffset = bundleBytes.indexOf(contents);
    expect(dataOffset).toBeGreaterThan(0);
    const corrupted = Buffer.from(bundleBytes);
    corrupted[dataOffset + contents.indexOf("createdAt")] = "C".charCodeAt(0);
    await expect(syncService.importReleaseBundle({ courseId: course.id, bundleBytes: corrupted })).rejects.toMatchObject({
      code: "INVALID_BUNDLE",
      statusCode: 400,
    });
    await expect(syncService.importReleaseBundle({ courseId: course.id, bundleBytes })).resolves.toMatchObject({
      releaseId: release.id,
      deduplicated: false,
    });
  });
});
