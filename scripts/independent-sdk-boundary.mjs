// Literal direct Pi SDK imports in production renderer/server TypeScript.
// This is a review inventory, not a claim about transitive runtime isolation.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const rootAreas = ["app", "components", "hooks", "lib", "instrumentation.ts", "instrumentation-node.ts", "proxy.ts"];

export function directPiEdges(text, path) {
  if(!text.includes("@earendil-works")&&!/\\(?:u|x|\r?\n)/u.test(text))return [];
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = new Map();
  const add = (literal, typeOnly) => {
    if (!literal || !ts.isStringLiteralLike(literal) || !/^@earendil-works\/pi-[^/]+(?:\/|$)/u.test(literal.text)) return;
    const specifier=literal.text;
    const prior=found.get(specifier);
    // If both kinds exist in a file, the runtime edge is stronger.
    found.set(specifier, prior==="runtime"||!typeOnly?"runtime":"type");
  };
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const clause=node.importClause,bindings=clause?.namedBindings;
      const onlyNamedTypes=clause&&!clause.name&&bindings&&ts.isNamedImports(bindings)&&bindings.elements.length>0&&bindings.elements.every(e=>e.isTypeOnly);
      add(node.moduleSpecifier,Boolean(clause?.isTypeOnly||onlyNamedTypes));
    } else if (ts.isExportDeclaration(node)) {
      const clause=node.exportClause;
      const onlyNamedTypes=clause&&ts.isNamedExports(clause)&&clause.elements.length>0&&clause.elements.every(e=>e.isTypeOnly);
      add(node.moduleSpecifier,Boolean(node.isTypeOnly||onlyNamedTypes));
    } else if (ts.isImportEqualsDeclaration(node)&&ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression,node.isTypeOnly);
    } else if (ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal,true);
    } else if (ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||
      ts.isIdentifier(node.expression)&&node.expression.text==="require"||
      ts.isPropertyAccessExpression(node.expression)&&ts.isIdentifier(node.expression.expression)&&node.expression.expression.text==="require"&&node.expression.name.text==="resolve")) {
      add(node.arguments[0],false);
    }
    ts.forEachChild(node,visit);
  };
  visit(ast);
  return [...found].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([specifier,kind])=>({path,specifier,kind}));
}

export function createSdkBoundaryInventory(root=defaultRoot) {
  const names=execFileSync("git",["ls-files","-z","--",...rootAreas],{cwd:root,encoding:"utf8",maxBuffer:8*1024*1024}).split("\0").filter(Boolean);
  const edges=[];
  for(const path of names.sort()) {
    if(!/\.[cm]?tsx?$/u.test(path)||/\.(?:test|spec)\.[cm]?tsx?$/u.test(path)||path.split("/").some(x=>["__tests__","fixtures"].includes(x)))continue;
    edges.push(...directPiEdges(readFileSync(join(root,path),"utf8"),path));
  }
  return {schemaVersion:1,scope:"tracked-production-typescript-literal-direct-pi-imports",edges};
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1])console.log(JSON.stringify(createSdkBoundaryInventory(),null,2));
