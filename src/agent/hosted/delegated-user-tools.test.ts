import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  registerHostedDelegatedUserCredential,
} from "./delegated-user-credential.ts";
import {
  createHostedDelegatedProjectReferenceResolver,
  createHostedDelegatedUserTools,
  HOSTED_DELEGATED_USER_TOOL_NAMES,
  type HostedDelegatedUserToolName,
} from "./delegated-user-tools.ts";

const API_URL = "https://api.veryfront.example";
const TOKEN = "vf-delegated-user-token-j1k2l3";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";
const RUN_ID = "run_root_1";
const ACCOUNT_ID = "20000000-2000-4000-8000-200000000001";
const PROJECT_ID = "10000000-1000-4000-8000-100000000005";

type Call = { url: URL; method: string; headers: Headers };

function delegatedApi(respond: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
  registerHostedDelegatedUserCredential(request, TOKEN, RUN_ID, RUN_TOKEN);
  const client = createHostedDelegatedUserApiClient(request, {
    apiBaseUrl: API_URL,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = {
        url: new URL(String(input)),
        method: String(init?.method),
        headers: new Headers(init?.headers),
      };
      calls.push(call);
      return Promise.resolve(respond(call, calls.length - 1));
    }) as typeof globalThis.fetch,
  })!;
  return { calls, client };
}

type RunnableTool = { execute: (input: unknown, context?: unknown) => unknown };

function execute(
  tools: ReturnType<typeof createHostedDelegatedUserTools>,
  name: HostedDelegatedUserToolName,
  input: unknown,
  context?: { abortSignal?: AbortSignal },
): Promise<unknown> {
  return Promise.resolve((tools[name] as RunnableTool).execute(input, context));
}

