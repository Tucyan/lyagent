import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import path from "node:path";
import type { SafeFilesystem } from "../core/safe-filesystem.js";
import {
  KnowledgeReleaseError,
  type ActiveKnowledgeReleaseSnapshot,
  type ContentManifestEntry,
  type KnowledgeRelease,
  type KnowledgeTreeEntry,
  type StoredDraft,
  type StoredReleaseManifest,
} from "./material-model.js";
import {
  hashJson,
  hashText,
  isContentManifest,
  isKnowledgeTree,
  markdownTargets,
  sameKeys,
  samePaths,
  sameRelease,
  validateDocumentPath,
} from "./material-validation.js";

export function releaseRelativeDirectory(courseId: string, releaseId: string): string {
  return `knowledge/${courseId}/releases/${releaseId}`;
}

export function releaseFile(courseId: string, releaseId: string, relativePath: string): string {
  return `knowledge/${courseId}/releases/${releaseId}/${relativePath}`;
}

export class MaterialReleaseVerifier {
  private readonly verifiedLegacyContentHashes = new Map<string, ReadonlyMap<string, string>>();

  constructor(private readonly filesystem: SafeFilesystem) {}

  async readJson<T>(relativePath: string): Promise<T> {
    return JSON.parse(await this.filesystem.readText(relativePath)) as T;
  }

