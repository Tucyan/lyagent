import path from "node:path";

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

export interface ContentManifestEntry {
  path: string;
  sourceSectionIds: string[];
  contentHash: string;
}

export interface StoredReleaseManifest {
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

export interface StoredImport extends ImportRecord {
  sections: SourceSection[];
  pendingPublication?: { release: KnowledgeRelease; version: number; manifestHash: string };
  publishedReleaseId?: string;
}

export interface StoredDraft extends DraftSummary {
  plan: KnowledgePlan;
}

export class KnowledgeReleaseError extends Error {
  constructor(message: string, readonly code = "KNOWLEDGE_ERROR") {
    super(message);
    this.name = "KnowledgeReleaseError";
  }
}
