import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { formatCLIError, VeryfrontError } from "veryfront/internal/errors";
import {
  IntegrationApiError,
  type IntegrationClient,
  type IntegrationClientConnection,
  type IntegrationSelectedReadiness,
} from "veryfront/integrations";
import { setJsonMode } from "../../shared/json-output.ts";
import { parseCliArgs } from "#cli/shared/args";
import { handleIntegrationCommand } from "./handler.ts";

describe("integration CLI envelopes", () => {
  it("preserves native tool failure in one envelope and exits nonzero without replay", async () => {
    const output: string[] = [];
    const prior = console.log;
    let calls = 0, disposed = 0, exit = 0;
    console.log = (value) => output.push(String(value));
    setJsonMode(true);
    const result = {
      status: "tool_error",
      result: {
        content: [{ type: "image", data: "synthetic" }],
        structuredContent: { error: "authentication_required" },
      },
    };
    try {
      await handleIntegrationCommand({
        _: ["integration", "call", "github__get_current_user"],
        project: "explicit",
        json: true,
      }, {
        resolveConfig: (_dir, env) => {
          assertEquals(env?.projectSlug, "explicit");
          return Promise.resolve({
            apiUrl: "https://api.example.test",
            apiToken: "synthetic-token",
            projectSlug: "explicit",
          });
        },
        createClient: (context) => {
          assertEquals(context.projectReference, "explicit");
          return Promise.resolve({
            runTool: () => {
              calls++;
              return Promise.resolve(result);
            },
          } as unknown as IntegrationClient);
        },
        registerSignals: () => () => {
          disposed++;
        },
        exit: (code) => {
          exit = code;
        },
      });
      assertEquals(output.length, 1);
      assertEquals(
        output[0],
        JSON.stringify(
          {
            success: false,
            command: "integration",
            error: {
              code: "INTEGRATION_TOOL_ERROR",
              slug: "integration-tool-error",
              message: "The integration tool returned an error.",
            },
            data: result,
          },
          null,
          2,
        ),
      );
      assertEquals([calls, disposed, exit], [1, 1, 1]);
    } finally {
      console.log = prior;
      setJsonMode(false);
    }
  });
  for (const json of [true, false]) {
    for (
      const { slug, detail, expectedCondition, toolResult, expectedContent } of [
        {
          slug: undefined,
          detail: undefined,
          expectedCondition: undefined,
          toolResult: { content: [{ type: "text", text: "Tool failed" }] },
          expectedContent: "Tool failed",
        },
        {
          slug: "provider-not-connected",
          detail: "Connect \x1b[31mGitHub\x1b[0m first.\r\nUse your account.\x00",
          expectedCondition: "provider-not-connected: Connect GitHub first. Use your account.",
          toolResult: {
            content: [
              { type: "text", text: "Connect GitHub first.\r\nUse your account." },
              { type: "text", text: "\x1b[31mTool failed\x1b[0m\x00" },
            ],
          },
          expectedContent: "Tool failed",
        },
        {
          slug: "provider-unavailable",
          detail: undefined,
          expectedCondition: "provider-unavailable",
          toolResult: {
            content: [{ type: "text", text: '{"error":"Service unavailable"}' }],
            structuredContent: { error: "Service unavailable" },
          },
          expectedContent: "error: Service unavailable",
        },
        {
          slug: undefined,
          detail: undefined,
          expectedCondition: undefined,
          toolResult: { content: [], structuredContent: { error: "\x1b[31mUnavailable\x1b[0m" } },
          expectedContent: "error: Unavailable",
        },
        {
          slug: undefined,
          detail: undefined,
          expectedCondition: undefined,
          toolResult: { content: [] },
          expectedContent: undefined,
        },
      ]
    ) {
      it(`renders tool errors with the appropriate recovery hint (${slug ?? expectedContent ?? "empty"}, json=${json})`, async () => {
        const output: string[] = [];
        const prior = console.log;
        let calls = 0, disposed = 0, exit = 0;
        const condition = slug ? { slug, status: 401, retryable: false } : undefined;
        const result = {
          status: "tool_error",
          result: {
            ...toolResult,
            isError: true,
            ...(condition && detail ? { _meta: { condition: { ...condition, detail } } } : {}),
          },
          ...(condition ? { condition } : {}),
        };
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        try {
          await handleIntegrationCommand({
            _: ["integration", "call", "github__get_current_user"],
            project: "explicit",
            json,
          }, {
            resolveConfig: () =>
              Promise.resolve({
                apiUrl: "https://api.example.test",
                apiToken: "synthetic-token",
                projectSlug: "explicit",
              }),
            createClient: () =>
              Promise.resolve({
                project: { slug: "explicit" },
                runTool: (tool: string) => {
                  assertEquals(tool, "github__get_current_user");
                  calls++;
                  return Promise.resolve(result);
                },
              } as unknown as IntegrationClient),
            registerSignals: () => () => {
              disposed++;
            },
            exit: (code) => {
              exit = code;
            },
          });
          const nextStep = slug === "provider-not-connected"
            ? "veryfront integration connect github --project explicit"
            : undefined;
          const envelope = {
            success: false,
            command: "integration",
            error: {
              code: "INTEGRATION_TOOL_ERROR",
              slug: "integration-tool-error",
              message: "The integration tool returned an error.",
            },
            data: result,
            ...(nextStep ? { next_step: nextStep } : {}),
          };
          assertEquals(
            output.join("\n"),
            json
              ? JSON.stringify(envelope, null, 2)
              : [envelope.error.message, expectedCondition, expectedContent, nextStep].filter(
                Boolean,
              ).join("\n"),
          );
          assertEquals([calls, disposed, exit], [1, 1, 1]);
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
  it("rejects selectors on operations that cannot honor them before dispatch", async () => {
    let resolutions = 0;
    await assertRejects(
      () =>
        handleIntegrationCommand({
          _: ["integration", "connect", "github"],
          connection: "11111111-1111-4111-8111-111111111111",
        }, {
          resolveConfig: () => {
            resolutions++;
            throw new Error("unexpected resolution");
          },
        }),
      Error,
      "--connection is not supported by this integration operation. Supported subcommands: call, status, disconnect.",
    );
    assertEquals(resolutions, 0);
  });
  it("rejects invalid generation selectors before resolving credentials", async () => {
    let resolutions = 0;
    for (
      const args of [
        {
          _: ["integration", "call", "github__get_current_user"],
          "expected-generation": "22222222-2222-4222-8222-222222222222",
        },
        {
          _: ["integration", "status", "github"],
          connection: "11111111-1111-4111-8111-111111111111",
          "expected-generation": "22222222-2222-4222-8222-222222222222",
        },
      ]
    ) {
      await assertRejects(
        () =>
          handleIntegrationCommand(args, {
            resolveConfig: () => {
              resolutions++;
              throw new Error("unexpected resolution");
            },
          }),
        Error,
        "--expected-generation",
      );
    }
    assertEquals(resolutions, 0);
  });
  it("rejects mismatched readiness tool and scope selectors before credentials", async () => {
    let resolutions = 0;
    for (
      const args of [
        { _: ["integration", "status", "github"], tool: "jira__get_issue" },
        {
          _: ["integration", "status", "github"],
          tool: "github__get_current_user",
          scope: "project",
        },
        { _: ["integration", "list"], tool: "github__get_current_user" },
      ]
    ) {
      await assertRejects(() =>
        handleIntegrationCommand(args, {
          resolveConfig: () => {
            resolutions++;
            throw new Error("unexpected");
          },
        }), Error);
    }
    assertEquals(resolutions, 0);
  });
  it("does not construct a client after trusted configuration fails", async () => {
    let clients = 0, disposed = 0;
    await assertRejects(
      () =>
        handleIntegrationCommand({ _: ["integration", "list"] }, {
          resolveConfig: () =>
            Promise.reject(new Error("Missing API token. Run 'veryfront login'")),
          createClient: () => {
            clients++;
            throw new Error("unexpected");
          },
          registerSignals: () => () => {
            disposed++;
          },
        }),
      Error,
      "veryfront login",
    );
    assertEquals([clients, disposed], [0, 1]);
  });
});

describe("integration subcommand usage", () => {
  for (
    const [args, shape, extras] of [
      [["list", "gmail"], "list takes no integration name.", '"gmail".'],
      [["tools", "gmail", "extra"], "tools takes one integration name.", '"extra".'],
      [
        ["call", "gmail__read", "a b", "extra"],
        "call takes one canonical tool name.",
        '"a b", "extra".',
      ],
    ] as const
  ) {
    it(`identifies surplus arguments for ${args[0]}`, async () => {
      const error = await assertRejects(
        () => handleIntegrationCommand({ _: ["integration", ...args] }),
        VeryfrontError,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
      assertEquals(error.exitCode, 2);
      assertEquals(
        error.detail,
        `veryfront integration ${shape} See veryfront integration --help. ` +
          `Unexpected positional arguments: ${extras}`,
      );
    });
  }

  it("keeps the guidance when the CLI boundary redacts a surplus value", async () => {
    const error = await assertRejects(
      () =>
        handleIntegrationCommand({ _: ["integration", "tools", "gmail", "token=abc123", "other"] }),
      VeryfrontError,
    );
    const rendered = formatCLIError(error, { color: false });
    assertStringIncludes(
      rendered,
      "veryfront integration tools takes one integration name. See veryfront integration --help.",
    );
    assertEquals(rendered.includes("abc123"), false);
  });

  it("preserves the JSON usage error for surplus arguments", async () => {
    setJsonMode(true);
    try {
      const error = await assertRejects(
        () => handleIntegrationCommand({ _: ["integration", "list", "gmail"] }),
        VeryfrontError,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.exitCode, 2);
      assertEquals(
        error.detail,
        "Unexpected positional arguments. See veryfront integration --help.",
      );
    } finally {
      setJsonMode(false);
    }
  });

  for (
    const [subcommand, suggestion] of [
      [undefined, undefined],
      ["lst", "list"],
      ["tool", "tools"],
      ["unrecognizable", undefined],
    ] as const
  ) {
    it(`explains invalid subcommand ${subcommand ?? "(missing)"} before configuration`, async () => {
      let resolutions = 0;
      const error = await assertRejects(
        () =>
          handleIntegrationCommand({
            _: subcommand === undefined ? ["integration"] : ["integration", subcommand],
          }, {
            resolveConfig: () => {
              resolutions++;
              throw new Error("unexpected configuration resolution");
            },
          }),
        VeryfrontError,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
      assertEquals(error.exitCode, 2);
      assertEquals(
        error.message.includes("list, get, connections, tools, status, connect, call, disconnect"),
        true,
      );
      assertEquals(error.message.includes("veryfront integration --help"), true);
      assertEquals(error.message.includes("Did you mean"), suggestion !== undefined);
      if (suggestion) assertEquals(error.message.includes(`Did you mean ${suggestion}?`), true);
      assertEquals(resolutions, 0);
    });
  }
  for (const subcommand of ["list", "get", "connections", "tools", "status", "connect", "call"]) {
    it(`continues to configuration for valid subcommand ${subcommand}`, async () => {
      let resolutions = 0;
      await assertRejects(
        () =>
          handleIntegrationCommand({
            _: [
              "integration",
              subcommand,
              ...(subcommand === "list"
                ? []
                : [subcommand === "call" ? "github__get_current_user" : "github"]),
            ],
          }, {
            resolveConfig: () => {
              resolutions++;
              throw new Error("configuration reached");
            },
            registerSignals: () => () => {},
          }),
        Error,
        "configuration reached",
      );
      assertEquals(resolutions, 1);
    });
  }
});

describe("integration disconnect", () => {
  it("requires --connection before resolving configuration or creating a client", async () => {
    let resolutions = 0;
    const error = await assertRejects(
      () =>
        handleIntegrationCommand(parseCliArgs(["integration", "disconnect", "github"]), {
          resolveConfig: () => {
            resolutions++;
            throw new Error("Unexpected configuration resolution");
          },
        }),
      VeryfrontError,
      "--connection",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.exitCode, 2);
    assertEquals(resolutions, 0);
  });
});

describe("integration status output", () => {
  const selected = {
    id: "11111111-1111-4111-8111-111111111111",
    integration: "github",
    connection_generation_id: "generation-a",
    scope: "project",
    status: "expired",
  };
  const user = { ...selected, id: "connection-b", scope: "user", status: "connected" };
  const tool = "github__get_current_user";
  const eligible: IntegrationSelectedReadiness = {
    version: 1,
    selection: {
      project_id: "22222222-2222-4222-8222-222222222222",
      integration: "github",
      tool_name: tool,
      requested_connection_id: null,
      state: "selected",
      mode: "oauth_connection",
      scope: "project",
      connection_id: selected.id,
      connection_generation_id: "33333333-3333-4333-8333-333333333333",
    },
    connection: { state: "connected" },
    account: {
      state: "recorded",
      id: "123",
      display_name: "Octo\nCat\u001b",
      evidence: "stored_metadata",
    },
    credentials: { evidence: "connection_metadata", missing_keys: [] },
    local_eligibility: {
      state: "eligible",
      basis: "metadata_only",
      required_capability: "project.integrations.read",
      blockers: [],
      pending_checks: ["provider_authorization"],
    },
    provider_verification: { state: "not_checked" },
  };

  async function render(
    { readiness = eligible, ...flags }: {
      scope?: string;
      connection?: string;
      tool?: string;
      json?: boolean;
      readiness?: IntegrationSelectedReadiness;
    } = {},
    connections = [user, selected],
    mode = "oauth_connection",
  ) {
    const output: string[] = [];
    const prior = console.log;
    console.log = (value) => output.push(String(value));
    setJsonMode(flags.json ?? false);
    try {
      await handleIntegrationCommand({ _: ["integration", "status", "github"], ...flags }, {
        resolveConfig: () =>
          Promise.resolve({
            apiUrl: "https://api.example.test",
            apiToken: "synthetic-token",
            projectSlug: "example",
          }),
        createClient: () =>
          Promise.resolve({
            project: { slug: "example" },
            getConnectionStatus: (integration: string, scope: string) =>
              Promise.resolve({
                integration,
                scope,
                connected: scope === "user",
                connectionId: scope === "user" ? user.id : null,
                connectionGenerationId: scope === "user" ? user.connection_generation_id : null,
              }),
            listConnections: async function* () {
              yield* connections;
            },
            getIntegration: () => Promise.resolve({ credential_requirement: { mode } }),
            checkReadiness: () => Promise.resolve(readiness),
          } as unknown as IntegrationClient),
        registerSignals: () => () => {},
      });
      return output;
    } finally {
      console.log = prior;
      setJsonMode(false);
    }
  }

  const rows = [
    "connection-b  user  connected  generation-a",
    `${selected.id}  project  expired  generation-a`,
  ];
  const next =
    "Connect github first: run veryfront integration connect github --project example --scope project, then run this command again.";
  const flags = { scope: "project", connection: selected.id };

  it("shows the default scope and each visible connection", async () => {
    assertEquals(await render(), ["github (user): connected", ...rows]);
  });

  it("shows the selection and next step even when another scope is connected", async () => {
    assertEquals(await render(flags), [
      "github (project): not connected",
      ...rows,
      `Selected connection: ${selected.id}`,
      next,
    ]);
  });

  it("prints only the supplied hint for an empty inventory", async () => {
    const summary = "github (project): not connected";
    assertEquals(await render({ scope: "project" }, []), [summary, next]);
    assertEquals(await render({ scope: "project" }, [], "none"), [summary]);
  });

  it("preserves both connection ID spellings in the default JSON envelope", async () => {
    const data = {
      status: {
        integration: "github",
        scope: "user",
        connected: true,
        connectionId: user.id,
        connectionGenerationId: user.connection_generation_id,
        connection_id: user.id,
        connection_generation_id: user.connection_generation_id,
      },
      connections: [user, selected],
    };
    assertEquals(await render({ json: true }), [
      JSON.stringify({ success: true, command: "integration", data }, null, 2),
    ]);
  });

  it("preserves selection and next step in the project JSON envelope", async () => {
    const data = {
      status: { integration: "github", scope: "project", connected: false },
      connections: [user, selected],
      selected_connection: selected,
      next_step: next,
    };
    assertEquals(await render({ ...flags, json: true }), [
      JSON.stringify({ success: true, command: "integration", data }, null, 2),
    ]);
  });

  it("shows the selected tool and local eligibility without implying provider access", async () => {
    assertEquals(await render({ tool }), [
      "github__get_current_user: selected",
      `Connection: ${selected.id} (project)`,
      "Account: Octo Cat",
      "Local eligibility: eligible",
      "Pending check: provider_authorization",
      "Provider not checked.",
    ]);
  });

  const blocked: IntegrationSelectedReadiness = {
    ...eligible,
    selection: {
      ...eligible.selection,
      state: "missing",
      connection_id: null,
      connection_generation_id: null,
      scope: null,
    },
    connection: { state: "missing" },
    account: { state: "unknown", id: null, display_name: null, evidence: "none" },
    credentials: { evidence: "absent", missing_keys: [] },
    local_eligibility: {
      ...eligible.local_eligibility,
      state: "blocked",
      blockers: ["connection_missing", "missing\r\nscope"],
      pending_checks: ["provider_authorization", "account\u0000access"],
    },
  };

  it("lists each blocker and pending check without an account or connection", async () => {
    assertEquals(await render({ tool, readiness: blocked }), [
      "github__get_current_user: missing",
      "Local eligibility: blocked",
      "Blocker: connection_missing",
      "Blocker: missing scope",
      "Pending check: provider_authorization",
      "Pending check: account access",
      "Provider not checked.",
    ]);
  });

  it("shows a project scope even without a connection ID", async () => {
    const readiness: IntegrationSelectedReadiness = {
      ...blocked,
      selection: { ...blocked.selection, mode: "project_credentials", scope: "project" },
      local_eligibility: {
        ...blocked.local_eligibility,
        blockers: ["missing_keys"],
        pending_checks: [],
      },
    };
    assertEquals(await render({ tool, readiness }), [
      "github__get_current_user: missing",
      "Scope: project",
      "Local eligibility: blocked",
      "Blocker: missing_keys",
      "Provider not checked.",
    ]);
  });

  for (const readiness of [eligible, blocked]) {
    const state = readiness.local_eligibility.state;
    it(`preserves the full ${state} tool readiness JSON envelope`, async () => {
      const data = { selected_readiness: readiness };
      assertEquals(await render({ tool, readiness, json: true }), [
        JSON.stringify({ success: true, command: "integration", data }, null, 2),
      ]);
    });
  }
});

describe("integration connection inventory output", () => {
  const connections = [
    {
      id: "connection-a",
      display_name: "Personal GitHub",
      integration: "github",
      connection_generation_id: "generation-a",
      scope: "user",
      status: "connected",
    },
    {
      id: "connection-b",
      display_name: null,
      integration: "github",
      connection_generation_id: "generation-b",
      scope: "project",
      status: "expired",
    },
    {
      id: "connection-c",
      display_name: "Team\nGitHub\taccount",
      integration: "github",
      connection_generation_id: "generation-c",
      scope: "user",
      status: "disconnected",
    },
  ] as const satisfies readonly IntegrationClientConnection[];
  const [first, second, third] = connections;
  const lines = [
    "connection-a  user  connected  generation-a  Personal GitHub",
    "connection-b  project  expired  generation-b",
    "connection-c  user  disconnected  generation-c  Team GitHub account",
  ] as const;
  const search = "R&D + ops";
  const empty = "No connections found. Run veryfront integration connect github --project explicit";
  const reconnect =
    "Run veryfront integration connect github --project explicit --scope project to reconnect expired connections.";
  const userCommand = "veryfront integration connect github --project explicit";
  const projectCommand = `${userCommand} --scope project`;
  for (const json of [false, true]) {
    for (
      const { scope, rows, visible, readable, nextStep, flags = [], filters = {} } of [
        {
          scope: undefined,
          flags: ["--search", search],
          filters: { search },
          rows: [second],
          visible: [second],
          nextStep: projectCommand,
          readable: [lines[1], reconnect],
        },
        {
          scope: "user",
          flags: ["--search", search, "--status", "expired"],
          filters: { search, status: "expired" },
          rows: [second],
          visible: [],
          readable: [`No connections match --search ${search} --status expired --scope user.`],
        },
        {
          scope: undefined,
          rows: connections,
          visible: connections,
          nextStep: projectCommand,
          readable: [...lines, reconnect],
        },
        {
          scope: undefined,
          rows: [second, { ...second, id: "connection-d" }],
          visible: [second, { ...second, id: "connection-d" }],
          nextStep: projectCommand,
          readable: [lines[1], "connection-d  project  expired  generation-b", reconnect],
        },
        {
          scope: undefined,
          rows: [second, { ...first, status: "expired" }],
          visible: [second, { ...first, status: "expired" }],
          nextStep: `${projectCommand}\n${userCommand}`,
          readable: [
            lines[1],
            "connection-a  user  expired  generation-a  Personal GitHub",
            reconnect,
            "Run veryfront integration connect github --project explicit to reconnect expired connections.",
          ],
        },
        {
          scope: undefined,
          rows: [],
          visible: [],
          readable: [`${empty} to connect.`],
          nextStep: userCommand,
        },
        { scope: undefined, rows: [first], visible: [first], readable: [lines[0]] },
        { scope: undefined, rows: [third], visible: [third], readable: [lines[2]] },
        {
          scope: undefined,
          flags: ["--search", "acme"],
          filters: { search: "acme" },
          rows: [],
          visible: [],
          readable: ["No connections match --search acme."],
        },
        {
          scope: undefined,
          flags: ["--search", "acme", "--status", "connected"],
          filters: { search: "acme", status: "connected" },
          rows: [],
          visible: [],
          readable: ["No connections match --search acme --status connected."],
        },
        {
          scope: "project",
          flags: ["--status", "connected"],
          filters: { status: "connected" },
          rows: [],
          visible: [],
          readable: ["No connections match --status connected --scope project."],
        },
        {
          scope: undefined,
          flags: ["--search", "two\nwords\t\u001b[0m"],
          filters: { search: "two\nwords\t\u001b[0m" },
          rows: [],
          visible: [],
          readable: ["No connections match --search two words [0m."],
        },
        {
          scope: "user",
          rows: connections,
          visible: [first, third],
          readable: [lines[0], lines[2]],
        },
        {
          scope: "project",
          rows: connections,
          visible: [second],
          nextStep: projectCommand,
          readable: [
            lines[1],
            "Run veryfront integration connect github --project explicit --scope project to reconnect expired connections.",
          ],
        },
        {
          scope: "project",
          rows: [first],
          visible: [],
          readable: ["No connections match --scope project."],
        },
      ]
    ) {
      it(`lists ${scope ?? "all"} connections ${flags.join(" ")} (rows=${rows.length}, json=${json})`, async () => {
        const output: string[] = [];
        const prior = console.log;
        let calls = 0, disposed = 0;
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        try {
          const args = parseCliArgs([
            "integration",
            "connections",
            "github",
            ...flags,
            ...(scope ? ["--scope", scope] : []),
            ...(json ? ["--json"] : []),
          ]);
          await handleIntegrationCommand(args, {
            resolveConfig: () =>
              Promise.resolve({
                apiUrl: "https://api.example.test",
                apiToken: "synthetic-token",
                projectSlug: "explicit",
              }),
            createClient: () =>
              Promise.resolve({
                project: { slug: "explicit" },
                listConnections: async function* (target: string, options: unknown) {
                  assertEquals(target, "github");
                  assertEquals(options, filters);
                  calls++;
                  yield* rows;
                },
              } as unknown as IntegrationClient),
            registerSignals: () => () => {
              disposed++;
            },
            exit: () => {
              throw new Error("unexpected exit");
            },
          });
          const expected = json
            ? [JSON.stringify(
              {
                success: true,
                command: "integration",
                data: { connections: visible, ...(nextStep ? { next_step: nextStep } : {}) },
              },
              null,
              2,
            )]
            : readable;
          assertEquals(output, expected);
          assertEquals([calls, disposed], [1, 1]);
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
});

describe("integration discovery output", () => {
  const integration = {
    name: "github",
    display_name: "GitHub",
    description: "Browse repositories",
    auth_type: "oauth2",
  };
  const tool = {
    name: "github__get_current_user",
    description: "Get the current user",
    inputSchema: {},
  };
  it("fails a text tool listing when catalog classification cannot be read", async () => {
    const output: string[] = [];
    const prior = console.log;
    console.log = (value) => output.push(String(value));
    setJsonMode(false);
    try {
      await assertRejects(
        () =>
          handleIntegrationCommand({ _: ["integration", "tools", "github"] }, {
            resolveConfig: () =>
              Promise.resolve({
                apiUrl: "https://api.example.test",
                apiToken: "synthetic-token",
                projectSlug: "example",
              }),
            createClient: () =>
              Promise.resolve({
                listTools: async function* () {
                  yield tool;
                },
                getIntegration: () => Promise.reject(new Error("Catalog unavailable")),
              } as unknown as IntegrationClient),
            registerSignals: () => () => {},
          }),
        Error,
        "Catalog unavailable",
      );
      assertEquals(output, []);
    } finally {
      console.log = prior;
      setJsonMode(false);
    }
  });
  for (const scenario of ["missing tool", "missing flag", "MCP catalog 404"] as const) {
    it(`marks unknown classifications (${scenario})`, async () => {
      const output: string[] = [];
      const prior = console.log;
      console.log = (value) => output.push(String(value));
      setJsonMode(false);
      const target = scenario === "MCP catalog 404" ? "acme" : "github";
      const name = `${target}__delete_all`;
      try {
        await handleIntegrationCommand({ _: ["integration", "tools", target] }, {
          resolveConfig: () =>
            Promise.resolve({
              apiUrl: "https://api.example.test",
              apiToken: "synthetic-token",
              projectSlug: "example",
            }),
          createClient: () =>
            Promise.resolve({
              listTools: async function* () {
                yield { name, description: "Delete data" };
              },
              getIntegration: () =>
                scenario === "MCP catalog 404"
                  ? Promise.reject(new IntegrationApiError("http", 404, false))
                  : Promise.resolve({
                    tools: scenario === "missing flag" ? [{ id: "delete_all" }] : [],
                  }),
            } as unknown as IntegrationClient),
          registerSignals: () => () => {},
        });
        assertEquals(output, [`${name} - Delete data [unknown]`]);
      } finally {
        console.log = prior;
        setJsonMode(false);
      }
    });
  }
  const catalogTools = [
    {
      id: tool.name,
      name: "Get Current User",
      description: "Get current user",
      input_schema: { required: [] },
      requires_write: false,
    },
    {
      id: "create_issue",
      name: "Create Issue",
      description: " Create\nissue\t ",
      input_schema: { required: ["owner", "repo", "title"] },
      requires_write: true,
    },
    {
      id: "github__other",
      name: "Other",
      description: "",
      input_schema: { required: ["repo", "issue\nnumber", null, " "] },
    },
    { name: "Unnamed ID", description: null, requires_write: false },
    { description: "Missing identifier" },
  ];
  const readRow = "github__get_current_user - Get current user";
  function registerDiscoveryTests(json: boolean) {
    for (const subcommand of ["list", "tools"] as const) {
      for (const empty of [false, true]) {
        const first = subcommand === "list" ? integration : tool;
        const emptyMessage = subcommand === "list" ? "No integrations found." : "No tools found.";
        const textRows = empty ? [emptyMessage] : [
          subcommand === "tools" ? readRow : `${first.name} - ${first.description}`,
          subcommand === "list"
            ? "slack (communication) - Team chat"
            : "slack - Team chat [unknown]",
          subcommand === "list" ? "another (dev tools)" : "another [unknown]",
          subcommand === "tools"
            ? "github__write - Update label (requires labelId) [write]"
            : "github__write - Change data",
          subcommand === "tools"
            ? "github__write_empty - Add label [write]"
            : "github__write_empty",
          "github__read - Read data",
          subcommand === "tools"
            ? "multiline - A short description here (requires repo, issue number) [unknown]"
            : "multiline - A short description here",
          `control [2Jname - A [2J description here${subcommand === "tools" ? " [unknown]" : ""}`,
        ];
        it(`renders ${subcommand} rows (json=${json}, empty=${empty})`, async () => {
          const rows = empty ? [] : [{ ...first, category: null }, {
            ...first,
            name: "slack",
            description: "Team chat",
            category: "communication",
          }, {
            ...first,
            name: "another",
            description: "",
            category: " dev\n\x07tools ",
          }, {
            ...first,
            name: "github__write",
            description: "Change data",
            inputSchema: { properties: { labelId: {}, color: {} }, required: ["labelId"] },
          }, {
            ...first,
            name: "github__write_empty",
            description: "",
          }, {
            ...first,
            name: "github__read",
            description: "Read data",
            inputSchema: { required: [] },
          }, {
            ...first,
            name: "multiline",
            description: " A short\n description\t here ",
            inputSchema: { required: ["repo", "issue\nnumber"] },
            category: " \t\n ",
          }, {
            ...first,
            name: "control\x1b[2Jname",
            description: " A\x1b[2J description\x07 here ",
          }];
          const output: string[] = [];
          const prior = console.log;
          console.log = (value) => output.push(String(value));
          setJsonMode(json);
          try {
            await handleIntegrationCommand({
              _: ["integration", subcommand, ...(subcommand === "tools" ? ["github"] : [])],
            }, {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  getIntegration: (target: string) => {
                    assertEquals(target, "github");
                    assertEquals(json, false);
                    assertEquals(subcommand, "tools");
                    assertEquals(empty, false);
                    return Promise.resolve({
                      tools: [
                        catalogTools[0],
                        { id: "write", description: " Update\nlabel ", requires_write: true },
                        {
                          id: "github__write_empty",
                          description: "Add label",
                          requires_write: true,
                        },
                        { id: "read", description: " \t", requires_write: false },
                      ],
                    });
                  },
                  listIntegrations: async function* () {
                    yield* rows;
                  },
                  listTools: async function* () {
                    yield* rows;
                  },
                  listConnections: async function* () {
                    yield { status: "connected" };
                  },
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            });
            const data = { [subcommand === "list" ? "integrations" : "tools"]: rows };
            const jsonRows = [
              JSON.stringify({ success: true, command: "integration", data }, null, 2),
            ];
            assertEquals(output, json ? jsonRows : textRows);
          } finally {
            console.log = prior;
            setJsonMode(false);
          }
        });
      }
    }
    const writeRow = "github__create_issue - Create issue (requires owner, repo, title) [write]";
    const catalogCases = [
      {
        label: "all",
        flags: {},
        expectedTools: catalogTools,
        rows: [
          readRow,
          writeRow,
          "github__other (requires repo, issue number) [unknown]",
          "Unnamed ID",
        ],
      },
      {
        label: "read",
        flags: { kind: "read" },
        expectedTools: [catalogTools[0], catalogTools[3]],
        rows: [readRow, "Unnamed ID"],
      },
      {
        label: "write",
        flags: { kind: "write" },
        expectedTools: [catalogTools[1]],
        rows: [writeRow],
      },
      {
        label: "no matching writes",
        flags: { kind: "write", search: "user" },
        expectedTools: [],
        rows: ["No tools match --search user --kind write."],
      },
    ];
    for (const { label, flags, expectedTools, rows } of catalogCases) {
      it(`renders unconnected catalog tools and next step (json=${json}, ${label})`, async () => {
        const output: string[] = [];
        const prior = console.log;
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        const next =
          "Connect github first: run veryfront integration connect github --project example, then run this command again.";
        try {
          await handleIntegrationCommand({
            _: ["integration", "tools", "github"],
            ...flags,
          }, {
            resolveConfig: () =>
              Promise.resolve({
                apiUrl: "https://api.example.test",
                apiToken: "synthetic-token",
                projectSlug: "example",
              }),
            createClient: () =>
              Promise.resolve({
                project: { slug: "example" },
                listTools: async function* () {},
                listConnections: async function* () {},
                getIntegration: () =>
                  Promise.resolve({
                    credential_requirement: { mode: "oauth_connection" },
                    tools: catalogTools,
                  }),
              } as unknown as IntegrationClient),
            registerSignals: () => () => {},
          });
          assertEquals(
            output,
            json
              ? [
                JSON.stringify(
                  {
                    success: true,
                    command: "integration",
                    data: {
                      tools: [],
                      connected: false,
                      catalog_tools: expectedTools,
                      next_step: next,
                    },
                  },
                  null,
                  2,
                ),
              ]
              : [...rows, next],
          );
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
  registerDiscoveryTests(false);
  registerDiscoveryTests(true);
});

describe("integration get output", () => {
  for (const json of [false, true]) {
    for (
      const { category, suffix } of [
        { category: "development", suffix: " (development)" },
        { category: " dev\n\x07tools ", suffix: " (dev tools)" },
        { category: undefined, suffix: "" },
        { category: null, suffix: "" },
        { category: " \t\n ", suffix: "" },
      ]
    ) {
      for (const description of ["Browse repositories", ""]) {
        it(`renders detail category (json=${json}, category=${JSON.stringify(category)}, description=${description})`, async () => {
          const details = { name: "github", category, description };
          const output: string[] = [];
          const prior = console.log;
          console.log = (value) => output.push(String(value));
          setJsonMode(json);
          try {
            await handleIntegrationCommand({ _: ["integration", "get", "github"] }, {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  getIntegration: () => Promise.resolve(details),
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            });
            assertEquals(
              output,
              json
                ? [
                  JSON.stringify({ success: true, command: "integration", data: details }, null, 2),
                ]
                : [
                  "github" + suffix + (description ? " - " + description : ""),
                  "Tools: 0. Run veryfront integration tools github to list tools.",
                ],
            );
          } finally {
            console.log = prior;
            setJsonMode(false);
          }
        });
      }
    }
  }
  const cases = [
    {
      minimal: false,
      connections: {
        project_connections: { connected: 2, expired: 3, disconnected: 4 },
        project_user_connections: { connected: 1, expired: 0, disconnected: 5 },
      },
      summaries: [
        "Project connections: 2 connected, 3 expired, 4 disconnected",
        "Your connections: 1 connected, 0 expired, 5 disconnected",
      ],
      slug: "my-app",
      hint: "Tools: 2. Run veryfront integration tools github --project my-app to list tools.",
    },
    {
      minimal: false,
      connections: { project_connections: { connected: 0, expired: 0, disconnected: 0 } },
      summaries: ["Project connections: 0 connected, 0 expired, 0 disconnected"],
      slug: "../my-app",
      hint: "Tools: 2. Run veryfront integration tools github to list tools.",
    },
    {
      minimal: true,
      connections: {},
      summaries: [],
      slug: undefined,
      hint: "Tools: 0. Run veryfront integration tools github to list tools.",
    },
    {
      minimal: true,
      connections: { project_user_connections: { connected: 0, expired: 2, disconnected: 0 } },
      summaries: ["Your connections: 0 connected, 2 expired, 0 disconnected"],
      slug: undefined,
      hint: "Tools: 0. Run veryfront integration tools github to list tools.",
    },
  ];
  for (const json of [false, true]) {
    for (const { minimal, slug, hint, connections, summaries } of cases) {
      for (const mode of ["oauth_connection", "project_credentials", undefined]) {
        it(`summarizes catalog details (json=${json}, slug=${slug}, mode=${mode})`, async () => {
          const details = minimal
            ? { name: "github", auth: {}, credential_requirement: { mode }, ...connections }
            : {
              name: "github",
              ...connections,
              description: " Browse\nrepositories\x07 ",
              auth: {},
              credential_requirement: { mode },
              setup_guide: {
                steps: [
                  { title: "Create\ta token", description: "Do not print full instructions" },
                  { title: "Configure\x1b[2J access", code: "Do not print code" },
                ],
              },
              env_vars: [{ name: "GITHUB_TOKEN\n", required: true }],
              tools: [{ name: "github__get_current_user" }, { name: "github__list_repos" }],
            };
          const output: string[] = [];
          const prior = console.log;
          let calls = 0;
          console.log = (value) => output.push(String(value));
          setJsonMode(json);
          try {
            await handleIntegrationCommand({ _: ["integration", "get", "github"] }, {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  project: slug ? { slug } : undefined,
                  getIntegration: (target: string) => {
                    assertEquals(target, "github");
                    calls++;
                    return Promise.resolve(details);
                  },
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            });
            const text = minimal ? ["github", ...summaries, hint] : [
              "github - Browse repositories",
              "Setup:",
              "1. Create a token",
              "2. Configure [2J access",
              "Environment variables: GITHUB_TOKEN",
              ...summaries,
              hint,
            ];
            if (mode === "oauth_connection") {
              text.push(
                "Connect: veryfront integration connect github" +
                  (slug === "my-app" ? " --project my-app" : ""),
              );
            }
            const expected = json
              ? [JSON.stringify({ success: true, command: "integration", data: details }, null, 2)]
              : text;
            assertEquals(output, expected);
            assertEquals(calls, 1);
          } finally {
            console.log = prior;
            setJsonMode(false);
          }
        });
      }
    }
  }
});

describe("integration connect output", () => {
  for (const scope of ["user", "project"] as const) {
    for (
      const status of ["connection_observed", "setup_required", "unsupported_auth", "oauth_handoff"]
    ) {
      for (const json of status === "oauth_handoff" ? [true] : [false, true]) {
        it(`renders ${status} for ${scope} (json=${json})`, async () => {
          const result = {
            status,
            integration: "github",
            scope,
            project_id: "example",
            connect_url: "https://consent.example.test/synthetic-secret",
            expires_at: "2099-01-01T00:00:00.000Z",
            details: { secret: "synthetic-secret" },
          };
          const output: string[] = [];
          const prior = console.log;
          let calls = 0;
          console.log = (value) => output.push(String(value));
          setJsonMode(json);
          try {
            await handleIntegrationCommand({
              _: ["integration", "connect", "github"],
              scope,
              "no-browser": true,
              "redirect-uri": "veryfront:callback",
            }, {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  project: { id: "example", slug: "example" },
                  connect: (target: string, options: { scope: string }) => {
                    assertEquals([target, options.scope], ["github", scope]);
                    calls++;
                    return Promise.resolve(result);
                  },
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            });
            const data = status === "oauth_handoff"
              ? {
                status,
                integration: "github",
                project_id: "example",
                scope,
                connect_url: result.connect_url,
                expires_at: result.expires_at,
              }
              : result;
            const messages: Record<string, string> = {
              connection_observed: "connected",
              setup_required: "setup required",
              unsupported_auth: "connection method not supported",
              oauth_handoff: "connection pending",
            };
            const next = status === "setup_required" || status === "unsupported_auth"
              ? "Next: veryfront integration get github --project example"
              : `Next: veryfront integration status github --project example --scope ${scope}`;
            assertEquals(
              output,
              json
                ? [JSON.stringify({ success: true, command: "integration", data }, null, 2)]
                : [`github (${scope}): ${messages[status]}`, next],
            );
            assertEquals(calls, 1);
          } finally {
            console.log = prior;
            setJsonMode(false);
          }
        });
      }
    }
  }
});

describe("integration tools kind filter", () => {
  for (const kind of ["read", "write"] as const) {
    for (const json of [false, true]) {
      it(`filters ${kind} tools (json=${json})`, async () => {
        const rows = ["read", "write", "unknown", "missing"].map((id) => ({
          name: `github__${id}`,
          description: id,
          inputSchema: {},
        }));
        const output: string[] = [];
        const prior = console.log;
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        try {
          await handleIntegrationCommand(
            parseCliArgs([
              "integration",
              "tools",
              "github",
              "--kind",
              kind,
              "--search",
              "github",
            ]),
            {
              resolveConfig: () =>
                Promise.resolve({
                  apiUrl: "https://api.example.test",
                  apiToken: "synthetic-token",
                  projectSlug: "example",
                }),
              createClient: () =>
                Promise.resolve({
                  listTools: async function* (_target: string, options: { name?: string }) {
                    assertEquals(options.name, "github");
                    yield* rows;
                  },
                  getIntegration: () =>
                    Promise.resolve({
                      tools: [
                        { id: "read", description: "Read issues", requires_write: false },
                        { id: "github__write", description: "Create issue", requires_write: true },
                        { id: "unknown", description: "Unclassified action" },
                      ],
                    }),
                } as unknown as IntegrationClient),
              registerSignals: () => () => {},
            },
          );
          assertEquals(
            output,
            json
              ? [JSON.stringify(
                {
                  success: true,
                  command: "integration",
                  data: {
                    tools: [rows[kind === "read" ? 0 : 1]],
                    excluded_unclassified: 2,
                  },
                },
                null,
                2,
              )]
              : [
                kind === "write"
                  ? "github__write - Create issue [write]"
                  : "github__read - Read issues",
                "Excluded 2 tools with unknown read/write classification.",
              ],
          );
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
  for (const kind of ["read", "write"] as const) {
    for (const json of [false, true]) {
      it(`excludes registered MCP tools without a catalog (${kind}, json=${json})`, async () => {
        const output: string[] = [];
        const prior = console.log;
        console.log = (value) => output.push(String(value));
        setJsonMode(json);
        try {
          await handleIntegrationCommand({ _: ["integration", "tools", "acme"], kind }, {
            resolveConfig: () =>
              Promise.resolve({
                apiUrl: "https://api.example.test",
                apiToken: "synthetic-token",
                projectSlug: "example",
              }),
            createClient: () =>
              Promise.resolve({
                listTools: async function* () {
                  yield { name: "acme__delete_all", description: "Delete data" };
                },
                getIntegration: () => Promise.reject(new IntegrationApiError("http", 404, false)),
              } as unknown as IntegrationClient),
            registerSignals: () => () => {},
          });
          assertEquals(
            output,
            json
              ? [
                JSON.stringify(
                  {
                    success: true,
                    command: "integration",
                    data: { tools: [], excluded_unclassified: 1 },
                  },
                  null,
                  2,
                ),
              ]
              : [
                `No tools match --kind ${kind}.`,
                "Excluded 1 tool with unknown read/write classification.",
              ],
          );
        } finally {
          console.log = prior;
          setJsonMode(false);
        }
      });
    }
  }
  for (const kind of [undefined, "read"] as const) {
    it(`omits exclusion count when no tools are excluded (kind=${kind})`, async () => {
      const tools = kind
        ? [{ name: "github__read", description: "Read issues" }]
        : [{ name: "github__unknown", description: "Unclassified action" }];
      const output: string[] = [];
      const prior = console.log;
      console.log = (value) => output.push(String(value));
      setJsonMode(true);
      try {
        await handleIntegrationCommand({ _: ["integration", "tools", "github"], kind }, {
          resolveConfig: () =>
            Promise.resolve({
              apiUrl: "https://api.example.test",
              apiToken: "synthetic-token",
              projectSlug: "example",
            }),
          createClient: () =>
            Promise.resolve({
              listTools: async function* () {
                yield* tools;
              },
              getIntegration: () =>
                Promise.resolve({
                  tools: [{ id: "read", requires_write: false }],
                }),
            } as unknown as IntegrationClient),
          registerSignals: () => () => {},
        });
        assertEquals(JSON.parse(output[0]!).data, { tools });
      } finally {
        console.log = prior;
        setJsonMode(false);
      }
    });
  }
  for (const value of ["delete", "", true]) {
    it(`rejects invalid kind ${JSON.stringify(value)} before resolving config`, async () => {
      await assertRejects(
        () =>
          handleIntegrationCommand({
            _: ["integration", "tools", "github"],
            kind: value,
          }, {
            resolveConfig: () => {
              throw new Error("must not resolve config");
            },
          }),
        VeryfrontError,
        "read",
      );
      await assertRejects(
        () =>
          handleIntegrationCommand({
            _: ["integration", "tools", "github"],
            kind: value,
          }),
        VeryfrontError,
        "write",
      );
    });
  }
  for (
    const subcommand of ["list", "get", "connections", "status", "connect", "call", "disconnect"]
  ) {
    it(`rejects kind on ${subcommand}`, async () => {
      await assertRejects(
        () =>
          handleIntegrationCommand({
            _: [
              "integration",
              subcommand,
              ...(subcommand === "list" ? [] : [subcommand === "call" ? "github__read" : "github"]),
            ],
            kind: "read",
          }),
        VeryfrontError,
        "--kind is not supported",
      );
    });
  }
});

describe("integration connection status filter", () => {
  it("explains when no connections match the status filter", async () => {
    const output: string[] = [];
    const prior = console.log;
    console.log = (value) => output.push(String(value));
    try {
      await handleIntegrationCommand(
        parseCliArgs(["integration", "connections", "github", "--status", "expired"]),
        {
          resolveConfig: () =>
            Promise.resolve({
              apiUrl: "https://api.example.test",
              apiToken: "synthetic-token",
              projectSlug: "explicit",
            }),
          createClient: () =>
            Promise.resolve({
              project: { slug: "explicit" },
              listConnections: async function* () {},
            } as unknown as IntegrationClient),
          registerSignals: () => () => {},
        },
      );
      assertEquals(output, ["No connections match --status expired."]);
    } finally {
      console.log = prior;
    }
  });
  for (const json of [false, true]) {
    it(`forwards the status list and prints the returned rows (json=${json})`, async () => {
      const output: string[] = [];
      const prior = console.log;
      const rows = [{
        id: "expired-id",
        connection_generation_id: "expired-generation",
        scope: "user",
        status: "expired",
      }];
      console.log = (value) => output.push(String(value));
      setJsonMode(json);
      try {
        await handleIntegrationCommand(
          parseCliArgs([
            "integration",
            "connections",
            "github",
            "--status",
            "expired,disconnected",
          ]),
          {
            resolveConfig: () =>
              Promise.resolve({
                apiUrl: "https://api.example.test",
                apiToken: "synthetic-token",
                projectSlug: "explicit",
              }),
            createClient: () =>
              Promise.resolve({
                project: { slug: "explicit" },
                listConnections: async function* (target: string, options: unknown) {
                  assertEquals(target, "github");
                  assertEquals(options, { status: "expired,disconnected" });
                  yield* rows;
                },
              } as unknown as IntegrationClient),
            registerSignals: () => () => {},
          },
        );
        assertEquals(
          output,
          json
            ? [
              JSON.stringify(
                {
                  success: true,
                  command: "integration",
                  data: {
                    connections: rows,
                    next_step: "veryfront integration connect github --project explicit",
                  },
                },
                null,
                2,
              ),
            ]
            : [
              "expired-id  user  expired  expired-generation",
              "Run veryfront integration connect github --project explicit to reconnect expired connections.",
            ],
        );
      } finally {
        console.log = prior;
        setJsonMode(false);
      }
    });
  }
  for (const status of ["unknown", "expired,unknown", "", "expired,", ",connected"]) {
    it(`rejects invalid status ${JSON.stringify(status)} before resolving config`, async () => {
      let calls = 0;
      const error = await assertRejects(() =>
        handleIntegrationCommand(
          parseCliArgs([
            "integration",
            "connections",
            "github",
            "--status",
            status,
          ]),
          {
            resolveConfig: () => {
              calls++;
              throw new Error("unexpected request");
            },
          },
        )
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
      assertEquals(calls, 0);
    });
  }
  for (const subcommand of ["list", "get", "tools", "status", "connect", "call", "disconnect"]) {
    it(`rejects --status on ${subcommand} before resolving config`, async () => {
      let calls = 0;
      const target = subcommand === "call" ? "github__get_current_user" : "github";
      const error = await assertRejects(() =>
        handleIntegrationCommand(
          parseCliArgs([
            "integration",
            subcommand,
            ...(subcommand === "list" ? [] : [target]),
            "--status",
            "connected",
          ]),
          {
            resolveConfig: () => {
              calls++;
              throw new Error("unexpected request");
            },
          },
        )
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
      assertEquals(
        error.message.includes(
          "--status is not supported by this integration operation. Supported subcommands: connections.",
        ),
        true,
      );
      assertEquals(calls, 0);
    });
  }
});
