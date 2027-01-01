import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import { MISSING_EXTENSION_ERROR } from "#veryfront/extensions/errors.ts";
import { YamlParserProviderName } from "#veryfront/extensions/parser/yaml-parser.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  inspectOkfDocument,
  isRuntimeCapabilityError,
  OKF_SPEC_REVISION,
  OKF_SPEC_VERSION,
} from "./okf-document.ts";

describe("OKF document inspection", () => {
  it("preserves canonical source, nested extensions, timestamps and authored links", () => {
    const source = [
      "---",
      "type: Custom Concept",
      "title: Invoice policy",
      "generated:",
      "  at: 2026-10-07T12:00:00+02:00",
      "  by: process:fixture",
      "verified:",
      "  by: human:reviewer",
      "sources:",
      "  - id: policy",
      "    resource: /references/policy.md",
      "extension:",
      "  nested: [one, two]",
      "---",
      "",
      "# Policy",
      "[Relative](../related.md#details) [Root](/references/policy.md)",
      "[External](https://example.invalid/policy) [Missing](missing.md)",
      "",
    ].join("\r\n");
    const inspected = inspectOkfDocument("policies/invoice.md", source);
    assertEquals(inspected.envelopeConforms, true);
    assertEquals(inspected.path, "policies/invoice.md");
    assertEquals(inspected.source, source);
    assertEquals(inspected.body, source.slice(source.indexOf("# Policy") - 2));
    assertEquals(inspected.metadata.extension, { nested: ["one", "two"] });
    assertEquals(inspected.metadata.generated, {
      at: "2026-10-07T12:00:00+02:00",
      by: "process:fixture",
    });
    assertEquals(inspected.metadata.verified, { by: "human:reviewer" });
    assertEquals(inspected.metadata.sources, [{ id: "policy", resource: "/references/policy.md" }]);
    assertEquals(OKF_SPEC_VERSION, "0.3");
    assertEquals(OKF_SPEC_REVISION, "527e81aff55992be21507e97004286789126f88c");
  });

  it("keeps legacy metadata and body while reporting the missing required type", () => {
    const source = "---\nsource: old.txt\nsource_type: txt\nadded: 2026-10-07\n---\nLegacy body\n";
    const inspected = inspectOkfDocument("legacy.md", source);
    assertEquals(inspected.source, source);
    assertEquals(inspected.body, "Legacy body\n");
    assertEquals(inspected.metadata, {
      source: "old.txt",
      source_type: "txt",
      added: "2026-10-07",
    });
    assertEquals(inspected.envelopeConforms, false);
    assertEquals(inspected.diagnostics.map((value) => value.code), ["missing_type"]);
  });

  it("reports malformed mappings and incomplete envelopes without rewriting source", () => {
    for (
      const source of [
        "---\ntype: [unfinished\n---\nBody",
        "---\ntype: Topic\nx: [Requires env access\n---\nBody",
        "---\ntype: Playbook\nBody",
        "---\n- item\n---\nBody",
        "---\ntype: Topic---\nBody",
        "---\r\ntype: Topic---\r\nBody",
      ]
    ) {
      const inspected = inspectOkfDocument("invalid.md", source);
      assertEquals(inspected.source, source);
      assertEquals(inspected.envelopeConforms, false);
      assertEquals(inspected.diagnostics.map((value) => value.code), ["invalid_frontmatter"]);
    }
  });

  it("distinguishes parser capability failures from malformed OKF", () => {
    const deniedEnv = new Error('Requires env access to "LOG_TOKENS"');
    deniedEnv.name = "NotCapable";
    assertEquals(
      isRuntimeCapabilityError(
        new SyntaxError("YAML parser failed", {
          cause: deniedEnv,
        }),
      ),
      true,
    );
    assertEquals(
      isRuntimeCapabilityError(new SyntaxError("x: [Requires env access\n                   ^")),
      false,
    );
    assertEquals(isRuntimeCapabilityError(new Error("Unexpected scalar at line 1")), false);
  });

  it("preserves inline dashes in valid YAML values before a proper delimiter", () => {
    const source = "---\ntype: Topic\nseparator: abc---\n---\nBody";
    const inspected = inspectOkfDocument("topic.md", source);
    assertEquals(inspected.envelopeConforms, true);
    assertEquals(inspected.metadata.separator, "abc---");
    assertEquals(inspected.body, "Body");
  });

  it("keeps reserved files outside the concept type requirement at every level", () => {
    for (const path of ["index.md", "nested/index.md", "log.md", "nested/log.md"]) {
      const inspected = inspectOkfDocument(path, "# Bundle navigation\n[Concept](topic.md)\n");
      assertEquals(inspected.kind, path.endsWith("index.md") ? "index" : "log");
      assertEquals(inspected.envelopeConforms, true);
    }
  });

  it("requires a non-empty string type without rejecting unfamiliar type names", () => {
    for (const type of ["true", "42", "''"]) {
      assertEquals(
        inspectOkfDocument("topic.md", `---\ntype: ${type}\n---\n`).diagnostics[0]?.code,
        "invalid_type",
      );
    }
    assertEquals(
      inspectOkfDocument("topic.md", "---\ntype: Unfamiliar Type\nextra: retained\n---\n")
        .envelopeConforms,
      true,
    );
  });

  it("distinguishes an empty YAML mapping from malformed or repeated keys", () => {
    assertEquals(
      inspectOkfDocument("topic.md", "---\n---\nBody").diagnostics[0]?.code,
      "missing_type",
    );
    assertEquals(inspectOkfDocument("index.md", "---\n---\nNavigation").envelopeConforms, true);
    const duplicate = "---\ntype: First\ntype: Second\n---\nBody";
    assertEquals(
      inspectOkfDocument("topic.md", duplicate).diagnostics[0]?.code,
      "invalid_frontmatter",
    );
    assertEquals(inspectOkfDocument("topic.md", duplicate).source, duplicate);
  });
});

