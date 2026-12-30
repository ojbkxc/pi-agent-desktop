import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatFrontmatterValue,
  getFrontmatterTitle,
  parseFrontmatter,
  parseYamlFrontmatter,
} from "./frontmatter.ts";

describe("parseFrontmatter", () => {
  it("accepts the same common fence variants as remark-frontmatter", () => {
    const cases = [
      "---\ntitle: Demo\n---\nbody",
      "\uFEFF---\ntitle: Demo\n---\nbody",
      "---   \ntitle: Demo\n---\t\nbody",
      "---\r\ntitle: Demo\r\n---\r\nbody",
      "---\rtitle: Demo\r---\rbody",
    ];

    for (const markdown of cases) {
      assert.deepEqual(parseFrontmatter(markdown), {
        data: { title: "Demo" },
        rest: "body",
      });
    }
  });

  it("removes an empty or malformed fenced block from the returned body", () => {
    assert.deepEqual(parseFrontmatter("---\n---\nbody"), { data: null, rest: "body" });
    assert.deepEqual(parseFrontmatter("---\n[invalid\n---\nbody"), {
      data: null,
      rest: "body",
    });
  });

  it("leaves documents without a leading frontmatter block untouched", () => {
    const markdown = "body\n---\ntitle: Not frontmatter\n---";
    assert.deepEqual(parseFrontmatter(markdown), { data: null, rest: markdown });
  });
});

describe("parseYamlFrontmatter parity with Pi SDK", () => {
  it("matches @earendil-works/pi-coding-agent parseFrontmatter across fence and YAML variants", async () => {
    const { parseFrontmatter: sdkParseFrontmatter } = await import("@earendil-works/pi-coding-agent");
    const fixtures = [
      "---\nname: my-skill\ndescription: Does things\n---\n\nBody text.\n",
      "Just a body.\n",
      "\uFEFF---\nname: my-skill\ndescription: Does things\n---\nBody text.\n",
      "---  \t\nname: my-skill\ndescription: Does things\n---\nBody text.\n",
      "---\rname: my-skill\rdescription: Does things\r---\rBody text.\r",
      "---\r\nname: my-skill\r\ndisable-model-invocation: false\r\n---\r\nBody text.\r\n",
      "---\nname: my-skill\ndescription: Does things\n--- # end frontmatter\nBody text.\n",
      "---\nname: my-skill\ndescription: Does things\n----\nBody text.\n",
      "---\n---\nBody",
      "---\n# only comment\n---\nBody",
      "---\n{ disable-model-invocation: false, name: my-skill }\n---\nBody",
      "---\n  name: my-skill\n  \"disable-model-invocation\": false\n  'allowed-tools': [ read, write ]\n---\nBody",
      "---\nname: dated\ndate: 2026-01-01\ntags:\n  - alpha\n  - beta\n---\nBody",
    ];
    for (const fixture of fixtures) {
      assert.deepEqual(parseYamlFrontmatter(fixture), sdkParseFrontmatter(fixture));
    }
  });
});

describe("frontmatter value formatting", () => {
  it("does not recurse forever through YAML aliases", () => {
    const { data } = parseFrontmatter("---\nloop: &loop\n  - *loop\n---\n");
    assert.ok(data);
    assert.equal(formatFrontmatterValue(data.loop), "[Circular]");
  });

  it("uses scalar titles and leaves structured titles for the metadata rows", () => {
    assert.equal(getFrontmatterTitle("  Demo  "), "Demo");
    assert.equal(getFrontmatterTitle(1984), "1984");
    assert.equal(getFrontmatterTitle(false), "false");
    assert.equal(getFrontmatterTitle(["Demo"]), null);
  });
});
