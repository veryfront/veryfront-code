import { generateIntegrationSnapshot } from "./generate-integrations-graphql-schema.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  extractFences,
  extractGraphqlHeredocs,
  extractNodeFirstCall,
  findExampleErrors,
  findPublicImports,
  findSecretLiterals,
  findUnknownIntegrationSubcommands,
  findUnquotedInlineCommands,
  findUnquotedPlaceholders,
  type GraphqlSchemaSnapshot,
  nodeFirstCallScript,
  nodeStripsTypes,
  parseSubcommandUsage,
  rewritePublicImports,
  validateGraphqlOperation,
} from "./guide-snippets.ts";

const schema: GraphqlSchemaSnapshot = {
  Mutation: {
    kind: "OBJECT",
    fields: {
      runIntegrationTool: {
        type: "IntegrationToolResult!",
        args: { input: "ExecuteIntegrationToolInput!" },
      },
    },
  },
  Query: { kind: "OBJECT", fields: {} },
  ExecuteIntegrationToolInput: {
    kind: "INPUT_OBJECT",
    inputFields: { toolName: "String!" },
  },
  IntegrationToolResult: {
    kind: "OBJECT",
    fields: {
      isError: { type: "Boolean", args: {} },
      structuredContent: { type: "JSON", args: {} },
    },
  },
  Boolean: { kind: "SCALAR" },
  JSON: { kind: "SCALAR" },
  String: { kind: "SCALAR" },
};

describe("findPublicImports", () => {
  it("lists the path, names and line of each veryfront import", () => {
    const markdown = [
      "Text",
      "```ts",
      "// comment",
      'import { agent, type Agent as A } from "veryfront/agent";',
      "import {",
      "  tool,",
      '} from "veryfront/tool";',
      'import * as ui from "veryfront/ui";',
      'import { z } from "zod";',
      "```",
      "```bash",
      'echo import { no } from "veryfront"',
      "```",
    ].join("\n");
    assertEquals(findPublicImports(markdown), [
      { line: 4, specifier: "veryfront/agent", names: ["agent", "Agent"] },
      { line: 5, specifier: "veryfront/tool", names: ["tool"] },
      { line: 8, specifier: "veryfront/ui", names: [] },
    ]);
  });
});

