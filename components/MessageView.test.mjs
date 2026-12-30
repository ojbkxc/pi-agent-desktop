import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const messageViewSource = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const {
  MessageView,
  ThinkingBlock,
  getModelDisplayName,
  getTokenEstimateText,
  getToolCallInputText,
  getToolPreview,
  replaceUserMessageText,
} = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { splitFinalAssistantBlocks } = await jiti.import("@/lib/message-display");
const { clearExpandedToolCalls, setToolCallExpanded } = await jiti.import("@/lib/tool-call-expansion");

function renderMessage(message, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: "en" },
      React.createElement(MessageView, { message, ...props }),
    ),
  );
}

test("image user messages hide SDK resize hints without mutating history", () => {
  const note = "[Image: original 2100x1180, displayed at 2000x1124. Multiply coordinates by 1.05 to map to original image.]";
  const message = { role: "user", content: [
    { type: "text", text: `你好\n\n${note}` },
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
  ], timestamp: 1 };
  const before = JSON.stringify(message);
  const html = renderMessage(message);
  assert.match(html, /你好/);
  assert.match(html, /<img/);
  assert.doesNotMatch(html, /Multiply coordinates/);
  assert.equal(JSON.stringify(message), before);
  assert.match(renderMessage({ ...message, content: [{ type: "text", text: note }] }), /Multiply coordinates/);
});

test("updates a reused message when its written files change", () => {
  const props = { message: { role: "assistant", content: [] } };
  assert.equal(MessageView.compare(props, props), true);
  assert.equal(MessageView.compare(props, { ...props, writtenFiles: [{ path: "/tmp/result.txt" }] }), false);
});

test("matches response model aliases and otherwise includes the provider", () => {
  const names = {
    "gateway:claude-sonnet-5": "Sonnet 5",
    "custom-api:GLM-5.3": "GLM 5.3",
  };

  assert.equal(getModelDisplayName("gateway", "anthropic/claude-sonnet-5", names), "Sonnet 5");
  assert.equal(getModelDisplayName("CUSTOM-API", "glm-5.3", names), "GLM 5.3");
  assert.equal(getModelDisplayName("gateway", "unknown-model", names), "gateway/unknown-model");
});

