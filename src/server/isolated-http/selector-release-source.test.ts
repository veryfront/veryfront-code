import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { createHash } from "node:crypto";
import { createRecoverySourceManifest } from "#veryfront/internal-agents/recovery-source-manifest.ts";
import {
  createPinnedSelectorCheck,
  createSelectorReleaseReader,
} from "./selector-release-source.ts";

import { createAdmittedSelectorCheck, selectorObservationDigest } from "./admitted-selector.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { createRuntimeAgentDefinitionFromAgent } from "#veryfront/agent/project/agent-runtime.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const origin = "https://api.example.test";
const entrypoint = "agents/report.ts",
  source =
    'import {agent} from "veryfront/agent"; import {getEnv} from "veryfront"; export default agent({id:"reader",system:"Synthetic",model:"openai/synthetic",knowledge:getEnv("ENABLE_READ") ? "knowledge/allowed/**" : false})';
const projectId = crypto.randomUUID(), releaseId = crypto.randomUUID();
const files = [{ path: entrypoint, entityType: "function", content: source }, {
  path: "tools/file.ts",
  entityType: "function",
  content: "résumé",
}];
const manifest = createRecoverySourceManifest(files);
const wire = {
  project_id: projectId,
  release_id: releaseId,
  manifest_version: 1,
  manifest_hash: manifest.hash,
  file_count: 2,
  total_bytes: manifest.totalBytes,
  files: files.map((f) => ({
    path: f.path,
    entity_type: f.entityType,
    content: f.content,
    content_hash: digest(f.content),
    byte_size: new TextEncoder().encode(f.content).length,
    version_id: crypto.randomUUID(),
  })),
};
const pinned = {
  projectId,
  releaseId,
  entrypoint,
  manifestHash: manifest.hash,
  entrypointHash: digest(source),
};
const token = "synthetic.source.token";
const signal = new AbortController().signal;

Deno.test("selector source uses only the exact pinned release and source credential", async () => {
  const read = createSelectorReleaseReader(origin, async (url, init) => {
    assertEquals(
      String(url),
      origin + "/projects/" + projectId + "/releases/" + releaseId +
        "/source-manifest?representation=native",
    );
    assertEquals([...new Headers(init?.headers).entries()], [["authorization", "Bearer " + token]]);
    assertEquals(init?.redirect, "error");
    assertEquals(init?.cache, "no-store");
    return Response.json(wire);
  });
  assertEquals(await read(pinned, token, signal), { source, sourceSha256: digest(source) });
});

Deno.test("selector source rejects mismatched release, entrypoint, manifest and companion bytes", async () => {
  for (
    const patch of [
      { release_id: crypto.randomUUID() },
      { project_id: crypto.randomUUID() },
      { manifest_hash: "a".repeat(64) },
      { total_bytes: 0 },
      { files: [wire.files[0], { ...wire.files[1], content: "OTHER" }] },
      { files: [wire.files[0], wire.files[0]] },
    ]
  ) {
    const read = createSelectorReleaseReader(
      origin,
      async () => Response.json({ ...wire, ...patch }),
    );
    await assertRejects(
      () => read(pinned, token, signal),
      Error,
      "Selector release source unavailable",
    );
  }
  const read = createSelectorReleaseReader(origin, async () => Response.json(wire));
  for (
    const patch of [{ entrypoint: "tools/file.ts" }, { entrypoint: "missing.ts" }, {
      entrypointHash: "b".repeat(64),
    }, { manifestHash: "b".repeat(64) }]
  ) {
    await assertRejects(() => read({ ...pinned, ...patch }, token, signal));
  }
});

Deno.test("selector source fails before sending malformed credentials and unsafe destinations", async () => {
  let count = 0;
  const transport = async () => {
    count++;
    return Response.json(wire);
  };
  for (
    const base of [
      "http://api.example.test",
      origin + "/path",
      "https://user:pass@example.test",
      origin + "?url=other",
    ]
  ) {
    assertThrows(() => createSelectorReleaseReader(base, transport));
  }
  const read = createSelectorReleaseReader(origin, transport);
  for (const bad of ["", "bad\ncredential", "x".repeat(16385)]) {
    await assertRejects(() => read(pinned, bad, signal));
  }
  await assertRejects(() => read({ ...pinned, releaseId: "../latest" }, token, signal));
  await assertRejects(() => read(pinned, token, AbortSignal.abort()));
  assertEquals(count, 0);
});