for (const [label, newline] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  it(`preserves Markdown after an empty ${label} envelope before a later horizontal rule`, () => {
    const body = ["# Navigation", "", "---", "Footer", ""].join(newline);
    const source = ["---", "---", ""].join(newline) + body;
    for (const path of ["index.md", "nested/log.md", "topic.md"]) {
      const inspected = inspectOkfDocument(path, source);
      assertEquals(inspected.body, body);
      assertEquals(inspected.metadata, {});
      assertEquals(inspected.source, source);
      const expected: string[] = [];
      if (path === "topic.md") expected.push("missing_type");
      else if (path === "nested/log.md") expected.push("invalid_frontmatter");
      assertEquals(inspected.diagnostics.map((diagnostic) => diagnostic.code), expected);
    }
  });
}

it("keeps Unicode line separators inside YAML values instead of closing the envelope", () => {
  for (const separator of ["\u2028", "\u2029"]) {
    const title = `abc${separator}---`;
    const source = `---\ntype: Topic\ntitle: ${title}\n---\nBody`;
    const inspected = inspectOkfDocument("topic.md", source);
    assertEquals(inspected.metadata.title, title);
    assertEquals(inspected.body, "Body");
    assertEquals(inspected.envelopeConforms, true);
  }
});

it("does not accept a closing delimiter followed by a standalone carriage return", () => {
  const source = "---\ntype: Topic\n---\rBody";
  const inspected = inspectOkfDocument("topic.md", source);
  assertEquals(inspected.body, source);
  assertEquals(inspected.diagnostics.map((diagnostic) => diagnostic.code), ["invalid_frontmatter"]);
});

it("rejects nested index frontmatter without losing source or body", () => {
  const source = "---\nokf_version: 0.2\n---\nNavigation\n";
  const nested = inspectOkfDocument("nested/index.md", source);
  assertEquals(nested.envelopeConforms, false);
  assertEquals(nested.diagnostics.map((value) => value.code), ["invalid_frontmatter"]);
  assertEquals(nested.source, source);
  assertEquals(nested.body, "Navigation\n");
  assertEquals(inspectOkfDocument("index.md", source).envelopeConforms, true);
});

