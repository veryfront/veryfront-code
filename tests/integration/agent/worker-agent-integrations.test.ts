import "#veryfront/schemas/_test-setup.ts";
import { PROJECT_WORKER_RESTARTED } from "#veryfront/errors";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { markWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";
import { createToolIntegrations } from "#veryfront/agent/hosted/worker-agent-integrations.ts";
import {
  AGENT_INTEGRATION_CALL_SERVICE,
  AGENT_INTEGRATION_CANCEL_SERVICE,
  AGENT_INTEGRATION_LIST_SERVICE,
} from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";

const READ = "github__list_issues";
const RUN = { authToken: "dummy-run-token", runId: "run-1" };

interface Answer {
  result?: unknown;
  error?: { message: string; problem?: { slug: string; detail?: string } };
}

interface Services {
  sent: string[];
  call(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Answer>;
  list(payload?: Record<string, unknown>): Promise<Answer>;
  cancel(id: string): Promise<Answer>;
  /** The error of the tool call when its process stops now. */
  stop(): Promise<{ slug?: string; message?: string }>;
}

async function withServices(
  context: ToolExecutionContext,
  declared: readonly string[],
  test: (services: Services) => Promise<void>,
  listed: readonly Record<string, unknown>[] = [],
  respond: () => Response = () => Response.json({ content: [] }),
): Promise<void> {
  const sent: string[] = [];
  const fetchApi = (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (pathname.endsWith("/integration-tools")) {
      const tools = listed.map((tool) => ({ description: "", inputSchema: {}, ...tool }));
      return Promise.resolve(Response.json({ tools }));
    }
    sent.push(pathname.split("/").at(-2)!);
    return Promise.resolve(respond());
  };
  await withEnv(
    { VERYFRONT_API_URL: "https://api.example.com" },
    () =>
      withMockFetch(fetchApi, () =>
        runWithExactSourceIntegrationPolicy(
          normalizeSourceIntegrationPolicy(undefined),
          async () => {
            const { services, describeFailure } = createToolIntegrations(context, {
              toolId: "report",
              declared,
              offline: false,
            });
            const ask = async (
              service: string,
              payload: unknown,
              signal = new AbortController().signal,
            ) =>
              JSON.parse(
                await services[service]!(JSON.stringify(payload), { signal }) as string,
              ) as Answer;
            await test({
              sent,
              call: (payload, signal) =>
                ask(
                  AGENT_INTEGRATION_CALL_SERVICE,
                  { id: crypto.randomUUID(), ...payload },
                  signal,
                ),
              list: (payload) =>
                ask(AGENT_INTEGRATION_LIST_SERVICE, { id: crypto.randomUUID(), ...payload }),
              stop: async () =>
                await describeFailure(PROJECT_WORKER_RESTARTED.create()) as { slug?: string },
              cancel: (id) => ask(AGENT_INTEGRATION_CANCEL_SERVICE, { id }),
            });
          },
        )),
  );
}

const namesOf = ({ result }: Answer) =>
  (result as { tools: { name: string }[] }).tools.map(({ name }) => name);

describe("agent/hosted/worker-agent-integrations", () => {
  it("accepts a name and arguments only", async () => {
    await withServices(RUN, [READ], async ({ call, list, sent }) => {
      const input = { page: 1 };
      for (
        const payload of [
          { name: READ },
          { name: READ, input: "text" },
          { name: "x".repeat(129), input },
          { name: READ, input, runId: "run-2" },
          { name: READ, input, authToken: "other" },
          { name: READ, input, toolCallId: "call-2" },
        ]
      ) {
        assertEquals((await call(payload)).error?.problem?.detail, "Invalid integration call");
      }
      assertEquals(
        (await list({ projectId: "other" })).error?.problem?.detail,
        "Invalid integration request",
      );
      assertEquals(sent, []);
      assertEquals((await call({ name: READ, input })).error, undefined);
      assertEquals(sent, [READ]);
    });
  });

  it("names the tool and the setting when a name is not declared", async () => {
    await withServices(RUN, [READ], async ({ call, sent }) => {
      assertEquals(
        (await call({ name: "github__create_issue", input: {} })).error?.problem?.detail,
        'Tool "report" cannot call "github__create_issue". Add the name to its ' +
          "delegatedIntegrationTools setting",
      );
      assertEquals(sent, []);
    });
  });

  it("leaves the decision about approvals to the API", async () => {
    const names = ["persona__label_transaction", "mollie__create_payment", "custom-server__lookup"];
    await withServices(RUN, names, async ({ call, list, sent }) => {
      for (const name of names) assertEquals((await call({ name, input: {} })).error, undefined);
      assertEquals(sent, names);
      assertEquals(namesOf(await list()), names);
    }, names.map((name) => ({ name })));
  });

  it("sends nothing once the call or the run has ended", async () => {
    const ended = AbortSignal.abort(new Error("ended"));
    await withServices(RUN, [READ], async ({ call, sent }) => {
      assertEquals((await call({ name: READ, input: {} }, ended)).error?.message, "ended");
      assertEquals(sent, []);
    });
    await withServices({ ...RUN, signal: ended }, [READ], async ({ call, sent }) => {
      assertEquals((await call({ name: READ, input: {} })).error?.message, "ended");
      assertEquals(sent, []);
    });
  });

  it("does not send a call that was cancelled before it arrived", async () => {
    await withServices(RUN, [READ], async ({ call, cancel, sent }) => {
      const id = crypto.randomUUID();
      assertEquals((await cancel(id)).error, undefined);
      assert((await call({ id, name: READ, input: {} })).error);
      assertEquals(sent, []);
      assertEquals((await call({ name: READ, input: {} })).error, undefined);
      assertEquals(sent, [READ]);
    });
  });

  it("allows a retry after the process stops when no call was sent", async () => {
    await withServices(RUN, [READ], async ({ call, stop, sent }) => {
      const tooLarge = { text: "x".repeat(2 * 1024 * 1024) };
      assert((await call({ name: READ, input: tooLarge })).error);
      assertEquals([sent, (await stop()).slug], [[], "project-worker-restarted"]);
    });
  });

  const stopAfter = async (answer: () => Response) => {
    let stopped: { slug?: string; message?: string } = {};
    await withServices(
      RUN,
      [READ],
      async ({ call, stop, sent }) => {
        await call({ name: READ, input: {} });
        assertEquals(sent, [READ]);
        stopped = await stop();
      },
      [],
      answer,
    );
    return stopped;
  };
  const toolError = (slug: string, status: number) => () =>
    Response.json({
      isError: true,
      content: [],
      _meta: { condition: { slug, status, retryable: false } },
    });

  it("allows a retry after the process stops when the API refused the call", async () => {
    for (
      const answer of [
        () => Response.json({ detail: "no" }, { status: 403 }),
        toolError("authorization-denied", 403),
        toolError("authentication-required", 401),
      ]
    ) assertEquals((await stopAfter(answer)).slug, "project-worker-restarted");
  });

  it("allows no retry after the process stops when a call may have run", async () => {
    for (
      const answer of [
        () => Response.json({ content: [] }),
        () => Response.json({}, { status: 409 }),
        () => Response.json({}, { status: 503 }),
        () => Response.json({ isError: true, content: [] }),
        toolError("integration-provider-permission-denied", 403),
        toolError("authorization-denied", 401),
      ]
    ) {
      const { slug, message } = await stopAfter(answer);
      assertEquals([slug, message], [
        "integration-tool-call-refused",
        "The tool's process stopped after the tool sent list_issues to GitHub: the call may " +
        "have run, so it is not retried automatically",
      ]);
    }
  });

  it("fails a workflow step whose call was refused", async () => {
    const context = markWorkflowToolStepContext({ ...RUN });
    await withServices(
      context,
      [READ],
      async ({ call }) => {
        const { error } = await call({ name: READ, input: {} });
        assertEquals(error?.problem?.slug, "integration-tool-call-refused");
      },
      [],
      () => Response.json({ detail: "no" }, { status: 403 }),
    );
  });
});
