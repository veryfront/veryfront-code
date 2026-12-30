import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  parseIntegrationArgs,
  readIntegrationCallArguments,
  runIntegrationOperation,
} from "./command.ts";
import { handleIntegrationCommand } from "./handler.ts";
import { parseCliArgs } from "#cli/shared/args";
import { generateCommandSchema } from "../schema/command.ts";
import { type IntegrationClient, MAX_INTEGRATION_CALL_REQUEST_BYTES } from "veryfront/integrations";

describe("integration command primitives", () => {
  it("parses JSON as format only and requires a canonical operation", () => {
    const result = parseIntegrationArgs({ _: ["integration", "connect", "github"], json: true });
    assertEquals(result.success, true);
    if (result.success) {
      assertEquals(result.data.noBrowser, false);
      assertEquals(result.data.scope, "user");
    }
    assertEquals(parseIntegrationArgs({ _: ["integration", "unknown"] }).success, false);
  });
  it("passes native arguments and explicit connection independently in one call", async () => {
    const calls: unknown[] = [];
    const client = {
      runTool: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({ status: "success", result: { content: [] } });
      },
    } as unknown as IntegrationClient;
    await runIntegrationOperation({
      subcommand: "call",
      target: "github__read",
      argumentsJson: '{"connection_id":"provider-field","run_id":"native-run"}',
      connectionId: "11111111-1111-4111-8111-111111111111",
      expectedConnectionGenerationId: "22222222-2222-4222-8222-222222222222",
      scope: "user",
      noBrowser: false,
      timeout: 300,
    }, client);
    assertEquals(calls, [[
      "github__read",
      { connection_id: "provider-field", run_id: "native-run" },
      {
        connectionId: "11111111-1111-4111-8111-111111111111",
        expectedConnectionGenerationId: "22222222-2222-4222-8222-222222222222",
      },
    ]]);
  });
  it("uses shared readiness without deriving permission from OAuth status", async () => {
    const calls: unknown[] = [];
    const result = {
      local_eligibility: { state: "unknown" },
      provider_verification: { state: "not_checked" },
    };
    const client = {
      checkReadiness: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve(result);
      },
      getConnectionStatus: () => {
        throw new Error("must not infer readiness from status");
      },
    } as unknown as IntegrationClient;
    const output = await runIntegrationOperation({
      subcommand: "status",
      target: "github",
      toolName: "github__get_current_user",
      scope: "user",
      noBrowser: false,
      timeout: 300,
    }, client);
    assertEquals(output, { selected_readiness: result });
    assertEquals(calls, [["github__get_current_user", {}]]);
  });
  it("fails malformed arguments before calling a provider", async () => {
    let calls = 0;
    const client = {
      runTool: () => {
        calls++;
      },
    } as unknown as IntegrationClient;
    await assertRejects(
      () =>
        runIntegrationOperation({
          subcommand: "call",
          target: "github__read",
          argumentsJson: "[]",
          scope: "user",
          noBrowser: false,
          timeout: 300,
        }, client),
      Error,
      "JSON object",
    );
    assertEquals(calls, 0);
  });
  it("fully consumes connection pages without choosing a different identity", async () => {
    const client = {
      listConnections: async function* () {
        yield { id: "first" };
        yield { id: "second" };
      },
    } as unknown as IntegrationClient;
    const result = await runIntegrationOperation({
      subcommand: "connections",
      target: "github",
      scope: "user",
      noBrowser: false,
      timeout: 300,
    }, client);
    assertEquals(result, { connections: [{ id: "first" }, { id: "second" }] });
  });
});

