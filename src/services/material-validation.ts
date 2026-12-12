import { createHash } from "node:crypto";
import path from "node:path";
import {
  type SourceSection,
  type KnowledgePlan,
  type KnowledgeTreeEntry,
  KnowledgeReleaseError,
  type KnowledgeRelease,
  type ContentManifestEntry,
} from "./material-model.js";

export function splitSections(sourcePath: string, content: string): SourceSection[] {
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

export function extractMarkdownTitle(content: string, fallbackPath: string): string {
  const heading = /^\uFEFF?(?:[ \t]*\r?\n)* {0,3}#{1,6}[ \t]+([^\r\n]+)/.exec(content)?.[1];
  const cleaned = heading?.replace(/[ \t]+#+[ \t]*$/, "").trim();
  if (cleaned) return cleaned;
  const base = path.posix.basename(fallbackPath, path.posix.extname(fallbackPath)).trim();
  return base || path.posix.basename(fallbackPath);
}

export function validatePlan(sections: readonly SourceSection[], plan: KnowledgePlan): KnowledgeTreeEntry[] {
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

export function markdownTargets(content: string): string[] {
  return [...content.matchAll(/!?(?:\[[^\]]*\])\(([^)\s]+)(?:\s+[^)]*)?\)/g)].map((match) => match[1] ?? "");
}

export function validateDocumentPath(documentPath: string): void {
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

export function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);
}

export function sameRelease(left: KnowledgeRelease, right: KnowledgeRelease): boolean {
  return left.id === right.id && left.courseId === right.courseId && left.importId === right.importId
    && left.manifestHash === right.manifestHash && left.treeHash === right.treeHash && left.createdAt === right.createdAt;
}

export function isKnowledgeTree(value: unknown): value is KnowledgeTreeEntry[] {
  return Array.isArray(value) && value.every((entry) => entry && typeof entry.path === "string" && entry.type === "file"
    && typeof entry.title === "string" && Array.isArray(entry.sourceSectionIds));
}

export function isContentManifest(value: unknown, tree: KnowledgeTreeEntry[]): value is ContentManifestEntry[] {
  return Array.isArray(value) && value.length === tree.length && value.every((entry, index) => {
    const treeEntry = tree[index];
    return Boolean(treeEntry && entry && typeof entry === "object"
      && (entry as ContentManifestEntry).path === treeEntry.path
      && JSON.stringify((entry as ContentManifestEntry).sourceSectionIds) === JSON.stringify(treeEntry.sourceSectionIds)
      && /^[0-9a-f]{64}$/i.test((entry as ContentManifestEntry).contentHash));
  });
}

export function samePaths(value: unknown, expected: string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((entry, index) => entry === expected[index]);
}

export function sameKeys(value: object, expected: string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort());
}