function captureConsole(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const names = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const originals = names.map((name) => console[name]);
  for (const name of names) {
    console[name] = (...args: unknown[]) => {
      output.push(args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
    };
  }
  return {
    output,
    restore: () => names.forEach((name, index) => console[name] = originals[index]!),
  };
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return [error.name, error.message, error.stack ?? "", JSON.stringify(error), String(error.cause)]
    .join("\n");
}

describe("agent/hosted/delegated-user-tools read tools", () => {
  it("offers exactly one tool per phase 1 capability", () => {
    const { client } = delegatedApi(() => Response.json({}));
    const tools = createHostedDelegatedUserTools(client);
    assertEquals(Object.keys(tools).sort(), [...HOSTED_DELEGATED_USER_TOOL_NAMES].sort());
    assertEquals(HOSTED_DELEGATED_USER_TOOL_NAMES.length, 7);
    for (const name of HOSTED_DELEGATED_USER_TOOL_NAMES) {
      assertEquals(tools[name]?.id, name);
      assert(typeof tools[name]?.description === "string" && tools[name]!.description!.length > 0);
    }
  });

  it("reads each capability from the API route the capability map allows", async () => {
    const { calls, client } = delegatedApi(() => Response.json({ data: [] }));
    const tools = createHostedDelegatedUserTools(client);
    const cases: Array<[HostedDelegatedUserToolName, unknown, string]> = [
      [
        "user_projects_search",
        { search: "Bright Mountain", access: "owned", limit: 5 },
        "/projects?search=Bright+Mountain&access=owned&limit=5",
      ],
      ["user_project_get", { project_reference: "bright-mountain" }, "/projects/bright-mountain"],
      [
        "user_runs_list",
        { status: ["running", "failed"], conversation_id: "conversation-1", cursor: "next-1" },
        "/runs?status=running&status=failed&cursor=next-1&conversation_id=conversation-1",
      ],
      [
        "user_runs_list",
        { project_reference: PROJECT_ID, sort_by: "created_at", sort_order: "desc" },
        `/projects/${PROJECT_ID}/runs?sort_by=created_at&sort_order=desc`,
      ],
      [
        "user_conversations_list",
        { project_reference: "bright-mountain", search: "invoice" },
        "/conversations?project_reference=bright-mountain&search=invoice",
      ],
      ["user_inbox_read", { source: "invitations", limit: 10 }, "/me/invitations?limit=10"],
      [
        "user_inbox_read",
        { source: "access_notifications", read: false },
        "/me/access-notifications?read=false",
      ],
      [
        "user_inbox_read",
        { source: "input_requests", account_id: ACCOUNT_ID, status: "open" },
        `/accounts/${ACCOUNT_ID}/input-requests?status=open`,
      ],
      [
        "user_inbox_read",
        { source: "input_requests", project_reference: "bright-mountain" },
        "/projects/bright-mountain/input-requests",
      ],
      [
        "user_inbox_read",
        { source: "input_requests", conversation_id: "conversation-1" },
        "/conversations/conversation-1/input-requests",
      ],
      [
        "user_inbox_read",
        { source: "input_requests", run_id: "run_2" },
        "/runs/run_2/input-requests",
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "billing_details" },
        `/accounts/${ACCOUNT_ID}/billing-details`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "subscription" },
        `/accounts/${ACCOUNT_ID}/subscription`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "add_on_prices" },
        `/accounts/${ACCOUNT_ID}/subscription/add-on-prices`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "usage", limit: 5 },
        `/accounts/${ACCOUNT_ID}/usage`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "credit_usage", preset: "30d" },
        `/accounts/${ACCOUNT_ID}/usage/credits?preset=30d`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "invoices", limit: 5 },
        `/accounts/${ACCOUNT_ID}/invoices?limit=5`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "credit_balance" },
        `/accounts/${ACCOUNT_ID}/credits/balance`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "credit_packages" },
        `/accounts/${ACCOUNT_ID}/credits/packages`,
      ],
      [
        "user_billing_read",
        { account_id: ACCOUNT_ID, section: "credit_transactions", cursor: "next-2" },
        `/accounts/${ACCOUNT_ID}/credits/transactions?cursor=next-2`,
      ],
      [
        "user_account_members_list",
        { account_id: ACCOUNT_ID, limit: 50 },
        `/accounts/${ACCOUNT_ID}/members?limit=50`,
      ],
    ];

    for (const [name, input, expected] of cases) {
      calls.length = 0;
      assertEquals(await execute(tools, name, input), { data: [] }, `${name} output`);
      assertEquals(calls.length, 1, `${name} calls`);
      assertEquals(calls[0]!.method, "GET");
      assertEquals(`${calls[0]!.url.pathname}${calls[0]!.url.search}`, expected);
      assertEquals(calls[0]!.url.origin, API_URL);
    }
  });

  it("keeps a reference inside its path segment", async () => {
    const { calls, client } = delegatedApi(() => Response.json({}));
    const tools = createHostedDelegatedUserTools(client);
    await execute(tools, "user_project_get", { project_reference: "a/b?c=d#e" });
    assertEquals(calls[0]!.url.pathname, "/projects/a%2Fb%3Fc%3Dd%23e");
    assertEquals(calls[0]!.url.search, "");

    for (const reference of ["..", ".", " padded ", "line\nbreak"]) {
      await assertRejects(
        () => execute(tools, "user_project_get", { project_reference: reference }),
        Error,
        "project_reference must be a trimmed non-empty identifier",
      );
    }
    assertEquals(calls.length, 1);
  });

  it("requires exactly one scope for input requests", async () => {
    const { calls, client } = delegatedApi(() => Response.json({}));
    const tools = createHostedDelegatedUserTools(client);
    for (
      const input of [
        { source: "input_requests" },
        { source: "input_requests", account_id: ACCOUNT_ID, run_id: "run_2" },
      ]
    ) {
      await assertRejects(
        () => execute(tools, "user_inbox_read", input),
        Error,
        "exactly one of account_id, project_reference, conversation_id or run_id",
      );
    }
    await assertRejects(
      () =>
        execute(tools, "user_runs_list", {
          project_reference: "bright-mountain",
          conversation_id: "conversation-1",
        }),
      Error,
      "conversation_id cannot be combined with project_reference",
    );
    assertEquals(calls.length, 0);
  });

  it("never puts the grant or the run token in tool output, errors or logs", async () => {
    const logs = captureConsole();
    try {
      const responses: Array<() => Response> = [
        () => Response.json({ data: [{ id: PROJECT_ID }], page_info: { next: null } }),
        () => Response.json({ error: "forbidden" }, { status: 403 }),
        () => Response.json({ error: "missing" }, { status: 404 }),
        () => Response.json({ error: "slow down" }, { status: 429 }),
        () => Response.json({ error: "broken" }, { status: 500 }),
        () => new Response("not json", { status: 200 }),
        () => new Response("x".repeat(600 * 1024), { status: 200 }),
      ];
      const seen: string[] = [];
      for (const respond of responses) {
        for (const name of HOSTED_DELEGATED_USER_TOOL_NAMES) {
          const { calls, client } = delegatedApi(() => respond());
          const tools = createHostedDelegatedUserTools(client);
          const input = name === "user_project_get"
            ? { project_reference: "bright-mountain" }
            : name === "user_inbox_read"
            ? { source: "invitations" }
            : name === "user_billing_read"
            ? { account_id: ACCOUNT_ID, section: "subscription" }
            : name === "user_account_members_list"
            ? { account_id: ACCOUNT_ID }
            : {};
          try {
            seen.push(JSON.stringify(await execute(tools, name, input)));
          } catch (error) {
            seen.push(errorText(error));
          }
          // The grant went to the API, and only there.
          assertEquals(calls[0]!.headers.get("authorization"), `Bearer ${TOKEN}`);
        }
      }
      const everything = [...seen, ...logs.output].join("\n");
      assertEquals(everything.includes(TOKEN), false);
      assertEquals(everything.includes(RUN_TOKEN), false);
      assertEquals(everything.toLowerCase().includes("bearer"), false);
      // The definitions the model sees carry no credential either.
      const { client } = delegatedApi(() => Response.json({}));
      const definitions = JSON.stringify(
        Object.values(createHostedDelegatedUserTools(client)).map((definition) => ({
          ...definition,
          execute: String((definition as RunnableTool).execute),
        })),
      );
      assertEquals(definitions.includes(TOKEN), false);
      assertEquals(definitions.includes(RUN_TOKEN), false);
    } finally {
      logs.restore();
    }
  });

  it("tells the model why a read failed without echoing the API body", async () => {
    const cases: Array<[number, string]> = [
      [401, "refused this read (401)"],
      [403, "refused this read (403)"],
      [404, "found nothing for this reference (404)"],
      [429, "rate limit was reached (429)"],
      [500, "request failed (500)"],
      [302, "request failed (302)"],
    ];
    for (const [status, message] of cases) {
      const { client } = delegatedApi((call) =>
        // A 401 is retried once after a renewal the API refuses here.
        call.url.pathname.endsWith("/renew")
          ? Response.json({}, { status: 403 })
          : new Response(JSON.stringify({ detail: "internal detail" }), {
            status,
            headers: { location: "https://elsewhere.example/" },
          })
      );
      const error = await assertRejects(
        () =>
          execute(createHostedDelegatedUserTools(client), "user_project_get", {
            project_reference: "bright-mountain",
          }),
        Error,
        message,
      );
      assertEquals(errorText(error).includes("internal detail"), false);
    }
  });

  it("stops a read when the tool call is aborted", async () => {
    const abort = new AbortController();
    const { client } = delegatedApi((call) =>
      new Promise<Response>((_resolve, reject) => {
        void call;
        abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
      })
    );
    const pending = execute(createHostedDelegatedUserTools(client), "user_projects_search", {}, {
      abortSignal: abort.signal,
    });
    abort.abort(new Error("run cancelled"));
    await assertRejects(() => pending, Error, "run cancelled");
  });
});

