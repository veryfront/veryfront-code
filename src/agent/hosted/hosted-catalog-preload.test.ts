import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { RemoteMCPToolSourceConfig, RemoteToolSource } from "#veryfront/tool";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import { preloadHostedCatalog } from "./hosted-catalog-preload.ts";
import {
  bindHostedToolRunAuthorization,
  registerHostedTerminalCredential,
} from "./terminal-credential.ts";

const runId = "11111111-1111-4111-8111-111111111111";
const projectId = "project-1";
const apiMcpUrl = "https://api.example.test/mcp";
const server = { kind: "veryfront-api" } as const;
const scope = { projectId, runId, runIdBindsToolAuthorization: true };

const profileName = "veryfront__get_tool_access_profile";
const profileArgs = { project_reference: projectId };

function fixture(
  listTools: RemoteToolSource["listTools"],
  executeTool: RemoteToolSource["executeTool"] = (name) =>
    name === profileName
      ? Promise.resolve(null)
      : Promise.reject(new Error("unexpected execution")),
) {
  const request = {
    projectId,
    authToken: "fixture",
    durableRootRun: { runId, messageId: "message-1" },
  } as ParsedHostedChatRequest;
  registerHostedTerminalCredential(
    request,
    `header.${
      btoa(JSON.stringify({
        runId,
        canonicalRunId: runId,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: "fixture-generation",
      }))
    }.signature`,
  );
  const options = { projectId, runId, authToken: request.authToken, branchId: "branch-1" };
  bindHostedToolRunAuthorization(options, request);
  const controller = new AbortController();
  const endpoints: string[] = [];
  let releases = 0;
  const factory = (config: RemoteMCPToolSourceConfig): RemoteToolSource => ({
    id: "api",
    async listTools(context) {
      endpoints.push(
        typeof config.endpoint === "function" ? await config.endpoint(context) : config.endpoint,
      );
      return await listTools(context);
    },
    executeTool,
    dispose() {
      releases++;
      return Promise.resolve();
    },
  });
  const input: Parameters<typeof preloadHostedCatalog>[0] = {
    request,
    branchId: options.branchId,
    server,
    apiMcpUrl,
    factory,
    signal: controller.signal,
    trace: (_, operation) => operation(),
  };
  return { options, input, controller, factory, endpoints, releases: () => releases };
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("listing aborted")), { once: true });
  });
}