test("previews the first thinking line and reveals the full text with the saved default", () => {
  const previousWindow = globalThis.window;
  try {
    for (const expanded of [false, true]) {
      globalThis.window = { localStorage: { getItem: () => String(expanded) } };
      const html = renderToStaticMarkup(React.createElement(
        I18nProvider,
        { initialLocale: "en" },
        React.createElement(ThinkingBlock, {
          block: { type: "thinking", thinking: "**Independent reasoning**\n\nDetailed second line." },
          blockIndex: 2,
          duration: 3,
        }),
      ));
      assert.match(html, new RegExp(`aria-expanded="${expanded}"`));
      assert.equal((html.match(/>[^<]*Independent reasoning[^<]*</g) ?? []).length, 1);
      assert.equal(html.includes("Detailed second line."), expanded);
      assert.match(html, /aria-label="Thinking: /);
      assert.match(html, /3s/);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("a reply's terminal escape sequences are not shown as text (#1753)", () => {
  const previousWindow = globalThis.window;
  try {
    for (const expanded of [false, true]) {
      globalThis.window = { localStorage: { getItem: () => String(expanded) } };
      const html = renderToStaticMarkup(React.createElement(
        I18nProvider,
        null,
        React.createElement(ThinkingBlock, {
          block: { type: "thinking", thinking: "\x1b[38;5;5mThinking:\x1b[39m \x1b[39m\x1b[2mInteresting: a plan\nSecond\x1b[22m line" },
          blockIndex: 0,
        }),
      ));
      assert.doesNotMatch(html, /\x1b|\[\d+(?:;\d+)*m/);
      assert.match(html, /Thinking: Interesting: a plan/);
      assert.equal(html.includes("Second line"), expanded);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
  const answer = renderMessage({ role: "assistant", content: [{ type: "text", text: "\x1b[1mDone\x1b[0m: **ok**" }] });
  assert.doesNotMatch(answer, /\x1b|\[\d+m/);
  assert.match(answer, /Done: <strong>ok<\/strong>/);
});

test("shows deferred thinking previews without loading the full content", () => {
  const html = renderMessage({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Historical first line", deferred: true }],
  });
  assert.match(html, />Historical first line<\/span>/);
  assert.match(html, /aria-expanded="false"/);
});

test("marks only the matched text block after splitting thinking and the final answer", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "" },
      { type: "thinking", thinking: "Thinking about the result" },
      { type: "text", text: "Process text" },
      { type: "toolCall", toolCallId: "read-1", toolName: "read", input: {} },
      { type: "text", text: "First answer" },
      { type: "text", text: "Matched pi-cwd-spark answer" },
    ],
  };
  const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(message);
  for (const index of [2, 4, 5]) {
    const searchBlock = message.content[index];
    for (const content of [processBlocks, answerBlocks]) {
      const html = renderMessage({ ...message, content }, { searchBlock });
      assert.equal((html.match(/data-search-target="true"/g) ?? []).length, content.includes(searchBlock) ? 1 : 0);
      if (content.includes(searchBlock)) {
        assert.match(html, new RegExp(`data-search-target="true">(?:(?!data-message-text)[\\s\\S])*${searchBlock.text}`));
      }
    }
  }
});

test("keeps streamed tool input out of collapsed markup while counting it", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-write-1",
    toolName: "write",
    input: {},
    rawInput: '{"path":"/tmp/file","content":"secret-stream-fragment',
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { isStreaming: true });

  assert.match(html, /write/);
  assert.match(html, /Generating parameters/);
  assert.doesNotMatch(html, /secret-stream-fragment/);
  assert.equal(getToolCallInputText(block), block.rawInput);
  assert.equal(getTokenEstimateText(block), block.rawInput);
});

test("renders completed write tool content as readable file text, including aliases", () => {
  const content = 'first line\n"quoted" café 中文\nlast line\n';
  for (const toolName of ["write", "Write", "write_file", "fs.write", "mcp_write"]) {
    const block = {
      type: "toolCall", toolCallId: `call-${toolName}`, toolName,
      input: { file_path: "src/example.ts", content },
    };
    clearExpandedToolCalls();
    setToolCallExpanded(block.toolCallId, true);
    try {
      const html = renderMessage({ role: "assistant", content: [block] });
      assert.ok(html.includes("src/example.ts"));
      assert.ok(textOf(html).includes(content), toolName);
      assert.doesNotMatch(textOf(html), /"content":/);
      assert.equal(getToolCallInputText(block), JSON.stringify(block.input, null, 2));
    } finally {
      clearExpandedToolCalls();
    }
  }
});

test("shows every flat argument as a row when the file-text view does not apply; a parseable streamed input becomes rows too", () => {
  // Upstream #1324: a write with another argument, an empty value, an oversized
  // path or a non-string path loses the file-text view, and its flat arguments
  // become rows. Upstream #1396: input still streaming goes through pi's own
  // partial parse, so a stream whose parsed prefix is a flat object shows those
  // rows (a stream that has parsed nothing, or a nested argument, keeps JSON —
  // covered by the streaming test below).
  const rowsCases = [
    { input: { path: "notes.md", content: "text", mode: "append" }, expect: "append" },
    { input: { path: "empty.txt", content: "" }, expect: "(empty)" },
    { input: { path: "empty.txt", content: null }, expect: "null" },
    { input: { path: "long/".repeat(30) + "file.txt", content: "text" }, expect: "text" },
    { input: { path: "one.txt", file_path: "two.txt", content: "text" }, expect: "two.txt" },
    { input: { path: 42, content: "text" }, expect: "42" },
    { input: { content: "text" }, expect: "text" },
    { input: { path: "empty.txt" }, expect: "empty.txt" },
    { toolName: "other_tool", input: { path: "notes.md", content: "text" }, expect: "notes.md" },
  ];
  for (const [index, fields] of rowsCases.entries()) {
    const block = { type: "toolCall", toolCallId: `call-write-fallback-${index}`, toolName: "write", ...fields };
    clearExpandedToolCalls();
    setToolCallExpanded(block.toolCallId, true);
    try {
      const html = renderMessage({ role: "assistant", content: [block] });
      assert.ok(html.includes("<table"), String(index));
      assert.ok(textOf(html).includes(fields.expect), String(index));
      assert.ok(!textOf(html).includes(JSON.stringify(block.input, null, 2).slice(0, 20)), String(index));
    } finally {
      clearExpandedToolCalls();
    }
  }

  // Upstream #1396: a streamed write whose parsed prefix is a flat object shows
  // those rows (here just `path`), not the raw JSON. The dedicated streaming test
  // covers a stream that has parsed nothing yet or begun a nested argument.
  const streaming = { type: "toolCall", toolCallId: "call-write-fallback-streaming", toolName: "write", input: { path: "a.ts", content: "partial" }, rawInput: '{"path":"a.ts","content":"one\\ntwo' };
  clearExpandedToolCalls();
  setToolCallExpanded(streaming.toolCallId, true);
  try {
    const html = renderMessage({ role: "assistant", content: [streaming] });
    assert.ok(html.includes("<table"));
    assert.ok(textOf(html).includes("path"));
  } finally {
    clearExpandedToolCalls();
  }
});

test("streaming input shows the rows pi's partial parse has so far, else its raw text", () => {
  const cases = [
    // A multi-line command cut mid-escape: its lines, not `\n` escapes.
    { id: "call-bash-streaming", toolName: "bash", rawInput: "{\"command\":\"cd /tmp\\nls -l\\", rows: ["command", "cd /tmp\nls -l"] },
    { id: "call-bash-timeout", toolName: "bash", rawInput: "{\"command\":\"sleep 5\",\"timeout\":3", rows: ["timeout", "3"] },
    // Nothing parsed yet, or a nested argument begun: the raw text, as before.
    { id: "call-bash-empty", toolName: "bash", rawInput: "{\"comm", rows: null },
    { id: "call-edit-streaming", toolName: "edit", rawInput: "{\"path\":\"a.ts\",\"edits\":[{\"oldText\":\"x", rows: null },
  ];
  for (const { id, toolName, rawInput, rows } of cases) {
    const block = { type: "toolCall", toolCallId: id, toolName, input: {}, rawInput };
    clearExpandedToolCalls();
    setToolCallExpanded(id, true);
    try {
      const html = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [block] });
      if (rows) {
        assert.ok(html.includes("<table"), id);
        for (const text of rows) assert.ok(textOf(html).includes(text), id);
      } else {
        assert.ok(!html.includes("<table"), id);
        assert.ok(textOf(html).includes(getToolCallInputText(block)), id);
      }
    } finally {
      clearExpandedToolCalls();
    }
  }
});

test("a nested argument keeps the JSON body: a row cannot hold a subtree", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-mcp-nested",
    toolName: "mcp__issues__search",
    input: { query: "open bugs", filter: { labels: ["bug"], assignee: "me" }, limit: 10 },
  };
  clearExpandedToolCalls();
  setToolCallExpanded(block.toolCallId, true);
  try {
    const html = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [block] });
    assert.ok(!html.includes("<table"));
    assert.ok(textOf(html).includes('"filter"'));
    assert.ok(textOf(html).includes('"labels"'));
  } finally {
    clearExpandedToolCalls();
  }
});

