/**
 * `veryfront knowledge ingest` trusts the Veryfront API origin the operator
 * exported, even when it resolves to a private address (a staging API on a
 * VPN). The hosted ingest executor never runs the CLI entry, so it keeps the
 * private-address block.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __resetOperatorVeryfrontApiOriginsForTests,
  __runWithOutboundFetchTransportForTests,
  createVeryfrontApiOriginBoundOutboundFetch,
  OutboundRequestBlockedError,
} from "#veryfront/security/http/outbound-fetch.ts";
import { _resetEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { join } from "veryfront/platform/path";
import { setQuietMode } from "../../../../../../cli/utils/index.ts";
import { runWithVeryfrontCloudContextAsync } from "veryfront/provider/veryfront-cloud/cli-context";
import { createApiClient, type ResolvedConfig } from "../../../../../../cli/shared/config.ts";
import { ingestResolvedSources, runKnowledgeParser } from "#cli/commands/knowledge/command";
import { putRemoteFileFromLocal } from "#cli/commands/files/command";
import { handleKnowledgeCommand } from "../../../../../../cli/commands/knowledge/handler.ts";
import { indexKnowledgeDocument } from "../../../../../../cli/commands/knowledge/indexing.ts";
import {
  createKnowledgeCommandArgs,
  createLocalSource,
} from "../../../../../../cli/commands/knowledge/command.test-helpers.ts";

// A staging API whose DNS answer is private, as api.veryfront.org is on a VPN.
const apiUrl = "https://api.staging.example";
const envNames = [
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_KEY",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_API_TOKEN_FILE",
  "VERYFRONT_PROJECT_SLUG",
  "TENANT_PROJECT_SLUG",
  "VERYFRONT_PROJECT_ID",
  "TENANT_PROJECT_ID",
  "VERYFRONT_RUN_RESULT_PATH",
  "VERYFRONT_RUN_ID",
  "XDG_CONFIG_HOME",
] as const;

class ExitCalled extends Error {}

const fileId = "11111111-1111-4111-8111-111111111111";
const versionId = "22222222-2222-4222-8222-222222222222";

/**
 * A project API that has no files yet, accepts every write, and answers the
 * managed embedding gateway. The CLI's own API client sends through the global
 * `fetch`; the embedding call during indexing sends through the egress guard,
 * which is where the private DNS answer is checked.
 */
function privateApi() {
  const guarded: string[] = [];
  const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith(":embedContent")) {
      return Response.json({ embedding: { values: Array(768).fill(0.25) } });
    }
    if (request.method === "GET") {
      return url.pathname.endsWith("/files")
        ? Response.json({ data: [], page_info: { next: null } })
        : Response.json({ error: "not found" }, { status: 404 });
    }
    if (url.pathname.endsWith("/knowledge/ingest-source")) {
      return Response.json({ status: "absent" });
    }
    const path = decodeURIComponent(url.pathname.split("/files/")[1] ?? "");
    if (path.endsWith("/index")) {
      const { chunks, model } = await request.json() as { chunks: unknown[]; model: unknown };
      return Response.json({
        file_id: fileId,
        version_id: versionId,
        path: path.slice(0, -"/index".length),
        checksum: "acknowledged",
        indexed_chunk_count: chunks.length,
        model,
      });
    }
    return Response.json({ path, file_id: fileId, version_id: versionId });
  };
  const guardedAnswer = (input: RequestInfo | URL, init?: RequestInit) => {
    guarded.push(input instanceof Request ? input.url : String(input));
    return answer(input, init);
  };
  return {
    answer,
    guarded,
    transport: {
      fetch: guardedAnswer,
      pinnedFetch: (url: URL, _addresses: readonly string[], init?: RequestInit) =>
        guardedAnswer(url, init),
      resolveHost: () => Promise.resolve(["10.255.128.3"]),
    },
  };
}

