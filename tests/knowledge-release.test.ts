import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SafeFilesystem } from "../src/core/safe-filesystem.js";
import { KnowledgeReleaseError, MaterialService } from "../src/services/material-service.js";
import { KnowledgeService } from "../src/services/knowledge-service.js";

const roots: string[] = [];

async function serviceForTest(): Promise<MaterialService> {
  const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-release-"));
  roots.push(root);
  return new MaterialService(root);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function publicationFixture() {
  const service = await serviceForTest();
  const course = await service.createCourse("发布恢复");
  const first = await service.createImport(course.id, [{ relativePath: "first.md", content: "# First\n" }]);
  const firstDraft = await service.renderPlan(course.id, first.id, {
    documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
  });
  const oldRelease = await service.publish(course.id, first.id, firstDraft.version, firstDraft.manifestHash);
  const second = await service.createRevisionDraft(course.id, oldRelease.id);
  const editedBody = "# First\nTeacher revision.\n";
  const draft = await service.updateDraftContent(course.id, second.imported.id, second.draft.version, "first.md", editedBody);
  const publish = (materials: MaterialService) => materials.publish(course.id, second.imported.id, draft.version, draft.manifestHash);
  return { service, course, oldRelease, importId: second.imported.id, draft, editedBody, publish };
}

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

  it("preserves the edited draft and history when candidate metadata cannot be written", async () => {
    const { service, course, oldRelease, importId, draft, editedBody, publish } = await publicationFixture();
    const writeText = SafeFilesystem.prototype.writeText;
    const fault = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(async function (this: SafeFilesystem, file, content) {
      if (file.endsWith("/index/release.json")) throw new Error("interrupted candidate metadata");
      return writeText.call(this, file, content);
    });

    await expect(publish(service)).rejects.toThrow("interrupted candidate metadata");
    fault.mockRestore();

    const restarted = new MaterialService(service.root);
    await expect(restarted.getActiveRelease(course.id)).resolves.toEqual(oldRelease);
    await expect(restarted.listReleases(course.id)).resolves.toEqual([oldRelease]);
    await expect(restarted.getDraft(course.id, importId)).resolves.toEqual(draft);
    await expect(restarted.readDraftContent(course.id, importId, "first.md")).resolves.toBe(editedBody);
    const release = await publish(restarted);
    await expect(restarted.readReleaseContent(course.id, release.id, "first.md")).resolves.toBe(editedBody);
  });

  it("reuses the complete candidate after interrupted active pointer replacement", async () => {
    const { service, course, oldRelease, importId, editedBody, publish } = await publicationFixture();
    const writeText = SafeFilesystem.prototype.writeText;
    let pendingReleaseId: string | undefined;
    const fault = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(async function (this: SafeFilesystem, file, content) {
      if (file === `knowledge/${course.id}/active.json`) {
        pendingReleaseId = (JSON.parse(content) as { releaseId: string }).releaseId;
        throw new Error("interrupted active pointer");
      }
      return writeText.call(this, file, content);
    });

    await expect(publish(service)).rejects.toThrow("interrupted active pointer");
    fault.mockRestore();

    const restarted = new MaterialService(service.root);
    await expect(restarted.getActiveRelease(course.id)).resolves.toEqual(oldRelease);
    await expect(restarted.readDraftContent(course.id, importId, "first.md")).resolves.toBe(editedBody);
    expect((await restarted.listReleases(course.id)).map(({ id }) => id)).toEqual([pendingReleaseId, oldRelease.id]);
    const release = await publish(restarted);
    expect(release.id).toBe(pendingReleaseId);
    await expect(publish(restarted)).resolves.toEqual(release);
    expect((await restarted.listReleases(course.id)).map(({ id }) => id)).toEqual([release.id, oldRelease.id]);
  });

  it("completes an interrupted import status before rollback and leaves rollback active on retry", async () => {
    const { service, course, oldRelease, importId, draft, publish } = await publicationFixture();
    const writeText = SafeFilesystem.prototype.writeText;
    const fault = vi.spyOn(SafeFilesystem.prototype, "writeText").mockImplementation(async function (this: SafeFilesystem, file, content) {
      if (file === `inbox/materials/${importId}/import.json` && (JSON.parse(content) as { status: string }).status === "published") {
        throw new Error("interrupted import status");
      }
      return writeText.call(this, file, content);
    });

    await expect(publish(service)).rejects.toThrow("interrupted import status");
    fault.mockRestore();
    const committed = await service.getActiveRelease(course.id);
    expect(committed?.id).not.toBe(oldRelease.id);

    const restarted = new MaterialService(service.root);
    await restarted.activateRelease(course.id, oldRelease.id);
    await expect(publish(restarted)).resolves.toEqual(committed);
    await expect(restarted.getActiveRelease(course.id)).resolves.toEqual(oldRelease);
    await expect(restarted.getImport(course.id, importId)).resolves.toMatchObject({ status: "published" });
    await expect(restarted.publish(course.id, importId, draft.version - 1, draft.manifestHash)).rejects.toThrow("Draft has changed");
  });

  it("keeps usable history when release metadata is missing or malformed", async () => {
    const { service, course, oldRelease, publish } = await publicationFixture();
    const release = await publish(service);
    const directory = path.join(service.root, "knowledge", course.id, "releases");
    await mkdir(path.join(directory, "missing"));
    await mkdir(path.join(directory, "malformed", "index"), { recursive: true });
    await writeFile(path.join(directory, "malformed", "index", "release.json"), "{bad json}", "utf8");
    await mkdir(path.join(directory, "other", "index"), { recursive: true });
    await writeFile(path.join(directory, "other", "index", "release.json"), JSON.stringify(release), "utf8");

    await expect(service.listReleases(course.id)).resolves.toEqual([release, oldRelease]);
    const manifestPath = path.join(directory, oldRelease.id, "index", "manifest.json");
    const manifest = await readFile(manifestPath, "utf8");
    await rm(manifestPath);
    await expect(service.listReleases(course.id)).resolves.toEqual([release]);
    await writeFile(manifestPath, "{}", "utf8");
    await expect(service.listReleases(course.id)).resolves.toEqual([release]);
    await writeFile(manifestPath, manifest, "utf8");
    await writeFile(path.join(directory, oldRelease.id, "index", "tree.json"), "[]", "utf8");
    await expect(service.listReleases(course.id)).resolves.toEqual([release]);
  });

  it("rejects a staged body changed behind its draft manifest", async () => {
    const { service, course, oldRelease, importId, publish } = await publicationFixture();
    const stagingBody = path.join(service.root, "knowledge", course.id, "staging", importId, "first.md");
    await writeFile(stagingBody, "# First\nUntracked edit.\n", "utf8");

    await expect(publish(service)).rejects.toBeInstanceOf(KnowledgeReleaseError);
    await expect(service.getActiveRelease(course.id)).resolves.toEqual(oldRelease);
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
    await expect(service.listReleases(course.id)).resolves.toEqual([metadata]);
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

  it("requires both historical manifest fields when verifying a legacy release for sync", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("旧版同步校验");
    const imported = await service.createImport(course.id, [{ relativePath: "source.md", content: "# 原文\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "chapter.md", title: "原文", sectionIds: ["source.md#0"] }],
    });
    const release = await service.publish(course.id, imported.id, draft.version, draft.manifestHash);
    const indexDir = path.join(service.root, "knowledge", course.id, "releases", release.id, "index");
    const manifestPath = path.join(indexDir, "manifest.json");
    const { treeHash: _treeHash, ...legacyRelease } = release;
    const manifestHash = draft.manifestHash;
    const files = draft.tree.map(({ path }) => path);
    await writeFile(path.join(indexDir, "release.json"), JSON.stringify({ ...legacyRelease, manifestHash }));

    await writeFile(manifestPath, JSON.stringify({ manifestHash, files }));
    await expect(service.verifyReleaseForSync(course.id, release.id)).resolves.toMatchObject({ release: { id: release.id } });

    for (const incompleteManifest of [{}, { manifestHash }, { files }]) {
      await writeFile(manifestPath, JSON.stringify(incompleteManifest));
      await expect(service.verifyReleaseForSync(course.id, release.id)).rejects.toThrow(KnowledgeReleaseError);
    }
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

  it("accepts only one of two concurrent saves against the same draft version", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("并发保存");
    const imported = await service.createImport(course.id, [{ relativePath: "first.md", content: "# Original\n" }]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [{ path: "first.md", title: "First", sectionIds: ["first.md#0"] }],
    });

    const [first, second] = await Promise.allSettled([
      service.updateDraftContent(course.id, imported.id, draft.version, "first.md", "# First save\n"),
      service.updateDraftContent(course.id, imported.id, draft.version, "first.md", "# Second save\n"),
    ]);

    expect(first).toMatchObject({ status: "fulfilled", value: { version: draft.version + 1 } });
    expect(second).toMatchObject({
      status: "rejected",
      reason: new KnowledgeReleaseError("Draft has changed; refresh before editing", "CONFLICT"),
    });
    expect(await service.readDraftContent(course.id, imported.id, "first.md")).toBe("# First save\n");
    expect(await service.getDraft(course.id, imported.id)).toMatchObject({ version: draft.version + 1 });
  });

  it("deletes a draft document while preserving remaining edits and blocks deleting the last document", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("资料删除测试");
    const imported = await service.createImport(course.id, [
      { relativePath: "a.md", content: "# Doc A\nContent A\n" },
      { relativePath: "b.md", content: "# Doc B\nContent B\n" },
    ]);
    const draft = await service.renderPlan(course.id, imported.id, {
      documents: [
        { path: "a.md", title: "Doc A", sectionIds: ["a.md#0"] },
        { path: "b.md", title: "Doc B", sectionIds: ["b.md#0"] },
      ],
    });
    const edited = await service.updateDraftContent(course.id, imported.id, draft.version, "b.md", "# Doc B\nEdited B\n");

    const afterDelete = await service.editDraft(course.id, imported.id, edited.version, [{ type: "delete", path: "a.md" }]);
    expect(afterDelete.tree.map((entry) => entry.path)).toEqual(["b.md"]);
    await expect(service.readDraftContent(course.id, imported.id, "a.md")).rejects.toThrow();
    expect(await service.readDraftContent(course.id, imported.id, "b.md")).toContain("Edited B");

    const renamed = await service.editDraft(course.id, imported.id, afterDelete.version, [{ type: "rename", path: "b.md", name: "b-final.md" }]);
    expect(renamed.tree.map((entry) => entry.path)).toEqual(["b-final.md"]);

    await expect(service.editDraft(course.id, imported.id, renamed.version, [{ type: "delete", path: "b-final.md" }])).rejects.toBeInstanceOf(KnowledgeReleaseError);

    const release = await service.publish(course.id, imported.id, renamed.version, renamed.manifestHash);
    expect(await service.getReleaseTree(course.id, release.id)).toHaveLength(1);
    expect(await service.readReleaseContent(course.id, release.id, "b-final.md")).toContain("Edited B");
  });

  it("renames, archives, unarchives, and deletes a course", async () => {
    const service = await serviceForTest();
    const course = await service.createCourse("旧课程名称");
    const renamed = await service.updateCourse(course.id, { name: "新课程名称" });
    expect(renamed.name).toBe("新课程名称");

    const archived = await service.updateCourse(course.id, { archived: true });
    expect(archived.archived).toBe(true);
    expect(archived.archivedAt).toBeTruthy();
    expect((await service.listCourses()).map((item) => item.id)).not.toContain(course.id);
    expect((await service.listCourses({ includeArchived: true })).map((item) => item.id)).toContain(course.id);

    const unarchived = await service.updateCourse(course.id, { archived: false });
    expect(Boolean(unarchived.archived)).toBe(false);
    expect((await service.listCourses()).map((item) => item.id)).toContain(course.id);

    await service.deleteCourse(course.id);
    expect((await service.listCourses({ includeArchived: true })).map((item) => item.id)).not.toContain(course.id);
  });
});