describe("agent/hosted/delegated-user-tools project reference resolver", () => {
  const project = { id: PROJECT_ID, slug: "bright-mountain", name: "Bright Mountain" };

  it("resolves a slug or a UUID with one audited project read", async () => {
    for (const reference of ["bright-mountain", PROJECT_ID, "Bright-Mountain"]) {
      const { calls, client } = delegatedApi(() => Response.json(project));
      const resolve = createHostedDelegatedProjectReferenceResolver(client);
      assertEquals(await resolve({ projectReference: reference }), {
        projectId: PROJECT_ID,
        projectSlug: "bright-mountain",
      });
      assertEquals(calls.map((call) => call.url.pathname), [
        `/projects/${encodeURIComponent(reference)}`,
      ]);
      assertEquals(calls[0]!.headers.get("authorization"), `Bearer ${TOKEN}`);
    }
  });

  it("resolves a project by its exact name among the person's projects", async () => {
    const { calls, client } = delegatedApi((call) => {
      if (call.url.pathname !== "/projects") return Response.json({}, { status: 404 });
      return call.url.searchParams.get("cursor") === null
        ? Response.json({
          data: [{ id: "other-1", slug: "bright-mountain-two", name: "Bright Mountain Two" }],
          page_info: { next: "page-2" },
        })
        : Response.json({ data: [project], page_info: { next: null } });
    });
    const resolve = createHostedDelegatedProjectReferenceResolver(client);
    assertEquals(await resolve({ projectReference: "bright mountain" }), {
      projectId: PROJECT_ID,
      projectSlug: "bright-mountain",
    });
    assertEquals(calls.map((call) => `${call.url.pathname}${call.url.search}`), [
      "/projects/bright%20mountain",
      "/projects?search=bright+mountain&limit=100",
      "/projects?search=bright+mountain&limit=100&cursor=page-2",
    ]);
  });

  it("refuses a name that matches no project or more than one", async () => {
    const none = delegatedApi((call) =>
      call.url.pathname === "/projects"
        ? Response.json({ data: [], page_info: { next: null } })
        : Response.json({}, { status: 404 })
    );
    await assertRejects(
      () =>
        createHostedDelegatedProjectReferenceResolver(none.client)({
          projectReference: "Bright Mountain",
        }),
      Error,
      'No project "Bright Mountain" was found',
    );

    const twice = delegatedApi((call) =>
      call.url.pathname === "/projects"
        ? Response.json({
          data: [project, { id: "other-1", slug: "bright-mountain-2", name: "bright mountain" }],
          page_info: { next: null },
        })
        : Response.json({}, { status: 404 })
    );
    await assertRejects(
      () =>
        createHostedDelegatedProjectReferenceResolver(twice.client)({
          projectReference: "Bright Mountain",
        }),
      Error,
      "More than one project is named",
    );
  });

  it("refuses an answer that names another project, and an unreadable search", async () => {
    const other = delegatedApi(() =>
      Response.json({ id: "other-1", slug: "another-project", name: "Another" })
    );
    await assertRejects(
      () =>
        createHostedDelegatedProjectReferenceResolver(other.client)({
          projectReference: "bright-mountain",
        }),
      Error,
      "did not confirm the requested project identity",
    );

    const refused = delegatedApi(() => Response.json({}, { status: 403 }));
    await assertRejects(
      () =>
        createHostedDelegatedProjectReferenceResolver(refused.client)({
          projectReference: "bright-mountain",
        }),
      Error,
      "refused this read (403)",
    );
    // A refusal is final: the resolver does not go on to search by name.
    assertEquals(refused.calls.length, 1);

    const partial = delegatedApi((call) =>
      call.url.pathname === "/projects"
        ? Response.json({ data: [project] })
        : Response.json({}, { status: 404 })
    );
    await assertRejects(
      () =>
        createHostedDelegatedProjectReferenceResolver(partial.client)({
          projectReference: "Bright Mountain",
        }),
      Error,
      "did not include its projects and next page",
    );

    for (const reference of ["", "..", " padded", "line\nbreak"]) {
      const invalid = delegatedApi(() => Response.json(project));
      await assertRejects(
        () =>
          createHostedDelegatedProjectReferenceResolver(invalid.client)({
            projectReference: reference,
          }),
        TypeError,
        "Project reference must be a trimmed non-empty bounded identifier",
      );
      assertEquals(invalid.calls.length, 0);
    }
  });
});