test("an edit call shows no table: its arguments are a list of patches", () => {
  const input = {
    path: "src/app/page.tsx",
    edits: [{ oldText: "const a = 1", newText: "const a = 2" }],
  };
  const block = { type: "toolCall", toolCallId: "call-edit-nested", toolName: "edit", input };
  clearExpandedToolCalls();
  setToolCallExpanded(block.toolCallId, true);
  try {
    const html = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [block] });
    assert.ok(!html.includes("<table"));
  } finally {
    clearExpandedToolCalls();
  }
});

test("a read, a subagent and a flat MCP call show one row per argument", (t) => {
  const cases = [
    { id: "call-read-rows", toolName: "read", input: { path: "lib/tool-fields.ts", offset: 120, limit: 80 }, expect: [">path</td>", "lib/tool-fields.ts", ">120</td>"] },
    { id: "call-agent-rows", toolName: "Agent", input: { subagent_type: "Explore", prompt: "Find the parser" }, expect: [">subagent_type</td>", "Find the parser"] },
    { id: "call-mcp-flat-rows", toolName: "mcp__issues__search", input: { query: "open bugs", limit: 10 }, expect: [">query</td>", "open bugs", ">10</td>"] },
  ];
  for (const { id, toolName, input, expect } of cases) {
    const block = { type: "toolCall", toolCallId: id, toolName, input };
    setToolCallExpanded(id, true);
    t.after(() => setToolCallExpanded(id, false));
    const html = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [block] });
    assert.ok(html.includes("<table"), id);
    for (const needle of expect) assert.ok(html.includes(needle), `${id}: ${needle}`);
  }
});

test("a long or multi-line value stays inside the card", (t) => {
  const content = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
  const block = {
    type: "toolCall",
    toolCallId: "call-agent-long",
    toolName: "Agent",
    input: { subagent_type: "a".repeat(200), prompt: content },
  };
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [block] });
  // A single-line value wraps in its cell; a value with lines of its own scrolls in a block.
  assert.ok(html.includes("<table"));
  assert.match(html, /overflow-wrap:anywhere/);
  assert.match(html, /calc\(12px \+ var\(--chat-font-size-offset, 0px\)\)/);
  assert.match(html, /max-height:260px/);
  assert.match(html, /overflow:auto/);
  assert.ok(textOf(html).includes("line 39"));
});

test("renders subagents as standard tool calls with only an extra session button", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-agent-1",
    toolName: "Agent",
    input: {
      subagent_type: "Explore",
      prompt: "Find the parser",
      description: "Find parser",
    },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Parser is in lib/parser.ts" }],
    details: {
      kind: "pi-web-subagent",
      sessionId: "child-session",
      profile: "Explore",
      description: "Find parser",
      status: "completed",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, result]]),
    onOpenSession() {},
  });

  assert.match(html, /border:1px solid var\(--border\)/);
  assert.match(html, />Agent</);
  assert.match(html, />Explore</);
  assert.match(html, /aria-label="Open sub-agent session"/);
  assert.doesNotMatch(html, />completed</);
  assert.doesNotMatch(html, />Find parser</);

  const ordinaryHtml = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ ...block, toolCallId: "call-extension-1", toolName: "extension_tool" }],
  }, {
    toolResults: new Map(),
    onOpenSession() {},
  });
  assert.doesNotMatch(ordinaryHtml, /Open sub-agent session/);
});

const COMPLETE_SKILL_EXPANSION = `<skill name="review" location="/skills/review/SKILL.md">
References are relative to /skills/review.

Review the supplied files.
</skill>

src/main.ts`;

test("renders a provider error when the assistant message has no content", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [],
    stopReason: "error",
    errorMessage: "OpenAI API error (403): <html>request forbidden</html>",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /Error: OpenAI API error \(403\)/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
});

test("renders a truncation notice for stopReason length", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "thinking", thinking: "Long reasoning chain" }],
    stopReason: "length",
  });

  assert.match(html, /role="alert"/);
  assert.match(html, /output limit was reached before an answer/i);
  assert.doesNotMatch(html, /follow-up/i);
});

