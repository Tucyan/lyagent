import { readFileSync } from "node:fs";
import { posix } from "node:path";

export function legacyFiles(entry: string) {
  return readFileSync(entry, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const match = /^@import "(\.\/(?:styles\/)?legacy\/[\w-]+\.css)";$/.exec(line);
      if (!match) throw new Error("Expected only legacy CSS imports in " + entry);
      return posix.join(posix.dirname(entry), match[1]!);
    });
}

// happy-dom does not load linked CSS. Preserve the order used by the teacher app.
export function readPolishStyles() {
  return legacyFiles("web/src/styles/ux-polish.css")
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}
