import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
const frontendRoot = join(sourceRoot, "frontend");
const contract = join(sourceRoot, "rpc/generated/contract");
const bridge = join(frontendRoot, "bridge.ts");
const workflow = join(frontendRoot, "connection-workflow.ts");
const inside = (root, path) => path === root || path.startsWith(root + sep);
const packageMatches = (name, specifier) =>
  specifier === name || specifier.startsWith(`${name}/`);
const viewPackages = ["react", "react-dom", "@forge/react"];

export function checkImports(file, source) {
  const path = resolve(sourceRoot, file);
  const frontend = inside(frontendRoot, path);
  const view = /\.tsx$/.test(path);
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const errors = [];
  function report(node, reason) {
    const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
    errors.push(`${relative(sourceRoot, path)}:${line + 1}: ${reason}`);
  }
  function check(node, specifier, typeOnly = false) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      report(
        node,
        "Use a literal module specifier so dependency isolation can be checked",
      );
      return;
    }
    const name = specifier.text;
    if (name.startsWith(".")) {
      const target = resolve(dirname(path), name);
      if (!frontend && inside(frontendRoot, target)) {
        report(node, `Backend must not import frontend modules (${name})`);
      } else if (
        frontend &&
        !inside(frontendRoot, target) &&
        !(typeOnly && target.replace(/\.(?:[cm]?[jt]s)$/, "") === contract)
      ) {
        report(
          node,
          `Frontend may only import the generated contract as types from outside frontend (${name})`,
        );
      } else if (path === workflow && inside(frontendRoot, target)) {
        report(
          node,
          `Wizard workflow must not depend on frontend adapters or views (${name})`,
        );
      }
      return;
    }
    const ui = viewPackages.some((pkg) => packageMatches(pkg, name));
    const bridgePackage = packageMatches("@forge/bridge", name);
    if (!frontend && (ui || bridgePackage)) {
      report(node, `Backend must not import frontend packages (${name})`);
    } else if (
      frontend &&
      !((view && ui) || (path === bridge && bridgePackage))
    ) {
      report(node, `Package is not allowed in this frontend module (${name})`);
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        const typeOnly = ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly
          : node.isTypeOnly;
        check(node, node.moduleSpecifier, typeOnly);
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      check(node, node.argument.literal, true);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      check(node, node.moduleReference.expression, node.isTypeOnly);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      check(node, node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return errors;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const errors = readdirSync(sourceRoot, { recursive: true })
    .filter((name) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name))
    .flatMap((name) =>
      checkImports(name, readFileSync(join(sourceRoot, name), "utf8")),
    );
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}