it("propagates YAML parser infrastructure failures", () => {
  const previous = tryResolve(YamlParserProviderName);
  const unavailable = MISSING_EXTENSION_ERROR.create({
    message: "Missing YAML parser",
    detail: "Install @veryfront/ext-yaml",
  });
  try {
    for (const error of [unavailable, new TypeError("YAML provider must be synchronous")]) {
      register(YamlParserProviderName, {
        parseYaml: () => {
          throw error;
        },
      });
      const thrown = assertThrows(() =>
        inspectOkfDocument("topic.md", "---\ntype: Topic\n---\nBody")
      );
      assertEquals(thrown, error);
    }
  } finally {
    if (previous === undefined) unregister(YamlParserProviderName);
    else register(YamlParserProviderName, previous);
  }
});

it("classifies Windows reserved paths before validating their envelopes", () => {
  for (const path of ["nested\\index.md", "nested\\log.md"]) {
    const value = inspectOkfDocument(path, "Navigation");
    assertEquals(value.kind, path.endsWith("index.md") ? "index" : "log");
    assertEquals(value.envelopeConforms, true);
  }
  assertEquals(
    inspectOkfDocument("nested\\index.md", "---\nokf_version: 0.2\n---\nBody").envelopeConforms,
    false,
  );
});

it("rejects recursive YAML before it enters JSON results", () => {
  const source = "---\ntype: Topic\nextra: &loop\n  self: *loop\n---\nBody";
  const value = inspectOkfDocument("topic.md", source);
  assertEquals(value.source, source);
  assertEquals(value.body, "Body");
  assertEquals(value.metadata, {});
  assertEquals(value.envelopeConforms, false);
  assertEquals(value.diagnostics.map((diagnostic) => diagnostic.code), ["invalid_frontmatter"]);
  assertEquals(JSON.stringify(value), JSON.stringify(value));
});

it("uses explicit bundle roots for canonical lookup paths", () => {
  const source = "---\nokf_version: 0.2\n---\nNavigation\n";
  for (const bundleRoot of ["knowledge", "custom/bundle", "./knowledge/", "knowledge\\"]) {
    const normalizedRoot = bundleRoot.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(
      /\/+$/,
      "",
    );
    const root = inspectOkfDocument(`${normalizedRoot}/index.md`, source, { bundleRoot });
    assertEquals(root.envelopeConforms, true);
    assertEquals(root.source, source);
    assertEquals(root.body, "Navigation\n");
    assertEquals(root.path, `${normalizedRoot}/index.md`);
    const nested = inspectOkfDocument(`${normalizedRoot}/nested/index.md`, source, { bundleRoot });
    assertEquals(nested.envelopeConforms, false);
  }
  assertEquals(inspectOkfDocument("knowledge/index.md", source).envelopeConforms, false);
  assertEquals(
    inspectOkfDocument("other/index.md", source, { bundleRoot: "knowledge" }).envelopeConforms,
    false,
  );
});

it("recognizes a project-root bundle while preserving source and nested-index restrictions", () => {
  const source = "---\nokf_version: 0.2\n---\nNavigation\n";
  for (const bundleRoot of [".", "./", ".\\", "././", ""]) {
    for (const path of ["index.md", "./index.md", ".\\index.md"]) {
      const inspected = inspectOkfDocument(path, source, { bundleRoot });
      assertEquals(inspected.envelopeConforms, true);
      assertEquals(inspected.diagnostics, []);
      assertEquals(inspected.path, path);
      assertEquals(inspected.source, source);
      assertEquals(inspected.body, "Navigation\n");
    }
    const nested = inspectOkfDocument("./nested/index.md", source, { bundleRoot });
    assertEquals(nested.envelopeConforms, false);
    assertEquals(nested.diagnostics.map((value) => value.code), ["invalid_frontmatter"]);
  }
});