  async readCatalogJson<T>(relativePath: string): Promise<T | undefined> {
    try {
      return await this.readJson<T>(relativePath);
    } catch (error: unknown) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async readReleaseMetadata(courseId: string, releaseId: string): Promise<KnowledgeRelease | undefined> {
    const release = await this.readCatalogJson<KnowledgeRelease>(
      releaseFile(courseId, releaseId, "index/release.json"),
    );
    return release &&
      release.id === releaseId &&
      release.courseId === courseId &&
      typeof release.importId === "string" &&
      release.importId.length > 0 &&
      typeof release.createdAt === "string" &&
      Number.isFinite(Date.parse(release.createdAt)) &&
      typeof release.manifestHash === "string" &&
      /^[a-f0-9]{64}$/u.test(release.manifestHash) &&
      (release.treeHash === undefined ||
        (typeof release.treeHash === "string" && /^[a-f0-9]{64}$/u.test(release.treeHash)))
      ? release
      : undefined;
  }

  async verifyPreparedRelease(prepared: KnowledgeRelease): Promise<KnowledgeRelease> {
    const stored = await this.readReleaseMetadata(prepared.courseId, prepared.id);
    if (!stored || !sameRelease(stored, prepared)) {
      throw new KnowledgeReleaseError("Prepared release metadata does not match its publication");
    }
    await this.verifyReleaseIntegrity(releaseRelativeDirectory(stored.courseId, stored.id), stored, true);
    return stored;
  }

  async listReleases(courseId: string): Promise<KnowledgeRelease[]> {
    const entries = await this.filesystem.listDirectories(`knowledge/${courseId}/releases`);
    const releases = await Promise.all(
      entries.map(async (releaseId) => {
        const release = await this.readReleaseMetadata(courseId, releaseId);
        if (!release) return undefined;
        const [tree, manifest] = await Promise.all([
          this.readCatalogJson<unknown>(releaseFile(courseId, releaseId, "index/tree.json")),
          this.readCatalogJson<StoredReleaseManifest>(releaseFile(courseId, releaseId, "index/manifest.json")),
        ]);
        if (
          !isKnowledgeTree(tree) ||
          tree.length === 0 ||
          !manifest ||
          manifest.manifestHash !== release.manifestHash ||
          !samePaths(
            manifest.files,
            tree.map((entry) => entry.path),
          )
        ) {
          return undefined;
        }
        if (release.treeHash && release.treeHash !== hashJson(tree)) return undefined;
        if (manifest.entries !== undefined && !isContentManifest(manifest.entries, tree)) return undefined;
        return release;
      }),
    );
    return releases
      .filter((release) => release !== undefined)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async verifyReleaseForSync(
    courseId: string,
    releaseId: string,
    releaseDirectory = releaseRelativeDirectory(courseId, releaseId),
  ): Promise<ActiveKnowledgeReleaseSnapshot> {
    const release = await this.readJson<KnowledgeRelease>(`${releaseDirectory}/index/release.json`);
    if (
      !release ||
      release.id !== releaseId ||
      release.courseId !== courseId ||
      typeof release.importId !== "string" ||
      !release.importId ||
      typeof release.createdAt !== "string" ||
      !Number.isFinite(Date.parse(release.createdAt)) ||
      typeof release.manifestHash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(release.manifestHash) ||
      (release.treeHash !== undefined &&
        (typeof release.treeHash !== "string" || !/^[a-f0-9]{64}$/u.test(release.treeHash)))
    ) {
      throw new KnowledgeReleaseError("Invalid sync release metadata");
    }
    return { release, ...(await this.verifyReleaseIntegrity(releaseDirectory, release, true)) };
  }

  async verifyReleaseIntegrity(
    releaseDirectory: string,
    release: KnowledgeRelease,
    verifyBodies = false,
  ): Promise<Pick<ActiveKnowledgeReleaseSnapshot, "tree" | "contentHashes">> {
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
          if (
            entry.path.includes("\\") ||
            paths.has(pathKey) ||
            !entry.title.trim() ||
            entry.sourceSectionIds.length === 0 ||
            !entry.sourceSectionIds.every((id) => typeof id === "string" && id.length > 0)
          ) {
            throw new Error("Invalid release tree entry");
          }
          paths.add(pathKey);
        }
      }
      const treeHash = hashJson(tree);
      if (release.treeHash && treeHash !== release.treeHash) {
        throw new Error("Release tree hash does not match its metadata");
      }
      if (!release.treeHash) {
        // Older releases predate treeHash; publish kept the original draft as a second tree record.
        const draft = await this.readJson<StoredDraft>(`${releaseDirectory}/index/draft.json`);
        if (draft.manifestHash !== release.manifestHash || hashJson(draft.tree) !== treeHash) {
          throw new Error("Legacy release tree does not match its preserved draft");
        }
      }
      const manifest = await this.readJson<StoredReleaseManifest>(`${releaseDirectory}/index/manifest.json`);
      let entries: ContentManifestEntry[];
      if (manifest.manifestIndexHash !== undefined || manifest.entries !== undefined) {
        if (!isContentManifest(manifest.entries, tree)) throw new Error("Release manifest entries are invalid");
        if (
          !sameKeys(manifest, [
            "manifestHash",
            "contentManifestHash",
            "treeHash",
            "files",
            "entries",
            "manifestIndexHash",
          ])
        ) {
          throw new Error("Release manifest index has unexpected fields");
        }
        entries = manifest.entries;
        const contentManifestHash = hashJson(entries);
        if (
          manifest.manifestHash !== release.manifestHash ||
          manifest.contentManifestHash !== contentManifestHash ||
          manifest.treeHash !== treeHash ||
          !samePaths(
            manifest.files,
            tree.map(({ path: targetPath }) => targetPath),
          )
        ) {
          throw new Error("Release manifest index does not match its contents");
        }
        const manifestIndex = { contentManifestHash, treeHash, files: manifest.files, entries };
        const manifestIndexHash = hashJson(manifestIndex);
        if (
          manifest.manifestIndexHash !== manifestIndexHash ||
          hashJson({ manifestIndexHash, treeHash }) !== release.manifestHash
        ) {
          throw new Error("Release manifest hash does not match its metadata");
        }
        if (verifyBodies) {
          for (const entry of entries) {
            if ((await this.hashReleaseBody(`${releaseDirectory}/${entry.path}`)) !== entry.contentHash) {
              throw new Error("Release document hash does not match its manifest");
            }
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
        const cacheUsable = Boolean(
          cachedHashes &&
          cachedHashes.size === tree.length &&
          tree.every(({ path: targetPath }) => cachedHashes.has(targetPath)),
        );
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
        if (
          (manifest.contentManifestHash !== undefined && manifest.contentManifestHash !== contentManifestHash) ||
          (manifest.manifestHash !== undefined && manifest.manifestHash !== release.manifestHash) ||
          (manifest.treeHash !== undefined && manifest.treeHash !== treeHash) ||
          (manifest.files !== undefined &&
            !samePaths(
              manifest.files,
              tree.map(({ path: targetPath }) => targetPath),
            ))
        ) {
          throw new Error("Release content hash does not match its manifest");
        }
        const manifestHash = release.treeHash ? hashJson({ contentManifestHash, treeHash }) : contentManifestHash;
        if (manifestHash !== release.manifestHash) {
          throw new Error("Release content hash does not match its metadata");
        }
        if (!verifyBodies && !cacheUsable) {
          this.verifiedLegacyContentHashes.set(
            cacheKey,
            new Map(entries.map(({ path: targetPath, contentHash }) => [targetPath, contentHash])),
          );
        }
      }
      return {
        tree,
        contentHashes: new Map(entries.map(({ path: targetPath, contentHash }) => [targetPath, contentHash])),
      };
    } catch (error: unknown) {
      if (error instanceof KnowledgeReleaseError) throw error;
      throw new KnowledgeReleaseError("Knowledge release integrity validation failed");
    }
  }

  async hashReleaseBody(relativePath: string): Promise<string> {
    const bytes = await this.filesystem.readBytes(relativePath);
    if (!isUtf8(bytes)) throw new Error("Invalid UTF-8 release document");
    return createHash("sha256").update(bytes).digest("hex");
  }

  async validateDraftLinks(directory: string, tree: KnowledgeTreeEntry[]): Promise<void> {
    const paths = new Set(tree.map((entry) => entry.path.replaceAll("\\", "/")));
    for (const entry of tree) {
      const text = await this.filesystem.readText(`${directory}/${entry.path}`);
      for (const target of markdownTargets(text)) {
        if (target.startsWith("#") || /^[a-z]+:\/\//i.test(target) || target.startsWith("mailto:")) continue;
        const decodedTarget = decodeURIComponent(target.split("#", 1)[0] ?? "");
        if (decodedTarget.length === 0) continue;
        const candidate = path.posix.normalize(
          path.posix.join(path.posix.dirname(entry.path.replaceAll("\\", "/")), decodedTarget),
        );
        if (candidate.startsWith("../") || !paths.has(candidate)) {
          throw new KnowledgeReleaseError(`Broken Markdown link in ${entry.path}: ${target}`);
        }
      }
    }
  }

  async calculateManifestEntries(
    rootRelativePath: string,
    tree: KnowledgeTreeEntry[],
    verifyBodies = false,
  ): Promise<ContentManifestEntry[]> {
    if (verifyBodies) {
      const entries: ContentManifestEntry[] = [];
      for (const { path: targetPath, sourceSectionIds } of tree) {
        entries.push({
          path: targetPath,
          sourceSectionIds: [...sourceSectionIds],
          contentHash: await this.hashReleaseBody(`${rootRelativePath}/${targetPath}`),
        });
      }
      return entries;
    }
    return Promise.all(
      tree.map(async ({ path: targetPath, sourceSectionIds }) => ({
        path: targetPath,
        sourceSectionIds: [...sourceSectionIds],
        contentHash: hashText(await this.filesystem.readText(`${rootRelativePath}/${targetPath}`)),
      })),
    );
  }
}
