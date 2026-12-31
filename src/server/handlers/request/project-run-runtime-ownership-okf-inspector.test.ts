import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { inspectRuntimeOwnershipOkfDocument } from "./project-run-runtime-ownership-okf-inspector.ts";

describe("ownership document inspection", () => {
  it("reads scalar types from CRLF frontmatter and preserves body delimiters", () => {
    const { metadata, body } = inspectRuntimeOwnershipOkfDocument(
      "note.md",
      "\uFEFF---\r\n# note\r\nname: 'true'\r\nscore: 2.5\r\nactive: false\r\n---\r\ntext\r\n---",
    );
    assertEquals({ ...metadata }, { name: "true", score: 2.5, active: false });
    assertEquals(body, "text\r\n---");
  });

  it("rejects ambiguous, reserved and nested metadata", () => {
    for (
      const line of [
        "id: 1\nid: 2",
        "__proto__: value",
        "constructor: x",
        "node:\n  child: x",
        "link: &alias",
        "size: 1e999",
      ]
    ) {
      assertThrows(
        () => inspectRuntimeOwnershipOkfDocument("note.md", "---\n" + line + "\n---\ntext"),
        Error,
        "Unsupported OKF frontmatter",
      );
    }
  });
});