describe("hosted catalog preload", () => {
  it("only starts for a privately admitted project run with an API source", () => {
    const calls: string[] = [];
    const { input, endpoints } = fixture(() => Promise.resolve([]), (name) => {
      calls.push(name);
      return Promise.resolve(null);
    });
    assertEquals(preloadHostedCatalog({ ...input, request: { ...input.request } }), undefined);
    assertEquals(
      preloadHostedCatalog({ ...input, server: { kind: "veryfront-studio" } }),
      undefined,
    );
    assertEquals(preloadHostedCatalog({ ...input, server: undefined }), undefined);
    assertEquals(endpoints, []);
    assertEquals(calls, []);
  });

  it("starts both reads before handoff and consumes the profile once during listing", async () => {
    const catalog = Promise.withResolvers<[]>();
    const calls: string[] = [];
    const { input, options, factory } = fixture(() => catalog.promise, (name, args, context) => {
      calls.push(name);
      assertEquals(args, profileArgs);
      assertEquals(context?.projectId, projectId);
      assertEquals(context?.runId, runId);
      return Promise.resolve(calls.length);
    });
    const preload = preloadHostedCatalog(input)!;
    assertEquals(calls, [profileName]);
    const source =
      preload.take(options, apiMcpUrl, factory, { endpoint: apiMcpUrl }, server)!.ordinary;
    const listing = source.listTools(scope);
    assertEquals(await source.executeTool(profileName, profileArgs, scope), 1);
    catalog.resolve([]);
    await listing;
    assertEquals(await source.executeTool(profileName, profileArgs, scope), 2);
    await preload.finish();
    await source.dispose();
  });

  it("does not reuse the profile if the listing context changes scope", async () => {
    let calls = 0;
    const { input, options, factory } = fixture(
      () => Promise.resolve([]),
      () => Promise.resolve(++calls),
    );
    const preload = preloadHostedCatalog(input)!;
    const source =
      preload.take(options, apiMcpUrl, factory, { endpoint: apiMcpUrl }, server)!.ordinary;
    const context = { ...scope };
    const listing = source.listTools(context);
    context.runId = "other-run";
    assertEquals(await source.executeTool(profileName, profileArgs, context), 2);
    await listing;
    await preload.finish();
    await source.dispose();
  });

  it("drains the unused profile before releasing an abandoned source", async () => {
    let releasesAtCancellation: number | undefined;
    const { input, releases } = fixture(() => Promise.resolve([]), async (_, __, context) => {
      try {
        return await rejectOnAbort(context!.signal!);
      } finally {
        releasesAtCancellation = releases();
      }
    });
    const preload = preloadHostedCatalog(input)!;
    await preload.abandon();
    assertEquals(releasesAtCancellation, 0);
    assertEquals(releases(), 1);
  });

  it("discards a listing on a changed scope and releases the abandoned source", async () => {
    const { input, options, factory, releases } = fixture(() => Promise.resolve([]));
    const preload = preloadHostedCatalog(input)!;
    const take = () => preload.take(options, apiMcpUrl, factory, { endpoint: apiMcpUrl }, server);
    options.branchId = "changed";
    assertEquals(take(), undefined);
    options.branchId = input.branchId!;
    options.authToken = "rotated";
    assertEquals(take(), undefined);
    options.authToken = input.request.authToken;
    options.projectId = "different";
    assertEquals(take(), undefined);
    options.projectId = projectId;
    options.runId = "different";
    assertEquals(take(), undefined);
    await preload.abandon();
    assertEquals(releases(), 1);
  });

  it("releases the source once when setup fails after attachment", async () => {
    const { input, options, factory, releases } = fixture(() => Promise.resolve([]));
    const preload = preloadHostedCatalog(input)!;
    const source =
      preload.take(options, apiMcpUrl, factory, { endpoint: apiMcpUrl }, server)!.ordinary;
    await preload.abandon();
    assertEquals(releases(), 1);
    await source.dispose();
    assertEquals(releases(), 1);
  });

  it("uses the first result once, then follows the live endpoint on refresh", async () => {
    const { input, options, factory, endpoints, releases } = fixture(() => Promise.resolve([]));
    const preload = preloadHostedCatalog(input)!;
    const live = { endpoint: "https://api.example.test/projects/next/mcp" };
    const source = preload.take(options, apiMcpUrl, factory, live, server)!.ordinary;
    await source.listTools(scope);
    await preload.finish();
    assertEquals(releases(), 0);
    await source.listTools({ ...scope, projectId: "next" });
    assertEquals(endpoints, ["https://api.example.test/projects/project-1/mcp", live.endpoint]);
    await source.dispose();
    assertEquals(releases(), 1);
  });

  it("surfaces early discovery failure at assembly without retrying", async () => {
    const { input, options, factory, endpoints } = fixture(() =>
      Promise.reject(new Error("catalog failure"))
    );
    const preload = preloadHostedCatalog(input)!;
    const source =
      preload.take(options, apiMcpUrl, factory, { endpoint: apiMcpUrl }, server)!.ordinary;
    await assertRejects(() => source.listTools(scope), Error, "catalog failure");
    await preload.abandon();
    assertEquals(endpoints.length, 1);
    await source.dispose();
  });

  for (const reason of ["inbound cancellation", "steering failure"]) {
    it(`cancels the pending request on ${reason} before disposal`, async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const { input, controller, releases } = fixture((context) => {
        const signal = context!.signal!;
        started.resolve(signal);
        return rejectOnAbort(signal);
      });
      const preload = preloadHostedCatalog(input)!;
      const signal = await started.promise;
      if (reason === "inbound cancellation") {
        controller.abort();
        assert(signal.aborted);
      }
      await preload.abandon();
      assert(signal.aborted);
      assertEquals(releases(), 1);
    });
  }
});
