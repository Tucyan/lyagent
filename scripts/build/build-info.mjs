import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import fg from "fast-glob";
import { pruneBuild } from "./prune-build.mjs";
import { appVersion, schemaVersions } from "../../dist/src/core/versions.js";

function revision() {
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return {
      commit: git("rev-parse", "HEAD"),
      dirty: Boolean(git("status", "--porcelain", "--untracked-files=normal")),
    };
  } catch {
    return { commit: null, dirty: null };
  }
}

function fingerprint(patterns) {
  const files = fg.sync(patterns).sort();
  if (files.length === 0) throw Error("Missing build inputs: " + patterns.join(", "));
  const hash = createHash("sha256");
  for (const file of files) {
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    hash.update(file + "\0" + digest + "\n");
  }
  return hash.digest("hex");
}

pruneBuild();

// Hash the modules that supply prompts. Never inspect runtime messages or the Workspace.
const promptSha256 = fingerprint(["dist/src/agents/**/*.js"]);
const artifacts = {
  server: fingerprint(["dist/src/**/*.js", "package.json", "package-lock.json"]),
  teacher: fingerprint(["dist/web/**/*"]),
  student: fingerprint(["dist/web-student/**/*"]),
};
const buildId = createHash("sha256").update(JSON.stringify(artifacts)).digest("hex");
const build = { version: appVersion, ...revision(), buildId, schemas: schemaVersions, promptSha256, artifacts };
writeFileSync("dist/src/build-info.json", JSON.stringify(build, null, 2) + "\n");
console.log("Build", appVersion, buildId);