test("keeps the follow-up hint when a truncated response already has text", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [{ type: "text", text: "Partial answer" }],
    stopReason: "length",
  });

  assert.match(html, /Partial answer/);
  assert.match(html, /follow-up/i);
  assert.doesNotMatch(html, /Compact context/);
});

test("offers compaction on an unanswered truncation and keeps its error with the reply", () => {
  let compacted = 0;
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [],
    stopReason: "length",
  }, {
    onCompact: () => { compacted += 1; },
    compactError: "Summarization failed: generation hit the token cap",
  });

  assert.match(html, /Compact context/);
  assert.match(html, /generation hit the token cap/);
  assert.equal(compacted, 0);
});

test("renders partial assistant content before the provider error", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Partial response" }],
    stopReason: "error",
    errorMessage: "Connection closed",
  });

  assert.match(html, /Partial response/);
  assert.match(html, /Error: Connection closed/);
});

test("a stopped reply says Stopped, never the abort error its provider's client threw", () => {
  for (const errorMessage of ["Request aborted", "This operation was aborted", "OpenAI Responses stream ended before a terminal response event"]) {
    const html = renderMessage({
      role: "assistant",
      provider: "openai",
      model: "gpt-test",
      content: [{ type: "text", text: "Partial response" }],
      stopReason: "aborted",
      errorMessage,
    });
    assert.match(html, /Partial response/);
    assert.match(html, />Stopped</);
    assert.ok(!html.includes(errorMessage), errorMessage);
  }

  // Stopped while it streamed a tool call's arguments: the call never ran, so
  // its card has no result, and the line under it says why.
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [
      { type: "text", text: "Writing the file." },
      { type: "toolCall", toolCallId: "call-stopped-write", toolName: "write", input: { path: "a.txt" } },
    ],
    stopReason: "aborted",
    errorMessage: "This operation was aborted",
  }, { toolResults: new Map() });
  assert.ok(html.indexOf(">Stopped<") > html.indexOf("a.txt"));
});

test("marks persisted assistant messages with their source entry", () => {
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [{ type: "text", text: "Select this response" }],
  }, { entryId: "assistant-entry" });

  assert.match(html, /data-message-role="assistant"/);
  assert.match(html, /data-entry-id="assistant-entry"/);
});

test("renders a complete SDK skill expansion as a compact command", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION,
  });

  assert.match(html, /\/skill:review/);
  assert.match(html, /src\/main\.ts/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /Review the supplied files/);
});

test("does not collapse incomplete skill-looking user text", () => {
  const html = renderMessage({
    role: "user",
    content: '<skill name="review" location="/skills/review/SKILL.md">\nordinary user text',
  });

  assert.match(html, /ordinary user text/);
  assert.doesNotMatch(html, /aria-expanded/);
});

test("shows every line of pasted plain text in a user message (#680)", () => {
  const lines = [
    "第1题（看门狗）",
    "嵌入式系统中，看门狗（WatchDog）的基本工作原理是（ ）",
    "A. 监控系统温度，过热时自动降频",
    "B. 计数器自动计数，程序定期将其重置；若程序跑飞计数器溢出，则系统复位重启",
  ];
  const expected = `<p>${lines.join("<br/>")}</p>`;

  for (const lineEnding of ["\n", "\r\n", "\r"]) {
    const html = renderMessage({ role: "user", content: lines.join(lineEnding) });
    assert.ok(html.includes(expected), JSON.stringify(lineEnding));
    assert.doesNotMatch(html, /\r/);
  }

  const listHtml = renderMessage({
    role: "user",
    content: [{ type: "text", text: "1. 看门狗的原理是（ ）\nA. 监控温度\nB. 计数器" }],
  });
  assert.match(listHtml, /<li>看门狗的原理是（ ）<br\/>A\. 监控温度<br\/>B\. 计数器<\/li>/);
});

test("keeps assistant soft line breaks as Markdown paragraphs", () => {
  const html = renderMessage({ role: "assistant", content: [{ type: "text", text: "one\ntwo" }] });

  assert.match(html, /<p>one\ntwo<\/p>/);
  assert.doesNotMatch(html, /<br/);
});

test("renders lone carriage returns in compact command arguments as line breaks", () => {
  const html = renderMessage({
    role: "user",
    content: COMPLETE_SKILL_EXPANSION.replace("src/main.ts", "src/main.ts\rsrc/app.ts"),
  });

  assert.match(html, /\/skill:review/);
  assert.match(html, /src\/main\.ts\nsrc\/app\.ts/);
  assert.doesNotMatch(html, /\r/);
});

test("keeps attached images when restoring a compact command for editing", () => {
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const restored = replaceUserMessageText({
    role: "user",
    content: [{ type: "text", text: COMPLETE_SKILL_EXPANSION }, image],
  }, "/skill:review src/main.ts");

  assert.deepEqual(restored.content, [
    { type: "text", text: "/skill:review src/main.ts" },
    image,
  ]);
});