describe("knowledge ingest trusts the operator-exported Veryfront API origin", () => {
  const previous = new Map<string, string | undefined>();
  let root = "";

  beforeEach(async () => {
    root = await makeTempDirWithOptions({ prefix: "vf-knowledge-private-api-" });
    for (const name of envNames) {
      previous.set(name, Deno.env.get(name));
      Deno.env.delete(name);
    }
    Deno.env.set("VERYFRONT_API_URL", apiUrl);
    Deno.env.set("VERYFRONT_API_TOKEN", "synthetic-token");
    Deno.env.set("VERYFRONT_RUN_RESULT_PATH", join(root, "run-result.json"));
    Deno.env.set("XDG_CONFIG_HOME", root);
    _resetEnvironmentConfig();
    __resetOperatorVeryfrontApiOriginsForTests();
    setQuietMode(true);
  });

  afterEach(async () => {
    setQuietMode(false);
    __resetOperatorVeryfrontApiOriginsForTests();
    for (const name of envNames) {
      const value = previous.get(name);
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    _resetEnvironmentConfig();
    await Deno.remove(root, { recursive: true });
  });

  it("ingests a local file into a private staging API", async () => {
    const source = join(root, "onboarding-checklist.md");
    await Deno.writeTextFile(source, "# Onboarding\n\nA short checklist.\n");
    const { answer, guarded, transport } = privateApi();

    // A failed ingest exits 1; record it instead of ending the test process.
    const exitCodes: number[] = [];
    const originalExit = Deno.exit;
    Deno.exit = ((code?: number) => {
      exitCodes.push(code ?? 0);
      throw new ExitCalled();
    }) as typeof Deno.exit;
    try {
      await withMockFetch(answer, () =>
        __runWithOutboundFetchTransportForTests(
          transport,
          () =>
            handleKnowledgeCommand({
              _: ["knowledge", "ingest", source],
              project: "alpha",
              "project-dir": root,
              "output-dir": join(root, "out"),
              json: true,
            }),
        )).catch((error) => {
          if (!(error instanceof ExitCalled)) throw error;
        });
    } finally {
      Deno.exit = originalExit;
    }

    const runResult = JSON.parse(await Deno.readTextFile(join(root, "run-result.json")));
    assertEquals(runResult.failed, []);
    assertEquals(exitCodes, []);
    assertEquals(runResult.summary.ingested_count, 1);
    assertEquals(runResult.ingested[0]?.canonicalIndex?.version_id, versionId);
    // The embedding call is the one the egress guard checks against the private answer.
    assertEquals(guarded.length > 0, true, "the private staging API must be dispatched to");
    assertEquals(guarded.every((url) => url.startsWith(`${apiUrl}/`)), true);
  });

  it("still refuses a private host other than the operator's origin", async () => {
    await handleKnowledgeCommand({ _: ["knowledge", "help"] });
    const { guarded, transport } = privateApi();

    await __runWithOutboundFetchTransportForTests(transport, () =>
      assertRejects(
        () =>
          createVeryfrontApiOriginBoundOutboundFetch("https://internal.example")(
            "https://internal.example/projects",
          ),
        OutboundRequestBlockedError,
      ));
    assertEquals(guarded, []);
  });

  it("leaves the hosted ingest executor's private-address block in place", async () => {
    // The hosted executor calls these ingest functions directly and never runs
    // the CLI entry; there VERYFRONT_API_URL names a cluster-internal service.
    const source = join(root, "onboarding-checklist.md");
    await Deno.writeTextFile(source, "# Onboarding\n\nA short checklist.\n");
    const { answer, guarded, transport } = privateApi();
    // The CLI's API client sends through the global fetch, as in the CLI.
    const client = createApiClient(
      { apiUrl, apiToken: "synthetic-token", projectSlug: "alpha" } as ResolvedConfig,
      (input, init) => fetch(input, init),
    );

    const results = await withMockFetch(
      answer,
      () =>
        __runWithOutboundFetchTransportForTests(transport, () =>
          ingestResolvedSources(
            [createLocalSource(source)],
            createKnowledgeCommandArgs({ outputDir: join(root, "out") }),
            {
              client,
              projectSlug: "alpha",
              outputDir: join(root, "out"),
              runParser: runKnowledgeParser,
              uploadKnowledgeFile: (remotePath, localPath, metadata) =>
                putRemoteFileFromLocal(
                  client,
                  "alpha",
                  remotePath,
                  localPath,
                  undefined,
                  undefined,
                  metadata,
                ),
              indexKnowledgeDocument: (input) =>
                runWithVeryfrontCloudContextAsync(
                  { apiBaseUrl: apiUrl, apiToken: "synthetic-token", projectSlug: "alpha" },
                  () => indexKnowledgeDocument(input),
                ),
            },
          )),
    );

    assertEquals(results.ingested, []);
    assertEquals(results.failed.length, 1);
    assertStringIncludes(
      results.failed[0]?.message ?? "",
      "Outbound network egress blocked for host: api.staging.example",
    );
    assertEquals(guarded, []);
  });
});