describe("guide snippet checks", () => {
  it("extracts fences with language and opening line", () => {
    const fences = extractFences(
      "text\n```bash\necho 1\n```\n\n```ts\nconst a = 1;\n```\n",
    );
    assertEquals(fences, [
      { lang: "bash", code: "echo 1", line: 2 },
      { lang: "ts", code: "const a = 1;", line: 6 },
    ]);
  });

  it("extracts a fence indented inside a list item, without its indent", () => {
    const fences = extractFences("- item:\n\n  ```ts\n  if (a) {\n    b();\n  }\n  ```\n");
    assertEquals(fences, [{ lang: "ts", code: "if (a) {\n  b();\n}", line: 3 }]);
  });

  it("flags unquoted placeholders but accepts quoted ones and heredoc bodies", () => {
    const script = [
      'export TOKEN="<TOKEN>"',
      "veryfront integration tools gmail --project <PROJECT_SLUG>",
      "curl --data @- <<JSON",
      '{"id": <CONNECTION_ID>}',
      "JSON",
      "echo '<ID>' # <IGNORED>",
    ].join("\n");
    assertEquals(findUnquotedPlaceholders(script), [
      {
        line: 2,
        message: "Quote <PROJECT_SLUG>; unquoted it is a shell redirection",
      },
    ]);
  });

  it("validates GraphQL fields, arguments and variable types", () => {
    const valid = `mutation Run($input: ExecuteIntegrationToolInput!) {
  runIntegrationTool(input: $input) { isError structuredContent }
}`;
    assertEquals(validateGraphqlOperation(valid, schema), []);

    const invalid = `mutation Run($input: String!) {
  runIntegrationTool(input: $input, extra: 1) { isError missing }
}`;
    assertEquals(validateGraphqlOperation(invalid, schema), [
      'mutation.runIntegrationTool: $input is String! but "input" expects ExecuteIntegrationToolInput!',
      'mutation.runIntegrationTool: unknown argument "extra"',
      'mutation.runIntegrationTool: IntegrationToolResult has no field "missing"',
    ]);

    assertEquals(
      validateGraphqlOperation(
        "mutation { runIntegrationTool(input: $x) }",
        schema,
      ),
      [
        "mutation.runIntegrationTool: undeclared variable $x",
        "mutation.runIntegrationTool: object field needs a selection",
      ],
    );

    assertEquals(
      validateGraphqlOperation(
        "mutation Run { runIntegrationTool { isError } }",
        schema,
      ),
      ['mutation.runIntegrationTool: missing required argument "input"'],
    );
  });

  it("flags unquoted placeholders in inline integration commands", () => {
    const text =
      'Run `veryfront integration connect <NAME>` or\n`veryfront integration tools "<NAME>"`.';
    assertEquals(findUnquotedInlineCommands(text), [
      { line: 1, message: "Quote <NAME>; unquoted it is a shell redirection" },
    ]);
  });

  it("extracts quoted GRAPHQL heredocs from shell snippets", () => {
    const script = "Q=$(cat <<'GRAPHQL'\nquery A { a }\nGRAPHQL\n)\necho done";
    assertEquals(extractGraphqlHeredocs(script), ["query A { a }"]);
  });

  it("reports credential-shaped literals and accepts placeholders", () => {
    const fakeJwt = ["eyJ", "hbGciOiJSUzI1NiJ9", ".", "eyJ1c2VySWQiOiIxIn0"]
      .join("");
    const text = [
      'AUTH="Authorization: Bearer $VERYFRONT_API_TOKEN"',
      '"Authorization": "Bearer <TOKEN>"',
      `token=${fakeJwt}.sig`,
    ].join("\n");
    assertEquals(findSecretLiterals(text), [{
      line: 3,
      message: "JSON Web Token literal",
    }]);
  });

  it("checks integration subcommands against the released usage", () => {
    const subcommands = parseSubcommandUsage(
      "veryfront integration <list|get|connections|tools|status|connect|call> [name]",
    );
    assertEquals(subcommands, [
      "list",
      "get",
      "connections",
      "tools",
      "status",
      "connect",
      "call",
    ]);
    assertEquals(
      findUnknownIntegrationSubcommands(
        "veryfront integration call x\nveryfront integration invoke x",
        subcommands,
      ),
      [{ line: 2, message: 'Unknown integration subcommand "invoke"' }],
    );
  });

  it("rewrites public imports to export targets", () => {
    const code =
      'import { a } from "veryfront/integrations";\nimport b from "veryfront";';
    const rewritten = rewritePublicImports(
      code,
      {
        ".": "./src/index.ts",
        "./integrations": "./src/integrations/index.ts",
      },
      (target) => `file:///repo/${target.slice(2)}`,
    );
    assertEquals(
      rewritten,
      'import { a } from "file:///repo/src/integrations/index.ts";\nimport b from "file:///repo/src/index.ts";',
    );
  });

  it("extracts the Node setup, file name and run command after the TypeScript fence", () => {
    const guide = [
      "### Call with TypeScript",
      "```ts",
      'import { createIntegrationClient } from "veryfront/integrations";',
      "```",
      "```bash",
      "mkdir first-call && cd first-call",
      "npm init -y",
      "npm pkg set type=module",
      "npm install veryfront",
      "```",
      "```bash",
      "node first-call.ts",
      "```",
      "### Call with the CLI",
      "```bash",
      "node other.ts",
      "```",
    ].join("\n");

    assertEquals(extractNodeFirstCall(guide), {
      script:
        'import { createIntegrationClient } from "veryfront/integrations";',
      setup:
        "mkdir first-call && cd first-call\nnpm init -y\nnpm pkg set type=module\nnpm install veryfront",
      fileName: "first-call.ts",
      run: "node first-call.ts",
    });
  });

  it("fails when the TypeScript section has no Node setup", () => {
    assertThrows(
      () =>
        extractNodeFirstCall(
          "### Call with TypeScript\n```ts\nconst a = 1;\n```\n",
        ),
      Error,
      "npm init -y",
    );
  });

  it("builds a shell script that installs a local package in place of veryfront", () => {
    const call = {
      script: "",
      setup: "npm init -y\nnpm pkg set type=module\nnpm install veryfront",
      fileName: "first-call.ts",
      run: "node first-call.ts",
    };

    const script = nodeFirstCallScript(call);
    assertEquals(script.includes("npm pkg set type=module"), true);
    assertEquals(script.includes('cp "$SNIPPET" first-call.ts'), true);
    assertEquals(script.trimEnd().endsWith("node first-call.ts"), true);

    const control = nodeFirstCallScript(call, { commonjs: true });
    assertEquals(control.includes("npm pkg set type=module"), false);
    assertEquals(control.includes("npm pkg set type=commonjs"), true);
  });

  it("knows which Node versions run .ts files without flags", () => {
    for (
      const version of ["v22.18.0", "v22.23.2", "v23.6.0", "v24.0.0", "v25.9.0"]
    ) {
      assertEquals(nodeStripsTypes(version), true, version);
    }
    for (
      const version of [
        "v20.19.0",
        "v22.3.0",
        "v22.17.1",
        "v23.5.0",
        "not a version",
      ]
    ) {
      assertEquals(nodeStripsTypes(version), false, version);
    }
  });
});