test("renders user-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "user",
    content: [
      { type: "text", text: "inspect this" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("marks apply_patch returned failures as errors even when isError is unset", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-patch-1",
    toolName: "apply_patch",
    input: {
      input: "*** Begin Patch\n*** Update File: src/a.ts\n-old\n+new\n*** End Patch",
    },
  };
  const failed = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "apply_patch failed.\nRecovery: MUST read src/a.ts before retrying." }],
    details: {
      result: { appliedFiles: [], failures: [{ filePath: "src/a.ts", message: "context mismatch" }] },
    },
  };
  const html = renderMessage({
    role: "assistant",
    provider: "openai",
    model: "gpt-test",
    content: [block],
  }, { toolResults: new Map([[block.toolCallId, failed]]) });

  assert.match(html, /border:1px solid rgba\(248,113,113,0\.45\)/);
  assert.match(html, />apply_patch</);
  assert.doesNotMatch(html, /border:1px solid rgba\(34,197,94,0\.25\)/);
});

test("renders custom-message images as buttons that open a larger preview", () => {
  const html = renderMessage({
    role: "custom",
    customType: "extension",
    content: [{ type: "image", data: "YWJj", mimeType: "image/png" }],
    timestamp: Date.now(),
  });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
});

test("shows tool-result images while the tool details stay collapsed", () => {
  const block = {
    type: "toolCall",
    toolCallId: "call-shot-1",
    toolName: "page_screenshot",
    input: { tabId: 7 },
  };
  const result = {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [
      { type: "text", text: "captured-1280x720" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ],
  };
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map([[block.toolCallId, result]]) });

  assert.match(html, /<button[^>]+aria-label="Preview image"[^>]*>/);
  assert.match(html, /<img[^>]+src="data:image\/png;base64,YWJj"/);
  assert.doesNotMatch(html, /captured-1280x720/);
  assert.doesNotMatch(html, /"tabId"/);
});

test("uses the unanswered truncation notice for an empty length reply", () => {
  // A nearly full context can clamp the output so far that nothing, not even
  // thinking, comes back; the notice must not blame thinking alone.
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [],
    stopReason: "length",
  });

  assert.match(html, /output limit was reached before an answer/i);
  assert.match(html, /nearly full context/i);
  assert.doesNotMatch(html, /follow-up/i);
});


function textOf(html) {
  return html.replace(/<[^>]+>/g, "").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
}

function codemodeCall(toolCallId, code) {
  return { type: "toolCall", toolCallId, toolName: "codemode", input: { code } };
}

function renderCodemode(block, result) {
  return renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map(result ? [[block.toolCallId, result]] : []) });
}

const CODEMODE_SCRIPT = "// @options: {\"timeoutMs\": 5000}\nconst files = await tools.ls({ path: \".\" });\nreturn files.length;";

test("collapses a codemode call to its first script line and call count", (t) => {
  const block = codemodeCall("call-codemode-collapsed", CODEMODE_SCRIPT);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }, { type: "text", text: "3" }],
    details: {
      calls: [
        { id: "call-codemode-collapsed/1", name: "ls", args: "{\"path\":\".\"}", status: "ok", durationMs: 4 },
        { id: "call-codemode-collapsed/2", name: "read", args: "{\"path\":\"a\"}", status: "ok", durationMs: 2 },
      ],
    },
  });
  const text = textOf(html);
  assert.match(text, /codemode/);
  assert.match(text, /const files = await tools\.ls\(\{ path: "\." \}\);/);
  assert.match(text, /2 calls/);
  assert.doesNotMatch(text, /@options/);
  assert.doesNotMatch(text, /"code"/);
  assert.doesNotMatch(text, /Tool calls/);
});

test("expands a codemode call into its script, its calls, and the output without the header", (t) => {
  const block = codemodeCall("call-codemode-expanded", CODEMODE_SCRIPT);
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const calls = Array.from({ length: 23 }, (_, index) => ({
    id: `call-codemode-expanded/${index + 1}`,
    name: index === 22 ? "bash" : "read",
    args: `{"path":"file-${index + 1}"}`,
    status: index === 22 ? "error" : "ok",
    durationMs: 1500,
    ...(index === 22 ? { error: "exit code 2" } : {}),
  }));
  calls.push(
    { id: "call-codemode-expanded/24", name: "models.classify", args: "", status: "ok", cost: 0.004 },
    { id: "call-codemode-expanded/25", name: "models.classify", args: "", status: "ok", cost: 0.006 },
  );
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    isError: true,
    content: [
      { type: "text", text: "Script failed\nWall time 4.2 seconds\nOutput:\n" },
      { type: "text", text: "Script error:\nError: exit code 2" },
    ],
    details: { calls },
  });
  const text = textOf(html);

  // The script sits in the plain box any tool's input uses, not a highlighted code block.
  assert.doesNotMatch(html, /markdown-code-block/);
  assert.equal(textOf(html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)[1]), CODEMODE_SCRIPT);
  assert.match(text, /Tool calls/);
  assert.match(text, /Show 5 earlier calls/);
  // The newest 20 of 25 calls are listed; the 5 oldest are folded.
  assert.doesNotMatch(text, /"file-5"/);
  assert.match(text, /"file-6"/);
  assert.match(text, /bash\{"path":"file-23"\}1\.5s/);
  assert.match(text, /exit code 2/);
  assert.match(html, /aria-label="Failed"/);
  assert.match(text, /Model calls: \$0\.01/);
  assert.match(text, /Script error:\nError: exit code 2/);
  assert.doesNotMatch(text, /Wall time/);
  assert.doesNotMatch(text, /"code":/);
});

