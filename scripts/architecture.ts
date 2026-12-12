import { posix } from "node:path";
import postcss from "postcss";
import ts from "typescript";

function runtimeImports(file: string, text: string) {
  const imports: string[] = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (
        clause?.isTypeOnly ||
        (!clause?.name &&
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length &&
          bindings.elements.every((e) => e.isTypeOnly))
      )
        return;
      if (ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node)) {
      const bindings = node.exportClause;
      if (
        node.isTypeOnly ||
        (bindings &&
          ts.isNamedExports(bindings) &&
          bindings.elements.length &&
          bindings.elements.every((e) => e.isTypeOnly))
      )
        return;
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
        imports.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const target = node.arguments[0];
      if (
        target &&
        ts.isStringLiteralLike(target) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      )
        imports.push(target.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

function forbidden(file: string, target: string) {
  if (/^src\/(?:student\/)?agents\//.test(file)) {
    return /^(?:(?:node:)?(?:fs|sqlite|net|http|https|tls|dgram|dns|http2|child_process)|better-sqlite3|undici|axios|src\/(?:student\/)?api)(?:\/|$)/.test(
      target,
    );
  }
  if (/^src\/(?:student\/)?services\//.test(file)) {
    return /^(?:fastify|@fastify|react|react-dom|web|web-student|src\/(?:student\/)?(?:api|agents|server(?:\.js)?))(?:\/|$)/.test(
      target,
    );
  }
  return false;
}

export function checkImports(files: Record<string, string>) {
  const errors: string[] = [];
  const graph = new Map<string, string[]>();
  for (const [file, text] of Object.entries(files)) {
    const dependencies: string[] = [];
    for (const specifier of runtimeImports(file, text)) {
      const relative = specifier.startsWith(".");
      const target = relative ? posix.join(posix.dirname(file), specifier) : specifier;
      if (forbidden(file, target)) errors.push(file + " -> " + specifier);
      if (!relative) continue;
      const name = target.replace(/\.jsx?$/, "");
      const dependency = [target, name + ".ts", name + ".tsx", name + "/index.ts", name + "/index.tsx"].find((f) =>
        Object.hasOwn(files, f),
      );
      if (dependency) dependencies.push(dependency);
    }
    graph.set(file, dependencies);
  }
  const stack: string[] = [];
  const done = new Set<string>();
  function walk(file: string) {
    if (done.has(file)) return;
    const index = stack.indexOf(file);
    if (index !== -1) {
      errors.push("cycle: " + [...stack.slice(index), file].join(" -> "));
      return;
    }
    stack.push(file);
    for (const dep of graph.get(file) ?? []) walk(dep);
    stack.pop();
    done.add(file);
  }
  for (const file of graph.keys()) walk(file);
  return errors;
}

const legacy: Record<string, number[]> = {
  "web/src/styles.css": [764, 2481, 19],
  "web/src/styles/ux-polish.css": [1166, 4716, 191],
};
export function checkStyles(file: string, text: string) {
  const css = postcss.parse(text, { from: file });
  let rules = 0,
    declarations = 0,
    important = 0;
  css.walkRules(() => {
    rules++;
  });
  css.walkDecls((decl) => {
    declarations++;
    if (decl.important) important++;
  });
  const limits = legacy[file];
  return limits ? limits.every((limit, i) => [rules, declarations, important][i]! <= limit) : important === 0;
}
