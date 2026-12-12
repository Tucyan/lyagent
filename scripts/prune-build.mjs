import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import fg from "fast-glob";

// tsc leaves files from removed or renamed modules in outDir. Only remove matching compiler triples.
export function pruneBuild() {
  const root = realpathSync(".");
  if (realpathSync("dist/src") !== path.join(root, "dist", "src"))
    throw Error("Unexpected server output directory");
  for (const mapPath of fg.sync("dist/src/**/*.js.map", { followSymbolicLinks: false })) {
    const js = mapPath.slice(0, -4);
    const source = js.slice("dist/".length, -3) + ".ts";
    if (lstatSync(source, { throwIfNoEntry: false })) continue;
    const folder = path.dirname(mapPath);
    if (realpathSync(folder) !== path.resolve(root, folder)) throw Error("Unexpected server output subdirectory");
    const metadata = JSON.parse(readFileSync(mapPath, "utf8"));
    if (
      metadata.file !== path.basename(js) ||
      metadata.sources?.length !== 1 ||
      metadata.sourceRoot ||
      path.resolve(folder, metadata.sources[0]) !== path.resolve(source)
    )
      continue;
    const files = [js, js.slice(0, -3) + ".d.ts", mapPath];
    if (!files.every((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile())) continue;
    if (
      !readFileSync(js, "utf8")
        .trimEnd()
        .endsWith("//# sourceMappingURL=" + path.basename(mapPath))
    )
      continue;
    for (const file of files) unlinkSync(file);
  }
}
