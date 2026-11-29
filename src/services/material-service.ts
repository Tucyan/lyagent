import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { SafeFilesystem, UnsafePathError } from "../core/safe-filesystem.js";

export type ImportStatus = "uploaded" | "ready" | "published" | "failed";

export interface Course {
  id: string;
  name: string;
  createdAt: string;
  archivedAt?: string;
  deletionPending?: true;
}

export interface ImportRecord {
  id: string;
  courseId: string;
  status: ImportStatus;
  sourceFiles: string[];
  draftVersion: number;
  manifestHash?: string;
  baseReleaseId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SourceSection {
  id: string;
  sourcePath: string;
  title: string;
  content: string;
}

export interface KnowledgePlan {
  documents: Array<{
    path: string;
    title: string;
    sectionIds: string[];
  }>;
}

export interface DraftSummary {
  version: number;
  manifestHash: string;
  tree: KnowledgeTreeEntry[];
}

export interface KnowledgeTreeEntry {
  path: string;
  type: "file";
  title: string;
  sourceSectionIds: string[];
}

export interface KnowledgeRelease {
  id: string;
  courseId: string;
  importId: string;
  manifestHash: string;
  treeHash?: string;
  createdAt: string;
}

export interface ActiveKnowledgeReleaseSnapshot {
  release: KnowledgeRelease;
  tree: KnowledgeTreeEntry[];
  contentHashes: ReadonlyMap<string, string>;
}

interface ContentManifestEntry {
  path: string;
  sourceSectionIds: string[];
  contentHash: string;
}

interface StoredReleaseManifest {
  manifestHash?: string;
  manifestIndexHash?: string;
  contentManifestHash?: string;
  treeHash?: string;
  files?: string[];
  entries?: ContentManifestEntry[];
}

export type DraftOperation =
  | { type: "rename"; path: string; name: string }
  | { type: "move"; path: string; directory: string }
  | { type: "delete"; path: string }
  | { type: "create"; path: string; title?: string | undefined; content?: string | undefined };

interface StoredImport extends ImportRecord {
  sections: SourceSection[];
}

interface StoredDraft extends DraftSummary {
  plan: KnowledgePlan;
}

interface PublicationJournal {
  importId: string;
  releaseId: string;
  importUpdatedAt: string;
}

interface PublicationState extends PublicationJournal {
  committed: boolean;
}

type DraftErrorCode = "DRAFT_EMPTY" | "DRAFT_PATH_INVALID" | "DRAFT_PATH_DUPLICATE" | "DRAFT_DOCUMENT_TOO_LARGE"
  | "DRAFT_DOCUMENT_NOT_FOUND" | "DRAFT_ALREADY_PUBLISHED";

const materialLocks = new Map<string, Promise<unknown>>();

export class KnowledgeReleaseError extends Error {
  constructor(message: string, public readonly code?: DraftErrorCode) {
    super(message);
    this.name = "KnowledgeReleaseError";
  }
}

export class MaterialService {
  public readonly root: string;
  private readonly filesystem: SafeFilesystem;
  private readonly courseUpdates = new Map<string, Promise<Course>>();
  private readonly verifiedLegacyContentHashes = new Map<string, ReadonlyMap<string, string>>();

  constructor(root: string) {
    this.root = path.resolve(root);
    this.filesystem = new SafeFilesystem(this.root);
  }

  async createCourse(name: string): Promise<Course> {
    const normalizedName = name.trim();
    if (normalizedName.length === 0 || normalizedName.length > 100) {
      throw new KnowledgeReleaseError("Course name must be between 1 and 100 characters");
    }
    const course: Course = { id: randomUUID(), name: normalizedName, createdAt: new Date().toISOString() };
    await this.filesystem.writeText(this.courseFile(course.id), this.stringify(course));
    return course;
  }

  async listCourses({ includeArchived = false }: { includeArchived?: boolean } = {}): Promise<Course[]> {
    const [directories, deletionMarkers] = await Promise.all([
      this.filesystem.listDirectories("knowledge"),
      this.filesystem.listFiles("course-deletions"),
    ]);
    const ids = new Set([...directories, ...deletionMarkers.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))]);
    const courses = await Promise.all(Array.from(ids, async (id) => {
      try { return await this.getCourse(id); }
      catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    }));
    return courses
      .filter((course): course is Course => course !== undefined && (includeArchived || (!course.archivedAt && !course.deletionPending)))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async updateCourse(courseId: string, patch: { name?: string; archived?: boolean }): Promise<Course> {
    const update = (this.courseUpdates.get(courseId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const course = await this.getCourse(courseId);
      if (patch.name !== undefined) {
        const name = patch.name.trim();
        if (!name || name.length > 100)
          throw new KnowledgeReleaseError("Course name must be between 1 and 100 characters");
        course.name = name;
      }
      if (patch.archived === true) course.archivedAt ??= new Date().toISOString();
      if (patch.archived === false) delete course.archivedAt;
      await this.filesystem.writeText(this.courseFile(courseId), this.stringify(course));
      return course;
    });
    this.courseUpdates.set(courseId, update);
    try { return await update; }
    finally {
      if (this.courseUpdates.get(courseId) === update) this.courseUpdates.delete(courseId);
    }
  }

  async beginCourseDeletion(course: Course): Promise<void> {
    if (!course.deletionPending)
      await this.filesystem.writeText(this.deletionMarker(course.id), this.stringify({ ...course, deletionPending: true }));
  }

  async isCourseDeletionPending(courseId: string): Promise<boolean> {
    return (await this.readDeletionMarker(courseId))?.deletionPending === true;
  }

