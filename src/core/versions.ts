import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";

const manifest = findPackageJSON("./", import.meta.url);
if (!manifest) throw new Error("应用缺少 package.json");
export const appVersion: string = JSON.parse(readFileSync(manifest, "utf8")).version;
export const schemaVersions = { grading: 7, uploads: 3, student: 1 } as const;