Deno.test("selector source contains transport failures and cancels stalled body reads", async () => {
  for (
    const transport of [
      async () => {
        throw new Error(token);
      },
      async () => new Response(token, { status: 403 }),
      async () => new Response("bad json"),
      async () => Response.json(wire, { status: 206 }),
    ]
  ) {
    const error = await assertRejects(() =>
      createSelectorReleaseReader(origin, transport)(pinned, token, signal)
    );
    assertEquals(error instanceof Error && error.message, "Selector release source unavailable");
  }
  const controller = new AbortController();
  let cancelled = false;
  const read = createSelectorReleaseReader(origin, async () =>
    new Response(
      new ReadableStream({
        pull() {
          setTimeout(() => controller.abort(), 5);
        },
        cancel() {
          cancelled = true;
        },
      }),
    ));
  await assertRejects(() => read(pinned, token, controller.signal));
  assertEquals(cancelled, true);
});

Deno.test("pinned selector binds the installed image and the exact credential before reading", async () => {
  const { sdkRevision, image, input } = setup();
  const requests: string[] = [];
  const resolve = (changed: boolean) =>
    createPinnedSelectorCheck(origin, {
      sdkRevision,
      async resolvePins(selection) {
        assertEquals(Object.hasOwn(selection, "sourceAuthToken"), false);
        return {
          selection: changed ? { ...selection, image: image + "1" } : selection,
          sdkRevision,
          exportName: "default",
          manifestHash: manifest.hash,
          entrypointHash: digest(source),
        };
      },
    }, async (_url, init) => {
      requests.push(new Headers(init?.headers).get("authorization")!);
      return Response.json(wire);
    });
  assertThrows(() => resolve(false)(undefined));
  await assertRejects(() => resolve(true)(token)(input));
  assertEquals(requests, []);
  const createCheck = resolve(false);

  const checks = await Promise.all(
    ["first", "second"].map((runId) => createCheck(runId)({ ...input, runId })),
  );
  for (const verify of checks) assertThrows(() => verify({ id: "reader", knowledge: true }));
  assertEquals(requests.toSorted(), ["Bearer first", "Bearer second"]);
});

function setup() {
  const sdkRevision = "d".repeat(40);
  const image = "example.org/project@sha256:" + "e".repeat(64);
  const values = {
    projectId,
    environmentId: crypto.randomUUID(),
    releaseId,
    projectSlug: "example",
    environmentName: "staging",
    variables: {},
  };
  const configurationId = "configuration-" + digest(JSON.stringify(values));
  const reference = {
    version: 1,
    projectId,
    releaseId,
    environmentId: values.environmentId,
    deploymentId: crypto.randomUUID(),
    configurationId,
  };
  const input = {
    reference,
    configuration: { ...values, configurationId },
    image,
    agentEntrypoint: { path: entrypoint },
    agentId: "reader",
    runId: "first",
    signal,
    prepareDeadlineAt: Date.now() + 30000,
  };
  return { sdkRevision, image, input };
}

