export interface VersionableRelease {
  id: string;
  createdAt: string;
}

export interface KnowledgeTreeItem {
  path: string;
  title: string;
}

export interface KnowledgeTreeGroup<T extends KnowledgeTreeItem = KnowledgeTreeItem> {
  directory: string;
  label: string;
  entries: T[];
}

export type InitialKnowledgeView = "no-course" | "onboarding" | "draft" | "current";

export type ImportStrategyMode = "new" | "append-draft" | "revise-and-append";

export interface ImportStrategyOption {
  mode: ImportStrategyMode;
  label: string;
  description: string;
}

export interface PublishSummary {
  title: string;
  description: string;
  details: string[];
  confirmLabel: string;
}

export function numberReleases<T extends VersionableRelease>(releases: readonly T[]): Array<T & { versionNumber: number; versionLabel: string }> {
  return releases.map((release, index) => {
    const versionNumber = releases.length - index;
    return { ...release, versionNumber, versionLabel: `v${versionNumber}` };
  });
}

export function previewRepeatsTitle(markdown: string, title: string | undefined): boolean {
  if (!title) return false;
  const heading = /^\uFEFF?(?:[ \t]*\r?\n)* {0,3}#{1,6}[ \t]+([^\r\n]+)/.exec(markdown)?.[1];
  return heading?.replace(/[ \t]+#+[ \t]*$/, "").trim() === title.trim();
}

export function resolveInitialKnowledgeView(params: {
  hasCourse: boolean;
  hasActiveRelease: boolean;
  hasDraft: boolean;
  requestedPath?: string;
}): InitialKnowledgeView {
  if (!params.hasCourse) return "no-course";
  if (params.requestedPath && params.hasActiveRelease) return "current";
  if (params.hasDraft) return "draft";
  if (params.hasActiveRelease) return "current";
  return "onboarding";
}

export function groupTreeEntries<T extends KnowledgeTreeItem>(entries: readonly T[]): Array<KnowledgeTreeGroup<T>> {
  const rootEntries: T[] = [];
  const byDir = new Map<string, T[]>();
  for (const entry of entries) {
    const normalized = entry.path.replaceAll("\\", "/");
    const slash = normalized.lastIndexOf("/");
    if (slash <= 0) {
      rootEntries.push(entry);
    } else {
      const dir = normalized.slice(0, slash);
      const list = byDir.get(dir);
      if (list) list.push(entry);
      else byDir.set(dir, [entry]);
    }
  }
  const groups: Array<KnowledgeTreeGroup<T>> = [];
  if (rootEntries.length > 0) {
    groups.push({ directory: "", label: "根目录", entries: rootEntries });
  }
  const sortedDirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  for (const dir of sortedDirs) {
    groups.push({ directory: dir, label: dir, entries: byDir.get(dir)! });
  }
  return groups;
}

export function validateDraftRenameFilename(rawName: string): string | undefined {
  const trimmed = rawName.trim();
  if (!trimmed) return "请输入新文件名。";
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes(":") || trimmed === "." || trimmed === "..") {
    return "文件名不能包含路径分隔符或特殊路径字符；如需调整目录请使用「移动」。";
  }
  if (!/\.(?:md|markdown)$/i.test(trimmed) || trimmed.toLowerCase() === ".md" || trimmed.toLowerCase() === ".markdown") {
    return "文件名必须以 .md 结尾（例如：lecture-01.md）。";
  }
  return undefined;
}

export function normalizeKnowledgePath(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
}

export const materialAccept = ".md,.markdown,.txt,.docx,.pdf,text/markdown,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const binaryMaterial = /\.(?:docx|pptx|pdf)$/i;

