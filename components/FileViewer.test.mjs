import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import ts from "typescript";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const sourceFile = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** The module's own top-level functions and constants of these names, as source text. */
function declarations(...names) {
  return names.map((name) => {
    const node = sourceFile.statements.find((statement) =>
      (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
      || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) =>
        ts.isIdentifier(declaration.name) && declaration.name.text === name,
      )),
    );
    assert.ok(node, `${name} is declared in the module`);
    return node.getText(sourceFile);
  }).join("\n");
}

test("large source previews bypass the per-line syntax highlighter", () => {
  assert.match(source, /const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;/);
  assert.match(source, /const useLightweightSource = sourceLines\.length > SOURCE_HIGHLIGHT_MAX_LINES/);

  // Both source trees are memoized so unrelated re-renders (panel open/close,
  // selection changes) reuse them instead of rebuilding every line element.
  assert.match(source, /const highlightedSource = useMemo\(/);

  const lightweightStart = source.indexOf("const lightweightSourceLines = useMemo(");
  const lightweightEnd = source.indexOf("[sourceLines, targetLines, useLightweightSource, wrapLines]", lightweightStart);
  assert.notEqual(lightweightStart, -1);
  assert.notEqual(lightweightEnd, -1);

  const lightweightSource = source.slice(lightweightStart, lightweightEnd);
  assert.match(lightweightSource, /useLightweightSource \? sourceLines\.map\(\(line, lineIndex\) =>/);
  assert.match(lightweightSource, /className=\{sourceLineClassName\(lineIndex \+ 1, targetLines\)\}/);
  assert.match(lightweightSource, /className="file-source-line-content"/);
  assert.match(lightweightSource, /style=\{FILE_LINE_NUMBER_STYLE\}/);

  // The lightweight branch still wins over the syntax highlighter in the JSX.
  const branchStart = source.indexOf(") : useLightweightSource ? (");
  assert.notEqual(branchStart, -1);
  assert.match(source.slice(branchStart), /className="file-source-view is-lightweight"/);
  assert.notEqual(source.indexOf("highlightedSource", branchStart), -1);
});

test("lightweight source rows are skipped for highlighted, diff, and preview views", () => {
  // Execute the source-view calculations without mounting the file-fetching component.
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const viewer = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "TextFileViewer");
  const calculations = viewer.body.statements.filter((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      ["viewerContent", "sourceLines", "language", "isBinary", "isDelimitedTable", "isHtml", "isMarkdown", "hasPreview", "effectiveDisplayMode", "useLightweightSource", "lightweightSourceLines"].includes(declaration.name.getText(file)),
    ),
  ).map((node) => node.getText(file)).join("\n");
  const { outputText } = ts.transpileModule(`
    ${declarations("sourceLineClassName")}
    return (data, displayMode, hasGitDiff = false, isDeletedDiff = false, wrapLines = false, targetLines = undefined) => {
      const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;
      const FILE_LINE_NUMBER_STYLE = {};
      const filePath = data.path ?? "notes.txt";
      const fileLanguage = (path) => ({ "page.html": "html", "notes.md": "markdown" })[path] ?? "text";
      const isDelimitedTablePath = (path) => /\.(csv|tsv)$/i.test(path);
      ${calculations}
      return lightweightSourceLines;
    };
  `, { compilerOptions: { jsx: ts.JsxEmit.React } });
  const render = new Function("React", "useMemo", outputText)(React, (calculate) => calculate());
  const large = { content: "line\n".repeat(1_000) };

  assert.equal(render({ ...large, content: "line\n".repeat(999) }, "source"), null);
  assert.equal(render(large, "diff", true), null);
  assert.equal(render(large, "source", true, true), null);
  for (const path of ["page.html", "notes.md"]) {
    assert.equal(render({ ...large, path }, "preview"), null);
  }
  for (const mode of ["source", "diff", "preview"]) {
    const rows = render(large, mode);
    assert.equal(rows.length, 1_001, `${mode} must retain its source fallback`);
    assert.equal(rows[0].props["data-line-number"], 1);
    assert.equal(rows[0].props.children[1].props.children, "line");
  }
  assert.equal(render(large, "source", false, false, true)[0].props.children[1].props.style.whiteSpace, "pre-wrap");

  // A link's lines are marked, and only those.
  const marked = render({ ...large, content: "line\n".repeat(1_200) }, "source", false, false, false, { start: 10, end: 12 })
    .filter((row) => row.props.className.includes("is-link-target"))
    .map((row) => row.props["data-line-number"]);
  assert.deepEqual(marked, [10, 11, 12]);
});

test("markdown preview links carry PDF pages and line ranges", () => {
  assert.match(source, /resolveLocalFileLink\(href, markdownDirectory, cwd \?\? markdownDirectory\)/);
  assert.match(source, /onOpenFile\(linkedFile\.path, linkedFile\.target\)/);
});

test("every viewer's change event invalidates in-flight meta responses", () => {
  // Image, Audio, Video and Document all guard synchronize() with a request
  // tag; a change without the tag would let the older meta response overwrite
  // the size/error the change just set.
  assert.equal((source.match(/es\.addEventListener\("change", \(e\) => \{\s*syncRequestRef\.current \+= 1;/g) ?? []).length, 4);
});

test("a failed load-more keeps the loaded content; a failed first read offers retry", () => {
  // interaction.md P1：首读与增量读的 error 原先把同一份状态写进 error，渲染层只要
  // error 就整页早退 —— 一次「加载更多」的网络错误会把已读内容全部清空且无重试入口。
  assert.match(source, /const \[loadMoreError, setLoadMoreError\] = useState<\{ error: string; offset: number \} \| null>\(null\)/);
  assert.match(source, /const keepsContent = \(\) => offset > 0 \|\| dataRef\.current !== null;/);
  assert.match(source, /if \(keepsContent\(\)\) setLoadMoreError\(\{ error: d\.error, offset \}\);\s*\n\s*else setError\(d\.error\);/);
  assert.match(source, /if \(keepsContent\(\)\) setLoadMoreError\(\{ error: String\(e\), offset \}\);\s*\n\s*else setError\(String\(e\)\);/);

  // 首读失败的错误页带重试按钮，复用既有 .file-viewer-retry-button 样式。
  assert.match(source, /className="file-viewer-status is-error" role="alert"/);
  assert.match(source, /className="file-viewer-retry-button"[\s\S]*?onClick=\{\(\) => \{\s*setLoading\(true\);\s*setError\(null\);\s*void fetchContent\(filePath\)\.finally\(\(\) => setLoading\(false\)\);\s*\}\}[\s\S]*?t\("common\.retry"\)/);

  // 增量/重载失败只在内容上方内联报错，重试按失败时的 offset 续读。
  assert.match(source, /\{loadMoreError && \(\s*\n\s*<div\s*\n\s*role="alert"/);
  assert.match(source, /const \{ offset \} = loadMoreError;[\s\S]*?fetchContent\(filePath, offset\)/);
});