describe("integration call argument sources", () => {
  const call = ["integration", "call", "github__read"];
  async function expectUsageError(argv: string[], message: string) {
    let resolutions = 0;
    await assertRejects(
      () =>
        handleIntegrationCommand(parseCliArgs(argv), {
          resolveConfig: () => {
            resolutions++;
            throw new Error("unexpected configuration lookup");
          },
        }),
      Error,
      message,
    );
    assertEquals(resolutions, 0);
  }

  it("consumes a lone dash as stdin and preserves split UTF-8 characters", async () => {
    const args = parseCliArgs([...call, "--args-file", "-", "--json"]);
    assertEquals(args._, call);
    assertEquals(args["args-file"], "-");
    const bytes = new TextEncoder().encode('{"q":"é"}');
    const chunks = [bytes.slice(0, 7), bytes.slice(7)];
    let released = false;
    const calls: unknown[] = [];
    const log = console.log;
    try {
      console.log = () => {};
      await handleIntegrationCommand(args, {
        getStdinReader: () => ({
          read: () => Promise.resolve({ done: chunks.length === 0, value: chunks.shift() }),
          releaseLock: () => {
            released = true;
          },
        }),
        resolveConfig: () =>
          Promise.resolve({
            apiUrl: "https://api.example.test",
            apiToken: "synthetic-token",
            projectSlug: "fixture",
          }),
        createClient: () =>
          Promise.resolve({
            runTool: (_target: string, input: unknown) => {
              calls.push(input);
              return Promise.resolve({});
            },
          } as unknown as IntegrationClient),
        registerSignals: () => () => {},
      });
    } finally {
      console.log = log;
    }
    assertEquals(calls, [{ q: "é" }]);
    assertEquals(released, true);
  });

  it("stops oversized stdin immediately and releases the reader", async () => {
    const parsed = parseIntegrationArgs(parseCliArgs([...call, "--args-file=-"]));
    if (!parsed.success) throw parsed.error;
    let reads = 0, released = false;
    await assertRejects(
      () =>
        readIntegrationCallArguments(parsed.data, () => ({
          read: () => {
            reads++;
            if (reads > 1) throw new Error("unexpected extra read");
            return Promise.resolve({
              value: new Uint8Array(MAX_INTEGRATION_CALL_REQUEST_BYTES + 1),
              done: false,
            });
          },
          releaseLock: () => {
            released = true;
          },
        })),
      Error,
      "byte limit",
    );
    assertEquals([reads, released], [1, true]);
  });

  it("rejects conflicting, misplaced and valueless flags before reading input", async () => {
    await expectUsageError(
      [...call, "--args", "{}", "--args-file", "-"],
      "either --args or --args-file",
    );
    await expectUsageError(
      ["integration", "list", "--args-file", "-"],
      "--args-file is not supported",
    );
    await expectUsageError([...call, "--args-file", "--json"], "--args-file requires a value");
  });
});

describe("integration public CLI contract", () => {
  it("keeps a negated browser flag separate from JSON format through the real argv parser", () => {
    const args = parseCliArgs([
      "integration",
      "connect",
      "github",
      "--no-browser",
      "--redirect-uri",
      "veryfront:callback",
      "--json",
    ]);
    const parsed = parseIntegrationArgs(args);
    assertEquals(parsed.success, true);
    if (parsed.success) {
      assertEquals(parsed.data.noBrowser, true);
      assertEquals(parsed.data.redirectUri, "veryfront:callback");
    }
    const schema = generateCommandSchema("integration");
    assertEquals(schema?.options.some((option) => option.flag === "--connection <uuid>"), true);
    assertEquals(schema?.options.some((option) => option.flag === "--args-file <path>"), true);
    assertEquals(schema?.usage.includes("connect|call"), true);
  });
});

describe("complete CLI collection output", () => {
  for (const subcommand of ["list", "tools", "connections"] as const) {
    it(`retains every ${subcommand} row from the shared client's cursor traversal`, async () => {
      async function* rows() {
        yield { name: "first" };
        yield { name: "second" };
        yield { name: "last" };
      }
      const client = {
        listIntegrations: rows,
        listTools: rows,
        listConnections: rows,
      } as unknown as IntegrationClient;
      const result = await runIntegrationOperation({
        subcommand,
        target: "github",
        scope: "user",
        noBrowser: false,
        timeout: 300,
      }, client);
      const key = subcommand === "list" ? "integrations" : subcommand;
      assertEquals(result, { [key]: [{ name: "first" }, { name: "second" }, { name: "last" }] });
    });
  }
});