  async deleteCourseKnowledge(courseId: string): Promise<void> {
    const course = await this.getCourse(courseId);
    for (const source of ["materials", "removed-materials"]) {
      const directory = `inbox/${source}`;
      for (const importId of await this.filesystem.listDirectories(directory)) {
        let imported: StoredImport;
        try { imported = await this.readJson<StoredImport>(`${directory}/${importId}/import.json`); }
        catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (imported.courseId === course.id && imported.id === importId)
          await this.filesystem.moveDirectory(`${directory}/${importId}`, `course-deletions/imports/${course.id}/${source}/${importId}`);
      }
    }
    await this.removeCourseDirectory(`course-deletions/imports/${course.id}`);
    await this.removeCourseDirectory(`knowledge/${course.id}`);
    if (course.deletionPending) await this.filesystem.removeFile(this.deletionMarker(course.id));
  }

  private async removeCourseDirectory(directory: string): Promise<void> {
    try { await this.filesystem.removeDirectory(directory); }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private deletionMarker(courseId: string): string {
    return `course-deletions/${courseId}.json`;
  }

  private async readDeletionMarker(courseId: string): Promise<Course | undefined> {
    try { return await this.readJson<Course>(this.deletionMarker(courseId)); }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async createImport(courseId: string, files: Array<{ relativePath: string; content: string }>): Promise<ImportRecord> {
    if (files.length === 0 || files.length > 200) throw new KnowledgeReleaseError("An import must contain between 1 and 200 files");
    const totalSize = files.reduce((total, file) => total + Buffer.byteLength(file.content), 0);
    if (totalSize > 100 * 1024 * 1024) throw new KnowledgeReleaseError("Import exceeds the 100 MB limit");
    return this.storeImport(courseId, files);
  }

  private async storeImport(courseId: string, files: Array<{ relativePath: string; content: string }>, baseReleaseId?: string): Promise<StoredImport> {
    await this.getCourse(courseId);
    const sourceFiles = [...new Set(files.map((file) => file.relativePath))].sort();
    if (sourceFiles.length !== files.length) throw new KnowledgeReleaseError("An import cannot contain duplicate paths");

    const id = randomUUID();
    const now = new Date().toISOString();
    const sections: SourceSection[] = [];
    for (const file of files) {
      if (Buffer.byteLength(file.content) > 10 * 1024 * 1024) throw new KnowledgeReleaseError(`File is too large: ${file.relativePath}`);
      const safePath = this.sourceFile(id, file.relativePath);
      await this.filesystem.writeText(safePath, file.content);
      sections.push(...splitSections(file.relativePath, file.content));
    }
    const imported: StoredImport = {
      id,
      courseId,
      status: "uploaded",
      sourceFiles,
      sections,
      draftVersion: 0,
      ...(baseReleaseId ? { baseReleaseId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.writeImport(imported);
    return imported;
  }

  async getImport(courseId: string, importId: string): Promise<ImportRecord> {
    return this.withMaterialLock(`releases:${courseId}`, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      return this.projectImport(imported, await this.readPublicationState(courseId));
    });
  }

  async listDrafts(courseId: string): Promise<ImportRecord[]> {
    await this.getCourse(courseId);
    return this.withMaterialLock(`releases:${courseId}`, async () => {
      const publication = await this.readPublicationState(courseId);
      const entries = await this.filesystem.listDirectories("inbox/materials");
      const drafts = await Promise.all(entries.map(async (importId) => {
        try {
          const { sections: _sections, ...imported } = await this.readImport(importId);
          if (imported.courseId !== courseId) return undefined;
          const projected = this.projectImport(imported, publication);
          return projected.status === "ready" ? projected : undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return undefined;
        }
      }));
      return drafts.filter((imported) => imported !== undefined)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
  }

  async getSourceSections(courseId: string, importId: string): Promise<SourceSection[]> {
    const imported = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    return imported.sections.map(({ content, ...section }) => ({ ...section, content }));
  }

  async createManualDraft(courseId: string, file: { relativePath: string; content: string }): Promise<ImportRecord> {
    const relativePath = file.relativePath.replaceAll("\\", "/");
    validateDocumentPath(relativePath);
    const created = await this.createImport(courseId, [{ ...file, relativePath }]);
    return this.withDraftLock(courseId, created.id, async () => {
      const imported = await this.readImport(created.id);
      const documents = [{
        path: relativePath,
        title: handoutTitle(relativePath, file.content),
        sectionIds: imported.sections.map(({ id }) => id),
      }];
      const draft = await this.commitManualDraft(courseId, imported, documents, [file.content]);
      const { sections: _sections, ...summary } = imported;
      return { ...summary, status: "ready", draftVersion: draft.version, manifestHash: draft.manifestHash };
    });
  }

  async renderPlan(courseId: string, importId: string, plan: KnowledgePlan, documentContents?: readonly string[], expectedVersion?: number): Promise<DraftSummary> {
    return this.withDraftLock(courseId, importId, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      if (imported.status === "published") throw new KnowledgeReleaseError("Published imports cannot be edited", "DRAFT_ALREADY_PUBLISHED");
      if (expectedVersion !== undefined && imported.draftVersion !== expectedVersion)
        throw new KnowledgeReleaseError("Draft has changed; refresh before editing");
      const tree = validatePlan(imported.sections, plan);
      const sections = new Map(imported.sections.map((section) => [section.id, section.content]));
      const contents = plan.documents.map((document, index) => documentContents?.[index]
        ?? document.sectionIds.map((id) => sections.get(id) ?? "").join("\n"));
      return this.commitDraft(courseId, imported, plan, tree, contents);
    });
  }

  async getDraft(courseId: string, importId: string): Promise<DraftSummary> {
    return this.withDraftLock(courseId, importId, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      return this.readReadyDraft(courseId, imported);
    });
  }

  async editDraft(courseId: string, importId: string, expectedVersion: number, operations: DraftOperation[]): Promise<DraftSummary> {
    return this.withDraftLock(courseId, importId, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      const draft = await this.readReadyDraft(courseId, imported);
      if (draft.version !== expectedVersion) throw new KnowledgeReleaseError("Draft has changed; refresh before editing");
      const currentContents = await Promise.all(draft.plan.documents.map(({ path: documentPath }) =>
        this.filesystem.readText(this.stagingFile(courseId, importId, documentPath))));
      const documents = draft.plan.documents.map((document) => ({ ...document }));
      for (const operation of operations) {
        if (operation.type === "create") {
          const content = operation.content ?? "";
          documents.push({ path: operation.path, title: operation.title ?? handoutTitle(operation.path, content), sectionIds: [] });
          currentContents.push(content);
          continue;
        }
        const index = documents.findIndex((document) => document.path === operation.path);
        const document = documents[index];
        if (!document) throw new KnowledgeReleaseError("Draft document does not exist", "DRAFT_DOCUMENT_NOT_FOUND");
        if (operation.type === "delete") {
          documents.splice(index, 1);
          currentContents.splice(index, 1);
          continue;
        }
        const directory = operation.type === "move" ? operation.directory : path.posix.dirname(document.path);
        const name = operation.type === "rename" ? operation.name : path.posix.basename(document.path);
        if (/[\\/]/.test(name)) throw new KnowledgeReleaseError("Invalid knowledge document path", "DRAFT_PATH_INVALID");
        documents[index] = { ...document, path: directory === "." ? name : `${directory}/${name}` };
      }
      return this.commitManualDraft(courseId, imported, documents, currentContents);
    });
  }

  async updateDraftContent(courseId: string, importId: string, expectedVersion: number, relativePath: string, content: string): Promise<DraftSummary> {
    return this.withDraftLock(courseId, importId, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      const draft = await this.readReadyDraft(courseId, imported);
      if (draft.version !== expectedVersion) throw new KnowledgeReleaseError("Draft has changed; refresh before editing");
      if (!draft.tree.some((entry) => entry.path === relativePath))
        throw new KnowledgeReleaseError("Draft document does not exist", "DRAFT_DOCUMENT_NOT_FOUND");
      const contents = await Promise.all(draft.plan.documents.map(({ path: documentPath }) => documentPath.replaceAll("\\", "/") === relativePath
        ? content
        : this.filesystem.readText(this.stagingFile(courseId, importId, documentPath))));
      return this.commitManualDraft(courseId, imported, draft.plan.documents, contents);
    });
  }

  async deleteDraft(courseId: string, importId: string): Promise<void> {
    return this.withDraftLock(courseId, importId, async () => {
      const source = `inbox/materials/${importId}`;
      const sourceTrash = `inbox/removed-materials/${importId}`;
      const staging = this.stagingRelativeDirectory(courseId, importId);
      const stagingTrash = this.removedDraftDirectory(courseId, importId);
      const hasSource = await this.filesystem.directoryExists(source);
      const imported = hasSource ? await this.readImport(importId) : await this.readJson<StoredImport>(`${sourceTrash}/import.json`);
      this.assertImportCourse(imported, courseId);
      if (imported.status === "published") throw new KnowledgeReleaseError("Published imports cannot be deleted", "DRAFT_ALREADY_PUBLISHED");

      if (hasSource) {
        await this.recoverDraftStaging(courseId, imported);
        const hasStaging = await this.filesystem.directoryExists(staging);
        if (hasStaging) await this.filesystem.moveDirectory(staging, stagingTrash);
        try {
          await this.filesystem.moveDirectory(source, sourceTrash);
        } catch (error) {
          if (hasStaging) await this.filesystem.moveDirectory(stagingTrash, staging);
          throw error;
        }
      }
      await this.removeDirectoryIfPresent(`${staging}.next`);
      await this.removeDirectoryIfPresent(stagingTrash);
      await this.removeDirectoryIfPresent(sourceTrash);
    });
  }

  async publish(courseId: string, importId: string, expectedVersion: number, expectedManifestHash: string): Promise<KnowledgeRelease> {
    return this.withDraftLock(courseId, importId, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      if (imported.status !== "ready") throw new KnowledgeReleaseError("Only ready imports can be published");
      const draft = await this.readReadyDraft(courseId, imported);
      if (draft.version !== expectedVersion || draft.manifestHash !== expectedManifestHash) {
        throw new KnowledgeReleaseError("Draft has changed; refresh before publishing");
      }
      await this.validateDraftLinks(courseId, importId, draft.tree);
      const staging = this.stagingRelativeDirectory(courseId, importId);
      const contentEntries = await this.calculateManifestEntries(staging, draft.tree);
      if (hashJson(contentEntries) !== draft.manifestHash)
        throw new KnowledgeReleaseError("Draft content manifest does not match its content");
      const treeHash = hashJson(draft.tree);
      const files = draft.tree.map(({ path: targetPath }) => targetPath);
      const manifestIndex = { contentManifestHash: draft.manifestHash, treeHash, files, entries: contentEntries };
      const manifestIndexHash = hashJson(manifestIndex);
      const release: KnowledgeRelease = {
        id: randomUUID(),
        courseId,
        importId,
        manifestHash: hashJson({ manifestIndexHash, treeHash }),
        treeHash,
        createdAt: new Date().toISOString(),
      };
      return this.withMaterialLock(`releases:${courseId}`, async () => {
        await this.reconcilePublication(courseId);
        const journal: PublicationJournal = { importId, releaseId: release.id, importUpdatedAt: imported.updatedAt };
        await this.filesystem.writeText(this.publicationFile(courseId), this.stringify(journal));
        try {
          await this.filesystem.writeText(`${staging}/index/release.json`, this.stringify(release));
          await this.filesystem.writeText(`${staging}/index/manifest.json`, this.stringify({
            manifestHash: release.manifestHash,
            ...manifestIndex,
            manifestIndexHash,
          }));
          await this.filesystem.moveDirectory(staging, this.releaseRelativeDirectory(courseId, release.id));
          await this.writeImport({ ...imported, status: "published", updatedAt: new Date().toISOString() });
          // The active pointer is the commit. Recovery uses it to distinguish rollback from cleanup.
          await this.filesystem.writeText(this.activeFile(courseId), this.stringify({ releaseId: release.id, manifestHash: release.manifestHash }));
        } catch (error) {
          await this.reconcilePublication(courseId).catch(() => undefined);
          throw error;
        }
        await this.filesystem.removeFile(this.publicationFile(courseId)).catch(() => undefined);
        return release;
      });
    });
  }

  async getActiveRelease(courseId: string): Promise<KnowledgeRelease | undefined> {
    return (await this.getActiveReleaseSnapshot(courseId))?.release;
  }

  async getActiveReleaseSnapshot(courseId: string): Promise<ActiveKnowledgeReleaseSnapshot | undefined> {
    await this.getCourse(courseId);
    try {
      const active = await this.readJson<{ releaseId: string; manifestHash: string }>(this.activeFile(courseId));
      const release = await this.readJson<KnowledgeRelease>(this.releaseFile(courseId, active.releaseId, "index/release.json"));
      if (release.courseId !== courseId || release.id !== active.releaseId || release.manifestHash !== active.manifestHash)
        throw new KnowledgeReleaseError("Active knowledge release pointer does not match release metadata");
      const integrity = await this.verifyReleaseIntegrity(courseId, release);
      return { release, ...integrity };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async listReleases(courseId: string): Promise<KnowledgeRelease[]> {
    return this.withMaterialLock(`releases:${courseId}`, async () => {
      try {
        const publication = await this.readPublicationState(courseId);
        const entries = await this.filesystem.listDirectories(`knowledge/${courseId}/releases`);
        const releases = await Promise.all(entries.filter((releaseId) => publication?.committed || releaseId !== publication?.releaseId)
          .map((releaseId) => this.readJson<KnowledgeRelease>(this.releaseFile(courseId, releaseId, "index/release.json"))));
        return releases.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    });
  }

  async getReleaseTree(courseId: string, releaseId: string): Promise<KnowledgeTreeEntry[]> {
    const release = await this.readPublishedRelease(courseId, releaseId);
    return (await this.verifyReleaseIntegrity(courseId, release)).tree;
  }

  async createRevisionDraft(courseId: string, releaseId: string): Promise<{ imported: ImportRecord; draft: DraftSummary }> {
    const release = await this.readPublishedRelease(courseId, releaseId);
    const { tree, contentHashes } = await this.verifyReleaseIntegrity(courseId, release);
    const files = await Promise.all(tree.map(async ({ path: relativePath }) => ({
      relativePath,
      content: await this.readVerifiedReleaseDocument(courseId, releaseId, relativePath, contentHashes.get(relativePath)),
    })));
    const created = await this.storeImport(courseId, files, releaseId);
    const sectionIdsByPath = new Map<string, string[]>();
    for (const section of created.sections) {
      const sectionIds = sectionIdsByPath.get(section.sourcePath) ?? [];
      sectionIds.push(section.id);
      sectionIdsByPath.set(section.sourcePath, sectionIds);
    }
    const draft = await this.renderPlan(courseId, created.id, {
      documents: tree.map((entry) => ({
        path: entry.path,
        title: entry.title,
        sectionIds: sectionIdsByPath.get(entry.path) ?? [],
      })),
    }, files.map(({ content }) => content));
    const { sections: _sections, ...imported } = await this.readImport(created.id);
    return { imported, draft };
  }

  async activateRelease(courseId: string, releaseId: string): Promise<KnowledgeRelease> {
    return this.withMaterialLock(`releases:${courseId}`, async () => {
      await this.reconcilePublication(courseId);
      const release = await this.readReleaseMetadata(courseId, releaseId);
      await this.verifyReleaseIntegrity(courseId, release);
      await this.filesystem.writeText(this.activeFile(courseId), this.stringify({ releaseId, manifestHash: release.manifestHash }));
      return release;
    });
  }

  async readReleaseContent(courseId: string, releaseId: string, relativePath: string): Promise<string> {
    const release = await this.readPublishedRelease(courseId, releaseId);
    const integrity = await this.verifyReleaseIntegrity(courseId, release);
    if (!integrity.tree.some(({ path: targetPath }) => targetPath === relativePath))
      throw new KnowledgeReleaseError("Requested document is not part of the release");
    return this.readVerifiedReleaseDocument(courseId, releaseId, relativePath, integrity.contentHashes.get(relativePath));
  }

  private async readPublishedRelease(courseId: string, releaseId: string): Promise<KnowledgeRelease> {
    return this.withMaterialLock(`releases:${courseId}`, async () => {
      const publication = await this.readPublicationState(courseId);
      if (publication?.releaseId === releaseId && !publication.committed)
        throw new KnowledgeReleaseError("Knowledge release has not been published");
      return this.readReleaseMetadata(courseId, releaseId);
    });
  }

  private async readReleaseMetadata(courseId: string, releaseId: string): Promise<KnowledgeRelease> {
    const release = await this.readJson<KnowledgeRelease>(this.releaseFile(courseId, releaseId, "index/release.json"));
    if (release.courseId !== courseId || release.id !== releaseId)
      throw new KnowledgeReleaseError("Release metadata does not match the requested version");
    return release;
  }

  private async readVerifiedReleaseDocument(courseId: string, releaseId: string, relativePath: string, expectedHash: string | undefined): Promise<string> {
    const content = await this.filesystem.readText(this.releaseFile(courseId, releaseId, relativePath));
    if (hashText(content) !== expectedHash)
      throw new KnowledgeReleaseError("Knowledge release document integrity validation failed");
    return content;
  }

  private async verifyReleaseIntegrity(courseId: string, release: KnowledgeRelease): Promise<Pick<ActiveKnowledgeReleaseSnapshot, "tree" | "contentHashes">> {
    let tree: KnowledgeTreeEntry[];
    try {
      tree = await this.readJson<KnowledgeTreeEntry[]>(this.releaseFile(courseId, release.id, "index/tree.json"));
      if (!Array.isArray(tree) || tree.some((entry) => !entry || typeof entry.path !== "string" || entry.type !== "file"
        || typeof entry.title !== "string" || !Array.isArray(entry.sourceSectionIds)))
        throw new Error("Invalid release tree");
      const treeHash = hashJson(tree);
      if (release.treeHash && treeHash !== release.treeHash)
        throw new Error("Release tree hash does not match its metadata");
      if (!release.treeHash) {
        // Older releases predate treeHash; publish kept the original draft as a second tree record.
        const draft = await this.readJson<StoredDraft>(this.releaseFile(courseId, release.id, "index/draft.json"));
        if (draft.manifestHash !== release.manifestHash || hashJson(draft.tree) !== treeHash)
          throw new Error("Legacy release tree does not match its preserved draft");
      }
      const manifest = await this.readJson<StoredReleaseManifest>(this.releaseFile(courseId, release.id, "index/manifest.json"));
      let entries: ContentManifestEntry[];
      if (manifest.manifestIndexHash !== undefined || manifest.entries !== undefined) {
        if (!isContentManifest(manifest.entries, tree)) throw new Error("Release manifest entries are invalid");
        if (!sameKeys(manifest, ["manifestHash", "contentManifestHash", "treeHash", "files", "entries", "manifestIndexHash"]))
          throw new Error("Release manifest index has unexpected fields");
        entries = manifest.entries;
        const contentManifestHash = hashJson(entries);
        if (manifest.manifestHash !== release.manifestHash || manifest.contentManifestHash !== contentManifestHash || manifest.treeHash !== treeHash ||
          !samePaths(manifest.files, tree.map(({ path: targetPath }) => targetPath)))
          throw new Error("Release manifest index does not match its contents");
        const manifestIndex = { contentManifestHash, treeHash, files: manifest.files, entries };
        const manifestIndexHash = hashJson(manifestIndex);
        if (manifest.manifestIndexHash !== manifestIndexHash ||
          hashJson({ manifestIndexHash, treeHash }) !== release.manifestHash)
          throw new Error("Release manifest hash does not match its metadata");
      } else {
        // Older releases have no per-file hash index. Verify the whole body set
        // once per persistent MaterialService instance, then every caller still
        // hashes the selected body immediately before use.
        const cacheKey = `${courseId}:${release.id}:${release.manifestHash}`;
        const cachedHashes = this.verifiedLegacyContentHashes.get(cacheKey);
        const cacheUsable = Boolean(cachedHashes && cachedHashes.size === tree.length && tree.every(({ path: targetPath }) => cachedHashes.has(targetPath)));
        if (cacheUsable && cachedHashes) {
          entries = tree.map(({ path: targetPath, sourceSectionIds }) => ({
            path: targetPath,
            sourceSectionIds: [...sourceSectionIds],
            contentHash: cachedHashes.get(targetPath)!,
          }));
        } else {
          entries = await this.calculateManifestEntries(this.releaseRelativeDirectory(courseId, release.id), tree);
        }
        const contentManifestHash = hashJson(entries);
        if ((manifest.contentManifestHash && manifest.contentManifestHash !== contentManifestHash) ||
          (manifest.manifestHash && manifest.manifestHash !== release.manifestHash) ||
          (manifest.files && !samePaths(manifest.files, tree.map(({ path: targetPath }) => targetPath))))
          throw new Error("Release content hash does not match its manifest");
        const manifestHash = release.treeHash
          ? hashJson({ contentManifestHash, treeHash })
          : contentManifestHash;
        if (manifestHash !== release.manifestHash)
          throw new Error("Release content hash does not match its metadata");
        if (!cacheUsable) this.verifiedLegacyContentHashes.set(cacheKey, new Map(entries.map(({ path: targetPath, contentHash }) => [targetPath, contentHash])));
      }
      return { tree, contentHashes: new Map(entries.map(({ path: targetPath, contentHash }) => [targetPath, contentHash])) };
    } catch (error: unknown) {
      if (error instanceof KnowledgeReleaseError) throw error;
      throw new KnowledgeReleaseError("Knowledge release integrity validation failed");
    }
  }

  async readDraftContent(courseId: string, importId: string, relativePath: string): Promise<string> {
    return this.withDraftLock(courseId, importId, async () => {
      const imported = await this.readImport(importId);
      this.assertImportCourse(imported, courseId);
      const draft = await this.readReadyDraft(courseId, imported);
      if (!draft.tree.some((entry) => entry.path === relativePath))
        throw new KnowledgeReleaseError("Draft document does not exist", "DRAFT_DOCUMENT_NOT_FOUND");
      return this.filesystem.readText(this.stagingFile(courseId, importId, relativePath));
    });
  }

  private async readReadyDraft(courseId: string, imported: StoredImport): Promise<StoredDraft> {
    if (imported.status !== "ready") throw new KnowledgeReleaseError("Import does not have a ready draft");
    await this.recoverDraftStaging(courseId, imported);
    return this.readJson<StoredDraft>(this.stagingFile(courseId, imported.id, "index/draft.json"));
  }

  private async recoverDraftStaging(courseId: string, imported: StoredImport): Promise<void> {
    const staging = this.stagingRelativeDirectory(courseId, imported.id);
    const backup = `${staging}.previous`;
    const interruptedDelete = this.removedDraftDirectory(courseId, imported.id);
    if (await this.filesystem.directoryExists(interruptedDelete) && !await this.filesystem.directoryExists(staging))
      await this.filesystem.moveDirectory(interruptedDelete, staging);
    if (!await this.filesystem.directoryExists(backup)) return;
    const hasStaging = await this.filesystem.directoryExists(staging);
    if (hasStaging) {
      const draft = await this.readJson<StoredDraft>(`${staging}/index/draft.json`);
      if (draft.version === imported.draftVersion && draft.manifestHash === imported.manifestHash) {
        await this.filesystem.removeDirectory(backup);
        return;
      }
      await this.filesystem.removeDirectory(staging);
    }
    await this.filesystem.moveDirectory(backup, staging);
  }

  private withDraftLock<T>(courseId: string, importId: string, action: () => Promise<T>): Promise<T> {
    return this.withMaterialLock(`draft:${importId}`, async () => {
      await this.withMaterialLock(`releases:${courseId}`, () => this.reconcilePublication(courseId, importId));
      return action();
    });
  }

  private async readPublicationState(courseId: string): Promise<PublicationState | undefined> {
    let journal: PublicationJournal;
    try {
      journal = await this.readJson<PublicationJournal>(this.publicationFile(courseId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    if (!journal || !uuid.test(journal.importId) || !uuid.test(journal.releaseId) || typeof journal.importUpdatedAt !== "string")
      throw new KnowledgeReleaseError("Invalid knowledge publication journal");
    let active: { releaseId: string } | undefined;
    try {
      active = await this.readJson<{ releaseId: string }>(this.activeFile(courseId));
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { ...journal, committed: active?.releaseId === journal.releaseId };
  }

  private projectImport<T extends ImportRecord>(imported: T, publication: PublicationState | undefined): T {
    if (publication && !publication.committed && publication.importId === imported.id)
      return { ...imported, status: "ready", updatedAt: publication.importUpdatedAt };
    return imported;
  }

  // Call inside the course release lock. Until the pointer is committed the staging
  // directory and import metadata can be restored repeatedly after an interruption.
  private async reconcilePublication(courseId: string, importId?: string): Promise<void> {
    const publication = await this.readPublicationState(courseId);
    if (!publication || (importId && importId !== publication.importId)) return;
    if (!publication.committed) {
      const imported = await this.readImport(publication.importId);
      this.assertImportCourse(imported, courseId);
      if (imported.id !== publication.importId) throw new KnowledgeReleaseError("Publication import metadata does not match its directory");
      const staging = this.stagingRelativeDirectory(courseId, imported.id);
      const releaseDirectory = this.releaseRelativeDirectory(courseId, publication.releaseId);
      if (await this.filesystem.directoryExists(releaseDirectory)) {
        const release = await this.readJson<KnowledgeRelease>(`${releaseDirectory}/index/release.json`);
        if (release.id !== publication.releaseId || release.importId !== imported.id || release.courseId !== courseId)
          throw new KnowledgeReleaseError("Publication release metadata does not match the journal");
        await this.filesystem.moveDirectory(releaseDirectory, staging);
      }
      const draft = await this.readJson<StoredDraft>(`${staging}/index/draft.json`);
      const entries = await this.calculateManifestEntries(staging, draft.tree);
      await this.filesystem.writeText(`${staging}/index/manifest.json`, this.stringify({
        manifestHash: draft.manifestHash, files: draft.tree.map(({ path: documentPath }) => documentPath), entries,
      }));
      try {
        await this.filesystem.removeFile(`${staging}/index/release.json`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (imported.status !== "ready") await this.writeImport(this.projectImport(imported, publication));
    }
    await this.filesystem.removeFile(this.publicationFile(courseId));
  }

  private async withMaterialLock<T>(scope: string, action: () => Promise<T>): Promise<T> {
    const key = `${process.platform === "win32" ? this.root.toLowerCase() : this.root}:${scope.toLowerCase()}`;
    const pending = (materialLocks.get(key) ?? Promise.resolve()).then(action);
    const tail = pending.catch(() => undefined);
    materialLocks.set(key, tail);
    try {
      return await pending;
    } finally {
      if (materialLocks.get(key) === tail) materialLocks.delete(key);
    }
  }

  private async commitManualDraft(courseId: string, imported: StoredImport, documents: KnowledgePlan["documents"], contents: string[]): Promise<DraftSummary> {
    if (documents.length === 0) throw new KnowledgeReleaseError("Draft must keep at least one document", "DRAFT_EMPTY");
    const plan = { documents: documents.map((document) => ({ ...document, path: document.path.replaceAll("\\", "/") })) };
    const paths = new Set<string>();
    const tree: KnowledgeTreeEntry[] = plan.documents.map((document) => {
      if (!document.title.trim()) throw new KnowledgeReleaseError("Document title is required");
      validateDocumentPath(document.path);
      const key = document.path.toLowerCase();
      if (paths.has(key)) throw new KnowledgeReleaseError(`Duplicate target path: ${document.path}`, "DRAFT_PATH_DUPLICATE");
      paths.add(key);
      return { path: document.path, type: "file", title: document.title.trim(), sourceSectionIds: [...document.sectionIds] };
    });
    return this.commitDraft(courseId, imported, plan, tree.sort((left, right) => left.path.localeCompare(right.path)), contents);
  }

  private async commitDraft(courseId: string, imported: StoredImport, plan: KnowledgePlan, tree: KnowledgeTreeEntry[], contents: string[]): Promise<DraftSummary> {
    const nextVersion = imported.draftVersion + 1;
    const staging = this.stagingRelativeDirectory(courseId, imported.id);
    await this.recoverDraftStaging(courseId, imported);
    const temporary = `${staging}.next`;
    const backup = `${staging}.previous`;
    let previousMoved = false;
    let replacementInstalled = false;
    let committed = false;
    try {
      await this.removeDirectoryIfPresent(temporary);
      await this.filesystem.ensureDirectory(temporary);
      for (const [index, document] of plan.documents.entries()) {
        const content = contents[index]!;
        if (Buffer.byteLength(content) > 10 * 1024 * 1024)
          throw new KnowledgeReleaseError(`File is too large: ${document.path}`, "DRAFT_DOCUMENT_TOO_LARGE");
        await this.filesystem.writeText(`${temporary}/${document.path}`, content);
      }
      const entries = await this.calculateManifestEntries(temporary, tree);
      const manifestHash = hashJson(entries);
      const draft: StoredDraft = { version: nextVersion, manifestHash, tree, plan };
      await this.filesystem.writeText(`${temporary}/index/tree.json`, this.stringify(tree));
      await this.filesystem.writeText(`${temporary}/index/manifest.json`, this.stringify({ manifestHash, files: tree.map((entry) => entry.path), entries }));
      await this.filesystem.writeText(`${temporary}/index/draft.json`, this.stringify(draft));
      if (await this.filesystem.directoryExists(staging)) {
        await this.filesystem.moveDirectory(staging, backup);
        previousMoved = true;
      }
      await this.filesystem.moveDirectory(temporary, staging);
      replacementInstalled = true;
      await this.writeImport({ ...imported, status: "ready", draftVersion: nextVersion, manifestHash, updatedAt: new Date().toISOString() });
      committed = true;
      return draft;
    } catch (error) {
      if (replacementInstalled) await this.filesystem.moveDirectory(staging, temporary);
      if (previousMoved) await this.filesystem.moveDirectory(backup, staging);
      throw error;
    } finally {
      if (committed && previousMoved) await this.removeDirectoryIfPresent(backup).catch(() => undefined);
      await this.removeDirectoryIfPresent(temporary).catch(() => undefined);
    }
  }

  private async removeDirectoryIfPresent(relativePath: string): Promise<void> {
    if (await this.filesystem.directoryExists(relativePath)) await this.filesystem.removeDirectory(relativePath);
  }

  private async validateDraftLinks(courseId: string, importId: string, tree: KnowledgeTreeEntry[]): Promise<void> {
    const paths = new Set(tree.map((entry) => entry.path.replaceAll("\\", "/")));
    for (const entry of tree) {
      const text = await this.filesystem.readText(this.stagingFile(courseId, importId, entry.path));
      for (const target of markdownTargets(text)) {
        if (target.startsWith("#") || /^[a-z]+:\/\//i.test(target) || target.startsWith("mailto:")) continue;
        const decodedTarget = decodeURIComponent(target.split("#", 1)[0] ?? "");
        if (decodedTarget.length === 0) continue;
        const candidate = path.posix.normalize(path.posix.join(path.posix.dirname(entry.path.replaceAll("\\", "/")), decodedTarget));
        if (candidate.startsWith("../") || !paths.has(candidate)) {
          throw new KnowledgeReleaseError(`Broken Markdown link in ${entry.path}: ${target}`);
        }
      }
    }
  }

  private async calculateManifestEntries(rootRelativePath: string, tree: KnowledgeTreeEntry[]): Promise<ContentManifestEntry[]> {
    return Promise.all(tree.map(async ({ path: targetPath, sourceSectionIds }) => ({
      path: targetPath,
      sourceSectionIds: [...sourceSectionIds],
      contentHash: hashText(await this.filesystem.readText(`${rootRelativePath}/${targetPath}`)),
    })));
  }

  async getCourse(courseId: string): Promise<Course> {
    const course = (await this.readDeletionMarker(courseId)) ?? await this.readJson<Course>(this.courseFile(courseId));
    if (course.id !== courseId) throw new KnowledgeReleaseError("Course metadata does not match its directory");
    return course;
  }

  private async readImport(importId: string): Promise<StoredImport> {
    return this.readJson<StoredImport>(this.importFile(importId));
  }

  private async writeImport(imported: StoredImport): Promise<void> {
    await this.filesystem.writeText(this.importFile(imported.id), this.stringify(imported));
  }

  private async readJson<T>(relativePath: string): Promise<T> {
    return JSON.parse(await this.filesystem.readText(relativePath)) as T;
  }

  private courseFile(courseId: string): string {
    return `knowledge/${courseId}/course.json`;
  }

  private activeFile(courseId: string): string {
    return `knowledge/${courseId}/active.json`;
  }

  private publicationFile(courseId: string): string {
    return `knowledge/${courseId}/publication.json`;
  }

  private importFile(importId: string): string {
    return `inbox/materials/${importId}/import.json`;
  }

  private sourceFile(importId: string, relativePath: string): string {
    return `inbox/materials/${importId}/source/${relativePath.replaceAll("\\", "/")}`;
  }

  private stagingRelativeDirectory(courseId: string, importId: string): string {
    return `knowledge/${courseId}/staging/${importId}`;
  }

  private removedDraftDirectory(courseId: string, importId: string): string {
    return `knowledge/${courseId}/removed-drafts/${importId}`;
  }

  private stagingFile(courseId: string, importId: string, relativePath: string): string {
    return `knowledge/${courseId}/staging/${importId}/${relativePath}`;
  }

  private releaseRelativeDirectory(courseId: string, releaseId: string): string {
    return `knowledge/${courseId}/releases/${releaseId}`;
  }

  private releaseFile(courseId: string, releaseId: string, relativePath: string): string {
    return `knowledge/${courseId}/releases/${releaseId}/${relativePath}`;
  }

  private assertImportCourse(imported: ImportRecord, courseId: string): void {
    if (imported.courseId !== courseId) throw new KnowledgeReleaseError("Import belongs to another course");
  }

  private stringify(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
  }
}

function splitSections(sourcePath: string, content: string): SourceSection[] {
  const matches = [...content.matchAll(/^#{1,6}\s+(.+)$/gm)];
  if (matches.length === 0) return [{ id: `${sourcePath}#0`, sourcePath, title: path.basename(sourcePath), content }];
  return matches.map((match, index) => {
    const start = match.index ?? 0;
    const end = matches[index + 1]?.index ?? content.length;
    return {
      id: `${sourcePath}#${index}`,
      sourcePath,
      title: match[1]?.trim() ?? path.basename(sourcePath),
      content: content.slice(start, end),
    };
  });
}

function validatePlan(sections: SourceSection[], plan: KnowledgePlan): KnowledgeTreeEntry[] {
  if (plan.documents.length === 0) throw new KnowledgeReleaseError("Knowledge plan must contain at least one document");
  const known = new Set(sections.map((section) => section.id));
  const assigned = new Set<string>();
  const paths = new Set<string>();
  const tree: KnowledgeTreeEntry[] = [];
  for (const document of plan.documents) {
    if (!document.title.trim()) throw new KnowledgeReleaseError("Document title is required");
    const documentPath = document.path.replaceAll("\\", "/");
    if (paths.has(documentPath)) throw new KnowledgeReleaseError(`Duplicate target path: ${document.path}`);
    paths.add(documentPath);
    validateDocumentPath(documentPath);
    if (document.sectionIds.length === 0) throw new KnowledgeReleaseError(`Document ${document.path} has no source sections`);
    for (const sectionId of document.sectionIds) {
      if (!known.has(sectionId)) throw new KnowledgeReleaseError(`Unknown source section: ${sectionId}`);
      if (assigned.has(sectionId)) throw new KnowledgeReleaseError(`Source section appears more than once: ${sectionId}`);
      assigned.add(sectionId);
    }
    tree.push({ path: documentPath, type: "file", title: document.title.trim(), sourceSectionIds: [...document.sectionIds] });
  }
  for (const section of sections) {
    if (!assigned.has(section.id)) throw new KnowledgeReleaseError(`Source section is not covered: ${section.id}`);
  }
  return tree.sort((left, right) => left.path.localeCompare(right.path));
}

function markdownTargets(content: string): string[] {
  return [...content.matchAll(/!?(?:\[[^\]]*\])\(([^)\s]+)(?:\s+[^)]*)?\)/g)].map((match) => match[1] ?? "");
}

function handoutTitle(documentPath: string, content: string): string {
  return /^#{1,6}[^\S\r\n]+(.+)$/m.exec(content)?.[1]?.trim() || path.posix.basename(documentPath);
}

function validateDocumentPath(documentPath: string): void {
  const segments = documentPath.split("/");
  if (
    documentPath.length > 240
    || path.posix.isAbsolute(documentPath)
    || path.win32.isAbsolute(documentPath)
    || segments.some((segment) => !segment || /[<>:"|?*\x00-\x1f]/.test(segment) || /[ .]$/.test(segment)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(segment))
    || ![".md", ".markdown"].includes(path.posix.extname(documentPath).toLowerCase())
  ) {
    throw new KnowledgeReleaseError(`Invalid knowledge document path: ${documentPath}`, "DRAFT_PATH_INVALID");
  }
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isContentManifest(value: unknown, tree: KnowledgeTreeEntry[]): value is ContentManifestEntry[] {
  return Array.isArray(value) && value.length === tree.length && value.every((entry, index) => {
    const treeEntry = tree[index];
    return Boolean(treeEntry && entry && typeof entry === "object"
      && (entry as ContentManifestEntry).path === treeEntry.path
      && JSON.stringify((entry as ContentManifestEntry).sourceSectionIds) === JSON.stringify(treeEntry.sourceSectionIds)
      && /^[0-9a-f]{64}$/i.test((entry as ContentManifestEntry).contentHash));
  });
}

function samePaths(value: unknown, expected: string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((entry, index) => entry === expected[index]);
}

function sameKeys(value: object, expected: string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort());
}
