import { existsSync, readFileSync } from "node:fs";
import { posix as path } from "node:path";
import glob from "fast-glob";
import type { RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { expect, it } from "vitest";

const parser = unified().use(remarkParse).use(remarkGfm);
const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
const files = glob.sync(
  ["README.md", "AGENTS.md", "plan.md", ".docs/**/*.md", "docs/**/*.md", "tests/fixtures/**/README.md"],
  { ignore: ["docs/**/inputs/**", "docs/acceptance/fixtures/**"] },
);

function headingText(node: RootContent): string {
  if ("children" in node) return node.children.map(headingText).join("");
  return "value" in node ? node.value : "";
}

function inspect(file: string) {
  const source = readFileSync(file, "utf8");
  const lines = source.split(/\r?\n/);
  const anchors = new Set<string>();
  const links: { target: string; anchor?: string; location: string }[] = [];
  const errors: string[] = [];
  const historical = file.startsWith("docs/archive/") || /^docs\/acceptance\/\d{4}-/.test(file);

  function visit(node: RootContent) {
    const position = node.position!;
    const location = `${file}:${position.start.line}`;
    if (node.type === "heading") {
      const base = headingText(node)
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replaceAll(" ", "-");
      let slug = base;
      for (let n = 1; anchors.has(slug); n++) slug = `${base}-${n}`;
      anchors.add(slug);
    }
    if ("url" in node && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(node.url)) {
      const [href, hash] = node.url.split("#");
      const local = decodeURIComponent(href!.split("?")[0]!);
      const target = local ? path.join(path.dirname(file), local).replace(/\/$/, "") : file;
      links.push({ target, anchor: decodeURIComponent(hash ?? ""), location });
    }
    if (node.type === "code") {
      const fence = lines[position.start.line - 1]!.trimStart().match(/^`{3,}|^~{3,}/)?.[0];
      if (
        fence &&
        (position.start.line === position.end.line ||
          !new RegExp(`^${fence[0]}{${fence.length},}$`).test(lines[position.end.line - 1]!.trim()))
      ) {
        errors.push(`${location} unclosed code fence`);
      }
      if (!historical && node.lang === "json") {
        try {
          JSON.parse(node.value);
        } catch {
          errors.push(`${location} invalid JSON`);
        }
      }
    }
    if (!historical && (node.type === "code" || node.type === "inlineCode")) {
      if (/[A-Z]:[\\/]Users[\\/][\w.-]+[\\/]/i.test(node.value)) errors.push(`${location} user-specific path`);
      for (const [, name] of node.value.matchAll(/\bnpm run ([\w:.-]+)/g)) {
        if (!Object.hasOwn(scripts, name!)) errors.push(`${location} unknown npm script: ${name}`);
      }
    }
    if ("children" in node) node.children.forEach(visit);
  }

  parser.parse(source).children.forEach(visit);
  return { anchors, links, errors };
}

const pages = new Map(files.map((file) => [file, inspect(file)]));

it("keeps local documentation links, images and section references valid", () => {
  const errors = [];
  for (const { links } of pages.values()) {
    for (const { target, anchor, location } of links) {
      if (target.startsWith("../") || !existsSync(target)) errors.push(`${location} missing ${target}`);
      else if (anchor && target.endsWith(".md") && !pages.get(target)?.anchors.has(anchor)) {
        errors.push(`${location} missing ${target}#${anchor}`);
      }
    }
  }
  expect(errors).toEqual([]);
});

it("keeps engineering pages reachable from the engineering index", () => {
  const reached = new Set([".docs/README.md"]);
  for (const file of reached) {
    for (const { target } of pages.get(file)!.links) {
      if (target.startsWith(".docs/") && pages.has(target)) reached.add(target);
    }
  }
  expect(files.filter((file) => file.startsWith(".docs/") && !reached.has(file))).toEqual([]);
});

it("keeps fences paired and current examples portable and consistent with package.json", () => {
  expect([...pages.values()].flatMap((page) => page.errors)).toEqual([]);
});