test("shows a running script's calls without an empty output", (t) => {
  const block = codemodeCall("call-codemode-running", "await tools.read({ path: \"a\" })");
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderCodemode(block, {
    role: "toolResult",
    toolCallId: block.toolCallId,
    content: [],
    details: {
      calls: [{ id: "call-codemode-running/201", name: "read", args: "{\"path\":\"a\"}", status: "running" }],
      omittedCalls: 200,
    },
  });
  const text = textOf(html);
  assert.match(text, /201 calls/);
  assert.match(text, /200 earlier calls not shown/);
  assert.match(html, /aria-label="Running"/);
  assert.doesNotMatch(text, /No output/i);
});

test("a codemode call with no script or streaming input falls back to a plain body", (t) => {
  const streaming = { ...codemodeCall("call-codemode-streaming", ""), input: {}, rawInput: "{\"code\":\"const secret" };
  setToolCallExpanded(streaming.toolCallId, true);
  t.after(() => setToolCallExpanded(streaming.toolCallId, false));
  const streamingText = textOf(renderCodemode(streaming));
  assert.match(streamingText, /Generating parameters/);
  // The script so far, through the partial parse, rather than its JSON.
  assert.match(streamingText, /codeconst secret/);
  assert.doesNotMatch(streamingText, /\{"code"/);
  assert.doesNotMatch(streamingText, /Tool calls/);

  const other = { type: "toolCall", toolCallId: "call-codemode-other", toolName: "codemode", input: { script: "x" } };
  setToolCallExpanded(other.toolCallId, true);
  t.after(() => setToolCallExpanded(other.toolCallId, false));
  // An argument this view does not understand is still an argument: no script box,
  // but the flat row shows it (upstream #1324).
  const otherHtml = renderCodemode(other);
  assert.match(otherHtml, /<table/);
  assert.match(otherHtml, />x<\/td>/);
  assert.doesNotMatch(textOf(otherHtml), /"script": "x"/);
});

test("labels an MCP call server/tool and indents a JSON result", (t) => {
  const block = {
    type: "toolCall",
    toolCallId: "call-mcp-1",
    toolName: "mcp__docs_v2__search",
    input: { query: "codemode" },
  };
  setToolCallExpanded(block.toolCallId, true);
  t.after(() => setToolCallExpanded(block.toolCallId, false));
  const html = renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, {
    toolResults: new Map([[block.toolCallId, {
      role: "toolResult",
      toolCallId: block.toolCallId,
      content: [{ type: "text", text: "{\"hits\":[{\"title\":\"Code mode\"}]}" }],
      details: { server: "docs.v2", tool: "search" },
    }]]),
  });
  const text = textOf(html);
  assert.match(text, /docs\.v2\/search/);
  assert.match(html, /title="mcp__docs_v2__search"/);
  assert.match(text, /\{\n {2}"hits": \[\n {4}\{\n {6}"title": "Code mode"/);
});

test("keeps the registered name where no result names the server and tool", (t) => {
  // Sanitizing maps docs.v2/search.pages and docs_v2/search_pages to one name, so it is not split.
  const block = { type: "toolCall", toolCallId: "call-mcp-running", toolName: "mcp__docs_v2__search_pages", input: {} };
  const running = textOf(renderMessage({
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  }, { toolResults: new Map() }));
  assert.match(running, /mcp__docs_v2__search_pages/);
  assert.doesNotMatch(running, /docs_v2\//);

  // A codemode script's calls carry only that name, which is also what the script calls.
  const script = codemodeCall("call-codemode-mcp", "await tools.mcp__docs_v2__search_pages({})");
  setToolCallExpanded(script.toolCallId, true);
  t.after(() => setToolCallExpanded(script.toolCallId, false));
  const html = renderCodemode(script, {
    role: "toolResult",
    toolCallId: script.toolCallId,
    content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
    details: { calls: [{ id: "call-codemode-mcp/1", name: "mcp__docs_v2__search_pages", args: "{}", status: "ok" }] },
  });
  assert.match(textOf(html), /mcp__docs_v2__search_pages\{\}/);
});

test("clears thinking-block start times at stream end so a retry restarts timing", () => {
  // A retry/edited resend re-enters streaming on the same message entry;
  // stale start times would inflate the second round's thinking durations.
  assert.match(messageViewSource, /const starts = blockStartTimesRef\.current;/);
  assert.match(messageViewSource, /blockStartTimesRef\.current = new Map\(\);/);
});

// d5-4：memo 比较器漏掉 editDisabled——sessionBusy 翻转时历史用户气泡不重渲，
// 运行中「从此处编辑」保持可点（点进去走被服务端拒绝的 navigate_tree）。
test("memo 比较器必须比较 editDisabled（运行中编辑按钮即时失效/恢复）", () => {
  const start = messageViewSource.indexOf("}, (prev, next) => {");
  assert.ok(start !== -1, "memo 比较器存在");
  const comparator = messageViewSource.slice(start, messageViewSource.indexOf("});", start));
  assert.match(comparator, /prev\.editDisabled === next\.editDisabled/, "比较器必须包含 editDisabled");
  // 传入点仍在（ChatWindow 的 editDisabled={sessionBusy} 语义在消费侧保持）。
  assert.match(messageViewSource, /editBlocked = canEdit && editDisabled && !canCancelEdit;/);
});

// 用户报障回归（满屏空标题卡 + 全部 863s）：provider 把流式 tool_call 的分片各自成块，
// SDK 忠实保留，于是每片都成了一个 toolName="" 的块；又因为所有空块共用 toolCallId=""，
// 查结果表时全命中同一条结果（会话最后一条），67 张卡一律显示 863s。
test("空工具名的 toolCall 块不渲染（provider 分片不当作回复展示）", () => {
  const message = { role: "assistant", content: [
    { type: "text", text: "before" },
    { type: "toolCall", toolCallId: "", toolName: "", input: {} },
    { type: "toolCall", toolCallId: "", toolName: "   ", input: { path: "/tmp/x" } },
  ] };
  const html = renderMessage(message);
  assert.match(html, /before/, "同一消息里的正常文本照常渲染");
  // 工具卡会渲染出工具名与输入预览；空块连自己的输入都不该出现在页面上。
  assert.doesNotMatch(html, /\/tmp\/x/, "空块不该渲染出工具卡（会带出输入预览）");
  assert.doesNotMatch(html, /Cancelled|cancelled|toolCancelled/, "空块不该渲染出取消态徽标");
});

test("空 toolCallId 不与其它结果配对：不再把别人的时长挂到自己的卡片上", () => {
  const message = {
    role: "assistant",
    timestamp: 1_000_000,
    content: [
      { type: "toolCall", toolCallId: "real-1", toolName: "read", input: { path: "/tmp/real" } },
      { type: "toolCall", toolCallId: "   ", toolName: "read", input: { path: "/tmp/blank" } },
    ],
  };
  // 唯一一条结果：从 assistant 时间戳到结果时间戳正好 863s。
  const result = { role: "toolResult", toolCallId: "real-1", timestamp: 1_000_000 + 863_000, content: [] };
  const html = renderMessage(message, { toolResults: new Map([["real-1", result]]) });
  assert.match(html, /863s/, "有真实 id 的卡片照常显示自己的时长");
  assert.equal((html.match(/863s/g) ?? []).length, 1, "空 id 的卡片不得蹭到同一条结果的时长");
  // 空 id 的卡片也不能被当成「已完成」：没有可配对结果就是 aborted（取消）态。
  assert.match(html, /chat\.toolCancelled|Cancelled|cancelled/i);
});

// ── state.md P2 / interaction.md P2：复制反馈定时器无主 + 失败无反馈 ────────────
test("复制反馈：三处复制按钮复用共享 useCopyFeedback，失败有提示", () => {
  // Timer 句柄/清理语义由 hooks/useCopyFeedback.test.mjs 覆盖；组件侧只断言接线。
  assert.match(messageViewSource, /import \{ useCopyFeedback \} from "@\/hooks\/useCopyFeedback"/, "复用共享 hook");
  assert.equal(
    (messageViewSource.match(/const \{ copied, failed, copy \} = useCopyFeedback\(\);/g) ?? []).length,
    3,
    "用户/助手/自定义消息三处都接共享 hook",
  );
  assert.equal(
    // 助手正文复制的是与渲染一致的去 ANSI 文本（stripAnsi，文本块同样剥过）。
    (messageViewSource.match(/void copy\(copyTarget\)|void copy\(stripAnsi\(textContent\)\)|void copy\(text \|\| detailsText\)/g) ?? []).length,
    3,
    "三处 copy 调用都走共享实现",
  );
  assert.match(messageViewSource, /failed \? t\("i18n\.copyFailed"\)/, "失败时显示复制失败");
  assert.doesNotMatch(messageViewSource, /setTimeout\(\(\) => setCopied\(false\), 1500\)/, "裸计时器必须消失");
  assert.doesNotMatch(messageViewSource, /function useCopyFeedback\(\)/, "不得保留第二套本地实现");
});

test("folds consecutive read calls into one cc-haha style summary row", () => {
  clearExpandedToolCalls();
  const html = renderMessage({
    role: "assistant",
    content: [
      { type: "toolCall", toolCallId: "read-a", toolName: "read", input: { file_path: "a.ts" } },
      { type: "toolCall", toolCallId: "read-b", toolName: "read", input: { file_path: "b.ts" } },
    ],
    timestamp: 1,
  });
  assert.match(html, /data-tool-group="2"/);
  assert.match(html, /Read 2 files/);
  // Collapsed by default: the folded cards' previews must stay out of the markup.
  assert.doesNotMatch(html, /a\.ts/);
  assert.doesNotMatch(html, /b\.ts/);
});

test("a lone tool call stays an individual card with a verb header", () => {
  clearExpandedToolCalls();
  const html = renderMessage({
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: "read-one", toolName: "read", input: { file_path: "a.ts" } }],
  });
  assert.doesNotMatch(html, /data-tool-group/);
  assert.match(html, /data-tool-name="read"/);
  assert.match(html, />Read</);
  assert.match(html, /a\.ts/);
});

test("an edit splits a run of reads instead of folding into it", () => {
  clearExpandedToolCalls();
  const html = renderMessage({
    role: "assistant",
    content: [
      { type: "toolCall", toolCallId: "read-a", toolName: "read", input: { file_path: "a.ts" } },
      { type: "toolCall", toolCallId: "read-b", toolName: "read", input: { file_path: "b.ts" } },
      { type: "toolCall", toolCallId: "edit-c", toolName: "edit", input: { file_path: "c.ts", old_string: "x", new_string: "y" } },
    ],
  });
  assert.equal((html.match(/data-tool-group=/g) ?? []).length, 1);
  assert.match(html, /data-tool-group="2"/);
  // The edit keeps its own card (its diff is the point of the call).
  assert.match(html, /data-tool-name="edit"/);
});

test("a folded group reports its failed calls", () => {
  clearExpandedToolCalls();
  const html = renderMessage({
    role: "assistant",
    content: [
      { type: "toolCall", toolCallId: "read-a", toolName: "read", input: { file_path: "a.ts" } },
      { type: "toolCall", toolCallId: "read-b", toolName: "read", input: { file_path: "b.ts" } },
    ],
  }, {
    toolResults: new Map([["read-b", { role: "toolResult", toolCallId: "read-b", content: [], isError: true }]]),
  });
  assert.match(html, /1 failed/);
});

test("the group summary speaks Chinese in zh-CN (cc-haha wording)", () => {
  clearExpandedToolCalls();
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: "zh-CN" },
      React.createElement(MessageView, {
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", toolCallId: "read-a", toolName: "read", input: { file_path: "a.ts" } },
            { type: "toolCall", toolCallId: "read-b", toolName: "read", input: { file_path: "b.ts" } },
            { type: "toolCall", toolCallId: "bash-c", toolName: "bash", input: { command: "ls" } },
          ],
        },
      }),
    ),
  );
  assert.match(html, /读取 2 个文件、运行 1 条命令/);
});
test("a step that calls a tool has no Copy row; an answer keeps it", () => {
  const step = renderMessage({
    role: "assistant", provider: "anthropic", model: "claude-test",
    content: [{ type: "text", text: "Let me check the config." }, { type: "toolCall", toolCallId: "call-copy-step", toolName: "bash", input: { command: "ls" } }],
  });
  assert.doesNotMatch(step, /message-copy-action/);
  assert.doesNotMatch(step, /message-assistant-footer/, "an empty footer leaves no gap");
  const answer = renderMessage({ role: "assistant", provider: "anthropic", model: "claude-test", content: [{ type: "text", text: "Done." }] });
  assert.match(answer, /message-copy-action/);
});