Deno.test("admitted selector matches independent deployment pins before source and redeems once before overrides", async () => {
  const { sdkRevision, input } = setup();
  const canonicalRunId = crypto.randomUUID();
  const terminalAuthToken = "header." +
    btoa(
      JSON.stringify({
        runId: input.runId,
        canonicalRunId,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: crypto.randomUUID(),
      }),
    ) + ".signature";
  const authority = {
    authToken: "synthetic.api",
    terminalAuthToken,
    sourceAuthToken: token,
    canonicalRunId,
    readBrokerCredential: () => Promise.resolve("synthetic.workload.token"),
  };
  const nonce = crypto.randomUUID();
  const definition = JSON.parse(
    JSON.stringify(
      await createRuntimeAgentDefinitionFromAgent(
        agent({ id: "reader", system: "Synthetic", model: "openai/synthetic", knowledge: false }),
      ),
    ),
  );
  let reads = 0, redemptions = 0, posts = 0;
  const selectorSha256 = digest('{"excludes":[],"includeAll":false,"includes":[]}');
  const signature = "a".repeat(86);
  let reply: unknown = { version: 1, selector_sha256: selectorSha256 };
  let malformed = false;
  let swapped = false;
  const lost = new AbortController();
  let fingerprint = {
    project_id: projectId,
    release_id: releaseId,
    entrypoint,
    manifest_hash: manifest.hash,
    entrypoint_hash: digest(source),
  };
  const check = createAdmittedSelectorCheck(origin, {
    sdkRevision,
    async resolvePins(selection) {
      const pins = {
        selection,
        sdkRevision,
        exportName: "default" as const,
        manifestHash: manifest.hash,
        entrypointHash: digest(source),
      };
      if (swapped) {
        Object.defineProperty(pins, "manifestHash", {
          enumerable: true,
          get() {
            if (!swapped) return manifest.hash;
            swapped = false;
            return "0".repeat(64);
          },
        });
      }
      return pins;
    },
    async sign(proof, budget) {
      if (malformed) return true as never;
      if (redemptions === 4) {
        lost.abort();
        assertEquals(budget.aborted, true);
        throw new Error("cancelled");
      }
      assertEquals(proof.challenge.nonce, nonce);
      assertEquals(proof.selection.runId, input.runId);
      assertEquals(proof.selector, { includeAll: false, includes: [], excludes: [] });
      assertEquals(JSON.stringify(proof).includes("synthetic."), false);
      redemptions++;
      assertEquals(proof.selectorSha256, selectorSha256);
      return {
        payload: JSON.stringify({
          nonce,
          binding_sha256: "f".repeat(64),
          selector_sha256: selectorSha256,
        }),
        signature,
      };
    },
  }, async (url, init) => {
    const headers = new Headers(init?.headers);
    if (String(url).endsWith("/selector-challenges")) {
      assertEquals(headers.get("authorization"), "Bearer synthetic.api");
      return Response.json({
        version: 2,
        nonce,
        binding_sha256: "f".repeat(64),
        source_fingerprint: fingerprint,
      });
    }
    if (String(url).endsWith("/selector-receipts")) {
      posts++;
      assertEquals(String(url), origin + "/runs/" + canonicalRunId + "/runtime/selector-receipts");
      assertEquals(init?.redirect, "error");
      assertEquals(headers.get("authorization"), "Bearer synthetic.api");
      assertEquals(headers.get("X-Veryfront-Run-Terminal-Token"), terminalAuthToken);
      assertEquals(
        headers.get("X-Veryfront-Managed-Executor-Broker-Credential"),
        "synthetic.workload.token",
      );
      assertEquals(JSON.parse(String(init?.body)), {
        payload: JSON.stringify({
          nonce,
          binding_sha256: "f".repeat(64),
          selector_sha256: selectorSha256,
        }),
        signature,
      });
      return Response.json(reply);
    }
    reads++;
    assertEquals(headers.get("authorization"), "Bearer " + token);
    return Response.json(wire);
  });
  const original = fingerprint;
  for (
    const patch of [
      { project_id: crypto.randomUUID() },
      { release_id: crypto.randomUUID() },
      { entrypoint: "agents/other.ts" },
      { manifest_hash: "0".repeat(64) },
      { entrypoint_hash: "1".repeat(64) },
    ]
  ) {
    fingerprint = { ...original, ...patch };
    await assertRejects(() => check(authority, input));
  }
  assertEquals(reads, 0);
  swapped = true;
  fingerprint = { ...original, manifest_hash: "0".repeat(64) };
  await assertRejects(() => check(authority, input));
  assertEquals(reads, 0);
  swapped = false;
  fingerprint = original;
  const mismatch = await check(authority, input);
  await assertRejects(() => mismatch({ ...definition, knowledge: true }));
  assertEquals(redemptions, 0);
  const verify = await check(authority, input);
  await verify(definition);
  await assertRejects(() => verify(definition));
  assertEquals(redemptions, 1);
  assertEquals(posts, 1);
  for (
    reply of [true, { version: 1, selector_sha256: digest("null") }, {
      version: 1,
      selector_sha256: selectorSha256,
      extra: true,
    }]
  ) {
    const denied = await check(authority, input);
    await assertRejects(() => denied(definition));
    await assertRejects(() => denied(definition));
  }
  assertEquals(redemptions, 4);
  assertEquals(posts, 4);
  malformed = true;
  const invalid = await check(authority, input);
  await assertRejects(() => invalid(definition));
  malformed = false;
  assertEquals(posts, 4);
  const stale = await check(authority, input);
  await assertRejects(() => stale(definition, lost.signal));
  assertEquals(lost.signal.aborted, true);
});

Deno.test("selector receipt digest distinguishes missing, denied, included and excluded paths", () => {
  assertEquals(selectorObservationDigest(null), digest("null"));
  assertEquals(
    selectorObservationDigest({ includes: [], excludes: [], includeAll: false }),
    digest('{"excludes":[],"includeAll":false,"includes":[]}'),
  );
  assertEquals(
    selectorObservationDigest({ includes: ["z", "a"], excludes: ["private/**"], includeAll: true }),
    digest('{"excludes":["private/**"],"includeAll":true,"includes":["z","a"]}'),
  );
});
