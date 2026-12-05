import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { SafeFilesystem, UnsafePathError } from "../core/safe-filesystem.js";

export type ImportStatus = "uploaded" | "ready" | "published" | "failed";

export interface Course {
  id: string;
  name: string;
  createdAt: string;
  archived?: boolean;
  archivedAt?: string;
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
  | { type: "delete"; path: string };

interface StoredImport extends ImportRecord {
  sections: SourceSection[];
  pendingPublication?: { release: KnowledgeRelease; version: number; manifestHash: string };
  publishedReleaseId?: string;
}

interface StoredDraft extends DraftSummary {
  plan: KnowledgePlan;
}

export class KnowledgeReleaseError extends Error {
  constructor(message: string, readonly code = "KNOWLEDGE_ERROR") {
    super(message);
    this.name = "KnowledgeReleaseError";
  }
}

const importUpdates = new Map<string, Promise<void>>();
const activeUpdates = new Map<string, Promise<void>>();

export class MaterialService {
  public readonly root: string;
  private readonly filesystem: SafeFilesystem;
  private readonly verifiedLegacyContentHashes = new Map<string, ReadonlyMap<string, string>>();
  private readonly courseUpdates = new Map<string, Promise<void>>();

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

  async listCourses(options: { includeArchived?: boolean } = {}): Promise<Course[]> {
    try {
      const entries = await this.filesystem.listDirectories("knowledge");
      const courses = await Promise.all(entries.map(async (courseId) => this.getCourse(courseId)));
      return courses
        .filter((course) => options.includeArchived || !course.archived)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async updateCourse(courseId: string, patch: { name?: string; archived?: boolean }): Promise<Course> {
    const previous = this.courseUpdates.get(courseId) ?? Promise.resolve();
    const update = previous.then(() => this.writeCourseUpdate(courseId, patch));
    const tail = update.then(() => undefined, () => undefined);
    this.courseUpdates.set(courseId, tail);
    try { return await update; }
    finally { if (this.courseUpdates.get(courseId) === tail) this.courseUpdates.delete(courseId); }
  }

  private async writeCourseUpdate(courseId: string, patch: { name?: string; archived?: boolean }): Promise<Course> {
    const existing = await this.getCourse(courseId);
    let nextName = existing.name;
    if (patch.name !== undefined) {
      const normalized = patch.name.trim();
      if (normalized.length === 0 || normalized.length > 100) {
        throw new KnowledgeReleaseError("Course name must be between 1 and 100 characters");
      }
      nextName = normalized;
    }
    const nextArchived = patch.archived !== undefined ? patch.archived : Boolean(existing.archived);
    const updated: Course = {
      id: existing.id,
      name: nextName,
      createdAt: existing.createdAt,
      ...(nextArchived
        ? {
            archived: true,
            archivedAt: existing.archivedAt ?? new Date().toISOString(),
          }
        : {}),
    };
    await this.filesystem.writeText(this.courseFile(courseId), this.stringify(updated));
    return updated;
  }

  async deleteCourse(courseId: string): Promise<void> {
    const importEntries = await this.filesystem.listDirectories("inbox/materials").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const importId of importEntries) {
      try {
        const imported = await this.readImport(importId);
        if (imported.courseId === courseId) {
          await this.filesystem.removeDirectory(`inbox/materials/${importId}`);
        }
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (await this.filesystem.directoryExists(`sessions/web/${courseId}`)) {
      await this.filesystem.removeDirectory(`sessions/web/${courseId}`);
    }
    if (await this.filesystem.directoryExists(`knowledge/${courseId}`)) {
      await this.filesystem.removeDirectory(`knowledge/${courseId}`);
    }
  }

  async createImport(courseId: string, files: Array<{ relativePath: string; content: string }>): Promise<ImportRecord> {
    await this.getCourse(courseId);
    if (files.length === 0 || files.length > 200) throw new KnowledgeReleaseError("An import must contain between 1 and 200 files");
    const normalizedPaths = files.map((file) => file.relativePath.replaceAll("\\", "/"));
    const sourceFiles = [...new Set(normalizedPaths)].sort();
    if (sourceFiles.length !== files.length) throw new KnowledgeReleaseError("An import cannot contain duplicate paths");
    if (new Set(normalizedPaths.map((p) => p.toLowerCase())).size !== files.length) {
      throw new KnowledgeReleaseError("导入中存在仅大小写不同的重复文件路径");
    }
    const totalSize = files.reduce((total, file) => total + Buffer.byteLength(file.content), 0);
    if (totalSize > 100 * 1024 * 1024) throw new KnowledgeReleaseError("Import exceeds the 100 MB limit");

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
      createdAt: now,
      updatedAt: now,
    };
    await this.writeImport(imported);
    return imported;
  }

  async getImport(courseId: string, importId: string): Promise<ImportRecord> {
    const { pendingPublication: _pending, publishedReleaseId: _published, ...imported } = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    return imported;
  }

  async listDrafts(courseId: string): Promise<ImportRecord[]> {
    await this.getCourse(courseId);
    try {
      const entries = await this.filesystem.listDirectories("inbox/materials");
      const drafts = await Promise.all(entries.map(async (importId) => this.readImport(importId)));
      return drafts
        .filter((imported) => imported.courseId === courseId && imported.status === "ready")
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .map(({ sections: _sections, pendingPublication: _pending, publishedReleaseId: _published, ...imported }) => imported);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async getSourceSections(courseId: string, importId: string): Promise<SourceSection[]> {
    const imported = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    return imported.sections.map(({ content, ...section }) => ({ ...section, content }));
  }

  async renderPlan(
    courseId: string,
    importId: string,
    plan: KnowledgePlan,
    documentContents?: readonly string[],
    validationSections?: readonly SourceSection[],
  ): Promise<DraftSummary> {
    return this.mutateImport(importId, () =>
      this.renderPlanUnlocked(courseId, importId, plan, documentContents, validationSections));
  }

  async planImport(
    courseId: string,
    importId: string,
    planner: (sections: SourceSection[]) => Promise<KnowledgePlan>,
    expectedVersion?: number,
  ): Promise<DraftSummary> {
    const snapshot = await this.mutateImport(importId, async () => {
      const imported = await this.readImportForMutation(courseId, importId);
      if (imported.status === "published") throw new KnowledgeReleaseError("Published imports cannot be edited");
      if (expectedVersion !== undefined && imported.draftVersion !== expectedVersion) {
        throw new KnowledgeReleaseError("Draft has changed; refresh before reorganizing", "CONFLICT");
      }
      if (imported.status === "ready") {
        const draft = await this.readJson<StoredDraft>(this.stagingFile(courseId, importId, "index/draft.json"));
        const sections = await this.collectStagingSections(courseId, importId, draft.tree);
        return { draftVersion: imported.draftVersion, status: imported.status, sections };
      }
      return { draftVersion: imported.draftVersion, status: imported.status, sections: imported.sections };
    });
    const plan = await planner(snapshot.sections);
    return this.mutateImport(importId, async () => {
      const imported = await this.readImportForMutation(courseId, importId);
      if (imported.draftVersion !== snapshot.draftVersion || imported.status !== snapshot.status) {
        throw new KnowledgeReleaseError("Draft has changed; refresh before reorganizing", "CONFLICT");
      }
      return this.renderPlanUnlocked(courseId, importId, plan, undefined, snapshot.sections);
    });
  }

  private async collectStagingSections(
    courseId: string,
    importId: string,
    tree: readonly KnowledgeTreeEntry[],
  ): Promise<SourceSection[]> {
    const usedIds = new Set<string>();
    const sections: SourceSection[] = [];
    for (const entry of tree) {
      const content = await this.filesystem.readText(this.stagingFile(courseId, importId, entry.path));
      for (const [index, section] of splitSections(entry.path, content).entries()) {
        let candidateId = section.id;
        let suffix = 1;
        while (usedIds.has(candidateId)) {
          candidateId = `${entry.path}#s${index}-${suffix}`;
          suffix += 1;
        }
        usedIds.add(candidateId);
        sections.push({ ...section, id: candidateId });
      }
    }
    return sections;
  }

  private async renderPlanUnlocked(
    courseId: string,
    importId: string,
    plan: KnowledgePlan,
    documentContents?: readonly string[],
    validationSections?: readonly SourceSection[],
  ): Promise<DraftSummary> {
    const imported = await this.readImportForMutation(courseId, importId);
    if (imported.status === "published") throw new KnowledgeReleaseError("Published imports cannot be edited");
    const sourceSections = validationSections ?? imported.sections;
    const tree = validatePlan(sourceSections, plan);
    const nextVersion = imported.draftVersion + 1;
    const staging = this.stagingRelativeDirectory(courseId, importId);
    const temporary = `${staging}.tmp-${randomUUID()}`;
    if (await this.filesystem.directoryExists(temporary)) await this.filesystem.removeDirectory(temporary);
    await this.filesystem.ensureDirectory(temporary);
    for (const [index, document] of plan.documents.entries()) {
      const content = documentContents?.[index]
        ?? document.sectionIds.map((id) => sourceSections.find((section) => section.id === id)?.content ?? "").join("\n");
      await this.filesystem.writeText(`${temporary}/${document.path}`, content);
    }
    const contentEntries = await this.calculateManifestEntries(temporary, tree);
    const manifestHash = hashJson(contentEntries);
    const draft: StoredDraft = { version: nextVersion, manifestHash, tree, plan };
    await this.filesystem.writeText(`${temporary}/index/tree.json`, this.stringify(tree));
    await this.filesystem.writeText(`${temporary}/index/manifest.json`, this.stringify({ manifestHash, files: tree.map((entry) => entry.path), entries: contentEntries }));
    await this.filesystem.writeText(`${temporary}/index/draft.json`, this.stringify(draft));
    if (await this.filesystem.directoryExists(staging)) await this.filesystem.removeDirectory(staging);
    await this.filesystem.moveDirectory(temporary, staging);

    const updated: StoredImport = {
      ...imported,
      sections: [...sourceSections],
      status: "ready",
      draftVersion: nextVersion,
      manifestHash,
      updatedAt: new Date().toISOString(),
    };
    await this.writeImport(updated);
    return draft;
  }

  async getDraft(courseId: string, importId: string): Promise<DraftSummary> {
    const imported = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    if (imported.status !== "ready") throw new KnowledgeReleaseError("Import does not have a ready draft");
    return this.readJson<StoredDraft>(this.stagingFile(courseId, importId, "index/draft.json"));
  }

  async editDraft(courseId: string, importId: string, expectedVersion: number, operations: DraftOperation[]): Promise<DraftSummary> {
    return this.mutateImport(importId, () => this.editDraftUnlocked(courseId, importId, expectedVersion, operations));
  }

  private async editDraftUnlocked(courseId: string, importId: string, expectedVersion: number, operations: DraftOperation[]): Promise<DraftSummary> {
    const imported = await this.readImportForMutation(courseId, importId);
    if (imported.status !== "ready") throw new KnowledgeReleaseError("Import does not have a ready draft");
    const draft = await this.readJson<StoredDraft>(this.stagingFile(courseId, importId, "index/draft.json"));
    if (draft.version !== expectedVersion) throw new KnowledgeReleaseError("Draft has changed; refresh before editing", "CONFLICT");
    const nextContents = await Promise.all(draft.plan.documents.map((document) => this.readDraftContent(courseId, importId, document.path)));
    const documents = draft.plan.documents.map((document) => ({ ...document, sectionIds: [...document.sectionIds] }));
    for (const operation of operations) {
      const index = documents.findIndex((document) => document.path === operation.path);
      if (index < 0) throw new KnowledgeReleaseError(`Draft document does not exist: ${operation.path}`);
      const document = documents[index];
      if (!document) throw new KnowledgeReleaseError("Draft document does not exist");
      if (operation.type === "delete") {
        if (documents.length <= 1) {
          throw new KnowledgeReleaseError("草稿至少需保留一份资料，无法删除最后一份文件", "KNOWLEDGE_LAST_DOCUMENT");
        }
        documents.splice(index, 1);
        nextContents.splice(index, 1);
        continue;
      }
      const directory = operation.type === "move" ? operation.directory : path.posix.dirname(document.path);
      const name = operation.type === "rename" ? operation.name : path.posix.basename(document.path);
      documents[index] = { ...document, path: directory === "." ? name : `${directory}/${name}` };
    }
    const survivingSectionIds = new Set(documents.flatMap((document) => document.sectionIds));
    const survivingSections = imported.sections.filter((section) => survivingSectionIds.has(section.id));
    return this.renderPlanUnlocked(courseId, importId, { documents }, nextContents, survivingSections);
  }

  async addFilesToDraft(
    courseId: string,
    importId: string,
    expectedVersion: number,
    files: Array<{ relativePath: string; content: string }>,
  ): Promise<DraftSummary> {
    return this.mutateImport(importId, () => this.addFilesToDraftUnlocked(courseId, importId, expectedVersion, files));
  }

  private async addFilesToDraftUnlocked(
    courseId: string,
    importId: string,
    expectedVersion: number,
    files: Array<{ relativePath: string; content: string }>,
  ): Promise<DraftSummary> {
    const imported = await this.readImportForMutation(courseId, importId);
    if (imported.status !== "ready") throw new KnowledgeReleaseError("Import does not have a ready draft");
    if (files.length === 0) throw new KnowledgeReleaseError("An import must contain between 1 and 200 files");
    const draft = await this.readJson<StoredDraft>(this.stagingFile(courseId, importId, "index/draft.json"));
    if (draft.version !== expectedVersion) throw new KnowledgeReleaseError("Draft has changed; refresh before editing", "CONFLICT");
    if (draft.plan.documents.length + files.length > 200) {
      throw new KnowledgeReleaseError("An import must contain between 1 and 200 files");
    }

    const existingPaths = new Set(draft.plan.documents.map((document) => document.path.replaceAll("\\", "/").toLowerCase()));
    const addedPaths = new Set<string>();
    const addedPathsLower = new Set<string>();
    let addedBytes = 0;
    for (const file of files) {
      const normalized = file.relativePath.replaceAll("\\", "/");
      const normalizedLower = normalized.toLowerCase();
      validateDocumentPath(normalized);
      if (addedPathsLower.has(normalizedLower)) throw new KnowledgeReleaseError(`Duplicate target path: ${normalized}`, "KNOWLEDGE_DUPLICATE_PATH");
      if (existingPaths.has(normalizedLower)) throw new KnowledgeReleaseError(`草稿中已存在同名路径（请勿重名或仅改大小写）：${normalized}`, "KNOWLEDGE_DUPLICATE_PATH");
      const size = Buffer.byteLength(file.content);
      if (size > 10 * 1024 * 1024) throw new KnowledgeReleaseError(`File is too large: ${normalized}`);
      addedBytes += size;
      addedPaths.add(normalized);
      addedPathsLower.add(normalizedLower);
    }

    const existingContents = await Promise.all(
      draft.plan.documents.map((document) => this.readDraftContent(courseId, importId, document.path)),
    );
    const existingBytes = existingContents.reduce((total, content) => total + Buffer.byteLength(content), 0);
    if (existingBytes + addedBytes > 100 * 1024 * 1024) {
      throw new KnowledgeReleaseError("Import exceeds the 100 MB limit");
    }

    const survivingSectionIds = new Set(draft.plan.documents.flatMap((document) => document.sectionIds));
    const survivingSections = imported.sections.filter((section) => survivingSectionIds.has(section.id));
    const usedSectionIds = new Set(survivingSections.map((section) => section.id));
    const addedSections: SourceSection[] = [];
    const addedDocs: KnowledgePlan["documents"] = [];
    const addedContents: string[] = [];

    for (const file of files) {
      const normalized = file.relativePath.replaceAll("\\", "/");
      const rawSections = splitSections(normalized, file.content);
      const uniqueSections = rawSections.map((section, index) => {
        let candidateId = section.id;
        let suffix = 1;
        while (usedSectionIds.has(candidateId)) {
          candidateId = `${normalized}#v${draft.version + 1}-${index}-${suffix}`;
          suffix += 1;
        }
        usedSectionIds.add(candidateId);
        return { ...section, id: candidateId };
      });
      await this.filesystem.writeText(this.sourceFile(importId, normalized), file.content);
      addedSections.push(...uniqueSections);
      addedDocs.push({
        path: normalized,
        title: extractMarkdownTitle(file.content, normalized),
        sectionIds: uniqueSections.map((section) => section.id),
      });
      addedContents.push(file.content);
    }

    const allSections = [...survivingSections, ...addedSections];
    const allDocuments = [
      ...draft.plan.documents.map((document) => ({ ...document, sectionIds: [...document.sectionIds] })),
      ...addedDocs,
    ];
    const sourceFiles = [...new Set([...imported.sourceFiles, ...addedPaths])].sort();
    await this.writeImport({
      ...imported,
      sourceFiles,
      sections: allSections,
      updatedAt: new Date().toISOString(),
    });
    return this.renderPlanUnlocked(courseId, importId, { documents: allDocuments }, [...existingContents, ...addedContents], allSections);
  }

  async deleteDraft(courseId: string, importId: string): Promise<void> {
    return this.mutateImport(importId, () => this.deleteDraftUnlocked(courseId, importId));
  }

  private async deleteDraftUnlocked(courseId: string, importId: string): Promise<void> {
    const imported = await this.readImportForMutation(courseId, importId);
    if (imported.status === "published") {
      throw new KnowledgeReleaseError("已发布的草稿记录不能删除");
    }
    const staging = this.stagingRelativeDirectory(courseId, importId);
    if (await this.filesystem.directoryExists(staging)) {
      await this.filesystem.removeDirectory(staging);
    }
    const importDir = `inbox/materials/${importId}`;
    if (await this.filesystem.directoryExists(importDir)) {
      await this.filesystem.removeDirectory(importDir);
    }
  }

  async updateDraftContent(courseId: string, importId: string, expectedVersion: number, relativePath: string, content: string): Promise<DraftSummary> {
    return this.mutateImport(importId, () => this.updateDraftContentUnlocked(courseId, importId, expectedVersion, relativePath, content));
  }

  private async updateDraftContentUnlocked(courseId: string, importId: string, expectedVersion: number, relativePath: string, content: string): Promise<DraftSummary> {
    const imported = await this.readImportForMutation(courseId, importId);
    if (imported.status !== "ready") throw new KnowledgeReleaseError("Import does not have a ready draft");
    if (Buffer.byteLength(content) > 10 * 1024 * 1024) throw new KnowledgeReleaseError(`File is too large: ${relativePath}`);
    const draft = await this.readJson<StoredDraft>(this.stagingFile(courseId, importId, "index/draft.json"));
    if (draft.version !== expectedVersion) throw new KnowledgeReleaseError("Draft has changed; refresh before editing", "CONFLICT");
    if (!draft.tree.some((entry) => entry.path === relativePath)) {
      throw new KnowledgeReleaseError(`Draft document does not exist: ${relativePath}`);
    }

    const staging = this.stagingRelativeDirectory(courseId, importId);
    await this.filesystem.writeText(`${staging}/${relativePath}`, content);
    const nextVersion = draft.version + 1;
    const contentEntries = await this.calculateManifestEntries(staging, draft.tree);
    const manifestHash = hashJson(contentEntries);
    const updatedDraft: StoredDraft = { ...draft, version: nextVersion, manifestHash };
    await this.filesystem.writeText(`${staging}/index/manifest.json`, this.stringify({ manifestHash, files: draft.tree.map((entry) => entry.path), entries: contentEntries }));
    await this.filesystem.writeText(`${staging}/index/draft.json`, this.stringify(updatedDraft));
    await this.writeImport({
      ...imported,
      draftVersion: nextVersion,
      manifestHash,
      updatedAt: new Date().toISOString(),
    });
    return updatedDraft;
  }

  async publish(courseId: string, importId: string, expectedVersion: number, expectedManifestHash: string): Promise<KnowledgeRelease> {
    return this.mutateActive(courseId, () =>
      this.mutateImport(importId, () => this.publishUnlocked(courseId, importId, expectedVersion, expectedManifestHash)));
  }

  private async publishUnlocked(courseId: string, importId: string, expectedVersion: number, expectedManifestHash: string): Promise<KnowledgeRelease> {
    const imported = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    if (imported.status !== "ready" && imported.status !== "published") throw new KnowledgeReleaseError("Only ready imports can be published");
    if (imported.draftVersion !== expectedVersion || imported.manifestHash !== expectedManifestHash) {
      throw new KnowledgeReleaseError("Draft has changed; refresh before publishing", "CONFLICT");
    }
    if (imported.status === "published") {
      const stored = imported.publishedReleaseId
        ? await this.readReleaseMetadata(courseId, imported.publishedReleaseId)
        : (await this.listReleases(courseId)).find((release) => release.importId === imported.id);
      if (stored?.importId !== imported.id) throw new KnowledgeReleaseError("Published release metadata is missing or invalid");
      return stored;
    }
    const draft = await this.readJson<StoredDraft>(this.stagingFile(courseId, imported.id, "index/draft.json"));
    if (draft.version !== expectedVersion || draft.manifestHash !== expectedManifestHash) {
      throw new KnowledgeReleaseError("Draft has changed; refresh before publishing", "CONFLICT");
    }
    const pending = imported.pendingPublication;
    const prepared = pending?.version === expectedVersion && pending.manifestHash === expectedManifestHash ? pending.release : undefined;
    if (prepared && (prepared.courseId !== courseId || prepared.importId !== imported.id || !isUuid(prepared.id))) {
      throw new KnowledgeReleaseError("Prepared publication does not match its import");
    }
    const release = prepared && await this.filesystem.directoryExists(this.releaseRelativeDirectory(courseId, prepared.id))
      ? await this.verifyPreparedRelease(prepared)
      : await this.prepareRelease(imported, draft, prepared);
    await this.writeActive(release);
    await this.finishPublication(imported, release);
    return release;
  }

  private async prepareRelease(imported: StoredImport, draft: StoredDraft, prepared?: KnowledgeRelease): Promise<KnowledgeRelease> {
    const { courseId, id: importId } = imported;
    const staging = this.stagingRelativeDirectory(courseId, importId);
    const draftManifest = await this.readJson<StoredReleaseManifest>(this.stagingFile(courseId, importId, "index/manifest.json"));
    if (!draftManifest || (draftManifest.entries !== undefined && !isContentManifest(draftManifest.entries, draft.tree))) {
      throw new KnowledgeReleaseError("Draft content manifest entries are invalid");
    }
    const contentEntries = draftManifest.entries ?? await this.calculateManifestEntries(staging, draft.tree);
    if (draftManifest.manifestHash !== draft.manifestHash || hashJson(contentEntries) !== draft.manifestHash
      || !samePaths(draftManifest.files, draft.tree.map((entry) => entry.path))) {
      throw new KnowledgeReleaseError("Draft content manifest does not match its content");
    }
    const treeHash = hashJson(draft.tree);
    if (hashJson(await this.readJson<KnowledgeTreeEntry[]>(`${staging}/index/tree.json`)) !== treeHash) {
      throw new KnowledgeReleaseError("Draft tree does not match its index");
    }
    const files = draft.tree.map(({ path: targetPath }) => targetPath);
    const manifestIndex = { contentManifestHash: draft.manifestHash, treeHash, files, entries: contentEntries };
    const manifestIndexHash = hashJson(manifestIndex);
    const release: KnowledgeRelease = {
      id: prepared?.id ?? randomUUID(),
      courseId,
      importId,
      manifestHash: hashJson({ manifestIndexHash, treeHash }),
      treeHash,
      createdAt: prepared?.createdAt ?? new Date().toISOString(),
    };
    if (prepared && !sameRelease(release, prepared)) throw new KnowledgeReleaseError("Prepared publication does not match its draft");
    const candidate = `inbox/materials/${importId}/publish-candidate`;
    if (await this.filesystem.directoryExists(candidate)) await this.filesystem.removeDirectory(candidate);
    try {
      for (const targetPath of files) {
        const bytes = await this.filesystem.readBytes(`${staging}/${targetPath}`);
        await this.filesystem.writeBytes(`${candidate}/${targetPath}`, bytes);
      }
      await this.filesystem.writeText(`${candidate}/index/tree.json`, this.stringify(draft.tree));
      await this.filesystem.writeText(`${candidate}/index/draft.json`, this.stringify(draft));
      await this.filesystem.writeText(`${candidate}/index/release.json`, this.stringify(release));
      await this.filesystem.writeText(`${candidate}/index/manifest.json`, this.stringify({
        manifestHash: release.manifestHash,
        ...manifestIndex,
        manifestIndexHash,
      }));
      await this.verifyReleaseIntegrity(candidate, release, true);
      await this.validateDraftLinks(candidate, draft.tree);
      await this.writeImport({ ...imported, pendingPublication: { release, version: draft.version, manifestHash: draft.manifestHash } });
      await this.filesystem.moveDirectory(candidate, this.releaseRelativeDirectory(courseId, release.id));
      return release;
    } finally {
      await this.filesystem.removeDirectory(candidate).catch(() => undefined);
    }
  }

  private async verifyPreparedRelease(prepared: KnowledgeRelease): Promise<KnowledgeRelease> {
    const stored = await this.readReleaseMetadata(prepared.courseId, prepared.id);
    if (!stored || !sameRelease(stored, prepared)) throw new KnowledgeReleaseError("Prepared release metadata does not match its publication");
    await this.verifyReleaseIntegrity(this.releaseRelativeDirectory(stored.courseId, stored.id), stored, true);
    return stored;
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
      const integrity = await this.verifyReleaseIntegrity(this.releaseRelativeDirectory(courseId, release.id), release);
      return { release, ...integrity };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async listReleases(courseId: string): Promise<KnowledgeRelease[]> {
    const entries = await this.filesystem.listDirectories(`knowledge/${courseId}/releases`);
    const releases = await Promise.all(entries.map(async (releaseId) => {
      const release = await this.readReleaseMetadata(courseId, releaseId);
      if (!release) return undefined;
      const [tree, manifest] = await Promise.all([
        this.readCatalogJson<unknown>(this.releaseFile(courseId, releaseId, "index/tree.json")),
        this.readCatalogJson<StoredReleaseManifest>(this.releaseFile(courseId, releaseId, "index/manifest.json")),
      ]);
      if (!isKnowledgeTree(tree) || tree.length === 0 || !manifest || manifest.manifestHash !== release.manifestHash
        || !samePaths(manifest.files, tree.map((entry) => entry.path))) return undefined;
      if (release.treeHash && release.treeHash !== hashJson(tree)) return undefined;
      if (manifest.entries !== undefined && !isContentManifest(manifest.entries, tree)) return undefined;
      return release;
    }));
    return releases.filter((release) => release !== undefined).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async getReleaseTree(courseId: string, releaseId: string): Promise<KnowledgeTreeEntry[]> {
    const release = await this.readJson<KnowledgeRelease>(this.releaseFile(courseId, releaseId, "index/release.json"));
    if (release.courseId !== courseId) throw new KnowledgeReleaseError("Release belongs to another course");
    return (await this.verifyReleaseIntegrity(this.releaseRelativeDirectory(courseId, release.id), release)).tree;
  }

  async createRevisionDraft(courseId: string, releaseId: string): Promise<{ imported: ImportRecord; draft: DraftSummary }> {
    const tree = await this.getReleaseTree(courseId, releaseId);
    const files = await Promise.all(tree.map(async (entry) => ({
      relativePath: entry.path,
      content: await this.readReleaseContent(courseId, releaseId, entry.path),
    })));
    const created = await this.createImport(courseId, files);
    return this.mutateImport(created.id, async () => {
      const stored = await this.readImport(created.id);
      const updated: StoredImport = { ...stored, baseReleaseId: releaseId };
      await this.writeImport(updated);
      const draft = await this.renderPlanUnlocked(courseId, created.id, {
        documents: tree.map((entry) => ({
          path: entry.path,
          title: entry.title,
          sectionIds: stored.sections.filter((section) => section.sourcePath === entry.path).map((section) => section.id),
        })),
      });
      const { sections: _sections, ...imported } = await this.readImport(created.id);
      return { imported, draft };
    });
  }

  async activateRelease(courseId: string, releaseId: string): Promise<KnowledgeRelease> {
    return this.mutateActive(courseId, async () => {
      const release = await this.readJson<KnowledgeRelease>(this.releaseFile(courseId, releaseId, "index/release.json"));
      if (release.courseId !== courseId || release.id !== releaseId) throw new KnowledgeReleaseError("Release metadata does not match its course and ID");
      await this.verifyReleaseIntegrity(this.releaseRelativeDirectory(courseId, release.id), release);
      await this.writeActive(release);
      return release;
    });
  }

  async readReleaseContent(courseId: string, releaseId: string, relativePath: string): Promise<string> {
    const release = await this.readJson<KnowledgeRelease>(this.releaseFile(courseId, releaseId, "index/release.json"));
    if (release.courseId !== courseId) throw new KnowledgeReleaseError("Release belongs to another course");
    const integrity = await this.verifyReleaseIntegrity(this.releaseRelativeDirectory(courseId, release.id), release);
    if (!integrity.tree.some(({ path: targetPath }) => targetPath === relativePath))
      throw new KnowledgeReleaseError("Requested document is not part of the release");
    const content = await this.filesystem.readText(this.releaseFile(courseId, releaseId, relativePath));
    if (hashText(content) !== integrity.contentHashes.get(relativePath))
      throw new KnowledgeReleaseError("Knowledge release document integrity validation failed");
    return content;
  }

  async verifyReleaseForSync(courseId: string, releaseId: string, releaseDirectory = this.releaseRelativeDirectory(courseId, releaseId)): Promise<ActiveKnowledgeReleaseSnapshot> {
    const release = await this.readJson<KnowledgeRelease>(`${releaseDirectory}/index/release.json`);
    if (!release || release.id !== releaseId || release.courseId !== courseId
      || typeof release.importId !== "string" || !release.importId
      || typeof release.createdAt !== "string" || !Number.isFinite(Date.parse(release.createdAt))
      || typeof release.manifestHash !== "string" || !/^[a-f0-9]{64}$/u.test(release.manifestHash)
      || (release.treeHash !== undefined && (typeof release.treeHash !== "string" || !/^[a-f0-9]{64}$/u.test(release.treeHash)))) {
      throw new KnowledgeReleaseError("Invalid sync release metadata");
    }
    return { release, ...await this.verifyReleaseIntegrity(releaseDirectory, release, true) };
  }

  private async verifyReleaseIntegrity(releaseDirectory: string, release: KnowledgeRelease, verifyBodies = false): Promise<Pick<ActiveKnowledgeReleaseSnapshot, "tree" | "contentHashes">> {
    let tree: KnowledgeTreeEntry[];
    try {
      tree = await this.readJson<KnowledgeTreeEntry[]>(`${releaseDirectory}/index/tree.json`);
      if (!isKnowledgeTree(tree)) throw new Error("Invalid release tree");
      if (verifyBodies) {
        const paths = new Set<string>();
        if (tree.length === 0) throw new Error("Release tree is empty");
        for (const entry of tree) {
          validateDocumentPath(entry.path);
          const pathKey = entry.path.toLowerCase();
          if (entry.path.includes("\\") || paths.has(pathKey) || !entry.title.trim() || entry.sourceSectionIds.length === 0
            || !entry.sourceSectionIds.every((id) => typeof id === "string" && id.length > 0)) {
            throw new Error("Invalid release tree entry");
          }
          paths.add(pathKey);
        }
      }
      const treeHash = hashJson(tree);
      if (release.treeHash && treeHash !== release.treeHash)
        throw new Error("Release tree hash does not match its metadata");
      if (!release.treeHash) {
        // Older releases predate treeHash; publish kept the original draft as a second tree record.
        const draft = await this.readJson<StoredDraft>(`${releaseDirectory}/index/draft.json`);
        if (draft.manifestHash !== release.manifestHash || hashJson(draft.tree) !== treeHash)
          throw new Error("Legacy release tree does not match its preserved draft");
      }
      const manifest = await this.readJson<StoredReleaseManifest>(`${releaseDirectory}/index/manifest.json`);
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
        if (verifyBodies) {
          for (const entry of entries) {
            if (await this.hashReleaseBody(`${releaseDirectory}/${entry.path}`) !== entry.contentHash)
              throw new Error("Release document hash does not match its manifest");
          }
        }
      } else {
        if (verifyBodies && (manifest.manifestHash === undefined || manifest.files === undefined)) {
          throw new Error("Legacy release manifest is missing its hash or file list");
        }
        // Older releases have no per-file hash index. Verify the whole body set
        // once per persistent MaterialService instance, then every caller still
        // hashes the selected body immediately before use.
        const cacheKey = `${release.courseId}:${release.id}:${release.manifestHash}`;
        const cachedHashes = verifyBodies ? undefined : this.verifiedLegacyContentHashes.get(cacheKey);
        const cacheUsable = Boolean(cachedHashes && cachedHashes.size === tree.length && tree.every(({ path: targetPath }) => cachedHashes.has(targetPath)));
        if (cacheUsable && cachedHashes) {
          entries = tree.map(({ path: targetPath, sourceSectionIds }) => ({
            path: targetPath,
            sourceSectionIds: [...sourceSectionIds],
            contentHash: cachedHashes.get(targetPath)!,
          }));
        } else {
          entries = await this.calculateManifestEntries(releaseDirectory, tree, verifyBodies);
        }
        const contentManifestHash = hashJson(entries);
        if ((manifest.contentManifestHash !== undefined && manifest.contentManifestHash !== contentManifestHash) ||
          (manifest.manifestHash !== undefined && manifest.manifestHash !== release.manifestHash) ||
          (manifest.treeHash !== undefined && manifest.treeHash !== treeHash) ||
          (manifest.files !== undefined && !samePaths(manifest.files, tree.map(({ path: targetPath }) => targetPath))))
          throw new Error("Release content hash does not match its manifest");
        const manifestHash = release.treeHash
          ? hashJson({ contentManifestHash, treeHash })
          : contentManifestHash;
        if (manifestHash !== release.manifestHash)
          throw new Error("Release content hash does not match its metadata");
        if (!verifyBodies && !cacheUsable) this.verifiedLegacyContentHashes.set(cacheKey, new Map(entries.map(({ path: targetPath, contentHash }) => [targetPath, contentHash])));
      }
      return { tree, contentHashes: new Map(entries.map(({ path: targetPath, contentHash }) => [targetPath, contentHash])) };
    } catch (error: unknown) {
      if (error instanceof KnowledgeReleaseError) throw error;
      throw new KnowledgeReleaseError("Knowledge release integrity validation failed");
    }
  }

  private async hashReleaseBody(relativePath: string): Promise<string> {
    const bytes = await this.filesystem.readBytes(relativePath);
    if (!isUtf8(bytes)) throw new Error("Invalid UTF-8 release document");
    return createHash("sha256").update(bytes).digest("hex");
  }

  async readDraftContent(courseId: string, importId: string, relativePath: string): Promise<string> {
    const imported = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    return this.filesystem.readText(this.stagingFile(courseId, importId, relativePath));
  }

  private async validateDraftLinks(directory: string, tree: KnowledgeTreeEntry[]): Promise<void> {
    const paths = new Set(tree.map((entry) => entry.path.replaceAll("\\", "/")));
    for (const entry of tree) {
      const text = await this.filesystem.readText(`${directory}/${entry.path}`);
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

  private async calculateManifestEntries(rootRelativePath: string, tree: KnowledgeTreeEntry[], verifyBodies = false): Promise<ContentManifestEntry[]> {
    if (verifyBodies) {
      const entries: ContentManifestEntry[] = [];
      for (const { path: targetPath, sourceSectionIds } of tree) {
        entries.push({ path: targetPath, sourceSectionIds: [...sourceSectionIds], contentHash: await this.hashReleaseBody(`${rootRelativePath}/${targetPath}`) });
      }
      return entries;
    }
    return Promise.all(tree.map(async ({ path: targetPath, sourceSectionIds }) => ({
      path: targetPath,
      sourceSectionIds: [...sourceSectionIds],
      contentHash: hashText(await this.filesystem.readText(`${rootRelativePath}/${targetPath}`)),
    })));
  }

  private async getCourse(courseId: string): Promise<Course> {
    return this.readJson<Course>(this.courseFile(courseId));
  }

  private async readImport(importId: string): Promise<StoredImport> {
    return this.readJson<StoredImport>(this.importFile(importId));
  }

  private async readImportForMutation(courseId: string, importId: string): Promise<StoredImport> {
    const imported = await this.readImport(importId);
    this.assertImportCourse(imported, courseId);
    if (imported.status !== "ready" || !imported.pendingPublication) return imported;
    const active = await this.readActivePointer(courseId);
    return this.finishActivePublication(imported, active);
  }

  private async writeActive(release: KnowledgeRelease): Promise<void> {
    await this.filesystem.writeText(this.activeFile(release.courseId), this.stringify({
      releaseId: release.id,
      manifestHash: release.manifestHash,
    }));
  }

  private async readActivePointer(courseId: string): Promise<{ releaseId: string; manifestHash: string } | undefined> {
    const pointer = await this.readCatalogJson<{ releaseId: string; manifestHash: string }>(this.activeFile(courseId));
    return pointer && isUuid(pointer.releaseId) && typeof pointer.manifestHash === "string" ? pointer : undefined;
  }

  private async finishActivePublication(imported: StoredImport, active: { releaseId: string; manifestHash: string } | undefined): Promise<StoredImport> {
    const pending = imported.pendingPublication;
    if (imported.status !== "ready" || !pending || pending.release.id !== active?.releaseId
      || pending.release.manifestHash !== active.manifestHash || pending.release.courseId !== imported.courseId
      || pending.release.importId !== imported.id || pending.version !== imported.draftVersion || pending.manifestHash !== imported.manifestHash) {
      return imported;
    }
    return this.finishPublication(imported, pending.release);
  }

  private async finishPublication(imported: StoredImport, release: KnowledgeRelease): Promise<StoredImport> {
    const { pendingPublication: _pending, ...current } = imported;
    const published: StoredImport = {
      ...current,
      status: "published",
      publishedReleaseId: release.id,
      updatedAt: new Date().toISOString(),
    };
    await this.writeImport(published);
    await this.filesystem.removeDirectory(this.stagingRelativeDirectory(imported.courseId, imported.id)).catch(() => undefined);
    return published;
  }

  private async reconcileCurrentPublication(courseId: string): Promise<void> {
    const active = await this.readActivePointer(courseId);
    if (!active) return;
    const release = await this.readReleaseMetadata(courseId, active.releaseId);
    if (!release || release.manifestHash !== active.manifestHash || !isUuid(release.importId)) return;
    await this.mutateImport(release.importId, async () => {
      const imported = await this.readImport(release.importId).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (imported?.courseId === courseId && imported.id === release.importId) await this.finishActivePublication(imported, active);
    });
  }

  private async readReleaseMetadata(courseId: string, releaseId: string): Promise<KnowledgeRelease | undefined> {
    const release = await this.readCatalogJson<KnowledgeRelease>(this.releaseFile(courseId, releaseId, "index/release.json"));
    return release && release.id === releaseId && release.courseId === courseId
      && typeof release.importId === "string" && release.importId.length > 0
      && typeof release.createdAt === "string" && Number.isFinite(Date.parse(release.createdAt))
      && typeof release.manifestHash === "string" && /^[a-f0-9]{64}$/u.test(release.manifestHash)
      && (release.treeHash === undefined || (typeof release.treeHash === "string" && /^[a-f0-9]{64}$/u.test(release.treeHash)))
      ? release : undefined;
  }

  private async readCatalogJson<T>(relativePath: string): Promise<T | undefined> {
    try {
      return await this.readJson<T>(relativePath);
    } catch (error: unknown) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeImport(imported: StoredImport): Promise<void> {
    await this.filesystem.writeText(this.importFile(imported.id), this.stringify(imported));
  }

  private async mutateImport<T>(importId: string, action: () => Promise<T>): Promise<T> {
    return this.enqueueUpdate(importUpdates, importId, action);
  }

  private async mutateActive<T>(courseId: string, action: () => Promise<T>): Promise<T> {
    return this.enqueueUpdate(activeUpdates, courseId, async () => {
      // Finish any previous pointer commit while active.json still proves it happened.
      await this.reconcileCurrentPublication(courseId);
      return action();
    });
  }

  private async enqueueUpdate<T>(updates: Map<string, Promise<void>>, id: string, action: () => Promise<T>): Promise<T> {
    const workspace = process.platform === "win32" ? this.root.toLowerCase() : this.root;
    const key = `${workspace}\0${id.toLowerCase()}`;
    const previous = updates.get(key) ?? Promise.resolve();
    const update = previous.then(action);
    const tail = update.then(() => undefined, () => undefined);
    updates.set(key, tail);
    try {
      return await update;
    } finally {
      if (updates.get(key) === tail) updates.delete(key);
    }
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

  private importFile(importId: string): string {
    return `inbox/materials/${importId}/import.json`;
  }

  private sourceFile(importId: string, relativePath: string): string {
    return `inbox/materials/${importId}/source/${relativePath.replaceAll("\\", "/")}`;
  }

  private stagingRelativeDirectory(courseId: string, importId: string): string {
    return `knowledge/${courseId}/staging/${importId}`;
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
  const headings: Array<{ start: number; title: string }> = [];
  let offset = 0;
  let activeFence: { marker: "`" | "~"; length: number } | undefined;
  const linePattern = /[^\r\n]*(?:\r?\n|$)/g;
  for (const match of content.matchAll(linePattern)) {
    const rawLine = match[0];
    if (rawLine.length === 0) break;
    const line = rawLine.replace(/\r?\n$/, "");
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0] as "`" | "~";
      const markerLength = fenceMatch[1]!.length;
      if (!activeFence) {
        activeFence = { marker: markerChar, length: markerLength };
      } else if (
        activeFence.marker === markerChar
        && markerLength >= activeFence.length
        && new RegExp(`^ {0,3}${markerChar}{${activeFence.length},}[ \\t]*$`).test(line)
      ) {
        activeFence = undefined;
      }
    } else if (!activeFence) {
      const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
      if (headingMatch) {
        headings.push({
          start: offset,
          title: headingMatch[1]?.trim() ?? path.posix.basename(sourcePath),
        });
      }
    }
    offset += rawLine.length;
  }

  if (headings.length === 0) {
    return [{ id: `${sourcePath}#0`, sourcePath, title: path.posix.basename(sourcePath), content }];
  }

  const sections: SourceSection[] = [];
  const firstHeadingStart = headings[0]!.start;
  let hasPreambleSection = false;
  if (firstHeadingStart > 0) {
    const preamble = content.slice(0, firstHeadingStart);
    if (preamble.trim().length > 0) {
      const base = path.posix.basename(sourcePath, path.posix.extname(sourcePath)).trim() || path.posix.basename(sourcePath);
      sections.push({
        id: `${sourcePath}#preamble`,
        sourcePath,
        title: `${base}（导语）`,
        content: preamble,
      });
      hasPreambleSection = true;
    }
  }

  for (const [index, heading] of headings.entries()) {
    const start = index === 0 && !hasPreambleSection ? 0 : heading.start;
    const end = headings[index + 1]?.start ?? content.length;
    sections.push({
      id: `${sourcePath}#${index}`,
      sourcePath,
      title: heading.title,
      content: content.slice(start, end),
    });
  }
  return sections;
}

function extractMarkdownTitle(content: string, fallbackPath: string): string {
  const heading = /^\uFEFF?(?:[ \t]*\r?\n)* {0,3}#{1,6}[ \t]+([^\r\n]+)/.exec(content)?.[1];
  const cleaned = heading?.replace(/[ \t]+#+[ \t]*$/, "").trim();
  if (cleaned) return cleaned;
  const base = path.posix.basename(fallbackPath, path.posix.extname(fallbackPath)).trim();
  return base || path.posix.basename(fallbackPath);
}

function validatePlan(sections: readonly SourceSection[], plan: KnowledgePlan): KnowledgeTreeEntry[] {
  if (plan.documents.length === 0) throw new KnowledgeReleaseError("Knowledge plan must contain at least one document");
  const known = new Set(sections.map((section) => section.id));
  const assigned = new Set<string>();
  const pathsLower = new Set<string>();
  const tree: KnowledgeTreeEntry[] = [];
  for (const document of plan.documents) {
    if (!document.title.trim()) throw new KnowledgeReleaseError("Document title is required");
    const documentPath = document.path.replaceAll("\\", "/");
    const documentPathLower = documentPath.toLowerCase();
    if (pathsLower.has(documentPathLower)) throw new KnowledgeReleaseError(`Duplicate target path: ${document.path}`, "KNOWLEDGE_DUPLICATE_PATH");
    pathsLower.add(documentPathLower);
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

function validateDocumentPath(documentPath: string): void {
  const segments = documentPath.split("/");
  if (
    path.posix.isAbsolute(documentPath)
    || path.win32.isAbsolute(documentPath)
    || segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment.includes(":"))
    || ![".md", ".markdown"].includes(path.posix.extname(documentPath).toLowerCase())
  ) {
    throw new KnowledgeReleaseError(`Invalid knowledge document path: ${documentPath}`, "KNOWLEDGE_DOCUMENT_PATH_INVALID");
  }
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);
}

function sameRelease(left: KnowledgeRelease, right: KnowledgeRelease): boolean {
  return left.id === right.id && left.courseId === right.courseId && left.importId === right.importId
    && left.manifestHash === right.manifestHash && left.treeHash === right.treeHash && left.createdAt === right.createdAt;
}

function isKnowledgeTree(value: unknown): value is KnowledgeTreeEntry[] {
  return Array.isArray(value) && value.every((entry) => entry && typeof entry.path === "string" && entry.type === "file"
    && typeof entry.title === "string" && Array.isArray(entry.sourceSectionIds));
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
