import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  createRemoteMCPToolSource,
  type RemoteMCPToolSourceConfig,
} from "#veryfront/tool/remote-mcp.ts";
import type { RemoteToolSource } from "#veryfront/tool/types.ts";
import {
  createTerminalRunControl,
  inheritTerminalRunControl,
  RUN_TERMINAL_TOOL_CALL_ID_HEADER,
} from "#veryfront/agent/runtime/terminal-run-control.ts";
import { bindRuntimeRemoteToolSourcesToCredentialOwner } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { INGRESS_RUN_TERMINAL_TOKEN_HEADER } from "#veryfront/security/http/ingress-credentials.ts";
import { createRunPlatformToolSource } from "./run-terminal-tool-source.ts";

/** A host-made copy of a context, which keeps its terminal associations. */
function copyContext(context: object, fields: Record<string, unknown>) {
  return inheritTerminalRunControl(context, { ...context, ...fields });
}

function recorder() {
  const calls: Array<{ headers: Headers; name: string }> = [];
  const create = (config: RemoteMCPToolSourceConfig): RemoteToolSource => ({
    id: config.id ?? "platform",
    listTools: async () => [],
    executeTool: async (name, _args, context) => {
      const headers = typeof config.headers === "function"
        ? await config.headers(context)
        : config.headers;
      calls.push({ headers: new Headers(headers), name });
      return { accepted: true };
    },
  });
  return { calls, create };
}

describe("control-plane run platform tool source", () => {
  it("keeps finalize discoverable when a sibling input exceeds the reader limit", async () => {
    const source = createRunPlatformToolSource(
      {
        endpoint: "https://api.example/mcp",
        headers: {},
        listMeta: { "veryfront/tool-names": "current" },
      },
      null,
      createRemoteMCPToolSource,
    );
    const pages: unknown[] = [];
    await withMockFetch(async (_url, init) => {
      const { id, params } = JSON.parse(String(observeFetchRequestInit(init).body));
      const meta = params?._meta;
      pages.push([meta?.["veryfront/tool-names"], meta?.["veryfront/max-tool-schema-bytes"]]);
      const bounded = meta?.["veryfront/max-tool-schema-bytes"] === 16_384;
      const inputSchema = bounded
        ? { type: "object", properties: {} }
        : { type: "object", description: "x".repeat(16_385) };
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: params?.cursor
          ? { tools: [{ name: "create_agent", description: "Create", inputSchema }] }
          : {
            tools: [{ name: "veryfront__finalize_run", description: "Finalize", inputSchema: {} }],
            nextCursor: "next",
          },
      });
    }, async () => {
      assertEquals((await source.listTools()).map((tool) => tool.name), [
        "veryfront__finalize_run",
        "create_agent",
      ]);
    });
    assertEquals(pages, [["current", 16_384], ["current", 16_384]]);
  });

  it("disposes every constituent source and shares discovery state between them", async () => {
    const configs: RemoteMCPToolSourceConfig[] = [];
    const disposed: Array<string | undefined> = [];
    const source = createRunPlatformToolSource(
      {
        id: "platform",
        endpoint: "https://api.example/mcp",
        headers: { Authorization: "Bearer t" },
      },
      { token: "test-authority", runId: "run-1" },
      (config) => {
        configs.push(config);
        return {
          id: config.id ?? "platform",
          listTools: async () => [],
          executeTool: async () => undefined,
          dispose: async (context) => {
            disposed.push(context?.runId);
          },
        };
      },
    );
    await source.dispose!({ runId: "run-1" });
    assertEquals(disposed, ["run-1", "run-1"]);
    const tokens = configs.map((config) =>
      Object.getOwnPropertySymbols(config).map((key) => Reflect.get(config, key))
    );
    assertEquals(configs.length, 2);
    assertEquals(tokens[0]!.length, 1);
    assertStrictEquals(tokens[1]![0], tokens[0]![0]);
  });

  it("names the finalize call beside its terminal credential so the API can close it", async () => {
    const { calls, create } = recorder();
    const source = createRunPlatformToolSource(
      {
        id: "platform",
        endpoint: "https://api.example/mcp",
        headers: { Authorization: "Bearer t" },
      },
      { token: "test-authority", runId: "run-1" },
      create,
    );
    await source.executeTool(
      "veryfront__finalize",
      {},
      createTerminalRunControl({ runId: "run-1", toolCallId: "call_fin" }).context,
    );
    const finalize = calls.at(-1)!;
    assertEquals(finalize.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), "test-authority");
    assertEquals(finalize.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), "call_fin");
    assertEquals(finalize.headers.get("Authorization"), "Bearer t");
    const key = finalize.headers.get("Idempotency-Key");
    assertEquals(typeof key, "string");
    assertEquals(key!.length, 64);
    await source.executeTool(
      "veryfront__finalize",
      {},
      createTerminalRunControl({ runId: "run-1", toolCallId: "call_fin" }).context,
    );
    assertEquals(calls.at(-1)!.headers.get("Idempotency-Key"), key);
    await source.executeTool(
      "veryfront__finalize",
      {},
      createTerminalRunControl({ runId: "run-1", toolCallId: "call_other" }).context,
    );
    assertEquals(calls.at(-1)!.headers.get("Idempotency-Key") === key, false);

    for (
      const [name, context] of [
        ["finalize", { runId: "run-other", toolCallId: "call_fin" }],
        ["ordinary", { runId: "run-1", toolCallId: "call_other" }],
      ] as const
    ) {
      await source.executeTool(name, {}, context);
      assertEquals(calls.at(-1)!.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), null);
    }
    for (
      const context of [
        createTerminalRunControl({ runId: "run-1" }).context,
        createTerminalRunControl({ runId: "run-1", toolCallId: "call\nfin" }).context,
      ]
    ) {
      await source.executeTool("finalize", {}, context);
      assertEquals(calls.at(-1)!.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), "test-authority");
      assertEquals(calls.at(-1)!.headers.get(RUN_TERMINAL_TOOL_CALL_ID_HEADER), null);
    }
  });
});

