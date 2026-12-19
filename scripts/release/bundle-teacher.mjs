import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import glob from "fast-glob";

const root = path.resolve(import.meta.dirname, "../..");
const app = path.resolve(process.argv[2]);
const read = (file) => readFileSync(path.join(root, file), "utf8");
const lock = JSON.parse(read("package-lock.json")).packages;
const manifest = JSON.parse(read("package.json"));
const output = (name) => path.join(app, name);
const copy = (file) => {
  mkdirSync(path.dirname(output(file)), { recursive: true });
  copyFileSync(path.join(root, file), output(file));
};

// Keep import.meta.url relative to app/dist/src for the launcher and version lookup.
// The CommonJS dependencies also use require() for Node built-ins.
await build({
  absWorkingDir: root,
  entryPoints: ["src/launcher.ts", "src/main.ts"],
  outdir: output("dist/src"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  keepNames: true,
  external: ["better-sqlite3", "mupdf"],
  banner: {
    js: [
      'import { createRequire as releaseRequire } from "node:module";',
      "const require = releaseRequire(import.meta.url);",
      "const __filename = import.meta.filename, __dirname = import.meta.dirname;",
    ].join("\n"),
  },
});
writeFileSync(output("package.json"), JSON.stringify({ name: manifest.name, version: manifest.version, type: "module" }) + "\n");

// The native binding locates its own package root. MuPDF resolves its WASM next to its JS.
for (const file of [
  "better-sqlite3/package.json",
  "better-sqlite3/build/Release/better_sqlite3.node",
  "bindings/package.json",
  "bindings/bindings.js",
  "file-uri-to-path/package.json",
  "file-uri-to-path/index.js",
  "mupdf/package.json",
  "mupdf/dist/mupdf.js",
  "mupdf/dist/mupdf-wasm.js",
  "mupdf/dist/mupdf-wasm.wasm",
]) copy("node_modules/" + file);
for (const file of glob.sync("node_modules/better-sqlite3/lib/**/*.js", { cwd: root })) copy(file);

// Preserve installed production license and notice texts in one document.
const notices = [];
for (const [dir, pkg] of Object.entries(lock)) {
  if (!dir || pkg.dev) continue;
  let files;
  try {
    files = readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch (error) {
    if (pkg.optional && error.code === "ENOENT") continue;
    throw error;
  }
  const actual = JSON.parse(read(dir + "/package.json"));
  if (actual.version !== pkg.version) throw new Error("Dependency differs from lock: " + dir);
  notices.push(actual.name + " " + actual.version + " | " + (pkg.license ?? ""));
  for (const file of files) {
    if (file.isFile() && /^(licen[cs]e|notice|copying)([.-].*)?$/i.test(file.name)) {
      notices.push(read(dir + "/" + file.name));
    }
  }
}
writeFileSync(output("DEPENDENCY-NOTICES.txt"), notices.join("\n\n") + "\n");
