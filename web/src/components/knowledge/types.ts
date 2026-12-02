export type Course = { id: string; name: string };
export type TreeEntry = { path: string; title: string };

export type ImportSummary = {
  id: string;
  draftVersion: number;
  manifestHash: string;
  status: string;
  updatedAt?: string;
  baseReleaseId?: string;
};

export type Draft = {
  version: number;
  manifestHash: string;
  tree: TreeEntry[];
};

export type Release = {
  id: string;
  createdAt: string;
  manifestHash: string;
};

export type NumberedRelease = Release & {
  versionNumber: number;
  versionLabel: string;
};

export type ConverterStatus = "unknown" | "ready" | "unavailable";

export type KnowledgeView = "current" | "draft";

export type DraftViewMode = "split" | "preview" | "edit";

export function formatKnowledgeDate(value: string): string {
  return new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
}
