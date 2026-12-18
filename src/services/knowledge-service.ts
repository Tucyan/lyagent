import { createHash } from "node:crypto";
import { ZodError } from "zod";
import { knowledgePathSchema, lineRangeSchema, paginationSchema, searchQuerySchema, type KnowledgeDocument, type KnowledgeLineRange, type KnowledgeSearchResult } from "../schemas/knowledge.js";
import { KnowledgeReleaseError, MaterialService, type KnowledgeRelease } from "./material-service.js";

export class KnowledgeAccessError extends Error {
  constructor(public readonly code: "ACTIVE_RELEASE_NOT_FOUND" | "INVALID_KNOWLEDGE_REQUEST" | "KNOWLEDGE_DOCUMENT_NOT_FOUND", message: string) {
    super(message);
    this.name = "KnowledgeAccessError";
  }
}

export class KnowledgeService {
  private readonly materials: MaterialService;

  constructor(workspaceRoot: string) {
    this.materials = new MaterialService(workspaceRoot);
  }

  async forCourse(courseId: string): Promise<CourseKnowledgeService> {
    let snapshot;
    try { snapshot = await this.materials.getActiveReleaseSnapshot(courseId); }
    catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new KnowledgeAccessError("ACTIVE_RELEASE_NOT_FOUND", "This course has no active knowledge release");
      throw error;
    }
    if (!snapshot) throw new KnowledgeAccessError("ACTIVE_RELEASE_NOT_FOUND", "This course has no active knowledge release");
    const { release, tree, contentHashes } = snapshot;
    const documents = tree
      .filter((entry) => entry.type === "file")
      .map(({ path, title }) => ({ path, title }))
      .sort((left, right) => left.path.localeCompare(right.path));
    return new CourseKnowledgeService(
      release,
      documents,
      contentHashes,
      (documentPath) => this.materials.readReleaseContent(courseId, release.id, documentPath),
    );
  }

  async isActiveRelease(courseId: string, releaseId: string): Promise<boolean> {
    try {
      return (await this.forCourse(courseId)).release.id === releaseId;
    } catch (error) {
      if (error instanceof KnowledgeAccessError && error.code === "ACTIVE_RELEASE_NOT_FOUND") return false;
      throw error;
    }
  }

  async readActiveLines(courseId: string, lines: Omit<KnowledgeLineRange, "content">, releaseId?: string): Promise<KnowledgeLineRange | undefined> {
    let courseKnowledge: CourseKnowledgeService;
    try {
      courseKnowledge = await this.forCourse(courseId);
    } catch (error) {
      if (releaseId && error instanceof KnowledgeAccessError && error.code === "ACTIVE_RELEASE_NOT_FOUND") return undefined;
      throw error;
    }
    if (releaseId && releaseId !== courseKnowledge.release.id) return undefined;
    const result = await courseKnowledge.readLines(lines.path, lines.startLine, lines.endLine);
    if (releaseId && !await this.isActiveRelease(courseId, releaseId)) return undefined;
    return result;
  }
}

export class CourseKnowledgeService {
  private readonly documentsByPath: Map<string, KnowledgeDocument>;

  constructor(
    public readonly release: KnowledgeRelease,
    documents: KnowledgeDocument[],
    private readonly contentHashes: ReadonlyMap<string, string>,
    private readonly readContent: (documentPath: string) => Promise<string>,
  ) {
    this.documentsByPath = new Map(documents.map((document) => [document.path, document]));
  }

  get documents(): KnowledgeDocument[] {
    return [...this.documentsByPath.values()];
  }

  async listDirectory(directory: string): Promise<Array<KnowledgeDocument & { type: "file" }>> {
    const normalized = this.parsePath(directory);
    const prefix = normalized ? `${normalized}/` : "";
    return [...this.documentsByPath.values()]
      .filter((document) => document.path.startsWith(prefix))
      .map((document) => ({ ...document, type: "file" as const }));
  }

  async search(query: string, offset = 0, maxResults = 10): Promise<KnowledgeSearchResult[]> {
    const normalizedQuery = this.parse(searchQuerySchema, query).toLocaleLowerCase();
    const page = this.parse(paginationSchema, { offset, maxResults });
    const results: KnowledgeSearchResult[] = [];
    const metadataMatches: KnowledgeSearchResult[] = [];
    for (const document of this.documentsByPath.values()) {
      const content = await this.readDocument(document.path);
      const lines = content.split(/\r?\n/);
      const before = results.length;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (line.toLocaleLowerCase().includes(normalizedQuery)) {
          results.push({ path: document.path, title: document.title, startLine: index + 1, endLine: index + 1, excerpt: line.slice(0, 300) });
        }
      }
      // A path or title match identifies the document, not every line in it.
      if (results.length === before && [document.path, document.title].some((value) => value.toLocaleLowerCase().includes(normalizedQuery))) {
        metadataMatches.push({ ...document, startLine: 1, endLine: 1, excerpt: lines[0]!.slice(0, 300) });
      }
    }
    return results.concat(metadataMatches).slice(page.offset, page.offset + page.maxResults);
  }

  async readLines(documentPath: string, startLine: number, endLine: number): Promise<KnowledgeLineRange> {
    const normalizedPath = this.parsePath(documentPath);
    if (!this.documentsByPath.has(normalizedPath)) throw new KnowledgeAccessError("KNOWLEDGE_DOCUMENT_NOT_FOUND", "Knowledge document was not found");
    const requested = this.parse(lineRangeSchema, { startLine, endLine });
    const lines = (await this.readDocument(normalizedPath)).split(/\r?\n/);
    const actualEndLine = Math.min(requested.endLine, Math.max(1, lines.length));
    if (requested.startLine > actualEndLine) throw new KnowledgeAccessError("INVALID_KNOWLEDGE_REQUEST", "Requested lines are outside the document");
    return {
      path: normalizedPath,
      startLine: requested.startLine,
      endLine: actualEndLine,
      content: `${lines.slice(requested.startLine - 1, actualEndLine).join("\n")}\n`,
    };
  }

  private async readDocument(documentPath: string): Promise<string> {
    try {
      const content = await this.readContent(documentPath);
      const expectedHash = this.contentHashes.get(documentPath);
      const actualHash = createHash("sha256").update(content).digest("hex");
      if (!expectedHash || actualHash !== expectedHash)
        throw new KnowledgeAccessError("ACTIVE_RELEASE_NOT_FOUND", "The active knowledge release failed integrity validation");
      return content;
    } catch (error: unknown) {
      if (error instanceof KnowledgeAccessError) throw error;
      if (error instanceof KnowledgeReleaseError)
        throw new KnowledgeAccessError("ACTIVE_RELEASE_NOT_FOUND", "The active knowledge release failed integrity validation");
      throw new KnowledgeAccessError("KNOWLEDGE_DOCUMENT_NOT_FOUND", "Knowledge document was not found");
    }
  }

  private parsePath(value: string): string {
    return this.parse(knowledgePathSchema, value);
  }

  private parse<T>(schema: { parse(value: unknown): T }, value: unknown): T {
    try {
      return schema.parse(value);
    } catch (error) {
      if (error instanceof ZodError) throw new KnowledgeAccessError("INVALID_KNOWLEDGE_REQUEST", "Invalid knowledge request");
      throw error;
    }
  }
}