const COMMIT = "d".repeat(40);

Deno.test("SDL refresh retains the type subset and excludes the legacy mutation", () => {
  const previous = {
    String: { kind: "SCALAR" },
    JSON: { kind: "SCALAR" },
    Input: { kind: "INPUT_OBJECT", inputFields: { removed: "String" } },
    Page: { kind: "OBJECT", fields: { next: { type: "String", args: {} } } },
    Query: {
      kind: "OBJECT",
      fields: { tools: { type: "Page", args: { order: "String" } } },
    },
    Mutation: {
      kind: "OBJECT",
      fields: {
        runIntegrationTool: { type: "JSON", args: {} },
        executeIntegrationTool: { type: "JSON", args: {} },
      },
    },
  };
  const snapshot = generateIntegrationSnapshot(
    `
    scalar JSON
    input Input { args: JSON toolName: String! }
    """Description with { braces } and # text."""
    type Page { "A cursor" endCursor: String nodes: [String!]! }
    type Query {
      unrelated(limit: Int = 20): Other
      tools(input: Input!, cursor: String): Page!
    }
    type Mutation { runIntegrationTool(input: Input!): JSON executeIntegrationTool: JSON }
    type Other { field: String }
  `,
    previous,
    COMMIT,
  );
  assertEquals(Object.keys(snapshot), [
    "_source",
    "Input",
    "JSON",
    "Mutation",
    "Page",
    "Query",
    "String",
  ]);
  assertEquals(snapshot.Input, {
    kind: "INPUT_OBJECT",
    inputFields: { args: "JSON", toolName: "String!" },
  });
  assertEquals(snapshot.Page, {
    kind: "OBJECT",
    fields: {
      endCursor: { type: "String", args: {} },
      nodes: { type: "[String!]!", args: {} },
    },
  });
  assertEquals(snapshot.Query, {
    kind: "OBJECT",
    fields: {
      tools: { type: "Page!", args: { cursor: "String", input: "Input!" } },
    },
  });
  assertEquals(snapshot.Mutation, {
    kind: "OBJECT",
    fields: {
      runIntegrationTool: { type: "JSON", args: { input: "Input!" } },
    },
  });
});

Deno.test("SDL refresh fails for missing types, unsupported declarations and missing provenance", () => {
  assertThrows(() =>
    generateIntegrationSnapshot("", { Missing: { kind: "OBJECT" } }, COMMIT)
  );
  assertThrows(() =>
    generateIntegrationSnapshot("input Input { limit: Int = 20 }", {
      Input: { kind: "INPUT_OBJECT" },
    }, COMMIT)
  );
  assertThrows(() => generateIntegrationSnapshot("", {}, ""));
});

Deno.test("SDL refresh rejects unsupported selected root declarations", () => {
  const previous = {
    Query: { kind: "OBJECT", fields: { tools: { type: "String", args: {} } } },
  };
  for (
    const sdl of [
      "type Query { tools: [[String!]!]! }",
      "type Query implements Node { tools: String }",
    ]
  ) {
    assertThrows(() => generateIntegrationSnapshot(sdl, previous, COMMIT));
  }
});

describe("SDL description parsing", () => {
  it("keeps escaped description delimiters and comments out of fields", () => {
    const sdl = [
      '"""Block description with # and {',
      String.raw`Escaped \""" delimiter and }`,
      '"""',
      "type Page {",
      String.raw`  "Quoted \" description with # and {"`,
      "  value: String # type Ignored { field: String }",
      "}",
    ].join("\n");
    const snapshot = generateIntegrationSnapshot(sdl, {
      Page: { kind: "OBJECT", fields: {} },
    }, COMMIT);
    assertEquals(snapshot.Page, {
      kind: "OBJECT",
      fields: { value: { type: "String", args: {} } },
    });
  });
});

describe("findExampleErrors", () => {
  const missingName = "TS2304 [ERROR]: Cannot find name 'agent'.\n    at guide.md:1";
  const wrongField =
    "TS2339 [ERROR]: Property 'content' does not exist on type 'Message'.\n    at guide.md:2";

  it("reports a wrong field and ignores a name the excerpt leaves out", () => {
    assertEquals(
      findExampleErrors(
        `Check guide.ts\n${missingName}\n\n${wrongField}\n\nFound 2 errors.\n\nerror: Type checking failed.`,
      ),
      [wrongField],
    );
  });

  it("reports nothing when every error comes from the excerpt", () => {
    assertEquals(findExampleErrors(missingName), []);
  });

  it("reports the whole output when the check stopped before types", () => {
    const output = "error: SyntaxError: Expected ';'\n    at guide.md:3";
    assertEquals(findExampleErrors(output), [output]);
  });
});
