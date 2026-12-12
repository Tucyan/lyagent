import { readFileSync } from "node:fs";
import { legacyFiles } from "../support/teacher-styles.js";
import fg from "fast-glob";
import { expect, it } from "vitest";
import { checkImports, checkStyles } from "../../scripts/checks/architecture.js";

it("detects forbidden runtime edges, re-exports and cycles while allowing type references", () => {
  const files = {
    "src/agents/a.ts": 'import "node:fs/promises"; import("better-sqlite3");',
    "src/services/b.ts": 'export {a} from "../agents/a.js"; require("fastify");',
    "src/student/services/c.ts": 'import type {A} from "../../agents/a.js";',
    "web/src/page.tsx": 'import "./helper.js"',
    "web/src/helper.ts": 'export * from "./page.js"',
  };
  expect(checkImports(files)).toEqual([
    "src/agents/a.ts -> node:fs/promises",
    "src/agents/a.ts -> better-sqlite3",
    "src/services/b.ts -> ../agents/a.js",
    "src/services/b.ts -> fastify",
    "cycle: web/src/page.tsx -> web/src/helper.ts -> web/src/page.tsx",
  ]);
  expect(
    checkImports({ "src/core/a.ts": 'import {type B} from "./b.js"', "src/core/b.ts": 'import "./a.js"' }),
  ).toEqual([]);
});

it("keeps production modules acyclic and respects Agent and Service boundaries", () => {
  const files = fg.sync(["src/**/*.ts", "{web,web-student}/src/**/*.{ts,tsx}"]);
  expect(files.length).toBeGreaterThan(0);
  expect(checkImports(Object.fromEntries(files.map((file) => [file, readFileSync(file, "utf8")])))).toEqual([]);
}, 15000);

it("prevents legacy stylesheet growth and new important declarations", () => {
  expect(checkStyles("web/src/styles.css", "a{}".repeat(765))).toBe(false);
  expect(checkStyles("web/src/styles/new.css", "@media screen { a {color:red !important} }")).toBe(false);
  expect(checkStyles("web/src/styles/new.css", "/* !important */ a {color:red}")).toBe(true);
  const files = fg.sync("{web,web-student}/src/**/*.css");
  const imports = ["web/src/styles.css", "web/src/styles/ux-polish.css"].flatMap(legacyFiles);
  expect(imports.sort()).toEqual(files.filter((file) => file.startsWith("web/src/styles/legacy/")).sort());
  for (const file of files) expect(checkStyles(file, readFileSync(file, "utf8")), file).toBe(true);
});
