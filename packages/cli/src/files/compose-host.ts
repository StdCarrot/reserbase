import ts from "typescript";

import { routeExports, routeMethods } from "../templates/api-route.js";
import { renderProxy } from "../templates/proxy.js";

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function writeEdits(source: string, edits: Edit[]) {
  return edits.sort((left, right) => right.start - left.start).reduce(
    (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end),
    source,
  );
}

function appendComposition(source: string, edits: Edit[], composition: string) {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const rewritten = writeEdits(source, edits);
  return rewritten + (rewritten.endsWith(newline) ? newline : newline.repeat(2))
    + composition.replaceAll("\n", newline);
}

function edit(file: ts.SourceFile, node: ts.Node, text = ""): Edit {
  return { start: node.getStart(file), end: node.end, text };
}

function modifier(node: ts.Node, kind: ts.SyntaxKind) {
  return ts.canHaveModifiers(node)
    ? ts.getModifiers(node)?.find((candidate) => candidate.kind === kind)
    : undefined;
}

function sourceFile(path: string, source: string) {
  const parsed = ts.transpileModule(source, { fileName: path, reportDiagnostics: true });
  if (parsed.diagnostics?.some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)) {
    throw new Error(`Cannot compose invalid TypeScript in ${path}.`);
  }
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  if (file.statements.some((node) => ts.isExportDeclaration(node))) {
    throw new Error(`Cannot compose re-exports in ${path}.`);
  }
  return file;
}

function countName(file: ts.SourceFile, name: string): number {
  let count = 0;
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === name) count += 1;
    ts.forEachChild(node, visit);
  }
  visit(file);
  return count;
}

function hasLocalName(file: ts.SourceFile, name: string) {
  return countName(file, name) > 0;
}

export function composeRoute(path: string, source: string, importPath: string) {
  const file = sourceFile(path, source);
  const methods = new Map<string, number>();
  const edits: Edit[] = [];
  let usesNodeRuntime = false;
  const exportKind = ts.SyntaxKind.ExportKeyword;
  for (const node of file.statements) {
    const exported = modifier(node, exportKind);
    if (!exported) continue;
    if (modifier(node, ts.SyntaxKind.DefaultKeyword)) {
      throw new Error(`Cannot compose a default Route Handler in ${path}.`);
    }
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          throw new Error(`Cannot compose destructured Route Handler exports in ${path}.`);
        }
        const name = declaration.name.text;
        if (name === "runtime") {
          if (!declaration.initializer || !ts.isStringLiteral(declaration.initializer) || declaration.initializer.text !== "nodejs") {
            throw new Error(`Route Handler runtime must be nodejs in ${path}.`);
          }
          usesNodeRuntime = true;
        }
        if (["revalidate", "fetchCache", "dynamic", "dynamicParams"].includes(name)) {
          const option = declaration.initializer?.getText(file).replace(/^['"]|['"]$/gu, "");
          const allowed: Record<string, string[]> = {
            revalidate: ["0"],
            fetchCache: ["auto", "default-no-store", "only-no-store", "force-no-store"],
            dynamic: ["auto", "force-dynamic"],
            dynamicParams: ["true"],
          };
          if (option === undefined || !allowed[name].includes(option)) {
            throw new Error(`Cannot compose Route Handler settings that cache or restrict the mount in ${path}.`);
          }
        }
        if (!(routeMethods as readonly string[]).includes(name)) continue;
        if (node.declarationList.declarations.length !== 1 || !declaration.initializer
          || (!ts.isArrowFunction(declaration.initializer) && !ts.isFunctionExpression(declaration.initializer))
          || countName(file, name) !== 1 || hasLocalName(file, `hostReserbase${name}`)) {
          throw new Error(`Cannot compose an ambiguous Route Handler export in ${path}.`);
        }
        methods.set(name, declaration.initializer.parameters.length);
        edits.push(edit(file, exported), edit(file, declaration.name, `hostReserbase${name}`));
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name
      && (routeMethods as readonly string[]).includes(node.name.text)) {
      const name = node.name.text;
      if (!node.body || countName(file, name) !== 1
        || hasLocalName(file, `hostReserbase${name}`)) {
        throw new Error(`Cannot compose ambiguous Route Handler function in ${path}.`);
      }
      methods.set(name, node.parameters.length);
      edits.push(edit(file, exported), edit(file, node.name, `hostReserbase${name}`));
    }
  }
  if (methods.size === 0 || hasLocalName(file, "getReserbase")
    || hasLocalName(file, "isReserbaseApiRequest")) {
    throw new Error(`Cannot compose Route Handler in ${path}.`);
  }
  const footer = `import { getReserbase, isReserbaseApiRequest } from ${JSON.stringify(importPath)};\n\n`
    + (usesNodeRuntime ? "" : 'export const runtime = "nodejs";\n\n')
    + routeExports(methods, true) + "\n";
  return appendComposition(source, edits, footer);
}