const SLIDE_IMAGE_MARKDOWN = /!\[[^\]]*\]\(\s*(?:<#slide-[a-f0-9]{64}\.(?:png|jpe?g|gif|webp)>|#slide-[a-f0-9]{64}\.(?:png|jpe?g|gif|webp))(?:\s+[^)\r\n]*)?\)/g;

export function summarizeSlideImageDraft(markdown: string): {
  slideImageCount: number;
  textChars: number;
  lowText: boolean;
} {
  const slideImageCount = markdown.match(SLIDE_IMAGE_MARKDOWN)?.length ?? 0;
  const textOnly = markdown
    .replace(SLIDE_IMAGE_MARKDOWN, "")
    .replace(/^ {0,3}##\s+第\s+\d+\s+页\s*$/gm, "")
    .replace(/（本页无文本内容）/g, "")
    .replace(/^ {0,3}#{1,6}\s+/gm, "");
  const textChars = textOnly.replace(/\s+/g, "").length;
  return {
    slideImageCount,
    textChars,
    lowText: slideImageCount > 0 && textChars < Math.max(40, slideImageCount * 25),
  };
}

export function expectedConvertedPath(rawPath: string): string {
  const normalized = normalizeKnowledgePath(rawPath);
  const extMatch = /\.[^./]+$/.exec(normalized);
  if (!extMatch) return normalized;
  const ext = extMatch[0].toLowerCase();
  if (ext === ".markdown" || ext === ".md") return normalized;
  if (ext === ".txt" || binaryMaterial.test(ext)) {
    return `${normalized.slice(0, -ext.length)}.md`;
  }
  return normalized;
}

export function findConflictingPaths(existingPaths: readonly string[], incomingPaths: readonly string[]): string[] {
  const existingLower = new Set(existingPaths.map((item) => normalizeKnowledgePath(item).toLowerCase()));
  const conflicts: string[] = [];
  for (const incoming of incomingPaths) {
    const normalized = normalizeKnowledgePath(incoming);
    if (existingLower.has(normalized.toLowerCase())) {
      conflicts.push(normalized);
    }
  }
  return conflicts;
}

export function resolveDefaultImportStrategy(params: {
  hasActiveRelease: boolean;
  hasDraft: boolean;
  activeVersionLabel?: string;
}): ImportStrategyOption {
  if (params.hasDraft) {
    return {
      mode: "append-draft",
      label: "追加到当前待发布草稿（推荐）",
      description: "保留草稿中已有资料，把本次新资料合并进去一起核对与发布。",
    };
  }
  if (params.hasActiveRelease) {
    const versionText = params.activeVersionLabel ?? "当前版本";
    return {
      mode: "revise-and-append",
      label: `在当前生效版本（${versionText}）基础上追加（推荐）`,
      description: `自动保留 ${versionText} 的全部现有讲义，并创建一份待发布草稿合并新资料；发布前不影响线上答疑。`,
    };
  }
  return {
    mode: "new",
    label: "导入为首份修订草稿",
    description: "导入后可预览排版、微调正文，确认无误再点击「发布并生效」。",
  };
}

export function buildPublishSummary(params: {
  draftCount: number;
  baseReleaseLabel?: string;
  nextVersionNumber: number;
  isDirty: boolean;
}): PublishSummary {
  const versionLabel = `v${params.nextVersionNumber}`;
  const details: string[] = [
    `共包含 ${params.draftCount} 篇课程资料`,
    params.baseReleaseLabel
      ? `基于 ${params.baseReleaseLabel} 修订，发布后将成为新的生效版本 ${versionLabel}`
      : `首次发布，生效后版本号为 ${versionLabel}`,
    "发布后，新建的「课程答疑」将立即使用这套资料；旧版本会安全保留在「版本历史」中，可随时预览或回退。",
  ];
  if (params.isDirty) {
    details.unshift("检测到当前文档有未保存修改，系统会先自动保存再发布。");
  }
  return {
    title: `发布并生效 ${versionLabel}？`,
    description: "确认后将生成不可变的正式知识版本，立即用于课程答疑。",
    details,
    confirmLabel: "确认发布",
  };
}