it("preserves optional root metadata and extensions without requiring a version", () => {
  for (
    const yaml of [
      "{}",
      "title: Index",
      "okf_version: 0.2\ntitle: Index",
      "okf_version: 0.3\ndescription: Help\nlicense: MIT\nx-owner: docs",
      "future: true",
    ]
  ) {
    const source = `---\n${yaml}\n---\nNavigation\n`;
    const value = inspectOkfDocument("index.md", source);
    assertEquals(value.envelopeConforms, true);
    assertEquals(value.diagnostics, []);
    assertEquals(value.source, source);
    assertEquals(value.body, "Navigation\n");
  }
  assertEquals(inspectOkfDocument("index.md", "# Navigation\n").envelopeConforms, true);
  assertEquals(
    inspectOkfDocument("index.md", "---\nokf_version: 0.3\n---\nNavigation").envelopeConforms,
    true,
  );
});

it("inspects BOM-prefixed envelopes while preserving the original source", () => {
  for (
    const [path, metadata] of [["topic.md", "type: Topic"], ["index.md", "okf_version: '0.2'"]]
  ) {
    const source = `\uFEFF---\n${metadata}\n---\n# Authored body\n`;
    const inspected = inspectOkfDocument(path!, source);
    assertEquals(inspected.source, source);
    assertEquals(inspected.body, "# Authored body\n");
    assertEquals(inspected.envelopeConforms, true);
    assertEquals(inspected.diagnostics, []);
  }
  const malformed = "\uFEFF---\ntype: Topic\nMissing closing delimiter";
  assertEquals(
    inspectOkfDocument("topic.md", malformed).diagnostics[0]?.code,
    "invalid_frontmatter",
  );
});

it("rejects non-finite YAML numbers at every nesting level without changing source", () => {
  for (
    const metadata of [
      "value: 1e999",
      "value: -1e999",
      "extension:\n  value: 1e999",
      "extension: [1, {value: -1e999}]",
    ]
  ) {
    const source = `---\ntype: Topic\n${metadata}\n---\nBody`;
    const value = inspectOkfDocument("topic.md", source);
    assertEquals(value.source, source);
    assertEquals(value.body, "Body");
    assertEquals(value.metadata, {});
    assertEquals(value.envelopeConforms, false);
    assertEquals(value.diagnostics.map((diagnostic) => diagnostic.code), ["invalid_frontmatter"]);
  }
});

