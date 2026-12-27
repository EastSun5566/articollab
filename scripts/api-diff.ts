// Compare emitted declarations so inferred types and re-exports count too.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createScanner, isClassDeclaration, isExportDeclaration, isExportSpecifier, SyntaxKind, type Node } from "typescript/unstable/ast";
import { API, SymbolFlags } from "typescript/unstable/sync";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function entrypoints(root: string) {
  const entries = new Map<string, string>();
  for (const file of globSync("packages/*/package.json", { cwd: root })) {
    const path = resolve(root, file);
    const pkg: unknown = JSON.parse(readFileSync(path, "utf8"));
    assert(record(pkg) && typeof pkg.name === "string" && record(pkg.exports), path);
    for (const [key, entry] of Object.entries(pkg.exports)) {
      assert(record(entry) && typeof entry.types === "string", `Missing types for ${pkg.name} ${key}`);
      entries.set(pkg.name + key.slice(1), resolve(dirname(path), entry.types));
    }
  }
  assert(entries.size, `No package exports in ${root}`);
  return entries;
}

// Skip documentation, formatting and private class members.
function signature(node: Node) {
  let text = node.getText();
  if (isClassDeclaration(node)) {
    for (const member of node.members) {
      if (member.getText().startsWith("private ")) {
        text = text.replace(member.getFullText(), "");
      }
    }
  }
  const scanner = createScanner(true, undefined, text);
  const tokens = [];
  while (scanner.scan() !== SyntaxKind.EndOfFile) tokens.push(scanner.getTokenText());
  return tokens.join(" ");
}

function declarations(root: string) {
  const entries = entrypoints(root);
  // Open just the built entrypoints without writing a tsconfig into either checkout.
  const config = resolve(root, "tsconfig.api.json");
  const json = JSON.stringify({ files: [...entries.values()], compilerOptions: { module: "NodeNext", types: [] } });
  const api = new API({ fs: { readFile: path => path === config ? json : undefined } });
  const result = new Map<string, string>();
  try {
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    assert(project);
    const { checker, program } = project;
    for (const [entry, path] of entries) {
      const file = program.getSourceFile(path);
      assert(file, `Build the packages first. Missing ${path}`);
      const module = checker.getSymbolAtLocation(file);
      assert(module, `Cannot read ${entry}`);
      for (const item of checker.getExportsOfModule(module)) {
        const symbol = item.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
        const key = `${entry} / ${item.name}`;
        assert(symbol.declarations.length, `Cannot resolve ${key}`);
        const parts = symbol.declarations.map(handle => {
          const node = handle.resolve();
          assert(node, `Cannot read ${key}`);
          return signature(node);
        });
        const alias = item.declarations[0]?.resolve();
        if (alias && isExportSpecifier(alias)) {
          const statement = alias.parent.parent;
          if (alias.isTypeOnly || (isExportDeclaration(statement) && statement.isTypeOnly)) parts.unshift("type");
        }
        result.set(key, parts.join("\n"));
      }
    }
    return result;
  } finally {
    api.close();
  }
}

export function report(base: string, head: string) {
  const before = declarations(base);
  const after = declarations(head);
  const changes = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (before.get(key) === after.get(key)) continue;
    const change = !before.has(key) ? "Added" : !after.has(key) ? "Removed" : "Changed";
    changes.push(`- ${change} \`${key.replaceAll(/[`\r\n]/g, "?")}\``);
  }
  return ["## Public TypeScript declarations", "", ...(changes.length ? changes : ["No changes detected."])].join("\n");
}

if (import.meta.main) {
  const base = process.argv[2];
  assert(base, "Usage: pnpm api:diff <built base directory>");
  console.log(report(base, "."));
}
