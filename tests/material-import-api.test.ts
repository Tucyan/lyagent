import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
});
