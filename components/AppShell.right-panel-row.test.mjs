import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const source = read("./AppShell.tsx");
const frameSource = read("./ConversationWorkspaceFrame.tsx");
const css = read("../app/native-theme.css");
const ast = ts.createSourceFile("ConversationWorkspaceFrame.tsx", frameSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const elements = [];
function visit(node) {
  if (ts.isJsxElement(node)) elements.push(node);
  ts.forEachChild(node, visit);
}
visit(ast);
function elementByAttribute(name, value) {
  const matches = elements.filter(element => element.openingElement.attributes.properties.some(prop =>
    ts.isJsxAttribute(prop) && prop.name.getText(ast) === name &&
    (value === undefined || (prop.initializer && ts.isStringLiteral(prop.initializer) && prop.initializer.text === value))));
  assert.equal(matches.length, 1, `${name} ${value ?? ""} must identify one frame element`);
  return matches[0];
}
function childSlot(element, name) {
  return element.children.find(child => ts.isJsxExpression(child) && child.expression?.getText(ast) === name);
}
const root = elementByAttribute("data-workspace-frame");
const row = elementByAttribute("data-workspace-row");
const sidebar = elementByAttribute("id", "session-sidebar");
const main = elementByAttribute("className", "app-main-column");
const center = elementByAttribute("data-workspace-region", "center");
const content = elementByAttribute("className", "center-content");
const conversation = elementByAttribute("data-workspace-region", "conversation");
const tools = elementByAttribute("id", "file-panel");

test("navigation and tools remain full-height siblings of the main column", () => {
  assert.equal(row.parent, root);
  for (const node of [sidebar, main, tools]) assert.equal(node.parent, row);
  assert.ok(row.children.indexOf(sidebar) < row.children.indexOf(main));
  assert.ok(row.children.indexOf(main) < row.children.indexOf(tools));
  const noticeRegion=elementByAttribute("data-workspace-region", "notice");
  assert.equal(noticeRegion.parent, root);
  assert.ok(childSlot(noticeRegion, "notice"));
  assert.match(noticeRegion.getText(ast), /inert=\{conversationCovered\}/);
  assert.ok(childSlot(root, "appOverlays"));
  assert.ok(root.children.indexOf(noticeRegion) < root.children.indexOf(row));
  assert.ok(root.children.indexOf(row) < root.children.indexOf(childSlot(root, "appOverlays")));
});

test("chat wrapper remains within the main column below its header (no 50/50 split)", () => {
  const header = childSlot(main, "header");
  const innerRow = center.parent;
  assert.ok(header);
  assert.equal(innerRow.parent, main);
  assert.ok(main.children.indexOf(header) < main.children.indexOf(innerRow));
  assert.equal(content.parent, center);
  assert.equal(conversation.parent, content);
  assert.ok(childSlot(conversation, "conversation"));
  assert.ok(childSlot(content, "coveringPage"));
  assert.ok(content.children.indexOf(conversation) < content.children.indexOf(childSlot(content, "coveringPage")));
  assert.ok(center.children.indexOf(content) < center.children.indexOf(childSlot(center, "terminalDock")));
});

test("the controller passes the actual features and refs without duplicating layout", () => {
  assert.match(source, /<ConversationWorkspaceFrame\b/);
  assert.match(source, /navigation=\{sidebarContent\}/);
  assert.match(source, /header=\{\s*<ConversationWorkspaceHeader[\s\S]*?headerRef=\{topBarRef\}/);
  assert.match(source, /conversation=\{<>[\s\S]*?<ChatWindow/);
  assert.match(source, /coveringPage=\{<>[\s\S]*?<AgentTeamsView/);
  assert.match(source, /toolPanel=\{<>[\s\S]*?<TabBar[\s\S]*?<FileViewer/);
  assert.match(source, /terminalDock=\{\s*<TerminalDock/);
  assert.match(source, /centerColumnRef=\{centerColumnRef\}/);
  assert.match(source, /rightPanelRef=\{setRightPanelRef\}/);
  assert.match(source, /sidebarRef=\{sidebarResizer.panelRef\}/);
  assert.doesNotMatch(source, /paddingLeft:\s*sidebarResizer\.width/);
  assert.doesNotMatch(source, /id="(?:session-sidebar|file-panel)"/);
  assert.doesNotMatch(frameSource, /paddingLeft:\s*(?:sidebarResizer|sidebarResize)\.width/);
  assert.doesNotMatch(frameSource, /\b(?:useState|useEffect|fetch|localStorage)\s*\(/,
    "presentation must not take over business or persistence state");
});

test("file panel keeps the existing embedded pane surface and neutral fallback edge", () => {
  assert.match(tools.getText(ast), /borderLeft: "var\(--hairline\) solid var\(--separator\)"/);
  assert.match(css, /Right panel as an embedded workbench/);
  assert.match(css, /\.right-panel-container:not\(\.right-panel-full-width\) \{\s*\n\s*border-left: var\(--hairline\) solid var\(--separator\) !important;/);
});