describe("canonical file mutation authority", () => {
  it("binds retained authority only to the trusted API mutation calls", async () => {
    const { calls, create } = recorder();
    const source = createRunPlatformToolSource(
      {
        endpoint: "https://api.example/mcp",
        headers: { Authorization: "Bearer current-attempt" },
      },
      null,
      create,
      { apiBaseUrl: "https://api.example", token: "current-writer" },
    );
    await source.listTools({});
    for (
      const name of [
        "create_file",
        "update_file",
        "move_file",
        "delete_file",
        "update_project_file_draft",
        "delete_project_file_draft",
        "publish_project_files",
      ]
    ) {
      await source.executeTool(name, {}, {});
      assertEquals(calls.at(-1)!.headers.get("X-Veryfront-Run-Event-Token"), "current-writer");
      await source.executeTool(`veryfront__${name}`, {}, {});
      assertEquals(calls.at(-1)!.headers.get("X-Veryfront-Run-Event-Token"), "current-writer");
    }
    for (
      const name of [
        "veryfront__get_file",
        "veryfront__list_files",
        "veryfront__finalize",
        "other__update_file",
        "veryfront__write_sandbox_files",
        "veryfront__create_external_storage_file",
      ]
    ) {
      await source.executeTool(name, {}, {});
      assertEquals(calls.at(-1)!.headers.get("X-Veryfront-Run-Event-Token"), null);
    }
  });

  describe("current-run project calls", () => {
    const EVENT_TOKEN = "X-Veryfront-Run-Event-Token";
    const rootContext =
      () => (createTerminalRunControl({ runId: "run-1", projectId: "project-1" }).context);
    function writerSource(
      writer: { runId?: string; projectId?: string } = {
        runId: "run-1",
        projectId: "project-1",
      },
      terminal: { token: string; runId: string } | null = {
        token: "test-authority",
        runId: "run-1",
      },
    ) {
      const { calls, create } = recorder();
      const source = createRunPlatformToolSource(
        {
          endpoint: "https://api.example/mcp",
          headers: { Authorization: "Bearer current-attempt" },
        },
        terminal,
        create,
        { apiBaseUrl: "https://api.example", token: "current-writer", ...writer },
      );
      return { calls, source };
    }

    for (const name of ["create_agent", "veryfront__create_agent"]) {
      it(`carries the current run's event authority on ${name}`, async () => {
        const { calls, source } = writerSource();
        await source.executeTool(name, {}, rootContext());
        assertEquals(calls.at(-1)!.name, name);
        assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), "current-writer");
        assertEquals(calls.at(-1)!.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
      });
    }

    it("sends no run authority without the verified current run and project", async () => {
      const { calls, source } = writerSource();
      for (
        const context of [
          undefined,
          {},
          { runId: "run-1", projectId: "project-1" },
          copyContext(rootContext(), { projectId: "project-2" }),
          copyContext(rootContext(), { projectId: undefined }),
          createTerminalRunControl({ runId: "run-2", projectId: "project-1" }).context,
        ]
      ) {
        await source.executeTool("create_agent", {}, context);
        assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), null);
      }
      for (
        const writer of [{}, { runId: "run-1" }, { projectId: "project-1" }, {
          runId: "",
          projectId: "",
        }]
      ) {
        const unbound = writerSource(writer);
        for (
          const context of [rootContext(), copyContext(rootContext(), { runId: "", projectId: "" })]
        ) {
          await unbound.source.executeTool("create_agent", {}, context);
          assertEquals(unbound.calls.at(-1)!.headers.get(EVENT_TOKEN), null);
        }
      }
    });

    it("never forwards run authority to a child or delegated run", async () => {
      const { calls, source } = writerSource();
      const root = rootContext();
      const child =
        createTerminalRunControl({ runId: "run-child", projectId: "project-1" }).context;
      const inherited = bindRuntimeRemoteToolSourcesToCredentialOwner([source], root)![0]!;
      const unowned = bindRuntimeRemoteToolSourcesToCredentialOwner([source], {
        runId: "run-1",
      })![0]!;
      for (
        const [tools, context] of [[source, child], [inherited, child], [unowned, root]] as const
      ) {
        await tools.executeTool("create_agent", {}, context);
        assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), null);
      }
      await source.executeTool("create_agent", {}, root);
      assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), "current-writer");
    });

    it("keeps run event log tools off the event authority route", async () => {
      const { calls, source } = writerSource();
      for (
        const name of [
          "append_run_events",
          "create_run_event_token",
          "create_run_heartbeat",
          "veryfront__append_run_events",
          "veryfront__create_run_event_token",
          "veryfront__create_run_heartbeat",
        ]
      ) {
        await source.executeTool(name, {}, rootContext());
        assertEquals(calls.at(-1)!.name, name);
        assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), null);
      }
    });

    it("keeps create_run and terminal calls off the event authority route", async () => {
      const { calls, source } = writerSource();
      for (const name of ["create_run", "veryfront__create_run"]) {
        await source.executeTool(name, {}, rootContext());
        assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), null);
      }
      await source.executeTool("veryfront__finalize", {}, rootContext());
      assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), null);
      assertEquals(calls.at(-1)!.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), "test-authority");
    });

    describe("with a run-bound writer and no terminal authority", () => {
      const boundWriter = { runId: "run-1", projectId: "project-1" };

      for (
        const name of [
          "finalize",
          "succeed_run",
          "fail_run",
          "veryfront__finalize",
          "veryfront__succeed_run",
          "veryfront__fail_run",
        ]
      ) {
        it(`keeps ${name} off the event authority route`, async () => {
          const { calls, source } = writerSource(boundWriter, null);
          await source.executeTool(name, {}, rootContext());
          assertEquals(calls.at(-1)!.name, name);
          assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), null);
          assertEquals(calls.at(-1)!.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
        });
      }

      for (const name of ["create_agent", "veryfront__create_agent"]) {
        it(`still carries the current run's event authority on ${name}`, async () => {
          const { calls, source } = writerSource(boundWriter, null);
          await source.executeTool(name, {}, rootContext());
          assertEquals(calls.at(-1)!.name, name);
          assertEquals(calls.at(-1)!.headers.get(EVENT_TOKEN), "current-writer");
          assertEquals(calls.at(-1)!.headers.get(INGRESS_RUN_TERMINAL_TOKEN_HEADER), null);
        });
      }
    });
  });

  it("never sends signed authority to a foreign or dynamic MCP endpoint", async () => {
    const { calls, create } = recorder();
    for (
      const endpoint of [
        "https://foreign.example/mcp",
        () => "https://api.example/mcp",
        "http://api.example/mcp",
        "https://api.example/mcp?redirect=foreign",
      ]
    ) {
      let rejected = false;
      try {
        const source = createRunPlatformToolSource({ endpoint, headers: {} }, null, create, {
          apiBaseUrl: "https://api.example",
          token: "private-writer",
        });
        await source.executeTool("veryfront__update_file", {}, {});
      } catch {
        rejected = true;
      }
      assertEquals(rejected, true);
    }
    assertEquals(calls.length, 0);
  });
});
