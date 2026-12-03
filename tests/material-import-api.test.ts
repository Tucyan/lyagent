import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/api/server.js";

const roots: string[] = [];

async function serverForTest() {
  const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-api-"));
  roots.push(root);
  return createServer({ workspaceRoot: root, materialPlanner: async (sections) => ({
    documents: [{ path: "01-课程/资料.md", title: "资料", sectionIds: sections.map((section) => section.id) }],
  }) });
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("material import API", () => {
  it("retains both the course name and archive state after concurrent changes", async () => {
    const app = await serverForTest();
    const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "旧名称" } })).json();
    const url = `/api/courses/${course.id}`;
    try {
      const changes = await Promise.all([
        app.inject({ method: "PATCH", url, payload: { name: "新名称" } }),
        app.inject({ method: "PATCH", url, payload: { archived: true } }),
      ]);
      expect(changes.map((change) => change.statusCode)).toEqual([200, 200]);
      const courses = await app.inject({ method: "GET", url: "/api/courses?includeArchived=true" });
      expect(courses.json()).toMatchObject([{ id: course.id, name: "新名称", archived: true }]);
    } finally {
      await app.close();
    }
  });

  it("rejects course deletion while an import can still write to the course", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-api-"));
    roots.push(root);
    let resume!: () => void;
    let planning!: () => void;
    const pending = new Promise<void>((resolve) => { resume = resolve; });
    const started = new Promise<void>((resolve) => { planning = resolve; });
    const app = await createServer({ workspaceRoot: root, materialPlanner: async (sections) => {
      planning();
      await pending;
      return { documents: [{ path: "资料.md", title: "资料", sectionIds: sections.map((section) => section.id) }] };
    } });
    const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "并发导入" } })).json();
    const url = `/api/courses/${course.id}`;
    const importing = app.inject({ method: "POST", url: `${url}/imports`, payload: { files: [{ relativePath: "资料.md", content: "# 资料" }] } }).then((response) => response);
    try {
      await started;
      expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(409);
    } finally {
      resume();
      await importing;
      await app.close();
    }
  });

  it("reports model configuration without exposing credentials", async () => {
    const app = await serverForTest();
    const response = await app.inject({ method: "GET", url: "/api/system/model" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ provider: "deepseek", model: "deepseek-v4-flash", configured: false });
    expect(response.body).not.toContain("DEEPSEEK_API_KEY");
    await app.close();
  });

  it("creates, processes, previews, publishes, and activates a course release", async () => {
    const app = await serverForTest();
    const created = await app.inject({ method: "POST", url: "/api/courses", payload: { name: "测试课程" } });
    expect(created.statusCode).toBe(201);
    const course = created.json() as { id: string };

    const uploaded = await app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/imports`,
      payload: { files: [{ relativePath: "slides/one.md", content: "# 第一课\n正文" }] },
    });
    expect(uploaded.statusCode).toBe(201);
    const imported = uploaded.json() as { id: string; draftVersion: number; manifestHash: string };

    const tree = await app.inject({ method: "GET", url: `/api/courses/${course.id}/imports/${imported.id}/tree` });
    expect(tree.statusCode).toBe(200);
    expect(tree.json()).toMatchObject({ version: 1, tree: [{ path: "01-课程/资料.md" }] });

    const edited = await app.inject({
      method: "PATCH", url: `/api/courses/${course.id}/imports/${imported.id}/tree`,
      payload: { expectedVersion: 1, operations: [{ type: "rename", path: "01-课程/资料.md", name: "课程资料.md" }] },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ version: 2, tree: [{ path: "01-课程/课程资料.md" }] });

    const rerun = await app.inject({ method: "POST", url: `/api/courses/${course.id}/imports/${imported.id}/rerun` });
    expect(rerun.statusCode).toBe(200);
    expect(rerun.json()).toMatchObject({ version: 3 });
    const rerunDraft = rerun.json() as { version: number; manifestHash: string };

    const published = await app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/imports/${imported.id}/publish`,
      payload: { expectedVersion: rerunDraft.version, expectedManifestHash: rerunDraft.manifestHash },
    });
    expect(published.statusCode).toBe(201);
    const release = published.json() as { id: string };

    const active = await app.inject({ method: "GET", url: `/api/courses/${course.id}/active` });
    expect(active.json()).toMatchObject({ id: release.id });
    await app.close();
  });

  it("returns conflict for a stale publish request without leaking filesystem paths", async () => {
    const app = await serverForTest();
    const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "测试课程" } })).json() as { id: string };
    const imported = (await app.inject({
      method: "POST", url: `/api/courses/${course.id}/imports`, payload: { files: [{ relativePath: "one.md", content: "# One" }] },
    })).json() as { id: string; manifestHash: string };

    const response = await app.inject({
      method: "POST", url: `/api/courses/${course.id}/imports/${imported.id}/publish`,
      payload: { expectedVersion: 0, expectedManifestHash: imported.manifestHash },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "CONFLICT" });
    expect(response.body).not.toContain("course-agent-api-");
    await app.close();
  });

  it("rejects a rerun when a newer edit was saved during planning", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-api-"));
    roots.push(root);
    let finishPlanning!: () => void;
    let reportPlanning!: () => void;
    const pending = new Promise<void>((resolve) => { finishPlanning = resolve; });
    const planning = new Promise<void>((resolve) => { reportPlanning = resolve; });
    let isRerun = false;
    const app = await createServer({ workspaceRoot: root, materialPlanner: async (sections) => {
      if (isRerun) {
        reportPlanning();
        await pending;
      }
      return { documents: [{ path: "one.md", title: "One", sectionIds: sections.map((section) => section.id) }] };
    } });
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "重新整理并发测试" } })).json() as { id: string };
      const imports = `/api/courses/${course.id}/imports`;
      const imported = (await app.inject({
        method: "POST", url: imports, payload: { files: [{ relativePath: "one.md", content: "# Original\n" }] },
      })).json() as { id: string; draftVersion: number };
      const url = `${imports}/${imported.id}`;
      isRerun = true;
      const rerunning = app.inject({ method: "POST", url: `${url}/rerun` }).then((response) => response);
      await planning;
      const saved = await app.inject({
        method: "PATCH", url: `${url}/content`,
        payload: { expectedVersion: imported.draftVersion, path: "one.md", content: "# Newer edit\n" },
      });
      finishPlanning();
      const rerun = await rerunning;
      expect(saved.statusCode).toBe(200);
      expect(rerun.statusCode).toBe(409);
      expect(rerun.json()).toMatchObject({ code: "CONFLICT" });
      expect((await app.inject({ method: "GET", url: `${url}/content?path=one.md` })).json()).toEqual({ content: "# Newer edit\n" });
    } finally {
      finishPlanning();
      await app.close();
    }
  });

  it("browses a release and edits an isolated revision through the API", async () => {
    const app = await serverForTest();
    const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "测试课程" } })).json() as { id: string };
    const imported = (await app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/imports`,
      payload: { files: [{ relativePath: "one.md", content: "# One\nOriginal content.\n" }] },
    })).json() as { id: string; draftVersion: number; manifestHash: string };
    const published = await app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/imports/${imported.id}/publish`,
      payload: { expectedVersion: imported.draftVersion, expectedManifestHash: imported.manifestHash },
    });
    const release = published.json() as { id: string };

    const releaseTree = await app.inject({ method: "GET", url: `/api/courses/${course.id}/releases/${release.id}/tree` });
    expect(releaseTree.statusCode).toBe(200);
    expect(releaseTree.json()).toEqual([expect.objectContaining({ path: "01-课程/资料.md" })]);

    const createdRevision = await app.inject({ method: "POST", url: `/api/courses/${course.id}/releases/${release.id}/revisions` });
    expect(createdRevision.statusCode).toBe(201);
    const revision = createdRevision.json() as { id: string; draftVersion: number; manifestHash: string; baseReleaseId: string };
    expect(revision).toMatchObject({ baseReleaseId: release.id, draftVersion: 1 });

    const drafts = await app.inject({ method: "GET", url: `/api/courses/${course.id}/drafts` });
    expect(drafts.statusCode).toBe(200);
    expect(drafts.json()).toEqual([expect.objectContaining({ id: revision.id, baseReleaseId: release.id })]);

    const saved = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course.id}/imports/${revision.id}/content`,
      payload: { expectedVersion: revision.draftVersion, path: "01-课程/资料.md", content: "# One\nRevised content.\n" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ version: 2 });
    expect((saved.json() as { manifestHash: string }).manifestHash).not.toBe(revision.manifestHash);

    const unchangedRelease = await app.inject({
      method: "GET",
      url: `/api/courses/${course.id}/releases/${release.id}/content?path=${encodeURIComponent("01-课程/资料.md")}`,
    });
    expect(unchangedRelease.body).toContain("Original content");
    expect(unchangedRelease.body).not.toContain("Revised content");

    const stale = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course.id}/imports/${revision.id}/content`,
      payload: { expectedVersion: revision.draftVersion, path: "01-课程/资料.md", content: "# One\nStale content.\n" },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "CONFLICT" });
    expect(stale.body).not.toContain("course-agent-api-");
    await app.close();
  });

  it("supports deleting a draft document (except the last one) and managing courses via API", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-api-"));
    roots.push(root);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => {
        const bySource = new Map<string, string[]>();
        for (const section of sections) {
          const list = bySource.get(section.sourcePath) ?? [];
          list.push(section.id);
          bySource.set(section.sourcePath, list);
        }
        return {
          documents: [...bySource.entries()].map(([sourcePath, sectionIds]) => ({
            path: sourcePath,
            title: sourcePath,
            sectionIds,
          })),
        };
      },
    });
    const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "软件工程" } })).json() as { id: string };
    const imported = (await app.inject({
      method: "POST",
      url: `/api/courses/${course.id}/imports`,
      payload: {
        files: [
          { relativePath: "doc1.md", content: "# Doc 1\nOne" },
          { relativePath: "doc2.md", content: "# Doc 2\nTwo" },
        ],
      },
    })).json() as { id: string; draftVersion: number };

    const deletedOne = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course.id}/imports/${imported.id}/tree`,
      payload: { expectedVersion: imported.draftVersion, operations: [{ type: "delete", path: "doc1.md" }] },
    });
    expect(deletedOne.statusCode).toBe(200);
    const nextDraft = deletedOne.json() as { version: number; tree: Array<{ path: string }> };
    expect(nextDraft.tree.map((entry) => entry.path)).toEqual(["doc2.md"]);

    const deletedLast = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course.id}/imports/${imported.id}/tree`,
      payload: { expectedVersion: nextDraft.version, operations: [{ type: "delete", path: "doc2.md" }] },
    });
    expect(deletedLast.statusCode).toBe(422);

    const renamedCourse = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course.id}`,
      payload: { name: "软件工程（新版）" },
    });
    expect(renamedCourse.statusCode).toBe(200);
    expect(renamedCourse.json()).toMatchObject({ id: course.id, name: "软件工程（新版）" });

    const archivedCourse = await app.inject({
      method: "PATCH",
      url: `/api/courses/${course.id}`,
      payload: { archived: true },
    });
    expect(archivedCourse.statusCode).toBe(200);
    expect(archivedCourse.json()).toMatchObject({ id: course.id, archived: true });

    const activeCourses = await app.inject({ method: "GET", url: "/api/courses" });
    expect(activeCourses.json()).toEqual([]);
    const allCourses = await app.inject({ method: "GET", url: "/api/courses?includeArchived=true" });
    expect(allCourses.json()).toHaveLength(1);

    const deletedCourse = await app.inject({ method: "DELETE", url: `/api/courses/${course.id}` });
    expect(deletedCourse.statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/api/courses?includeArchived=true" })).json()).toEqual([]);
    await app.close();
  });

  it("appends files to an active draft, deletes a draft, and converts docx via Docling", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-draft-ops-"));
    roots.push(root);
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => ({
        documents: sections.map((section, idx) => ({
          path: `doc-${idx + 1}.md`,
          title: `文档 ${idx + 1}`,
          sectionIds: [section.id],
        })),
      }),
      conversionClient: {
        async health() { return { version: "test" }; },
        async submit() { return { taskId: "task-doc-1" }; },
        async status() { return { status: "completed" }; },
        async result() {
          return {
            kind: "document",
            markdown: "# 讲义标题\n\n![流程图](assets/flow.png)\n\n正文包含 $E=mc^2$。",
            assets: [{ path: "assets/flow.png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }],
          };
        },
      },
    });
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "编译原理" } })).json() as { id: string };
      const imported = (await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports`,
        payload: { files: [{ relativePath: "ch1.md", content: "# 第一章\n词法分析" }] },
      })).json() as { id: string; draftVersion: number };

      const appended = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports/${imported.id}/files`,
        payload: {
          expectedVersion: imported.draftVersion,
          files: [{ relativePath: "ch2.md", content: "# 第二章\n语法分析" }],
        },
      });
      expect(appended.statusCode).toBe(200);
      expect(appended.json()).toMatchObject({
        version: 2,
        tree: expect.arrayContaining([
          expect.objectContaining({ path: "doc-1.md" }),
          expect.objectContaining({ path: "ch2.md" }),
        ]),
      });
      expect((await app.inject({ method: "GET", url: `/api/courses/${course.id}/drafts` })).json()).toHaveLength(1);

      const boundary = "----vitest-docling-boundary";
      const docxBytes = Buffer.from(zipSync({
        "[Content_Types].xml": new TextEncoder().encode("<Types/>"),
        "word/document.xml": new TextEncoder().encode("<document/>"),
      }));
      const multipartBody = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="lecture.docx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n`),
        docxBytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const converted = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/convert-documents`,
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: multipartBody,
      });
      expect(converted.statusCode, converted.body).toBe(200);
      const convertedJson = converted.json() as { files: Array<{ relativePath: string; content: string }> };
      expect(convertedJson.files).toHaveLength(1);
      expect(convertedJson.files[0]).toMatchObject({
        relativePath: "lecture.md",
      });
      expect(convertedJson.files[0]!.content).toContain("# 讲义标题");
      expect(convertedJson.files[0]!.content).toContain("[附图：流程图]");
      expect(convertedJson.files[0]!.content).toContain("$E=mc^2$");

      const removed = await app.inject({ method: "DELETE", url: `/api/courses/${course.id}/imports/${imported.id}` });
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toEqual({ deleted: true });
      expect((await app.inject({ method: "GET", url: `/api/courses/${course.id}/drafts` })).json()).toEqual([]);

      // Case-insensitive conflict check & large (>1.15 MB) import & .markdown conversion
      const caseImport = (await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports`,
        payload: { files: [{ relativePath: "Lesson.md", content: "# 原稿内容\n保留正文" }] },
      })).json() as { id: string; draftVersion: number };
      const caseTree = (await app.inject({
        method: "GET",
        url: `/api/courses/${course.id}/imports/${caseImport.id}/tree`,
      })).json() as { tree: Array<{ path: string }> };
      const existingPath = caseTree.tree[0]!.path;
      const caseCollision = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports/${caseImport.id}/files`,
        payload: {
          expectedVersion: caseImport.draftVersion,
          files: [{ relativePath: existingPath.toUpperCase(), content: "# 覆盖内容" }],
        },
      });
      expect(caseCollision.statusCode).toBe(422);
      const originalDoc = await app.inject({
        method: "GET",
        url: `/api/courses/${course.id}/imports/${caseImport.id}/content?path=${encodeURIComponent(existingPath)}`,
      });
      expect(originalDoc.json()).toMatchObject({ content: "# 原稿内容\n保留正文" });

      const largeBody = `# 大型讲义\n\n${"A".repeat(1_250_000)}`;
      const largeImport = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports`,
        payload: { files: [{ relativePath: "large.md", content: largeBody }] },
      });
      expect(largeImport.statusCode).toBe(201);

      const mdBoundary = "----vitest-markdown-ext";
      const mdPayload = Buffer.from(
        `--${mdBoundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.markdown"\r\nContent-Type: text/markdown\r\n\r\n# 扩展名测试\n内容\r\n--${mdBoundary}--\r\n`,
      );
      const mdConverted = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/convert-documents`,
        headers: { "content-type": `multipart/form-data; boundary=${mdBoundary}` },
        payload: mdPayload,
      });
      expect(mdConverted.statusCode).toBe(200);
      expect(mdConverted.json()).toEqual({
        files: [{ relativePath: "notes.markdown", content: "# 扩展名测试\n内容" }],
      });

      const invalidRename = await app.inject({
        method: "PATCH",
        url: `/api/courses/${course.id}/imports/${caseImport.id}/tree`,
        payload: {
          expectedVersion: caseImport.draftVersion,
          operations: [{ type: "rename", path: existingPath, name: "no-extension" }],
        },
      });
      expect(invalidRename.statusCode).toBe(422);
      expect(invalidRename.json()).toMatchObject({ code: "KNOWLEDGE_DOCUMENT_PATH_INVALID" });
    } finally {
      await app.close();
    }
  });

  it("re-slices saved staging content on rerun without losing preamble, code comments, or deleted docs, and enforces expectedVersion", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "course-agent-rerun-staging-"));
    roots.push(root);
    let capturedSections: Array<{ id: string; sourcePath: string; title: string; content: string }> = [];
    const app = await createServer({
      workspaceRoot: root,
      materialPlanner: async (sections) => {
        capturedSections = sections.map((section) => ({ ...section }));
        const bySource = new Map<string, string[]>();
        for (const section of sections) {
          const list = bySource.get(section.sourcePath) ?? [];
          list.push(section.id);
          bySource.set(section.sourcePath, list);
        }
        return {
          documents: [...bySource.entries()].map(([sourcePath, sectionIds]) => ({
            path: sourcePath,
            title: sourcePath,
            sectionIds,
          })),
        };
      },
    });
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "重切片测试" } })).json() as { id: string };
      const imported = (await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports`,
        payload: {
          files: [
            { relativePath: "keep.md", content: "# 原始标题\n原始内容\n" },
            { relativePath: "drop.md", content: "# 待删除\n应被删除\n" },
          ],
        },
      })).json() as { id: string; draftVersion: number };

      const editedBody = [
        "这是首个标题前的导语内容。",
        "",
        "# 教师保存后的标题",
        "```python",
        "# 代码注释不应切分为标题",
        "print('ok')",
        "```",
        "",
        "## 第二节",
        "教师新增正文",
      ].join("\n");

      const saved = await app.inject({
        method: "PATCH",
        url: `/api/courses/${course.id}/imports/${imported.id}/content`,
        payload: { expectedVersion: imported.draftVersion, path: "keep.md", content: editedBody },
      });
      expect(saved.statusCode).toBe(200);
      const afterSave = saved.json() as { version: number };

      const deleted = await app.inject({
        method: "PATCH",
        url: `/api/courses/${course.id}/imports/${imported.id}/tree`,
        payload: { expectedVersion: afterSave.version, operations: [{ type: "delete", path: "drop.md" }] },
      });
      expect(deleted.statusCode).toBe(200);
      const afterDelete = deleted.json() as { version: number };

      const staleRerun = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports/${imported.id}/rerun`,
        payload: { expectedVersion: afterSave.version },
      });
      expect(staleRerun.statusCode).toBe(409);

      const rerun = await app.inject({
        method: "POST",
        url: `/api/courses/${course.id}/imports/${imported.id}/rerun`,
        payload: { expectedVersion: afterDelete.version },
      });
      expect(rerun.statusCode, rerun.body).toBe(200);
      const rerunDraft = rerun.json() as { version: number; tree: Array<{ path: string }> };
      expect(rerunDraft.tree.map((entry) => entry.path)).toEqual(["keep.md"]);
      expect(capturedSections.some((section) => section.sourcePath === "drop.md")).toBe(false);
      expect(capturedSections.some((section) => section.title === "代码注释不应切分为标题")).toBe(false);
      expect(capturedSections.some((section) => section.content.includes("这是首个标题前的导语内容。"))).toBe(true);

      const reread = await app.inject({
        method: "GET",
        url: `/api/courses/${course.id}/imports/${imported.id}/content?path=keep.md`,
      });
      expect(reread.statusCode).toBe(200);
      const content = (reread.json() as { content: string }).content;
      expect(content).toContain("这是首个标题前的导语内容。");
      expect(content).toContain("# 教师保存后的标题");
      expect(content).toContain("# 代码注释不应切分为标题");
      expect(content).toContain("教师新增正文");
    } finally {
      await app.close();
    }
  });
});