describe("OKF 0.3 catalog diagnostics", () => {
  it("distinguishes Veryfront concept requirements from OKF syntax and reserved files", () => {
    for (
      const [path, source, code, rule] of [
        ["doc.md", "# Notes", "missing_frontmatter", "veryfront"],
        ["doc.md", "---\ntitle: Notes\n---", "missing_type", "veryfront"],
        ["doc.md", "---\ntype: []\n---", "invalid_type", "veryfront"],
        ["doc.md", "---\ntype: [\n---", "invalid_frontmatter", "okf"],
        ["nested/log.md", "---\ntitle: Log\n---", "invalid_frontmatter", "okf"],
        ["log.md", "## Yesterday", "invalid_log_heading", "okf"],
      ] as const
    ) {
      const result = inspectOkfDocument(path, source);
      assertEquals(result.envelopeConforms, false);
      assertEquals(result.diagnostics.map(({ code, rule, severity }) => [code, rule, severity]), [[
        code,
        rule,
        "error",
      ]]);
    }
    assertEquals(
      inspectOkfDocument("log.md", "## 2026-02-01\n~~~md\n## Example\n~~~").diagnostics,
      [],
    );
    assertEquals(inspectOkfDocument(".cache/doc.md", "# Notes").diagnostics, []);
  });

  it("counts only current checks and reads date-only times as midnight UTC", () => {
    const source = [
      "---",
      "type: Metric",
      "generated: {by: team:docs, at: 2026-02-01}",
      "verified:",
      "  - {by: human:old, at: 2026-02-01T00:30:00+01:00}",
      "  - {by: bot:nightly, at: 2026-02-01}",
      "status: deprecated",
      "superseded_by: ../new%20name.md#intro",
      "sources: {resource: /raw.csv, last_modified: 2024-02-29}",
      "stale_after: 2026-02-01",
      "---",
    ].join("\n");
    const result = inspectOkfDocument("knowledge/sub/old.md", source, {
      bundleRoot: "knowledge",
      now: Date.parse("2026-02-01T00:00:00Z"),
    });
    assertEquals(result.diagnostics, []);
    assertEquals(result.trust?.tier, "machine_confirmed");
    assertEquals(result.trust?.verified.map((event) => event.current), [true, false]);
    assertEquals(result.lifecycle?.superseded_by_path, "knowledge/new name.md");
    assertEquals(result.lifecycle?.stale, true);
    assertEquals(result.sources?.items[0]?.resource_path, "knowledge/raw.csv");
    assertEquals(result.sources?.items[0]?.last_modified, "2024-02-29T00:00:00.000Z");
    assertEquals(
      inspectOkfDocument("doc.md", source.replace("bot:", "human:")).trust?.tier,
      "human_reviewed",
    );
  });

  it("reports invalid optional fields without treating unknown status as current or bad dates as fresh", () => {
    const result = inspectOkfDocument(
      "doc.md",
      [
        "---",
        "type: Note",
        "generated: {}",
        "verified: [{by: bot}, {at: 2025-01-01}]",
        "status: custom",
        "stale_after: 2025-02-29",
        "superseded_by: next.md",
        "sources: [{}]",
        "---",
      ].join("\n"),
    );
    assertEquals(result.envelopeConforms, true);
    assertEquals(result.lifecycle?.status, "custom");
    assertEquals(result.lifecycle?.current, false);
    assertEquals(result.lifecycle?.stale, true);
    assertEquals(result.trust?.tier, "unverified");
    assertEquals(result.diagnostics.map((d) => d.code), [
      "ignored_generated",
      "ignored_verified_event",
      "unknown_status",
      "superseded_by_without_deprecated",
      "invalid_stale_after",
      "ignored_source",
    ]);
    assertEquals(
      result.diagnostics.every((d) => d.severity === "warning" && d.rule === "okf"),
      true,
    );
  });

  it("uses root fallback only for missing legacy paths and never escapes the bundle", () => {
    const source =
      "---\ntype: Note\nstatus: deprecated\nsuperseded_by: new.md\nsources: [{resource: data.csv}, {resource: /ref.csv}, {resource: ../../secret}, {resource: https://example.com}]\n---";
    const availablePaths = new Set(["new.md", "data.csv", "sub/data.csv"]);
    for (
      const [bundleVersion, replacement] of [[undefined, "new.md"], ["0.2", "new.md"], [
        0.3,
        "sub/new.md",
      ], ["0.4", "sub/new.md"]] as const
    ) {
      const result = inspectOkfDocument("sub/old.md", source, { bundleVersion, availablePaths });
      assertEquals(result.lifecycle?.superseded_by_path, replacement);
      assertEquals(result.sources?.items.map((source) => source.resource_path), [
        "sub/data.csv",
        "ref.csv",
        null,
        null,
      ]);
    }
  });
});

it("keeps headings inside fences with invalid closing info strings", () => {
  for (const marker of ["```", "~~~"]) {
    const source = [
      marker + "markdown",
      marker + "example",
      "## Sample heading",
      marker,
      "## 2026-03-01",
    ].join("\n");
    assertEquals(inspectOkfDocument("log.md", source).diagnostics, []);
    assertEquals(
      inspectOkfDocument("log.md", source + "\n## Invalid").diagnostics.map((d) => d.code),
      ["invalid_log_heading"],
    );
  }
});