test("hideModel leaves out the model name, except while streaming", () => {
  const message = { role: "assistant", provider: "anthropic", model: "claude-test", content: [{ type: "text", text: "Hi" }] };
  assert.match(renderMessage(message), /message-assistant-model/);
  assert.doesNotMatch(renderMessage(message, { hideModel: true }), /message-assistant-model/);
  assert.match(renderMessage(message, { hideModel: true, isStreaming: true }), /message-assistant-model/);
});

test("a working step hides its thinking unless asked; an answer and a search hit keep it", () => {
  const thinking = { type: "thinking", thinking: "Planning the next command carefully" };
  const call = { type: "toolCall", toolCallId: "call-thinking-step", toolName: "bash", input: { command: "ls" } };
  const base = { role: "assistant", provider: "anthropic", model: "claude-test" };
  // No stored preference (as on a first visit): working steps leave thinking out.
  assert.doesNotMatch(renderMessage({ ...base, content: [thinking, call] }), /Planning the next command/);
  assert.match(renderMessage({ ...base, content: [thinking] }), /Planning the next command/, "thinking alone may be all a cut-off turn has");
  assert.match(renderMessage({ ...base, content: [thinking, { type: "text", text: "Here is the answer." }] }), /Planning the next command/);
  assert.match(renderMessage({ ...base, content: [thinking, call] }, { searchBlock: thinking }), /Planning the next command/);
  assert.match(renderMessage({ ...base, content: [thinking, call] }, { isStreaming: true }), /Planning the next command/);
});

test("pi's read, edit, write and ls cards show the home folder as ~ (#1846)", () => {
  const preview = (name, input) => getToolPreview({ type: "toolCall", toolCallId: "t", toolName: name, input });
  assert.equal(preview("read", { path: "/Users/alex/repo/src/x.ts" }), "~/repo/src/x.ts");
  assert.equal(preview("edit", { path: "/home/alex/repo/x.ts", edits: [] }), "~/repo/x.ts");
  assert.equal(preview("write", { path: "/home/alex", content: "" }), "~");
  assert.equal(preview("ls", { path: "/Users/alex/repo" }), "~/repo");
  assert.equal(preview("read", { path: "/opt/repo/x.ts" }), "/opt/repo/x.ts");
  assert.equal(preview("read", { path: "src/x.ts" }), "src/x.ts");
  // Other tools, and a command, keep the path as written.
  assert.equal(preview("mcp__fs__read", { path: "/Users/alex/repo/x.ts" }), "/Users/alex/repo/x.ts");
  assert.equal(preview("bash", { command: "cat /Users/alex/repo/x.ts" }), "cat /Users/alex/repo/x.ts");
});
