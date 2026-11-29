import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KnowledgeReleaseError, MaterialService } from "../src/services/material-service.js";
import { SafeFilesystem } from "../src/core/safe-filesystem.js";
import { KnowledgeService } from "../src/services/knowledge-service.js";

const roots: string[] = [];

async function serviceForTest(): Promise<MaterialService> {
  const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-release-"));
  roots.push(root);
  return new MaterialService(root);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("knowledge release", () => {
  it("does not let renderPlan delete an existing directory outside staging through a junction", async ({ skip }) => {
    const service = await serviceForTest();
    const course = await service.createCourse("受控 staging");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# Lesson\n" }]);
    const outside = await mkdtemp(path.join(os.tmpdir(), "course-agent-outside-staging-"));
    roots.push(outside);
    const courseDirectory = path.join(service.root, "knowledge", course.id);
    const stagingDirectory = path.join(courseDirectory, "staging");
    await mkdir(courseDirectory, { recursive: true });
    await mkdir(path.join(outside, imported.id), { recursive: true });
    await writeFile(path.join(outside, imported.id, "sentinel.md"), "keep", "utf8");
    try {
      await symlink(outside, stagingDirectory, "junction");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      skip(`Windows junction fixture is unavailable (${code}); static path rejection remains covered by path-security tests.`);
    }

    await expect(service.renderPlan(course.id, imported.id, {
      documents: [{ path: "lesson.md", title: "Lesson", sectionIds: ["source.md#0"] }],
    })).rejects.toThrow();
    await expect(readFile(path.join(outside, imported.id, "sentinel.md"), "utf8")).resolves.toBe("keep");
  });

  it("does not move a published release outside its root through a junction", async ({ skip }) => {
    const service = await serviceForTest();
    const course = await service.createCourse("受控 release");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# Lesson\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "lesson.md", title: "Lesson", sectionIds: ["source.md#0"] }],
    });
    const outside = await mkdtemp(path.join(os.tmpdir(), "course-agent-outside-release-"));
    roots.push(outside);
    const courseDirectory = path.join(service.root, "knowledge", course.id);
    const releasesDirectory = path.join(courseDirectory, "releases");
    await mkdir(courseDirectory, { recursive: true });
    try {
      await symlink(outside, releasesDirectory, "junction");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      skip(`Windows junction fixture is unavailable (${code}); static path rejection remains covered by path-security tests.`);
    }

    await expect(service.publish(course.id, imported.id, draft.version, draft.manifestHash)).rejects.toThrow();
    await expect(readdir(outside)).resolves.toEqual([]);
  });

  it("publishes a complete draft and switches the active release atomically", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("AI 与生活");
    const imported = await service.createImport(course.id, [{
      relativePath: "slides/origin.md",
      content: "# AI\n第一段\n\n## 医疗\n第二段\n",
    }]);

    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "01-概述/AI.md", title: "AI", sectionIds: ["slides/origin.md#0", "slides/origin.md#1"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);

    expect(release.id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await service.getActiveRelease(course.id))?.id).toBe(release.id);
    expect(await service.readReleaseContent(course.id, release.id, "01-概述/AI.md")).toContain("## 医疗");
    expect(await readFile(path.join(service.root, "knowledge", course.id, "active.json"), "utf8")).toContain(release.id);
  });

  it("does not publish an incomplete draft or disturb an existing active release", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("AI 与生活");
    const first = await service.createImport(course.id, [{ relativePath: "a.md", content: "# One\n" }]);
    const firstDraft = await service.renderPlan(course.id, first.id, {
      documents: [{ path: "one.md", title: "One", sectionIds: ["a.md#0"] }],
    });
    const firstRelease = await service.publish(course.id, first.id, firstDraft.version, firstDraft.manifestHash);

    const second = await service.createImport(course.id, [{ relativePath: "b.md", content: "# One\n\n# Two\n" }]);
    await expect(service.renderPlan(course.id, second.id, {
      documents: [{ path: "one.md", title: "One", sectionIds: ["b.md#0"] }],
    })).rejects.toBeInstanceOf(KnowledgeReleaseError);
    expect((await service.getActiveRelease(course.id))?.id).toBe(firstRelease.id);
  });

  it("rejects broken relative Markdown links and rolls back by changing only the pointer", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("AI 与生活");
    const first = await service.createImport(course.id, [{ relativePath: "a.md", content: "# First\n" }]);
    const firstDraft = await service.renderPlan(course.id, first.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["a.md#0"] }],
    });
    const firstRelease = await service.publish(course.id, first.id, firstDraft.version, firstDraft.manifestHash);

    const second = await service.createImport(course.id, [{ relativePath: "b.md", content: "# Second\n[missing](missing.md)\n" }]);
    const secondDraft = await service.renderPlan(course.id, second.id, {
      documents: [{ path: "second.md", title: "Second", sectionIds: ["b.md#0"] }],
    });
    await expect(service.publish(course.id, second.id, secondDraft.version, secondDraft.manifestHash)).rejects.toBeInstanceOf(KnowledgeReleaseError);
    expect((await service.getActiveRelease(course.id))?.id).toBe(firstRelease.id);

    await service.activateRelease(course.id, firstRelease.id);
    expect((await service.getActiveRelease(course.id))?.id).toBe(firstRelease.id);
  });

  it.each(["content", "tree"] as const)("refuses to use a release with modified %s", async (part) => {
    const service = await serviceForTest();
    const course = await service.createCourse("完整性校验");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# 原文\n可信内容\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const releaseDirectory = path.join(service.root, "knowledge", course.id, "releases", release.id);
    if (part === "content") {
      await writeFile(path.join(releaseDirectory, "chapter.md"), "# 原文\n篡改内容\n", "utf8");
      const knowledge = await new KnowledgeService(service.root).forCourse(course.id);
      await expect(knowledge.readLines("chapter.md", 1, 2)).rejects.toThrow(/release|unavailable|integrity/i);
      await expect(service.readReleaseContent(course.id, release.id, "chapter.md")).rejects.toThrow(/release|integrity/i);
    } else {
      await writeFile(path.join(releaseDirectory, "index", "tree.json"), "[]", "utf8");
      await expect(new KnowledgeService(service.root).forCourse(course.id)).rejects.toThrow(/release|unavailable|integrity/i);
    }
  });

  it("binds the complete per-file manifest index to the published release hash", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("索引完整性");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "trusted body\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const manifestPath = path.join(service.root, "knowledge", course.id, "releases", release.id, "index", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { entries: Array<{ contentHash: string }> };
    manifest.entries[0]!.contentHash = "0".repeat(64);
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    await expect(service.getActiveRelease(course.id)).rejects.toThrow(/release|manifest|integrity/i);
  });

  it("rejects unrecognized fields added to the release manifest index", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("完整索引字段");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "trusted body\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const manifestPath = path.join(service.root, "knowledge", course.id, "releases", release.id, "index", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.unbound = "not covered by the release hash";
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    await expect(service.getActiveRelease(course.id)).rejects.toThrow(/release|manifest|integrity/i);
  });

  it("checks that the active pointer hash identifies the release metadata", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("指针校验");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# 原文\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const activePath = path.join(service.root, "knowledge", course.id, "active.json");
    const active = JSON.parse(await readFile(activePath, "utf8")) as { releaseId: string; manifestHash: string };
    await writeFile(activePath, JSON.stringify({ ...active, manifestHash: "0".repeat(64) }), "utf8");

    await expect(service.getActiveRelease(course.id)).rejects.toThrow(/release|manifest|integrity/i);
  });

  it("binds release tree metadata to the manifest hash referenced by active.json", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("树元数据校验");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# 原文\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const releaseDirectory = path.join(service.root, "knowledge", course.id, "releases", release.id);
    const treePath = path.join(releaseDirectory, "index", "tree.json");
    const releasePath = path.join(releaseDirectory, "index", "release.json");
    const tree = JSON.parse(await readFile(treePath, "utf8")) as Array<{ title: string }>;
    tree[0]!.title = "篡改标题";
    await writeFile(treePath, JSON.stringify(tree), "utf8");
    const metadata = JSON.parse(await readFile(releasePath, "utf8")) as { treeHash: string };
    metadata.treeHash = createHash("sha256").update(JSON.stringify(tree)).digest("hex");
    await writeFile(releasePath, JSON.stringify(metadata), "utf8");

    await expect(service.getActiveRelease(course.id)).rejects.toThrow(/release|manifest|integrity/i);
  });

  it("uses the preserved draft tree to detect a title change in a legacy release", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("旧版树校验");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# 原文\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const releaseDirectory = path.join(service.root, "knowledge", course.id, "releases", release.id);
    const releasePath = path.join(releaseDirectory, "index", "release.json");
    const manifestPath = path.join(releaseDirectory, "index", "manifest.json");
    const activePath = path.join(service.root, "knowledge", course.id, "active.json");
    const metadata = JSON.parse(await readFile(releasePath, "utf8")) as Record<string, unknown>;
    delete metadata.treeHash;
    metadata.manifestHash = draft.manifestHash;
    await writeFile(releasePath, JSON.stringify(metadata), "utf8");
    await writeFile(manifestPath, JSON.stringify({ manifestHash: draft.manifestHash, files: ["chapter.md"] }), "utf8");
    await writeFile(activePath, JSON.stringify({ releaseId: release.id, manifestHash: draft.manifestHash }), "utf8");
    await expect(service.getActiveRelease(course.id)).resolves.toMatchObject({ id: release.id });
    const contentPath = path.join(releaseDirectory, "chapter.md");
    await writeFile(contentPath, "# 原文\n篡改内容\n", "utf8");
    await expect(service.readReleaseContent(course.id, release.id, "chapter.md")).rejects.toThrow(/release|manifest|integrity/i);
    await writeFile(contentPath, "# 原文\n", "utf8");
    const treePath = path.join(releaseDirectory, "index", "tree.json");
    const tree = JSON.parse(await readFile(treePath, "utf8")) as Array<{ title: string }>;
    tree[0]!.title = "篡改标题";
    await writeFile(treePath, JSON.stringify(tree), "utf8");

    await expect(service.getActiveRelease(course.id)).rejects.toThrow(/release|manifest|integrity/i);
  });

  it("rolls back to an intact earlier release by changing the active pointer", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("正常回滚");
    const firstImport = await service.createImport(course.id, [{ relativePath: "first.md", content: "# 第一版\n" }]);
    const firstDraft = await service.renderPlan(course.id, firstImport.id, {
      documents: [{ path: "chapter.md", title: "第一版", sectionIds: ["first.md#0"] }],
    });
    const first = await service.publish(course.id, firstImport.id, firstDraft.version, firstDraft.manifestHash);
    const secondImport = await service.createImport(course.id, [{ relativePath: "second.md", content: "# 第二版\n" }]);
    const secondDraft = await service.renderPlan(course.id, secondImport.id, {
      documents: [{ path: "chapter.md", title: "第二版", sectionIds: ["second.md#0"] }],
    });
    const second = await service.publish(course.id, secondImport.id, secondDraft.version, secondDraft.manifestHash);
    expect((await service.getActiveRelease(course.id))?.id).toBe(second.id);

    await service.activateRelease(course.id, first.id);

    expect((await service.getActiveRelease(course.id))?.id).toBe(first.id);
    expect(await service.readReleaseContent(course.id, first.id, "chapter.md")).toContain("第一版");
  });

  it.each(["import.json", "active.json"])("recovers a pending publication after interruption before writing %s", async (stoppedFile) => {
    const service = await serviceForTest();
    const course = await service.createCourse("发布中断后恢复");
    const original = await service.createManualDraft(course.id, { relativePath: "first.md", content: "# First" });
    const active = await service.publish(course.id, original.id, original.draftVersion, original.manifestHash!);
    const pending = await service.createManualDraft(course.id, { relativePath: "next.md", content: "# Next" });
    const draftsBeforePublication = await service.listDrafts(course.id);
    const writeText = SafeFilesystem.prototype.writeText;
    const moveDirectory = SafeFilesystem.prototype.moveDirectory;
    const write = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(function (this: SafeFilesystem, target, content) {
      if (target.endsWith("/" + stoppedFile)) return Promise.reject(new Error("publication interrupted"));
      return writeText.call(this, target, content);
    });
    const move = vi.spyOn(SafeFilesystem.prototype, "moveDirectory").mockImplementation(function (this: SafeFilesystem, source, target) {
      // Leave the disk in the state observed by a new process if no rollback ran.
      if (source.includes("/releases/")) return Promise.reject(new Error("rollback interrupted"));
      return moveDirectory.call(this, source, target);
    });
    try {
      await expect(service.publish(course.id, pending.id, pending.draftVersion, pending.manifestHash!)).rejects.toThrow();
    } finally {
      write.mockRestore();
      move.mockRestore();
    }

    const restarted = new MaterialService(service.root);
    await expect(restarted.getActiveRelease(course.id)).resolves.toEqual(active);
    await expect(restarted.listReleases(course.id)).resolves.toEqual([active]);
    await expect(restarted.listDrafts(course.id)).resolves.toEqual(draftsBeforePublication);
    const releaseDirectory = path.join(service.root, "knowledge", course.id, "releases");
    const pendingReleaseId = (await readdir(releaseDirectory)).find((id) => id !== active.id)!;
    expect(pendingReleaseId).toBeDefined();
    await expect(restarted.getReleaseTree(course.id, pendingReleaseId)).rejects.toThrow("not been published");
    await expect(restarted.readReleaseContent(course.id, pendingReleaseId, "next.md")).rejects.toThrow("not been published");
    await expect(restarted.createRevisionDraft(course.id, pendingReleaseId)).rejects.toThrow("not been published");
    await expect(restarted.getDraft(course.id, pending.id)).resolves.toMatchObject({
      version: pending.draftVersion, manifestHash: pending.manifestHash,
    });
    await expect(restarted.readDraftContent(course.id, pending.id, "next.md")).resolves.toBe("# Next");
    await expect(readdir(releaseDirectory)).resolves.toEqual([active.id]);
    await expect(restarted.getReleaseTree(course.id, pendingReleaseId)).rejects.toMatchObject({ code: "ENOENT" });

    const published = await restarted.publish(course.id, pending.id, pending.draftVersion, pending.manifestHash!);
    await expect(restarted.getActiveRelease(course.id)).resolves.toEqual(published);
    await expect(restarted.listReleases(course.id)).resolves.toEqual([published, active]);
  });

  it("creates a revision of a release with more handouts than a single upload allows", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("多讲义修订");
    const imported = await service.createManualDraft(course.id, { relativePath: "original.md", content: "# Original" });
    const draft = await service.editDraft(course.id, imported.id, imported.draftVersion, Array.from({ length: 200 }, (_, index) => ({
      type: "create" as const, path: "chapter-" + index + ".md", content: "# Chapter " + index,
    })));
    expect(draft.tree).toHaveLength(201);
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);

    const revision = await service.createRevisionDraft(course.id, release.id);
    expect(revision.draft.tree.map(({ path }) => path)).toEqual(draft.tree.map(({ path }) => path));
    await expect(service.readDraftContent(course.id, revision.imported.id, "chapter-199.md")).resolves.toBe("# Chapter 199");
  }, 30_000);

  it("creates an isolated revision draft from an immutable release", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("AI 与生活");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# First\nOriginal content.\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter/first.md", title: "First", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);

    const releaseTree = await service.getReleaseTree(course.id, release.id);
    const revision = await service.createRevisionDraft(course.id, release.id);

    expect(releaseTree).toEqual([{ path: "chapter/first.md", type: "file", title: "First", sourceSectionIds: ["source.md#0"] }]);
    expect(revision.imported).toMatchObject({ courseId: course.id, status: "ready", baseReleaseId: release.id });
    expect(revision.imported.id).not.toBe(imported.id);
    expect(revision.draft.tree.map(({ path: targetPath, title }) => ({ path: targetPath, title })))
      .toEqual([{ path: "chapter/first.md", title: "First" }]);
    expect(await service.readDraftContent(course.id, revision.imported.id, "chapter/first.md")).toBe("# First\nOriginal content.\n");
    expect(await service.readReleaseContent(course.id, release.id, "chapter/first.md")).toBe("# First\nOriginal content.\n");
    expect((await service.getActiveRelease(course.id))?.id).toBe(release.id);
    expect(await service.listDrafts(course.id)).toEqual([expect.objectContaining({ id: revision.imported.id, baseReleaseId: release.id })]);
  });

  it("updates revision Markdown with optimistic versioning and a content-aware manifest", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("AI 与生活");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First\nOriginal content.\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const revision = await service.createRevisionDraft(course.id, release.id);

    const updated = await service.updateDraftContent(
      course.id,
      revision.imported.id,
      revision.draft.version,
      "first.md",
      "# First\nRevised content.\n",
    );

    expect(updated.version).toBe(revision.draft.version + 1);
    expect(updated.manifestHash).not.toBe(revision.draft.manifestHash);
    expect(updated.tree).toEqual(revision.draft.tree);
    expect(await service.readDraftContent(course.id, revision.imported.id, "first.md")).toContain("Revised content");
    expect(await service.readReleaseContent(course.id, release.id, "first.md")).toContain("Original content");
    await expect(service.updateDraftContent(
      course.id,
      revision.imported.id,
      revision.draft.version,
      "first.md",
      "# First\nStale edit.\n",
    )).rejects.toThrow("Draft has changed");
  });

  it("preserves saved Markdown when a draft document is renamed", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("AI 与生活");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First\nOriginal content.\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    const saved = await service.updateDraftContent(course.id, imported.id, draft.version, "first.md", "# First\nTeacher revision.\n");

    const renamed = await service.editDraft(course.id, imported.id, saved.version, [{ type: "rename", path: "first.md", name: "renamed.md" }]);

    expect(renamed.tree).toEqual([expect.objectContaining({ path: "renamed.md" })]);
    expect(await service.readDraftContent(course.id, imported.id, "renamed.md")).toContain("Teacher revision");
  });
  it("commits manual document creation and removal without changing the import sources", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("资料编辑");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First\nOriginal.\n" }]);
    const plan = { documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }] };
    const draft = await service.renderPlan(course.id, imported.id, plan);
    await expect(service.editDraft(course.id, imported.id, draft.version, [
      { type: "delete", path: "first.md" },
    ])).rejects.toThrow("Draft must keep at least one document");
    await expect(service.editDraft(course.id, imported.id, draft.version, [
      { type: "create", path: "FIRST.md" },
    ])).rejects.toThrow("Duplicate target path");
    await expect(service.editDraft(course.id, imported.id, draft.version, [
      { type: "create", path: "../escape.md" },
    ])).rejects.toThrow("Invalid knowledge document path");

    const edited = await service.editDraft(course.id, imported.id, draft.version, [
      { type: "delete", path: "first.md" },
      { type: "create", path: "work/week02.md", content: "# Week 2\nTeacher notes.\n" },
    ]);
    expect(edited).toMatchObject({
      version: draft.version + 1,
      tree: [{ path: "work/week02.md", title: "Week 2", sourceSectionIds: [] }],
    });
    expect(edited.manifestHash).not.toBe(draft.manifestHash);
    expect(await service.getSourceSections(course.id, imported.id)).toMatchObject([{ id: "first.md#0" }]);
    expect(await service.readDraftContent(course.id, imported.id, "work/week02.md")).toContain("Teacher notes");

    const rerun = await service.renderPlan(course.id, imported.id, plan);
    expect(rerun.tree).toEqual(draft.tree);
    const ready = await service.editDraft(course.id, imported.id, rerun.version, [
      { type: "create", path: "blank.md", title: "Blank" },
    ]);
    expect(await service.readDraftContent(course.id, imported.id, "blank.md")).toBe("");
    const release = await service.publish(course.id, imported.id, ready.version, ready.manifestHash);
    await expect(service.deleteDraft(course.id, imported.id)).rejects.toThrow("Published imports");
    expect(await service.getReleaseTree(course.id, release.id)).toEqual(ready.tree);
    expect(await service.readReleaseContent(course.id, release.id, "blank.md")).toBe("");
  });

  it("serializes edits against the same draft version across material service instances", async () => {
    const service = await serviceForTest();
    const other = new MaterialService(service.root);
    const course = await service.createCourse("并发编辑");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    const results = await Promise.allSettled([
      service.editDraft(course.id, imported.id, draft.version, [{ type: "rename", path: "first.md", name: "renamed.md" }]),
      other.updateDraftContent(course.id, imported.id, draft.version, "first.md", "# Edited"),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { message: expect.stringContaining("Draft has changed") },
    });
    expect((await service.getDraft(course.id, imported.id)).version).toBe(draft.version + 1);
  });

  it("preserves the ready draft if updating import metadata fails during a manual change", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("回退草稿");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    const original = SafeFilesystem.prototype.writeText;
    const write = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(function (this: SafeFilesystem, relativePath, content) {
      if (relativePath.endsWith("/import.json")) return Promise.reject(new Error("metadata unavailable"));
      return original.call(this, relativePath, content);
    });
    try {
      await expect(service.editDraft(course.id, imported.id, draft.version, [
        { type: "rename", path: "first.md", name: "renamed.md" },
      ])).rejects.toThrow("metadata unavailable");
    } finally { write.mockRestore(); }

    expect(await service.getDraft(course.id, imported.id)).toEqual(draft);
    expect(await service.readDraftContent(course.id, imported.id, "first.md")).toBe("# First");
    expect(await service.listDrafts(course.id)).toMatchObject([{ id: imported.id, draftVersion: draft.version }]);
  });

  it("recovers the last committed staging directory if an edit was interrupted between renames", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("恢复草稿");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    const staging = path.join(service.root, "knowledge", course.id, "staging", imported.id);
    await rename(staging, `${staging}.previous`);

    const restarted = new MaterialService(service.root);
    expect(await restarted.getDraft(course.id, imported.id)).toEqual(draft);
    expect(await restarted.readDraftContent(course.id, imported.id, "first.md")).toBe("# First");
  });

  it("restores a ready draft if an interrupted deletion did not move its source", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("恢复删除");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    const coursePath = path.join(service.root, "knowledge", course.id);
    const removed = path.join(coursePath, "removed-drafts");
    await mkdir(removed);
    await rename(path.join(coursePath, "staging", imported.id), path.join(removed, imported.id));

    expect(await new MaterialService(service.root).getDraft(course.id, imported.id)).toEqual(draft);
  });

  it.each(["release.json", "import.json", "active.json"])("preserves the active release and retryable draft after failing to publish %s", async (failedFile) => {
    const service = await serviceForTest();
    const course = await service.createCourse("发布失败后重试");
    const initial = await service.createManualDraft(course.id, { relativePath: "first.md", content: "# First" });
    const initialRelease = await service.publish(course.id, initial.id, initial.draftVersion, initial.manifestHash!);
    const pending = await service.createManualDraft(course.id, { relativePath: "second.md", content: "# Second" });
    const originalWrite = SafeFilesystem.prototype.writeText;
    let failOnce = true;
    const write = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(function (this: SafeFilesystem, target, content) {
      if (failOnce && target.endsWith(`/${failedFile}`)) {
        failOnce = false;
        return Promise.reject(new Error("transient publication error"));
      }
      return originalWrite.call(this, target, content);
    });
    try {
      await expect(service.publish(course.id, pending.id, pending.draftVersion, pending.manifestHash!))
        .rejects.toThrow("transient publication error");
    } finally { write.mockRestore(); }

    expect(await service.getActiveRelease(course.id)).toEqual(initialRelease);
    expect(await service.listReleases(course.id)).toEqual([initialRelease]);
    expect(await service.getImport(course.id, pending.id)).toMatchObject({ status: "ready" });
    expect(await service.getDraft(course.id, pending.id)).toMatchObject({ version: pending.draftVersion, manifestHash: pending.manifestHash });
    expect(await service.readDraftContent(course.id, pending.id, "second.md")).toBe("# Second");

    const retried = await service.publish(course.id, pending.id, pending.draftVersion, pending.manifestHash!);
    expect(await service.getActiveRelease(course.id)).toEqual(retried);
    expect(await service.listReleases(course.id)).toHaveLength(2);
    await expect(service.publish(course.id, pending.id, pending.draftVersion, pending.manifestHash!)).rejects.toThrow("Only ready imports can be published");
    expect(await service.listReleases(course.id)).toHaveLength(2);
  });

  it("removes an unpublished draft and its source without affecting other courses", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("删除草稿");
    const other = await service.createCourse("另一门课");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First" }]);
    await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });
    await expect(service.deleteDraft(other.id, imported.id)).rejects.toThrow("Import belongs to another course");
    await service.deleteDraft(course.id, imported.id);
    expect(await service.listDrafts(course.id)).toEqual([]);
    await expect(service.getImport(course.id, imported.id)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(path.join(service.root, "inbox", "materials"))).toEqual([]);
    expect(await readdir(path.join(service.root, "knowledge", course.id, "staging"))).toEqual([]);
  });

});