describe("integration status connect hints", () => {
  const options = {
    subcommand: "status" as const,
    target: "github",
    scope: "user" as const,
    noBrowser: false,
    timeout: 300,
  };
  const connection = { id: "selected", scope: "user", status: "expired" };

  function fixture({
    connected = false,
    connections = [] as unknown[],
    mode = "oauth_connection",
    catalogFails = false,
  } = {}) {
    const calls: unknown[] = [];
    const status = { connected, integration: "github", scope: "user" };
    const client = {
      project: { slug: "acme-support" },
      getConnectionStatus: (...args: unknown[]) => {
        calls.push(["status", ...args]);
        return Promise.resolve(status);
      },
      listConnections: async function* (target: string) {
        calls.push(["connections", target]);
        yield* connections;
      },
      getIntegration: (target: string) => {
        calls.push(["catalog", target]);
        return catalogFails
          ? Promise.reject(new Error("catalog unavailable"))
          : Promise.resolve({ credential_requirement: { mode } });
      },
    } as unknown as IntegrationClient;
    return { client, calls, status, connections };
  }

  it("adds the resolved project connect command without repeating status or connections", async () => {
    const { client, calls, status, connections } = fixture();
    assertEquals(await runIntegrationOperation(options, client), {
      status,
      connections,
      next_step:
        "Connect github first: run veryfront integration connect github --project acme-support, then run this command again.",
    });
    assertEquals(calls, [["status", "github", "user"], ["connections", "github"], [
      "catalog",
      "github",
    ]]);
  });

  it("preserves project scope in the connect command", async () => {
    const { client, calls, status, connections } = fixture();
    assertEquals(await runIntegrationOperation({ ...options, scope: "project" }, client), {
      status,
      connections,
      next_step:
        "Connect github first: run veryfront integration connect github --project acme-support --scope project, then run this command again.",
    });
    assertEquals(calls, [["status", "github", "project"], ["connections", "github"], [
      "catalog",
      "github",
    ]]);
  });

  it("preserves a selected expired connection and ignores connected rows in another scope", async () => {
    const { client, status, connections } = fixture({
      connections: [connection, { id: "other", scope: "project", status: "connected" }],
    });
    const result = await runIntegrationOperation({ ...options, connectionId: "selected" }, client);
    assertEquals(result, {
      status,
      connections,
      selected_connection: connection,
      next_step:
        "Connect github first: run veryfront integration connect github --project acme-support, then run this command again.",
    });
  });

  for (const connected of [true, false]) {
    it(`omits the hint and catalog lookup when connected in scope (status=${connected})`, async () => {
      const { client, calls, status, connections } = fixture({
        connected,
        connections: [{ ...connection, status: "connected" }],
      });
      assertEquals(await runIntegrationOperation(options, client), { status, connections });
      assertEquals(calls, [["status", "github", "user"], ["connections", "github"]]);
    });
  }

  for (
    const setup of [{ mode: "project_credentials" }, { mode: "none" }, { mode: "" }, {
      catalogFails: true,
    }]
  ) {
    it(`preserves successful output when metadata is ${JSON.stringify(setup)}`, async () => {
      const { client, status, connections } = fixture(setup);
      assertEquals(await runIntegrationOperation(options, client), { status, connections });
    });
  }

  for (const scope of ["user", "project"] as const) {
    it(`names the ${scope} scope when the selected connection is outside the requested scope`, async () => {
      const { client, calls } = fixture({ connections: [{ ...connection, scope }] });
      await assertRejects(
        () =>
          runIntegrationOperation({
            ...options,
            ...(scope === "user" ? { scope: "project" as const } : {}),
            connectionId: connection.id,
          }, client),
        Error,
        `Connection selected is in ${scope} scope; add --scope ${scope}.`,
      );
      assertEquals(calls, [["status", "github", scope === "user" ? "project" : "user"], [
        "connections",
        "github",
      ]]);
    });
  }

  it("keeps invalid selected connections as errors before reading the catalog", async () => {
    const { client, calls } = fixture();
    await assertRejects(
      () => runIntegrationOperation({ ...options, connectionId: "missing" }, client),
      Error,
      "not visible in the requested scope",
    );
    assertEquals(calls, [["status", "github", "user"], ["connections", "github"]]);
  });
});

