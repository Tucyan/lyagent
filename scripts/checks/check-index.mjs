import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

// Inspect the index even on CI, so forced additions and partially staged files are covered.
const entries = execFileSync("git", ["ls-files", "--cached", "--stage", "-z"], {
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);

// Existing placeholders contain a newline. Permit only empty or newline-only Git blobs.
const placeholderBlobs = new Set(
  ["sha1", "sha256"].flatMap((algorithm) =>
    ["", "\n", "\r\n"].map((text) =>
      createHash(algorithm)
        .update("blob " + text.length + "\0" + text)
        .digest("hex"),
    ),
  ),
);

function isPrivate(entry) {
  const filename = entry.slice(entry.indexOf("\t") + 1).toLowerCase();
  if (filename.startsWith("workspace/")) {
    const [mode, hash] = entry.split(" ");
    return !filename.endsWith("/.gitkeep") || mode !== "100644" || !placeholderBlobs.has(hash);
  }
  return (
    /^evals\/(?:private|reports)\//.test(filename) ||
    /^(?:workspace-m5-acceptance|backups|release|playwright-report|test-results|blob-report)\//.test(filename) ||
    /(?:^|\/)\.env(?:\.(?!example$).*)?$/.test(filename) ||
    /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$|\.(?:pfx|p12|key)$/.test(filename)
  );
}

const count = entries.filter(isPrivate).length;
if (count) {
  console.error("Blocked " + count + " private path(s). Review staged files locally.");
  process.exitCode = 1;
}

// Git's quiet mode prevents either names or matching credential text reaching CI logs.
const result = spawnSync(
  "git",
  [
    "grep",
    "--cached",
    "-q",
    "-I",
    "-E",
    "-e",
    "-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----|sk-[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,}",
  ],
  { stdio: "ignore" },
);
if (result.status !== 1) {
  console.error(result.status === 0 ? "Blocked potential credential in the Git index." : "Git index scan failed.");
  process.exitCode = 1;
}