function isStaticMatcher(node: ts.Expression): boolean {
  if (ts.isStringLiteral(node) || node.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(isStaticMatcher);
  if (!ts.isObjectLiteralExpression(node)) return false;
  return node.properties.every((property) => ts.isPropertyAssignment(property)
    && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    && isStaticMatcher(property.initializer));
}

export function composeProxy(path: string, source: string, importPath: string, caldavPath: string) {
  if (!path.endsWith(".ts")) throw new Error(`Cannot compose a non-TypeScript Proxy in ${path}.`);
  const file = sourceFile(path, source);
  const edits: Edit[] = [];
  const handlers: string[] = [];
  let named = false;
  for (const node of file.statements) {
    if (ts.isExportAssignment(node)) {
      if (node.isExportEquals) throw new Error(`Cannot compose a CommonJS Proxy in ${path}.`);
      if (ts.isIdentifier(node.expression)) {
        handlers.push(node.expression.text);
        edits.push(edit(file, node));
      } else if ((ts.isArrowFunction(node.expression) || ts.isFunctionExpression(node.expression))
        && !hasLocalName(file, "hostReserbaseProxy")) {
        handlers.push("hostReserbaseProxy");
        edits.push({
          start: node.getStart(file),
          end: node.expression.getStart(file),
          text: "const hostReserbaseProxy: NextProxy = ",
        });
      } else {
        throw new Error(`Cannot compose an ambiguous Proxy default in ${path}.`);
      }
    }
    const exported = modifier(node, ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    const defaulted = modifier(node, ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(node) && (defaulted || node.name?.text === "proxy")) {
      if (!node.body) throw new Error(`Cannot compose an ambiguous Proxy overload in ${path}.`);
      edits.push(edit(file, exported));
      if (defaulted) edits.push(edit(file, defaulted));
      if (defaulted) {
        handlers.push(node.name?.text ?? "hostReserbaseProxy");
      } else {
        if (countName(file, "proxy") !== 1 || hasLocalName(file, "hostReserbaseProxy")) {
          throw new Error(`Cannot compose a Proxy with local references to proxy in ${path}.`);
        }
        handlers.push("hostReserbaseProxy");
        edits.push(edit(file, node.name!, "hostReserbaseProxy"));
        named = true;
      }
      if (!node.name) {
        const functionToken = node.getChildren(file).find((child) => child.kind === ts.SyntaxKind.FunctionKeyword);
        if (!functionToken || hasLocalName(file, "hostReserbaseProxy")) {
          throw new Error(`Cannot compose an ambiguous Proxy function in ${path}.`);
        }
        edits.push({ start: functionToken.end, end: functionToken.end, text: " hostReserbaseProxy" });
      }
      continue;
    }
    if (!ts.isVariableStatement(node)) continue;
    for (const declaration of node.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) {
        throw new Error(`Cannot compose destructured Proxy exports in ${path}.`);
      }
      if (declaration.name.text === "proxy") {
        if (node.declarationList.declarations.length !== 1 || !declaration.initializer) {
          throw new Error(`Cannot compose an ambiguous Proxy export in ${path}.`);
        }
        if (countName(file, "proxy") !== 1 || hasLocalName(file, "hostReserbaseProxy")) {
          throw new Error(`Cannot compose a Proxy with local references to proxy in ${path}.`);
        }
        handlers.push("hostReserbaseProxy");
        edits.push(edit(file, exported), edit(file, declaration.name, "hostReserbaseProxy"));
        named = true;
      }
      if (declaration.name.text === "config") {
        const initializer = declaration.initializer;
        if (!initializer || !ts.isObjectLiteralExpression(initializer)
          || initializer.properties.some((property) => !ts.isPropertyAssignment(property)
            || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)))) {
          throw new Error(`Cannot preserve a dynamic Proxy matcher in ${path}.`);
        }
        const matchers = initializer.properties.filter((property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) && (property.name as ts.Identifier).text === "matcher");
        if (matchers.length === 0) continue;
        const matcher = matchers[0].initializer;
        if (matchers.length !== 1 || (!ts.isStringLiteral(matcher) && !ts.isArrayLiteralExpression(matcher))
          || (ts.isArrayLiteralExpression(matcher) && matcher.elements.some((item) => !isStaticMatcher(item)))) {
          throw new Error(`Cannot preserve a dynamic Proxy matcher in ${path}.`);
        }
        if (ts.isArrayLiteralExpression(matcher) && matcher.elements.length === 0) {
          throw new Error(`Cannot preserve an empty Proxy matcher in ${path}.`);
        }
        const davMatcher = JSON.stringify(`${caldavPath}/:path*`);
        if (ts.isStringLiteral(matcher)) {
          edits.push(edit(file, matcher, `[${matcher.getText(file)}, ${davMatcher}]`));
        } else {
          const last = matcher.elements.at(-1)!;
          edits.push({ start: last.end, end: last.end, text: `, ${davMatcher}` });
        }
      }
    }
  }
  if (handlers.length !== 1 || ["getReserbase", "isReserbaseDavRequest", "composeReserbaseProxy", "reserbaseProxy", "existingProxy", "NextProxy"]
    .some((name) => hasLocalName(file, name))) {
    throw new Error(`Cannot compose a unique Proxy handler in ${path}.`);
  }
  return appendComposition(source, edits, renderProxy(importPath, handlers[0], named));
}
