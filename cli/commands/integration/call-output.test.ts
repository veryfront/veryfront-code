import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { IntegrationCallOutcome, IntegrationClient } from "veryfront/integrations";
import { setJsonMode } from "../../shared/json-output.ts";
import { handleIntegrationCommand } from "./handler.ts";

async function runCall(result: IntegrationCallOutcome, json = false): Promise<string> {
  const output: string[] = [];
  const prior = console.log;
  let calls = 0, exits = 0;
  console.log = (value) => output.push(String(value));
  setJsonMode(json);
  try {
    await handleIntegrationCommand({
      _: ["integration", "call", "github__get_current_user"],
      project: "fixture",
      json,
    }, {
      resolveConfig: () =>
        Promise.resolve({
          apiUrl: "https://api.example.test",
          apiToken: "synthetic-token",
          projectSlug: "fixture",
        }),
      createClient: () =>
        Promise.resolve({
          runTool: () => {
            calls++;
            return Promise.resolve(result);
          },
        } as unknown as IntegrationClient),
      registerSignals: () => () => {},
      exit: () => {
        exits++;
      },
    });
    assertEquals([calls, exits], [1, 0]);
    assertEquals(output.length, 1);
    return output[0]!;
  } finally {
    console.log = prior;
    setJsonMode(false);
  }
}

const cases: Array<{ name: string; result: IntegrationCallOutcome["result"]; expected: string }> = [
  {
    name: "scalar fields",
    result: {
      content: [],
      structuredContent: { login: "octocat", id: 1, active: false, note: null },
    },
    expected: "login: octocat\nid: 1\nactive: false\nnote: null",
  },
  {
    name: "structured fields once alongside distinct text and JSON blocks",
    result: {
      structuredContent: { login: "octocat", id: 1 },
      content: [
        { type: "text", text: '{ "id": 1, "login": "octocat" }' },
        { type: "text", text: '{"id":2}' },
        { type: "text", text: "{more details}" },
      ],
    },
    expected: 'login: octocat\nid: 1\n{"id":2}\n{more details}',
  },
  {
    name: "a list of records with surrounding fields",
    result: {
      content: [],
      structuredContent: {
        repositories: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }],
        total: 2,
      },
    },
    expected: "repositories:\n  id: 1, name: alpha\n  id: 2, name: beta\ntotal: 2",
  },
  {
    name: "a text content block",
    result: { content: [{ type: "text", text: "Hello\nworld" }, { type: "text", text: "Done" }] },
    expected: "Hello\nworld\nDone",
  },
  {
    name: "API-wrapped text",
    result: { content: [], structuredContent: { data: "Hello\nworld" } },
    expected: "Hello\nworld",
  },
  {
    name: "API-wrapped text with an ignored arguments notice",
    result: {
      content: [],
      structuredContent: {
        data: "Hello\nworld",
        veryfront_ignored_arguments: {
          names: ["filter"],
          accepted: ["query"],
          message: "Ignored filter.",
        },
      },
    },
    expected:
      'Hello\nworld\nveryfront_ignored_arguments: {"names":["filter"],"accepted":["query"],"message":"Ignored filter."}',
  },
  {
    name: "API-wrapped record list",
    result: { content: [], structuredContent: { data: [{ id: 1 }, { id: 2 }] } },
    expected: "data:\n  id: 1\n  id: 2",
  },
  {
    name: "empty list",
    result: { content: [], structuredContent: { repositories: [] } },
    expected: "repositories: []",
  },
  {
    name: "paragraphs in fields and single-line record rows",
    result: {
      content: [],
      structuredContent: {
        body: "First\n\n  Second\n- item",
        records: [{ id: 1, body: "First\nSecond" }],
      },
    },
    expected: "body:\n  First\n\n    Second\n  - item\nrecords:\n  id: 1, body: First Second",
  },
  {
    name: "terminal controls in provider fields and text",
    result: {
      content: [{ type: "text", text: "\x1b[31mHello\x1b[0m\nworld" }],
      structuredContent: { "na\x1b[2Jme": "value\r\nnext" },
    },
    expected: "name:\n  value\n  next\nHello\nworld",
  },
  {
    name: "non-text content and nested fields",
    result: {
      content: [{ type: "resource_link", uri: "https://example.test/record" }],
      structuredContent: { details: { enabled: true }, tags: ["a", "b"] },
    },
    expected:
      'details: {"enabled":true}\ntags: ["a","b"]\n{"type":"resource_link","uri":"https://example.test/record"}',
  },
];

describe("integration call result output", () => {
  for (const { name, result, expected } of cases) {
    it(`prints ${name} as readable text by default`, async () => {
      assertEquals(await runCall({ status: "success", result }), expected);
    });
    it(`preserves the exact JSON envelope for ${name}`, async () => {
      const outcome = { status: "success", result } as const;
      assertEquals(
        await runCall(outcome, true),
        JSON.stringify(
          {
            success: true,
            command: "integration",
            data: outcome,
          },
          null,
          2,
        ),
      );
    });
  }
});