describe("tools for an unconnected integration", () => {
  const catalogTools = [
    {
      id: "slack__list_channels",
      name: "List Channels",
      description: "List channels",
      requires_write: false,
      input_schema: { type: "object" },
    },
    {
      id: "slack__send_message",
      name: "Send Message",
      description: "Send a message",
      requires_write: true,
      input_schema: { type: "object" },
    },
  ];
  // deno-lint-ignore require-yield
  async function* none() {
    return;
  }
  const options = {
    subcommand: "tools" as const,
    target: "slack",
    scope: "user" as const,
    noBrowser: false,
    timeout: 300,
  };

  it("lists the catalog tools and says how to connect when the project has no connection", async () => {
    const client = {
      listTools: none,
      listConnections: none,
      getIntegration: () =>
        Promise.resolve({
          name: "slack",
          auth: {},
          credential_requirement: { mode: "oauth_connection" },
          tools: catalogTools,
        }),
    } as unknown as IntegrationClient;

    const result = await runIntegrationOperation(options, client);

    assertEquals(result, {
      tools: [],
      connected: false,
      catalog_tools: catalogTools,
      next_step:
        "Connect slack first: run veryfront integration connect slack, then run this command again.",
    });
  });

  it("names the resolved project by slug, never by local path, in the connect hint", async () => {
    const client = {
      project: { id: "33333333-3333-4333-8333-333333333333", slug: "acme-support" },
      listTools: none,
      listConnections: none,
      getIntegration: () =>
        Promise.resolve({
          name: "slack",
          auth: {},
          credential_requirement: { mode: "oauth_connection" },
          tools: [],
        }),
    } as unknown as IntegrationClient;

    const result = await runIntegrationOperation(
      { ...options, projectDir: "/Users/someone/work/app" },
      client,
    ) as { next_step: string };

    assertEquals(
      result.next_step,
      "Connect slack first: run veryfront integration connect slack --project acme-support, then run this command again.",
    );
  });

  it("gives no connect hint for a project-credentials connector", async () => {
    const client = {
      listTools: none,
      listConnections: none,
      getIntegration: () =>
        Promise.resolve({
          name: "stripe",
          auth: { type: "api_key" },
          credential_requirement: { mode: "project_credentials" },
          tools: catalogTools,
        }),
    } as unknown as IntegrationClient;

    assertEquals(await runIntegrationOperation(options, client), { tools: [] });
  });

  for (const mode of ["none", undefined]) {
    it(`gives no connect hint for credential mode ${mode}`, async () => {
      const client = {
        listTools: none,
        listConnections: none,
        getIntegration: () =>
          Promise.resolve({ credential_requirement: { mode }, tools: catalogTools }),
      } as unknown as IntegrationClient;
      assertEquals(await runIntegrationOperation(options, client), { tools: [] });
    });
  }

  it("filters the catalog tools with --search", async () => {
    const client = {
      listTools: none,
      listConnections: none,
      getIntegration: () =>
        Promise.resolve({
          name: "slack",
          auth: {},
          credential_requirement: { mode: "oauth_connection" },
          tools: catalogTools,
        }),
    } as unknown as IntegrationClient;

    const result = await runIntegrationOperation({ ...options, search: "send" }, client) as {
      catalog_tools: unknown[];
    };

    assertEquals(result.catalog_tools, [catalogTools[1]]);
  });

  for (const kind of ["read", "write"] as const) {
    for (const search of [undefined, "slack__", "send"]) {
      it(`filters unconnected catalog tools by ${kind} and search ${search}`, async () => {
        const client = {
          listTools: none,
          listConnections: none,
          getIntegration: () =>
            Promise.resolve({
              credential_requirement: { mode: "oauth_connection" },
              tools: [
                ...catalogTools,
                { id: "slack__unknown" },
                { id: "slack__null", requires_write: null },
                { id: "slack__string", requires_write: "false" },
              ],
            }),
        } as unknown as IntegrationClient;
        const result = await runIntegrationOperation({ ...options, kind, search }, client) as {
          catalog_tools: unknown[];
        };
        assertEquals(
          result.catalog_tools,
          search === "send" && kind === "read" ? [] : [catalogTools[kind === "read" ? 0 : 1]],
        );
      });
    }
  }

  it("keeps an empty list unchanged when a connection exists", async () => {
    async function* connected() {
      yield {
        id: "11111111-1111-4111-8111-111111111111",
        integration: "slack",
        connection_generation_id: "22222222-2222-4222-8222-222222222222",
        scope: "user",
        status: "connected",
      };
    }
    let catalogReads = 0;
    const client = {
      listTools: none,
      listConnections: connected,
      getIntegration: () => {
        catalogReads++;
        return Promise.reject(new Error("unexpected catalog read"));
      },
    } as unknown as IntegrationClient;

    assertEquals(await runIntegrationOperation(options, client), { tools: [] });
    assertEquals(catalogReads, 0, "a connected integration does not read the catalog");
  });

  it("returns the tool list alone when the project has tools", async () => {
    const tool = { id: "slack__send_message", name: "Send Message" };
    async function* someTools() {
      yield tool;
    }
    let extraReads = 0;
    const client = {
      listTools: someTools,
      listConnections: () => {
        extraReads++;
        return none();
      },
      getIntegration: () => {
        extraReads++;
        return Promise.reject(new Error("unexpected catalog read"));
      },
    } as unknown as IntegrationClient;

    assertEquals(await runIntegrationOperation(options, client), { tools: [tool] });
    assertEquals(extraReads, 0, "a non-empty list makes no extra requests");
  });

  it("treats an expired connection as not connected", async () => {
    async function* expired() {
      yield {
        id: "11111111-1111-4111-8111-111111111111",
        integration: "slack",
        connection_generation_id: "22222222-2222-4222-8222-222222222222",
        scope: "user",
        status: "expired",
      };
    }
    const client = {
      listTools: none,
      listConnections: expired,
      getIntegration: () =>
        Promise.resolve({
          name: "slack",
          auth: {},
          credential_requirement: { mode: "oauth_connection" },
          tools: catalogTools,
        }),
    } as unknown as IntegrationClient;

    const result = await runIntegrationOperation(options, client) as Record<string, unknown>;

    assertEquals(result.connected, false, "an expired connection cannot run tools");
    assertEquals(result.catalog_tools, catalogTools, "the catalog tools are listed");
  });

  it("keeps the previous output when the connection or catalog lookup fails", async () => {
    const failures: Array<[string, Partial<Record<string, unknown>>]> = [
      ["connections", {
        listConnections: () => {
          throw new Error("connections unavailable");
        },
      }],
      ["catalog", {
        getIntegration: () => Promise.reject(new Error("catalog unavailable")),
      }],
    ];
    for (const [name, override] of failures) {
      const client = {
        listTools: none,
        listConnections: none,
        getIntegration: () =>
          Promise.resolve({
            name: "slack",
            auth: {},
            credential_requirement: { mode: "oauth_connection" },
            tools: [],
          }),
        ...override,
      } as unknown as IntegrationClient;

      assertEquals(
        await runIntegrationOperation(options, client),
        { tools: [] },
        `a failed ${name} lookup does not turn a successful tools call into an error`,
      );
    }
  });

  it("drops malformed catalog rows and matches --search case-insensitively", async () => {
    const client = {
      listTools: none,
      listConnections: none,
      getIntegration: () =>
        Promise.resolve({
          name: "slack",
          auth: {},
          credential_requirement: { mode: "oauth_connection" },
          tools: [null, "slack__send_message", [catalogTools[1]], ...catalogTools],
        }),
    } as unknown as IntegrationClient;

    const all = await runIntegrationOperation(options, client) as { catalog_tools: unknown[] };
    assertEquals(all.catalog_tools, catalogTools, "only object rows are listed");

    const searched = await runIntegrationOperation({ ...options, search: "SEND" }, client) as {
      catalog_tools: unknown[];
    };
    assertEquals(searched.catalog_tools, [catalogTools[1]], "search ignores letter case");
  });
});
