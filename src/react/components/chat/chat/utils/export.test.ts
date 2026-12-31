import { resolveObjectURL } from "node:buffer";
import type { ChatMessage } from "#veryfront/agent/react";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { JSDOM } from "npm:jsdom@28.0.0";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { downloadMarkdown, exportAsMarkdown } from "./export.ts";

describe("exportAsMarkdown", () => {
  it("exports visible turns in order without system text, raw tool data or lifecycle payloads", () => {
    const messages: ChatMessage[] = [
      { id: "s", role: "system", parts: [{ type: "text", text: "internal instructions" }] },
      {
        id: "u",
        role: "user",
        parts: [{ type: "text", text: "Find " }, { type: "text", text: "it" }],
      },
      {
        id: "a",
        role: "assistant",
        parts: [
          {
            type: "tool-search",
            toolCallId: "c",
            toolName: "search",
            state: "output-available",
            input: { query: "private" },
            output: "raw response",
          },
          { type: "tool-result", toolCallId: "c", toolName: "search", result: "raw result" },
          { type: "data-event", data: { detail: "internal" } },
          { type: "text", text: "See " },
          { type: "text", text: "the guide." },
          { type: "source-document", sourceId: "doc", title: "Manual" },
          {
            type: "source-url",
            sourceId: "web",
            url: "https://example.test/guide",
            title: "Guide",
          },
        ],
      },
    ];
    assertEquals(
      exportAsMarkdown(messages),
      [
        "**User:**",
        "Find it",
        "",
        "**Assistant:**",
        "> Tool: **search** (output-available)",
        "See the guide.",
        "",
        "Sources: [1] Manual, [2] Guide (https://example.test/guide)",
        "",
      ].join("\n"),
    );
  });
  it("distinguishes reasoning from the answer and omits the sources footer without citations", () => {
    assertEquals(
      exportAsMarkdown([{
        id: "a",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "Compare options.\n" },
          { type: "text", text: "Choose B." },
        ],
      }]),
      "**Assistant:**\n> *Thinking:* Compare options.\nChoose B.\n",
    );
  });
});

it("downloads the requested Markdown file and releases the temporary link and object URL", async () => {
  const restore = installComponentDom(new JSDOM("<body></body>"));
  let url = "";
  let filename = "";
  let file: ReturnType<typeof resolveObjectURL>;
  try {
    document.addEventListener("click", (event) => {
      event.preventDefault();
      const link = event.target as HTMLAnchorElement;
      filename = link.download;
      url = link.href;
      file = resolveObjectURL(url);
    }, { once: true });
    downloadMarkdown(
      [{ id: "m", role: "user", parts: [{ type: "text", text: "Notes" }] }],
      "notes.md",
    );
    assertEquals(filename, "notes.md");
    assert(file);
    assertEquals(resolveObjectURL(url), undefined);
    assertEquals(file.type, "text/markdown;charset=utf-8");
    assertEquals(await file.text(), "**User:**\nNotes\n");
    assertEquals(document.querySelector("a"), null);
  } finally {
    restore();
  }
});
