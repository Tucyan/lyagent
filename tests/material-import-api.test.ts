import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

    const rerunUrl = `/api/courses/${course.id}/imports/${imported.id}/rerun`;
    const staleRerun = await app.inject({ method: "POST", url: rerunUrl, payload: { expectedVersion: 1 } });
    expect(staleRerun.statusCode, staleRerun.body).toBe(409);
    expect(staleRerun.json()).toMatchObject({ code: "CONFLICT" });
    const currentDraft = await app.inject(`/api/courses/${course.id}/imports/${imported.id}/tree`);
    expect(currentDraft.json()).toMatchObject({ version: 2, tree: edited.json().tree });

    const rerun = await app.inject({ method: "POST", url: rerunUrl, payload: { expectedVersion: 2 } });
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
  it("starts an online handout draft without changing its path, and can delete it", async () => {
    const app = await serverForTest();
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "在线讲义" } })).json<{ id: string }>();
      const url = `/api/courses/${course.id}/imports`;
      const draftResponse = await app.inject({ method: "POST", url, payload: {
        manual: true, files: [{ relativePath: "week01.md", content: "# 第一周\n\n讲义正文。\n" }],
      } });
      expect(draftResponse.statusCode).toBe(201);
      const draft = draftResponse.json<{ id: string; draftVersion: number }>();
      const draftUrl = `${url}/${draft.id}`;
      const tree = await app.inject({ method: "GET", url: `${draftUrl}/tree` });
      expect(tree.json()).toMatchObject({ version: 1, tree: [{ path: "week01.md", title: "第一周" }] });
      const edit = await app.inject({ method: "PATCH", url: `${draftUrl}/tree`, payload: {
        expectedVersion: draft.draftVersion, operations: [{ type: "create", path: "week02.md" }],
      } });
      expect(edit.statusCode).toBe(200);
      expect(edit.json()).toMatchObject({ version: 2, tree: [{ path: "week01.md" }, { path: "week02.md" }] });
      const deleted = await app.inject({ method: "DELETE", url: draftUrl });
      expect(deleted.statusCode).toBe(204);
      expect((await app.inject({ method: "GET", url: draftUrl })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it("searches only verified active files and supports bounded paging", async () => {
    const app = await serverForTest();
    try {
      const course = (await app.inject({ method: "POST", url: "/api/courses", payload: { name: "检索课程" } })).json<{ id: string }>();
      const url = `/api/courses/${course.id}`;
      const search = (query: string) => app.inject({ method: "GET", url: `${url}/active/search?${query}` });
      expect((await search("q=foobar")).statusCode).toBe(409);
      const imported = (await app.inject({ method: "POST", url: `${url}/imports`, payload: {
        files: [{ relativePath: "one.md", content: "# First\n" + "shared keyword\n".repeat(24) }],
      } })).json<{ id: string; draftVersion: number; manifestHash: string }>();
      const release = (await app.inject({ method: "POST", url: `${url}/imports/${imported.id}/publish`, payload: {
        expectedVersion: imported.draftVersion, expectedManifestHash: imported.manifestHash,
      } })).json<{ id: string }>();
      await app.inject({ method: "POST", url: `${url}/imports`, payload: {
        files: [{ relativePath: "unpublished.md", content: "# Only here\nSTAGING_SECRET_ONLY" }],
      } });
      const response = await search("q=keyword&offset=1");
      expect(response.statusCode).toBe(200);
      const data = response.json<{ results: unknown[] }>();
      expect(data).toMatchObject({ releaseId: release.id, query: "keyword", totalDocuments: 1 });
      expect(data.results).toHaveLength(20);
      expect(data.results[0]).toMatchObject({ path: "01-课程/资料.md", startLine: 3, endLine: 3, excerpt: "shared keyword" });
      expect((await search("q=STAGING_SECRET_ONLY")).json()).toMatchObject({ results: [] });
      expect((await search("q=keyword&maxResults=21")).statusCode).toBe(400);
      await writeFile(path.join(roots.at(-1)!, "knowledge", course.id, "releases", release.id, "01-课程", "资料.md"), "Tampered keyword", "utf8");
      expect((await search("q=keyword")).json()).toMatchObject({ code: "ACTIVE_RELEASE_NOT_FOUND" });
    } finally { await app.close(); }
  });

});
