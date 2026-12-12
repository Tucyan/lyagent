import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";

// Register once per sequential suite. Close servers/SQLite in the test before directory cleanup.
export function useTempDirs() {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
    );
  });
  return async (prefix: string) => {
    if (!prefix || prefix === "." || prefix === ".." || path.basename(prefix) !== prefix)
      throw new Error("Expected a temporary directory prefix");
    const directory = await mkdtemp(path.join(tmpdir(), prefix));
    directories.push(directory);
    return directory;
  };
}
