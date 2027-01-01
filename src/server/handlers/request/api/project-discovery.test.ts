import { toolRegistry, toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { skillRegistry, skillRegistryInternal } from "#veryfront/skill/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import { clearRegistryScope } from "#veryfront/registry/project-scoped-registry-manager.ts";
import { getAgent } from "#veryfront/agent";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  runWithCacheKeyContext,
  runWithRegistryScopeNamespace,
  tryGetCacheKeyContext,
  tryGetRegistryScopeId,
} from "#veryfront/cache/cache-key-builder.ts";
import {
  getRuntimeRequestContext,
  runWithRuntimeRequestContext,
} from "#veryfront/platform/runtime-request-context.ts";
import { getProjectEnv, runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/multi-project-adapter.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import {
  runWithImmediateWorkerAdmission,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { HandlerContext } from "../../types.ts";
import {
  __setProjectDiscoveryClockForTests,
  clearProjectDiscoveryCacheForProject,
  clearProjectDiscoveryCacheForScope,
  ensureProjectDiscovery,
  ensureProjectSkills,
  PRODUCTION_DISCOVERY_ERROR_RETRY_MS,
} from "./project-discovery.ts";
import { agentRegistry } from "#veryfront/agent/composition/composition.ts";
import { getRuntimeAgentPublicMetadata } from "#veryfront/channels/control-plane.ts";
import { promptRegistry, promptRegistryInternal } from "#veryfront/prompt/registry.ts";
import { resourceRegistry } from "#veryfront/resource/registry.ts";
import { workflowRegistry, workflowRegistryInternal } from "#veryfront/workflow/registry.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import {
  __registerLogRecordEmitter,
  __resetLoggerConfigForTests,
  __resetLogRecordEmitterForTests,
  type LogEntry,
} from "#veryfront/utils/logger/logger.ts";

function createHandlerContext(
  projectDir: string,
  projectSlug: string,
  environment: "preview" | "production",
  releaseId?: string,
): HandlerContext {
  return {
    projectDir,
    projectSlug,
    releaseId,
    resolvedEnvironment: environment,
    requestContext: {
      slug: projectSlug,
      branch: "main",
      mode: environment,
      token: "",
    },
    adapter: createMockAdapter(),
    securityConfig: null,
    isLocalProject: true,
  } as HandlerContext;
}

/**
 * Capture structured log records at debug level. The empty-discovery message is
 * emitted at debug level, which the logger filters before reaching the emitter
 * unless LOG_LEVEL allows it.
 */
async function captureDebugLogEntries(run: () => Promise<void>): Promise<LogEntry[]> {
  const logEntries: LogEntry[] = [];
  const originalLogLevel = Deno.env.get("LOG_LEVEL");
  Deno.env.set("LOG_LEVEL", "DEBUG");
  __resetLoggerConfigForTests();
  __registerLogRecordEmitter((entry) => logEntries.push(entry));

  try {
    await run();
  } finally {
    __resetLogRecordEmitterForTests();
    if (originalLogLevel === undefined) {
      Deno.env.delete("LOG_LEVEL");
    } else {
      Deno.env.set("LOG_LEVEL", originalLogLevel);
    }
    __resetLoggerConfigForTests();
  }

  return logEntries;
}

function assertConfiguredSkillInfrastructure(
  tools: unknown,
): asserts tools is Record<string, unknown> {
  assertExists(tools);
  if (tools === true || typeof tools !== "object") {
    throw new Error("Expected a concrete agent tool map");
  }
  const toolMap = tools as Record<string, unknown>;
  assertEquals(toolMap.load_skill, undefined);
  assertEquals(toolMap.load_skill_reference, undefined);
  assertEquals(toolMap.execute_skill_script, undefined);
  assertEquals(typeof toolMap.veryfront__load_skill, "object");
  assertEquals(typeof toolMap.veryfront__load_skill_reference, "object");
  assertEquals(typeof toolMap.veryfront__execute_skill_script, "object");
}

async function writeAgentFile(
  ctx: HandlerContext,
  agentId: string,
  systemPrompt: string,
): Promise<void> {
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/${agentId}.ts`,
    [
      'import { agent } from "veryfront/agent";',
      "",
      "export default agent({",
      `  id: "${agentId}",`,
      `  system: "${systemPrompt}",`,
      "});",
      "",
    ].join("\n"),
  );
}

async function writeSkillFile(
  ctx: HandlerContext,
  skillId: string,
): Promise<void> {
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/skills/${skillId}/SKILL.md`,
    [
      "---",
      `name: ${skillId}`,
      `description: ${skillId} fixture`,
      "---",
      `Use the ${skillId} fixture.`,
      "",
    ].join("\n"),
  );
}

/**
 * A preview context for one adapter generation. The test settles its source
 * fingerprint, and the context counts its directory enumerations.
 */
function createFallbackGeneration(projectDir: string, projectSlug: string, version: number) {
  const ctx = createHandlerContext(projectDir, projectSlug, "preview");
  const fingerprintStarted = Promise.withResolvers<void>();
  const fingerprint = Promise.withResolvers<string | undefined>();
  ctx.adapter.fs.getSourceSnapshotVersion = () => version;
  ctx.adapter.fs.getSourceSnapshotFingerprint = () => {
    fingerprintStarted.resolve();
    return fingerprint.promise;
  };
  const readDir = ctx.adapter.fs.readDir.bind(ctx.adapter.fs);
  let enumerationCount = 0;
  ctx.adapter.fs.readDir = async function* (path) {
    enumerationCount++;
    yield* readDir(path);
  };
  return {
    ctx,
    fingerprintStarted: fingerprintStarted.promise,
    fingerprint,
    enumerationCount: () => enumerationCount,
  };
}

/** Pause the next discovery of a context, then fail it hard on release. */
function failNextDiscoveryOnRelease(ctx: HandlerContext, message: string) {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const exists = ctx.adapter.fs.exists.bind(ctx.adapter.fs);
  let armed = true;
  ctx.adapter.fs.exists = async (path: string) => {
    if (armed && path === `${ctx.projectDir}/skills`) {
      armed = false;
      started.resolve();
      await released.promise;
      throw new Error(message);
    }
    return await exists(path);
  };
  return { started: started.promise, release: () => released.resolve() };
}

function outcomeOf<T>(
  promise: Promise<T>,
): Promise<{ value: T; error: undefined } | { value: undefined; error: unknown }> {
  return promise.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe(
  "server/handlers/request/api/project-discovery",
  () => {
    it("fails closed for remote discovery before reading or evaluating project modules", async () => {
      const ctx = createHandlerContext("/project", "remote", "preview");
      ctx.isLocalProject = false;
      ctx.prepareHostedConfigContext = () => Promise.reject(new Error("must not be called"));
      const marker = "__vf_remote_discovery_host_marker__";
      delete (globalThis as Record<string, unknown>)[marker];
      await ctx.adapter.fs.writeFile(
        "/project/tools/untrusted.ts",
        `globalThis.${marker} = Deno.env.get("VERYFRONT_API_TOKEN"); export default {};`,
      );
      let reads = 0;
      const readFile = ctx.adapter.fs.readFile.bind(ctx.adapter.fs);
      ctx.adapter.fs.readFile = (path) => {
        reads++;
        return readFile(path);
      };

      await assertRejects(
        () => ensureProjectDiscovery(ctx),
        Error,
        "isolated project runtime",
      );
      assertEquals(reads, 0);
      assertEquals((globalThis as Record<string, unknown>)[marker], undefined);
    });

    it("discovers primitives in a shared runtime once the host grants execution", async () => {
      // Regression: agent chat 500'd on every hosted project
      // with agents/*.ts because this guard ignored the host-execution
      // capability that the rest of the execution surfaces already honor.
      const ctx = createHandlerContext("/granted-project", "granted", "preview");
      ctx.isLocalProject = false;
      // Present marks a shared multi-project runtime, as veryfront-server is.
      // Rejecting also asserts discovery never invokes it on the granted path.
      ctx.prepareHostedConfigContext = () => Promise.reject(new Error("must not be called"));
      ctx.allowHostProjectCodeExecution = true;
      await ctx.adapter.fs.writeFile(
        "/granted-project/tools/granted.ts",
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "granted_tool",',
          '  description: "Discovered only when host execution is granted.",',
          "  inputSchema: defineSchema((v) => v.object({}))(),",
          "  execute: async () => ({ ok: true }),",
          "});",
          "",
        ].join("\n"),
      );

      let reads = 0;
      const readFile = ctx.adapter.fs.readFile.bind(ctx.adapter.fs);
      ctx.adapter.fs.readFile = (path) => {
        reads++;
        return readFile(path);
      };

      const result = await ensureProjectDiscovery(ctx);

      assertExists(result, "discovery must return a result instead of throwing");
      assertEquals(
        reads > 0,
        true,
        "an operator-granted shared executor must actually read project source",
      );
      // `reads > 0` alone is satisfied by any incidental probe, so pin the
      // primitive itself: discovery must have found the granted project's tool.
      assertEquals(
        result.tools.has("granted_tool"),
        true,
        `granted discovery must surface the project tool, got ${
          JSON.stringify([...result.tools.keys()])
        }`,
      );
    });

    afterAll(async () => {
      await stopEsbuild();
    });

    it("re-runs preview discovery after source changes", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext("/preview-project", "preview-project", "preview");
      const agentId = "preview-agent";

      await writeAgentFile(ctx, agentId, "FIRST");
      await ensureProjectDiscovery(ctx);

      const firstAgent = getAgent(agentId);
      assertExists(firstAgent);
      assertEquals(firstAgent.config.system, "FIRST");

      await writeAgentFile(ctx, agentId, "SECOND");
      await ensureProjectDiscovery(ctx);

      const updatedAgent = getAgent(agentId);
      assertExists(updatedAgent);
      assertEquals(updatedAgent.config.system, "SECOND");
    });

    it("drops prompts, resources and workflows deleted from a running preview on rediscovery", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      promptRegistryInternal.clearAll();
      resourceRegistry.clearAll();
      workflowRegistryInternal.clearAll();

      try {
        const ctx = createHandlerContext("/deleted-prompt", "deleted-prompt", "preview");
        const agentPath = `${ctx.projectDir}/agents/starter-agent.ts`;
        const promptPath = (id: string) => `${ctx.projectDir}/prompts/${id}.ts`;
        const resourcePath = (id: string) => `${ctx.projectDir}/resources/${id}.ts`;
        const workflowPath = (id: string) => `${ctx.projectDir}/workflows/${id}.ts`;
        const promptSource = (suggestion: string) =>
          [
            'import { prompt } from "veryfront/prompt";',
            "",
            "export default prompt({",
            '  description: "Starter",',
            '  content: "Body",',
            `  suggestion: "${suggestion}",`,
            "});",
            "",
          ].join("\n");
        const resourceSource = (pattern: string) =>
          [
            'import { defineSchema } from "veryfront/schemas";',
            'import { resource } from "veryfront/resource";',
            "",
            "export default resource({",
            `  pattern: "${pattern}",`,
            '  description: "Doc",',
            "  paramsSchema: defineSchema((v) => v.object({}))(),",
            "  load: () => ({ ok: true }),",
            "});",
            "",
          ].join("\n");
        const workflowSource = (id: string) =>
          [
            'import { step, workflow } from "veryfront/workflow";',
            "",
            "export default workflow({",
            `  id: "${id}",`,
            '  steps: [step("a", { tool: "noop" })],',
            "});",
            "",
          ].join("\n");
        await ctx.adapter.fs.writeFile(
          agentPath,
          [
            'import { agent } from "veryfront/agent";',
            "",
            "export default agent({",
            '  id: "starter-agent",',
            '  system: "Starters",',
            '  suggestions: [{ type: "prompt", id: "kept" }, { type: "prompt", id: "removed" }],',
            "});",
            "",
          ].join("\n"),
        );
        await ctx.adapter.fs.writeFile(promptPath("kept"), promptSource("Keep me"));
        await ctx.adapter.fs.writeFile(promptPath("removed"), promptSource("Remove me"));
        await ctx.adapter.fs.writeFile(resourcePath("kept"), resourceSource("/kept"));
        await ctx.adapter.fs.writeFile(resourcePath("removed"), resourceSource("/removed"));
        await ctx.adapter.fs.writeFile(workflowPath("kept"), workflowSource("kept-flow"));
        await ctx.adapter.fs.writeFile(workflowPath("removed"), workflowSource("removed-flow"));

        const starterIds = async () => {
          const agent = getAgent("starter-agent");
          assertExists(agent);
          const metadata = await getRuntimeAgentPublicMetadata("starter-agent", agent);
          return metadata.suggestions?.suggestions.map((suggestion) =>
            "id" in suggestion ? suggestion.id : undefined
          );
        };

        const discovered = await ensureProjectDiscovery(ctx);
        assertEquals(discovered.errors, []);
        assertEquals(promptRegistry.getAllIds().sort(), ["kept", "removed"]);
        assertEquals(resourceRegistry.getAllIds().sort(), ["kept", "removed"]);
        assertEquals(workflowRegistry.getAllIds().sort(), ["kept-flow", "removed-flow"]);
        assertEquals(await starterIds(), ["kept", "removed"]);

        await ctx.adapter.fs.remove(promptPath("removed"));
        await ctx.adapter.fs.remove(resourcePath("removed"));
        await ctx.adapter.fs.remove(workflowPath("removed"));
        const rediscovered = await ensureProjectDiscovery(ctx);

        assertEquals([...rediscovered.prompts.keys()], ["kept"]);
        assertEquals(promptRegistry.getAllIds(), ["kept"]);
        assertEquals(resourceRegistry.getAllIds(), ["kept"]);
        assertEquals(workflowRegistry.getAllIds(), ["kept-flow"]);
        assertEquals(await starterIds(), ["kept"]);
      } finally {
        promptRegistryInternal.clearAll();
        resourceRegistry.clearAll();
        workflowRegistryInternal.clearAll();
      }
    });

    it("reuses unchanged preview primitive modules across requests", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/preview-module-cache-project",
        "preview-module-cache-project",
        "preview",
      );
      const counterKey = "__veryfrontPreviewDiscoveryImportCount";
      const globals = globalThis as typeof globalThis & Record<string, unknown>;
      delete globals[counterKey];

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tools/counter.ts`,
        [
          'import { defineSchema } from "veryfront/schemas";',
          'import { tool } from "veryfront/tool";',
          "",
          `const counterKey = "${counterKey}";`,
          "const globals = globalThis as typeof globalThis & Record<string, unknown>;",
          "globals[counterKey] = Number(globals[counterKey] ?? 0) + 1;",
          "",
          "export default tool({",
          '  id: "counter",',
          '  description: "Count module evaluations.",',
          "  inputSchema: defineSchema((v) => v.object({}))(),",
          "  execute: async () => ({ count: globals[counterKey] }),",
          "});",
          "",
        ].join("\n"),
      );

      try {
        await ensureProjectDiscovery(ctx);
        await ensureProjectDiscovery(ctx);

        assertEquals(globals[counterKey], 1);
      } finally {
        delete globals[counterKey];
      }
    });

    it("does not reuse API-backed modules across projects", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const firstCtx = createHandlerContext("/runtime/first", "first-project", "preview");
      const secondCtx = createHandlerContext("/runtime/second", "second-project", "preview");
      firstCtx.projectId = "first-project-id";
      secondCtx.projectId = "second-project-id";
      firstCtx.config = { fs: { type: "veryfront-api" } } as HandlerContext["config"];
      secondCtx.config = { fs: { type: "veryfront-api" } } as HandlerContext["config"];

      const counterKey = "__veryfrontCrossProjectDiscoveryImportCount";
      const globals = globalThis as typeof globalThis & Record<string, unknown>;
      delete globals[counterKey];
      const toolSource = [
        'import { defineSchema } from "veryfront/schemas";',
        'import { tool } from "veryfront/tool";',
        "",
        `const counterKey = "${counterKey}";`,
        "const globals = globalThis as typeof globalThis & Record<string, unknown>;",
        "globals[counterKey] = Number(globals[counterKey] ?? 0) + 1;",
        "",
        "export default tool({",
        '  id: "counter",',
        '  description: "Count module evaluations.",',
        "  inputSchema: defineSchema((v) => v.object({}))(),",
        "  execute: async () => ({ count: globals[counterKey] }),",
        "});",
        "",
      ].join("\n");

      await firstCtx.adapter.fs.writeFile("tools/counter.ts", toolSource);
      await secondCtx.adapter.fs.writeFile("tools/counter.ts", toolSource);

      try {
        await ensureProjectDiscovery(firstCtx);
        await ensureProjectDiscovery(secondCtx);

        assertEquals(globals[counterKey], 2);
      } finally {
        delete globals[counterKey];
      }
    });

    it("invalidates extensionless import resolution after a source snapshot change", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/runtime/resolution",
        "resolution-project",
        "preview",
      );
      ctx.projectId = "resolution-project-id";
      ctx.config = { fs: { type: "veryfront-api" } } as HandlerContext["config"];
      let sourceSnapshotVersion = 1;
      (
        ctx.adapter.fs as typeof ctx.adapter.fs & {
          getSourceSnapshotVersion: () => number;
        }
      ).getSourceSnapshotVersion = () => sourceSnapshotVersion;
      const resolvedConfigBase = "tools/config";

      await ctx.adapter.fs.writeFile(
        "tools/resolution.ts",
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          'import { description } from "./config";',
          "",
          "export default tool({",
          '  id: "resolution_tool",',
          "  description,",
          "  inputSchema: defineSchema((v) => v.object({}))(),",
          "  execute: async () => ({}),",
          "});",
          "",
        ].join("\n"),
      );
      await ctx.adapter.fs.writeFile(
        `${resolvedConfigBase}.tsx`,
        'export const description = "TSX candidate";\n',
      );

      const first = await ensureProjectDiscovery(ctx);
      assertEquals(first.tools.get("resolution_tool")?.description, "TSX candidate");

      await ctx.adapter.fs.writeFile(
        `${resolvedConfigBase}.ts`,
        'export const description = "TypeScript candidate";\n',
      );
      sourceSnapshotVersion++;

      const second = await ensureProjectDiscovery(ctx);
      assertEquals(second.tools.get("resolution_tool")?.description, "TypeScript candidate");
    });

    it("reuses completed discovery across fresh adapters with identical snapshots", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const createSnapshotContext = async (
        version: number,
        fingerprint: string | undefined,
      ) => {
        const ctx = createHandlerContext(
          "/identical-preview-snapshots",
          "identical-preview-snapshots",
          "preview",
        );
        const fs = ctx.adapter.fs as typeof ctx.adapter.fs & {
          getSourceSnapshotVersion: () => number;
          getSourceSnapshotFingerprint: () => Promise<string | undefined>;
        };
        fs.getSourceSnapshotVersion = () => version;
        fs.getSourceSnapshotFingerprint = () => Promise.resolve(fingerprint);
        const readDir = fs.readDir.bind(fs);
        let directoryEnumerationCount = 0;
        fs.readDir = async function* (path) {
          directoryEnumerationCount++;
          yield* readDir(path);
        };
        await writeAgentFile(ctx, "snapshot-agent", "UNCHANGED");
        return { ctx, directoryEnumerationCount: () => directoryEnumerationCount };
      };

      const initial = await createSnapshotContext(1, "same-content-fingerprint");
      const firstDiscovery = await ensureProjectDiscovery(initial.ctx);
      const firstAgent = getAgent("snapshot-agent");
      assertExists(firstAgent);

      // A new credential-scoped adapter can observe the same bytes under a
      // different process-local generation. It must reuse the completed
      // discovery without enumerating the project again.
      const identical = await createSnapshotContext(2, "same-content-fingerprint");
      assertStrictEquals(await ensureProjectDiscovery(identical.ctx), firstDiscovery);
      assertEquals(identical.directoryEnumerationCount(), 0);
      assertStrictEquals(getAgent("snapshot-agent"), firstAgent);

      // Changed content must get a fresh compilation namespace, even if the
      // entry itself is unchanged (a new resolution candidate can matter).
      const changedSnapshot = await createSnapshotContext(3, "changed-content-fingerprint");
      await ensureProjectDiscovery(changedSnapshot.ctx);
      assertEquals(changedSnapshot.directoryEnumerationCount() > 0, true);
      const changed = getAgent("snapshot-agent");
      assertExists(changed);
      assertNotStrictEquals(changed, firstAgent);

      // An unavailable fingerprint must retain the generation-based fallback.
      const unavailableFingerprint = await createSnapshotContext(4, undefined);
      await ensureProjectDiscovery(unavailableFingerprint.ctx);
      assertEquals(unavailableFingerprint.directoryEnumerationCount() > 0, true);
      assertNotStrictEquals(getAgent("snapshot-agent"), changed);
    });

    it("does not reuse a discovery retired while a fresh fingerprint is pending", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "retired-fingerprint-discovery";
      const initial = createHandlerContext("/retired-fingerprint", projectSlug, "preview");
      initial.adapter.fs.getSourceSnapshotVersion = () => 1;
      initial.adapter.fs.getSourceSnapshotFingerprint = () => Promise.resolve("stable-fingerprint");
      await writeAgentFile(initial, "retired-agent", "UNCHANGED");
      const retired = await ensureProjectDiscovery(initial);

      const fingerprintStarted = Promise.withResolvers<void>();
      const fingerprint = Promise.withResolvers<string | undefined>();
      const fresh = createHandlerContext("/retired-fingerprint", projectSlug, "preview");
      fresh.adapter.fs.getSourceSnapshotVersion = () => 2;
      fresh.adapter.fs.getSourceSnapshotFingerprint = () => {
        fingerprintStarted.resolve();
        return fingerprint.promise;
      };
      await writeAgentFile(fresh, "retired-agent", "UNCHANGED");
      const readDir = fresh.adapter.fs.readDir.bind(fresh.adapter.fs);
      let directoryEnumerationCount = 0;
      fresh.adapter.fs.readDir = async function* (path) {
        directoryEnumerationCount++;
        yield* readDir(path);
      };

      const pending = ensureProjectDiscovery(fresh);
      await fingerprintStarted.promise;
      clearProjectDiscoveryCacheForScope(`${projectSlug}:preview:main`);
      fingerprint.resolve("stable-fingerprint");

      await assertRejects(
        () => pending,
        Error,
        "Primitive discovery cache changed while the source fingerprint was computed",
      );
      const rebuilt = await ensureProjectDiscovery(fresh);
      assertNotStrictEquals(rebuilt, retired);
      assertEquals(directoryEnumerationCount > 0, true);
    });

    it("does not overwrite a newer discovery after a deferred fingerprint", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "replaced-fingerprint-discovery";
      const initial = createHandlerContext("/replaced-fingerprint", projectSlug, "preview");
      initial.adapter.fs.getSourceSnapshotVersion = () => 1;
      initial.adapter.fs.getSourceSnapshotFingerprint = () =>
        Promise.resolve("initial-fingerprint");
      await writeAgentFile(initial, "replaced-agent", "INITIAL");
      await ensureProjectDiscovery(initial);

      const fingerprintStarted = Promise.withResolvers<void>();
      const fingerprint = Promise.withResolvers<string | undefined>();
      const stale = createHandlerContext("/replaced-fingerprint", projectSlug, "preview");
      stale.adapter.fs.getSourceSnapshotVersion = () => 2;
      stale.adapter.fs.getSourceSnapshotFingerprint = () => {
        fingerprintStarted.resolve();
        return fingerprint.promise;
      };
      await writeAgentFile(stale, "replaced-agent", "STALE");
      const staleReadDir = stale.adapter.fs.readDir.bind(stale.adapter.fs);
      let staleEnumerationCount = 0;
      stale.adapter.fs.readDir = async function* (path) {
        staleEnumerationCount++;
        yield* staleReadDir(path);
      };

      const pending = ensureProjectDiscovery(stale);
      await fingerprintStarted.promise;
      clearProjectDiscoveryCacheForScope(`${projectSlug}:preview:main`);
      const current = createHandlerContext("/replaced-fingerprint", projectSlug, "preview");
      current.adapter.fs.getSourceSnapshotVersion = () => 3;
      current.adapter.fs.getSourceSnapshotFingerprint = () =>
        Promise.resolve("current-fingerprint");
      await writeAgentFile(current, "replaced-agent", "CURRENT");
      const currentDiscovery = await ensureProjectDiscovery(current);
      fingerprint.resolve("stale-fingerprint");

      await assertRejects(
        () => pending,
        Error,
        "Primitive discovery cache changed while the source fingerprint was computed",
      );
      assertEquals(staleEnumerationCount, 0);
      assertStrictEquals(await ensureProjectDiscovery(current), currentDiscovery);
      assertEquals(getAgent("replaced-agent")?.config.system, "CURRENT");
    });

    it("joins an in-flight fresh adapter with the same fingerprint", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "concurrent-fingerprint-discovery";
      const first = createHandlerContext("/concurrent-fingerprint", projectSlug, "preview");
      const second = createHandlerContext("/concurrent-fingerprint", projectSlug, "preview");
      first.adapter.fs.getSourceSnapshotVersion = () => 1;
      second.adapter.fs.getSourceSnapshotVersion = () => 2;
      first.adapter.fs.getSourceSnapshotFingerprint = () => Promise.resolve("shared-fingerprint");
      second.adapter.fs.getSourceSnapshotFingerprint = () => Promise.resolve("shared-fingerprint");
      await writeAgentFile(first, "concurrent-agent", "UNCHANGED");
      await writeAgentFile(second, "concurrent-agent", "UNCHANGED");

      const firstEnumerationStarted = Promise.withResolvers<void>();
      const resumeFirstEnumeration = Promise.withResolvers<void>();
      const firstReadDir = first.adapter.fs.readDir.bind(first.adapter.fs);
      let pauseFirstEnumeration = true;
      first.adapter.fs.readDir = async function* (path) {
        if (pauseFirstEnumeration) {
          pauseFirstEnumeration = false;
          firstEnumerationStarted.resolve();
          await resumeFirstEnumeration.promise;
        }
        yield* firstReadDir(path);
      };
      const secondReadDir = second.adapter.fs.readDir.bind(second.adapter.fs);
      let secondEnumerationCount = 0;
      second.adapter.fs.readDir = async function* (path) {
        secondEnumerationCount++;
        yield* secondReadDir(path);
      };

      const firstDiscovery = ensureProjectDiscovery(first);
      await firstEnumerationStarted.promise;
      try {
        await assertRejects(
          () => runWithImmediateWorkerAdmission(() => ensureProjectDiscovery(second)),
          WorkerPoolLimitError,
          "Project discovery is already in progress",
        );
      } catch (error) {
        resumeFirstEnumeration.resolve();
        await firstDiscovery;
        throw error;
      }
      const secondDiscovery = ensureProjectDiscovery(second);
      resumeFirstEnumeration.resolve();

      assertStrictEquals(await secondDiscovery, await firstDiscovery);
      assertStrictEquals(
        await runWithImmediateWorkerAdmission(() => ensureProjectDiscovery(second)),
        await firstDiscovery,
      );
      assertEquals(secondEnumerationCount, 0);
    });

    it("deduplicates in-flight discovery when snapshot identity hooks are absent", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "legacy-in-flight-discovery";
      const first = createHandlerContext("/legacy-in-flight", projectSlug, "preview");
      const second = createHandlerContext("/legacy-in-flight", projectSlug, "preview");
      await writeAgentFile(first, "legacy-agent", "UNCHANGED");
      await writeAgentFile(second, "legacy-agent", "UNCHANGED");

      const firstEnumerationStarted = Promise.withResolvers<void>();
      const resumeFirstEnumeration = Promise.withResolvers<void>();
      const firstReadDir = first.adapter.fs.readDir.bind(first.adapter.fs);
      let pauseFirstEnumeration = true;
      first.adapter.fs.readDir = async function* (path) {
        if (pauseFirstEnumeration) {
          pauseFirstEnumeration = false;
          firstEnumerationStarted.resolve();
          await resumeFirstEnumeration.promise;
        }
        yield* firstReadDir(path);
      };
      const secondReadDir = second.adapter.fs.readDir.bind(second.adapter.fs);
      let secondEnumerationCount = 0;
      second.adapter.fs.readDir = async function* (path) {
        secondEnumerationCount++;
        yield* secondReadDir(path);
      };

      const firstDiscovery = ensureProjectDiscovery(first);
      const secondDiscovery = ensureProjectDiscovery(second);
      const secondOutcome = secondDiscovery.then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
      await firstEnumerationStarted.promise;
      resumeFirstEnumeration.resolve();

      const firstResult = await firstDiscovery;
      const outcome = await secondOutcome;
      if (outcome.error) throw outcome.error;
      assertStrictEquals(outcome.value, firstResult);
      assertEquals(secondEnumerationCount, 0);
    });

    it("serializes concurrent fresh adapters when fingerprints are unavailable", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "concurrent-fallback-discovery";
      const first = createHandlerContext("/concurrent-fallback", projectSlug, "preview");
      const second = createHandlerContext("/concurrent-fallback", projectSlug, "preview");
      first.adapter.fs.getSourceSnapshotVersion = () => 1;
      second.adapter.fs.getSourceSnapshotVersion = () => 2;
      const firstFingerprintStarted = Promise.withResolvers<void>();
      const secondFingerprintStarted = Promise.withResolvers<void>();
      const firstFingerprint = Promise.withResolvers<string | undefined>();
      const secondFingerprint = Promise.withResolvers<string | undefined>();
      first.adapter.fs.getSourceSnapshotFingerprint = () => {
        firstFingerprintStarted.resolve();
        return firstFingerprint.promise;
      };
      second.adapter.fs.getSourceSnapshotFingerprint = () => {
        secondFingerprintStarted.resolve();
        return secondFingerprint.promise;
      };
      await writeAgentFile(first, "fallback-agent", "FIRST");
      await writeAgentFile(second, "fallback-agent", "SECOND");

      const firstEnumerationStarted = Promise.withResolvers<void>();
      const resumeFirstEnumeration = Promise.withResolvers<void>();
      const firstReadDir = first.adapter.fs.readDir.bind(first.adapter.fs);
      let pauseFirstEnumeration = true;
      let firstEnumerationCount = 0;
      first.adapter.fs.readDir = async function* (path) {
        firstEnumerationCount++;
        if (pauseFirstEnumeration) {
          pauseFirstEnumeration = false;
          firstEnumerationStarted.resolve();
          await resumeFirstEnumeration.promise;
        }
        yield* firstReadDir(path);
      };
      const secondReadDir = second.adapter.fs.readDir.bind(second.adapter.fs);
      let secondEnumerationCount = 0;
      second.adapter.fs.readDir = async function* (path) {
        secondEnumerationCount++;
        yield* secondReadDir(path);
      };

      const firstDiscovery = ensureProjectDiscovery(first);
      const secondDiscovery = ensureProjectDiscovery(second);
      const secondOutcome = secondDiscovery.then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
      await Promise.all([firstFingerprintStarted.promise, secondFingerprintStarted.promise]);
      firstFingerprint.resolve(undefined);
      await firstEnumerationStarted.promise;
      secondFingerprint.resolve(undefined);
      await Promise.resolve();
      assertEquals(secondEnumerationCount, 0);
      resumeFirstEnumeration.resolve();

      const firstResult = await firstDiscovery;
      const outcome = await secondOutcome;
      if (outcome.error) throw outcome.error;
      assertNotStrictEquals(outcome.value, firstResult);
      assertEquals(firstEnumerationCount > 0, true);
      assertEquals(secondEnumerationCount > 0, true);
      assertStrictEquals(await ensureProjectDiscovery(second), outcome.value);
    });

    for (const phase of ["fingerprint", "owner-wait"]) {
      it(`rebuilds after partial fallback cleanup during ${phase}`, async () => {
        agentRegistry.clearAll();
        toolRegistryInternal.clearAll();
        const projectSlug = `partial-fallback-discovery-${phase}`;
        const first = createHandlerContext("/partial-fallback", projectSlug, "preview");
        const second = createHandlerContext("/partial-fallback", projectSlug, "preview");
        first.adapter.fs.getSourceSnapshotVersion = () => 1;
        second.adapter.fs.getSourceSnapshotVersion = () => 2;
        const firstFingerprintStarted = Promise.withResolvers<void>();
        const secondFingerprintStarted = Promise.withResolvers<void>();
        const firstFingerprint = Promise.withResolvers<string | undefined>();
        const secondFingerprint = Promise.withResolvers<string | undefined>();
        first.adapter.fs.getSourceSnapshotFingerprint = () => {
          firstFingerprintStarted.resolve();
          return firstFingerprint.promise;
        };
        second.adapter.fs.getSourceSnapshotFingerprint = () => {
          secondFingerprintStarted.resolve();
          return secondFingerprint.promise;
        };
        await first.adapter.fs.writeFile(
          `${first.projectDir}/tools/broken-tool.ts`,
          'throw new Error("partial fallback failure");\n',
        );
        await writeAgentFile(second, "recovered-fallback-agent", "RECOVERED");

        const firstEnumerationStarted = Promise.withResolvers<void>();
        const resumeFirstEnumeration = Promise.withResolvers<void>();
        const firstReadDir = first.adapter.fs.readDir.bind(first.adapter.fs);
        let pauseFirstEnumeration = true;
        first.adapter.fs.readDir = async function* (path) {
          if (pauseFirstEnumeration) {
            pauseFirstEnumeration = false;
            firstEnumerationStarted.resolve();
            await resumeFirstEnumeration.promise;
          }
          yield* firstReadDir(path);
        };
        const secondReadDir = second.adapter.fs.readDir.bind(second.adapter.fs);
        let secondEnumerationCount = 0;
        second.adapter.fs.readDir = async function* (path) {
          secondEnumerationCount++;
          yield* secondReadDir(path);
        };

        const firstDiscovery = ensureProjectDiscovery(first);
        let secondDiscovery: ReturnType<typeof ensureProjectDiscovery>;
        if (phase === "fingerprint") {
          await firstFingerprintStarted.promise;
          firstFingerprint.resolve(undefined);
          await firstEnumerationStarted.promise;
          secondDiscovery = ensureProjectDiscovery(second);
          await secondFingerprintStarted.promise;
          resumeFirstEnumeration.resolve();
          await firstDiscovery;
          secondFingerprint.resolve(undefined);
        } else {
          secondDiscovery = ensureProjectDiscovery(second);
          await Promise.all([firstFingerprintStarted.promise, secondFingerprintStarted.promise]);
          firstFingerprint.resolve(undefined);
          await firstEnumerationStarted.promise;
          secondFingerprint.resolve(undefined);
          resumeFirstEnumeration.resolve();
        }
        const secondOutcome = secondDiscovery.then(
          (value) => ({ value, error: undefined }),
          (error: unknown) => ({ value: undefined, error }),
        );

        assertEquals((await firstDiscovery).errors.length, 1);
        const outcome = await secondOutcome;
        if (outcome.error) throw outcome.error;
        assertEquals(outcome.value?.errors.length, 0);
        assertEquals(secondEnumerationCount > 0, true);
        assertStrictEquals(await ensureProjectDiscovery(second), outcome.value);
      });
    }

    it("does not resurrect partial fallback discovery evicted while another generation waits", async () => {
      const projectSlug = "evicted-fallback-discovery";
      const first = createHandlerContext("/evicted-fallback", projectSlug, "preview");
      const second = createHandlerContext("/evicted-fallback", projectSlug, "preview");
      first.adapter.fs.getSourceSnapshotVersion = () => 1;
      second.adapter.fs.getSourceSnapshotVersion = () => 2;
      const firstFingerprintStarted = Promise.withResolvers<void>();
      const secondFingerprintStarted = Promise.withResolvers<void>();
      const firstFingerprint = Promise.withResolvers<string | undefined>();
      const secondFingerprint = Promise.withResolvers<string | undefined>();
      first.adapter.fs.getSourceSnapshotFingerprint = () => {
        firstFingerprintStarted.resolve();
        return firstFingerprint.promise;
      };
      second.adapter.fs.getSourceSnapshotFingerprint = () => {
        secondFingerprintStarted.resolve();
        return secondFingerprint.promise;
      };
      await first.adapter.fs.writeFile(
        `${first.projectDir}/tools/broken-tool.ts`,
        'throw new Error("evicted partial fallback failure");\n',
      );
      await writeAgentFile(second, "evicted-fallback-agent", "SECOND");

      const firstEnumerationStarted = Promise.withResolvers<void>();
      const resumeFirstEnumeration = Promise.withResolvers<void>();
      const firstReadDir = first.adapter.fs.readDir.bind(first.adapter.fs);
      let pauseFirstEnumeration = true;
      first.adapter.fs.readDir = async function* (path) {
        if (pauseFirstEnumeration) {
          pauseFirstEnumeration = false;
          firstEnumerationStarted.resolve();
          await resumeFirstEnumeration.promise;
        }
        yield* firstReadDir(path);
      };

      const firstDiscovery = ensureProjectDiscovery(first);
      const secondDiscovery = ensureProjectDiscovery(second);
      const secondFailure = assertRejects(
        () => secondDiscovery,
        Error,
        "Primitive discovery cache changed while awaiting the current generation",
      );
      await Promise.all([firstFingerprintStarted.promise, secondFingerprintStarted.promise]);
      firstFingerprint.resolve(undefined);
      await firstEnumerationStarted.promise;
      secondFingerprint.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      clearProjectDiscoveryCacheForScope(`${projectSlug}:preview:main`);
      resumeFirstEnumeration.resolve();

      assertEquals((await firstDiscovery).errors.length, 1);
      await secondFailure;
      await ensureProjectDiscovery(second);
    });

    for (const phase of ["fingerprint", "owner-wait"]) {
      it(`discovers its own generation after an older generation fails hard during ${phase}`, async () => {
        agentRegistry.clearAll();
        toolRegistryInternal.clearAll();
        const projectSlug = `rejecting-fallback-discovery-${phase}`;
        const first = createFallbackGeneration("/rejecting-fallback", projectSlug, 1);
        const second = createFallbackGeneration("/rejecting-fallback", projectSlug, 2);
        const firstFailure = failNextDiscoveryOnRelease(
          first.ctx,
          "older generation filesystem unavailable",
        );
        await writeAgentFile(first.ctx, "fallback-agent", "FIRST");
        await writeAgentFile(second.ctx, "fallback-agent", "SECOND");

        // The failing request still reports its own failure.
        const firstRejection = assertRejects(
          () => ensureProjectDiscovery(first.ctx),
          Error,
          "Runtime discovery failed: older generation filesystem unavailable",
        );
        let secondOutcome: ReturnType<typeof outcomeOf<DiscoveryResult>>;
        if (phase === "fingerprint") {
          await first.fingerprintStarted;
          first.fingerprint.resolve(undefined);
          await firstFailure.started;
          secondOutcome = outcomeOf(ensureProjectDiscovery(second.ctx));
          await second.fingerprintStarted;
          firstFailure.release();
          await firstRejection;
          second.fingerprint.resolve(undefined);
        } else {
          secondOutcome = outcomeOf(ensureProjectDiscovery(second.ctx));
          await Promise.all([first.fingerprintStarted, second.fingerprintStarted]);
          first.fingerprint.resolve(undefined);
          await firstFailure.started;
          second.fingerprint.resolve(undefined);
          await nextMacrotask();
          // The waiter does not discover while the older generation owns the slot.
          assertEquals(second.enumerationCount(), 0);
          firstFailure.release();
        }

        await firstRejection;
        const outcome = await secondOutcome;
        if (outcome.error) throw outcome.error;
        assertEquals(outcome.value?.errors.length, 0);
        assertEquals(second.enumerationCount() > 0, true);
        assertEquals(getAgent("fallback-agent")?.config.system, "SECOND");
        assertStrictEquals(await ensureProjectDiscovery(second.ctx), outcome.value);
      });
    }

    it("starts one discovery for two requests that waited on a failed older generation", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "rejecting-fallback-two-waiters";
      const first = createFallbackGeneration("/rejecting-two-waiters", projectSlug, 1);
      const second = createFallbackGeneration("/rejecting-two-waiters", projectSlug, 2);
      const firstFailure = failNextDiscoveryOnRelease(
        first.ctx,
        "older generation filesystem unavailable",
      );
      await writeAgentFile(first.ctx, "fallback-agent", "FIRST");
      await writeAgentFile(second.ctx, "fallback-agent", "SECOND");
      // Discovery checks the skills directory once, so this counts discoveries.
      const secondExists = second.ctx.adapter.fs.exists.bind(second.ctx.adapter.fs);
      let secondDiscoveryCount = 0;
      second.ctx.adapter.fs.exists = async (path: string) => {
        if (path === `${second.ctx.projectDir}/skills`) secondDiscoveryCount++;
        return await secondExists(path);
      };

      const firstRejection = assertRejects(
        () => ensureProjectDiscovery(first.ctx),
        Error,
        "Runtime discovery failed: older generation filesystem unavailable",
      );
      const waiters = [
        outcomeOf(ensureProjectDiscovery(second.ctx)),
        outcomeOf(ensureProjectDiscovery(second.ctx)),
      ];
      await Promise.all([first.fingerprintStarted, second.fingerprintStarted]);
      first.fingerprint.resolve(undefined);
      await firstFailure.started;
      second.fingerprint.resolve(undefined);
      await nextMacrotask();
      assertEquals(secondDiscoveryCount, 0);
      firstFailure.release();

      await firstRejection;
      const [firstWaiter, secondWaiter] = await Promise.all(waiters);
      if (firstWaiter!.error) throw firstWaiter!.error;
      if (secondWaiter!.error) throw secondWaiter!.error;
      assertEquals(firstWaiter!.value?.errors.length, 0);
      // Both requests hold the result of one discovery, not one each.
      assertStrictEquals(secondWaiter!.value, firstWaiter!.value);
      assertEquals(secondDiscoveryCount, 1);
    });

    it("shares one hard failure between requests of the generation that failed", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "rejecting-fallback-same-generation";
      const generation = createFallbackGeneration("/rejecting-same-generation", projectSlug, 1);
      await writeAgentFile(generation.ctx, "fallback-agent", "ONLY");
      // Every discovery of this source fails, and each attempt is counted.
      let discoveryCount = 0;
      generation.ctx.adapter.fs.exists = (path: string) => {
        if (path === `${generation.ctx.projectDir}/skills`) {
          discoveryCount++;
          throw new Error("generation filesystem unavailable");
        }
        return Promise.resolve(false);
      };

      // All three read an empty slot, so one becomes the owner and two wait for it.
      const requests = [
        outcomeOf(ensureProjectDiscovery(generation.ctx)),
        outcomeOf(ensureProjectDiscovery(generation.ctx)),
        outcomeOf(ensureProjectDiscovery(generation.ctx)),
      ];
      await generation.fingerprintStarted;
      generation.fingerprint.resolve(undefined);

      const outcomes = await Promise.all(requests);
      for (const outcome of outcomes) {
        assert(outcome.error instanceof Error);
        assertEquals(outcome.error.message.includes("generation filesystem unavailable"), true);
      }
      // The waiters do not repeat a discovery that already failed for their source.
      assertEquals(discoveryCount, 1);
    });

    it("serializes two newer generations that waited on a failed older generation", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "rejecting-fallback-two-generations";
      const first = createFallbackGeneration("/rejecting-two-generations", projectSlug, 1);
      const second = createFallbackGeneration("/rejecting-two-generations", projectSlug, 2);
      const third = createFallbackGeneration("/rejecting-two-generations", projectSlug, 3);
      const firstFailure = failNextDiscoveryOnRelease(
        first.ctx,
        "older generation filesystem unavailable",
      );
      await writeAgentFile(first.ctx, "fallback-agent", "FIRST");
      await writeAgentFile(second.ctx, "fallback-agent", "SECOND");
      await writeAgentFile(third.ctx, "fallback-agent", "THIRD");
      // Hold whichever newer generation wins the slot inside its discovery.
      const winnerStarted = Promise.withResolvers<void>();
      const releaseWinner = Promise.withResolvers<void>();
      let running = 0;
      let maxRunning = 0;
      let winnerHeld = false;
      for (const generation of [second, third]) {
        const exists = generation.ctx.adapter.fs.exists.bind(generation.ctx.adapter.fs);
        generation.ctx.adapter.fs.exists = async (path: string) => {
          if (path !== `${generation.ctx.projectDir}/skills`) return await exists(path);
          running++;
          maxRunning = Math.max(maxRunning, running);
          try {
            if (!winnerHeld) {
              winnerHeld = true;
              winnerStarted.resolve();
              await releaseWinner.promise;
            }
            return await exists(path);
          } finally {
            running--;
          }
        };
      }

      const firstRejection = assertRejects(
        () => ensureProjectDiscovery(first.ctx),
        Error,
        "Runtime discovery failed: older generation filesystem unavailable",
      );
      const secondOutcome = outcomeOf(ensureProjectDiscovery(second.ctx));
      const thirdOutcome = outcomeOf(ensureProjectDiscovery(third.ctx));
      await Promise.all([
        first.fingerprintStarted,
        second.fingerprintStarted,
        third.fingerprintStarted,
      ]);
      first.fingerprint.resolve(undefined);
      await firstFailure.started;
      second.fingerprint.resolve(undefined);
      third.fingerprint.resolve(undefined);
      await nextMacrotask();
      firstFailure.release();
      await firstRejection;

      // Settled outcomes here mean neither generation discovered: fail below.
      await Promise.race([winnerStarted.promise, Promise.all([secondOutcome, thirdOutcome])]);
      await nextMacrotask();
      // Exactly one newer generation discovers; the other waits for the slot.
      assertEquals(running, 1);
      assertEquals(
        [second.enumerationCount() > 0, third.enumerationCount() > 0].filter(Boolean).length <= 1,
        true,
      );
      releaseWinner.resolve();

      const [secondResult, thirdResult] = await Promise.all([secondOutcome, thirdOutcome]);
      if (secondResult.error) throw secondResult.error;
      if (thirdResult.error) throw thirdResult.error;
      assertEquals(secondResult.value?.errors.length, 0);
      assertEquals(thirdResult.value?.errors.length, 0);
      assertNotStrictEquals(thirdResult.value, secondResult.value);
      assertEquals(maxRunning, 1);
    });

    for (const phase of ["fingerprint", "owner-wait"]) {
      it(`stays fenced when a hard-failing generation is evicted during ${phase}`, async () => {
        const projectSlug = `evicted-rejecting-fallback-${phase}`;
        const first = createFallbackGeneration("/evicted-rejecting-fallback", projectSlug, 1);
        const second = createFallbackGeneration("/evicted-rejecting-fallback", projectSlug, 2);
        const firstFailure = failNextDiscoveryOnRelease(
          first.ctx,
          "older generation filesystem unavailable",
        );
        await writeAgentFile(second.ctx, "evicted-rejecting-agent", "SECOND");

        const firstRejection = assertRejects(
          () => ensureProjectDiscovery(first.ctx),
          Error,
          "Runtime discovery failed: older generation filesystem unavailable",
        );
        let secondFailure: Promise<unknown>;
        if (phase === "fingerprint") {
          await first.fingerprintStarted;
          first.fingerprint.resolve(undefined);
          await firstFailure.started;
          secondFailure = assertRejects(
            () => ensureProjectDiscovery(second.ctx),
            Error,
            "Primitive discovery cache changed while the source fingerprint was computed",
          );
          await second.fingerprintStarted;
          clearProjectDiscoveryCacheForScope(`${projectSlug}:preview:main`);
          firstFailure.release();
          await firstRejection;
          second.fingerprint.resolve(undefined);
        } else {
          secondFailure = assertRejects(
            () => ensureProjectDiscovery(second.ctx),
            Error,
            "Primitive discovery cache changed while awaiting the current generation",
          );
          await Promise.all([first.fingerprintStarted, second.fingerprintStarted]);
          first.fingerprint.resolve(undefined);
          await firstFailure.started;
          second.fingerprint.resolve(undefined);
          await nextMacrotask();
          clearProjectDiscoveryCacheForScope(`${projectSlug}:preview:main`);
          firstFailure.release();
        }

        await firstRejection;
        await secondFailure;
        // The fenced request discovered nothing; the next request starts clean.
        assertEquals(second.enumerationCount(), 0);
        assertEquals((await ensureProjectDiscovery(second.ctx)).errors.length, 0);
      });
    }

    it("restarts fingerprint matching when the adapter generation changes", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      const projectSlug = "changing-fingerprint-generation";
      const initial = createHandlerContext("/changing-fingerprint", projectSlug, "preview");
      initial.adapter.fs.getSourceSnapshotVersion = () => 1;
      initial.adapter.fs.getSourceSnapshotFingerprint = () =>
        Promise.resolve("initial-fingerprint");
      await writeAgentFile(initial, "changing-agent", "INITIAL");
      await ensureProjectDiscovery(initial);

      let version = 2;
      let fingerprintCalls = 0;
      const fingerprintStarted = Promise.withResolvers<void>();
      const pendingFingerprint = Promise.withResolvers<string | undefined>();
      const fresh = createHandlerContext("/changing-fingerprint", projectSlug, "preview");
      fresh.adapter.fs.getSourceSnapshotVersion = () => version;
      fresh.adapter.fs.getSourceSnapshotFingerprint = () => {
        fingerprintCalls++;
        if (fingerprintCalls === 1) {
          fingerprintStarted.resolve();
          return pendingFingerprint.promise;
        }
        return Promise.resolve(undefined);
      };
      await writeAgentFile(fresh, "changing-agent", "CURRENT");

      const discovery = ensureProjectDiscovery(fresh);
      await fingerprintStarted.promise;
      version = 3;
      pendingFingerprint.resolve(undefined);
      const current = await discovery;

      assertStrictEquals(await ensureProjectDiscovery(fresh), current);
      assertEquals(fingerprintCalls, 2);
    });

    it("reuses preview discovery for one source snapshot generation", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/versioned-preview-project",
        "versioned-preview-project",
        "preview",
      );
      const agentId = "versioned-preview-agent";
      let sourceSnapshotVersion = 1;
      (
        ctx.adapter.fs as typeof ctx.adapter.fs & {
          getSourceSnapshotVersion: () => number;
        }
      ).getSourceSnapshotVersion = () => sourceSnapshotVersion;

      await writeAgentFile(ctx, agentId, "FIRST");
      await ensureProjectDiscovery(ctx);

      await writeAgentFile(ctx, agentId, "SECOND");
      await ensureProjectDiscovery(ctx);

      const cachedAgent = getAgent(agentId);
      assertExists(cachedAgent);
      assertEquals(cachedAgent.config.system, "FIRST");

      sourceSnapshotVersion++;
      await ensureProjectDiscovery(ctx);

      const updatedAgent = getAgent(agentId);
      assertExists(updatedAgent);
      assertEquals(updatedAgent.config.system, "SECOND");
    });

    it("keeps a newer source generation cached when an older discovery fails", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/overlapping-preview-project",
        "overlapping-preview-project",
        "preview",
      );
      const agentId = "overlapping-preview-agent";
      let sourceSnapshotVersion = 1;
      (
        ctx.adapter.fs as typeof ctx.adapter.fs & {
          getSourceSnapshotVersion: () => number;
        }
      ).getSourceSnapshotVersion = () => sourceSnapshotVersion;

      await writeAgentFile(ctx, agentId, "FIRST");

      const staleDiscoveryPaused = Promise.withResolvers<void>();
      const resumeStaleDiscovery = Promise.withResolvers<void>();
      const originalExists = ctx.adapter.fs.exists.bind(ctx.adapter.fs);
      let failFirstSkillsRead = true;
      ctx.adapter.fs.exists = async (path: string) => {
        if (failFirstSkillsRead && path === `${ctx.projectDir}/skills`) {
          failFirstSkillsRead = false;
          staleDiscoveryPaused.resolve();
          await resumeStaleDiscovery.promise;
          throw new Error("old snapshot unavailable");
        }
        return originalExists(path);
      };

      const staleDiscovery = ensureProjectDiscovery(ctx);
      await staleDiscoveryPaused.promise;

      sourceSnapshotVersion++;
      const currentDiscovery = ensureProjectDiscovery(ctx);
      // Let the newer generation publish its cache record before the older
      // transaction is released and rejects.
      await new Promise((resolve) => setTimeout(resolve, 0));
      resumeStaleDiscovery.resolve();

      await assertRejects(
        () => staleDiscovery,
        Error,
        "old snapshot unavailable",
      );
      await currentDiscovery;

      await writeAgentFile(ctx, agentId, "SECOND");
      await ensureProjectDiscovery(ctx);

      const cachedAgent = getAgent(agentId);
      assertExists(cachedAgent);
      assertEquals(cachedAgent.config.system, "FIRST");
    });

    it("keeps production discovery cached for the same release", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/production-project",
        "production-project",
        "production",
        "release-123",
      );
      const agentId = "production-agent";

      await writeAgentFile(ctx, agentId, "FIRST");
      await ensureProjectDiscovery(ctx);

      const firstAgent = getAgent(agentId);
      assertExists(firstAgent);
      assertEquals(firstAgent.config.system, "FIRST");

      await writeAgentFile(ctx, agentId, "SECOND");
      await ensureProjectDiscovery(ctx);

      const cachedAgent = getAgent(agentId);
      assertExists(cachedAgent);
      assertEquals(cachedAgent.config.system, "FIRST");
    });

    it("invalidates fallback discovery by canonical project id", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/project-id-invalidation",
        "project-id-invalidation-slug",
        "production",
        "release-123",
      );
      ctx.projectId = "project-id-invalidation-id";
      const agentId = "project-id-invalidation-agent";

      await writeAgentFile(ctx, agentId, "FIRST");
      await ensureProjectDiscovery(ctx);

      await writeAgentFile(ctx, agentId, "SECOND");
      await ensureProjectDiscovery(ctx);

      const cachedAgent = getAgent(agentId);
      assertExists(cachedAgent);
      assertEquals(cachedAgent.config.system, "FIRST");

      clearProjectDiscoveryCacheForProject(ctx.projectId);
      await ensureProjectDiscovery(ctx);

      const updatedAgent = getAgent(agentId);
      assertExists(updatedAgent);
      assertEquals(updatedAgent.config.system, "SECOND");
    });

    it("does not cache completed production discovery without a release id", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/production-missing-release-project",
        "production-missing-release-project",
        "production",
      );
      const agentId = "production-missing-release-agent";

      await writeAgentFile(ctx, agentId, "FIRST");
      await ensureProjectDiscovery(ctx);

      const firstAgent = getAgent(agentId);
      assertExists(firstAgent);
      assertEquals(firstAgent.config.system, "FIRST");

      await writeAgentFile(ctx, agentId, "SECOND");
      await ensureProjectDiscovery(ctx);

      const updatedAgent = getAgent(agentId);
      assertExists(updatedAgent);
      assertEquals(updatedAgent.config.system, "SECOND");
    });

    it("keeps the live skill registry available until mutable rediscovery commits", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/atomic-discovery-project",
        "atomic-discovery-project",
        "production",
      );
      ctx.projectId = "atomic-discovery-project-id";
      const requestContext = {
        projectSlug: ctx.projectSlug!,
        projectId: ctx.projectId,
        token: "<TOKEN>",
        productionMode: true,
        releaseId: null,
        environmentName: "Development",
      };

      await writeSkillFile(ctx, "old-skill");
      await runWithRequestContext(requestContext, () => ensureProjectDiscovery(ctx));

      await ctx.adapter.fs.remove(`${ctx.projectDir}/skills/old-skill`, { recursive: true });
      await writeSkillFile(ctx, "new-skill");

      const discoveryPaused = Promise.withResolvers<void>();
      const resumeDiscovery = Promise.withResolvers<void>();
      const originalExists = ctx.adapter.fs.exists.bind(ctx.adapter.fs);
      let pauseSkillsRead = true;
      ctx.adapter.fs.exists = async (path: string) => {
        if (pauseSkillsRead && path === `${ctx.projectDir}/skills`) {
          pauseSkillsRead = false;
          discoveryPaused.resolve();
          await resumeDiscovery.promise;
        }
        return originalExists(path);
      };

      const rediscovery = runWithRequestContext(
        requestContext,
        () => ensureProjectDiscovery(ctx),
      );
      await discoveryPaused.promise;

      await runWithRequestContext(requestContext, async () => {
        assertExists(skillRegistry.get("old-skill"));
        assertEquals(skillRegistry.get("new-skill"), undefined);
      });

      resumeDiscovery.resolve();
      await rediscovery;

      await runWithRequestContext(requestContext, async () => {
        assertEquals(skillRegistry.get("old-skill"), undefined);
        assertExists(skillRegistry.get("new-skill"));
      });
    });

    it("preserves the live skill registry when mutable rediscovery fails", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/failed-atomic-discovery-project",
        "failed-atomic-discovery-project",
        "production",
      );
      ctx.projectId = "failed-atomic-discovery-project-id";
      const requestContext = {
        projectSlug: ctx.projectSlug!,
        projectId: ctx.projectId,
        token: "<TOKEN>",
        productionMode: true,
        releaseId: null,
        environmentName: "Development",
      };

      await writeSkillFile(ctx, "stable-skill");
      await runWithRequestContext(requestContext, () => ensureProjectDiscovery(ctx));

      const originalExists = ctx.adapter.fs.exists.bind(ctx.adapter.fs);
      ctx.adapter.fs.exists = (path: string) => {
        if (path === `${ctx.projectDir}/skills`) {
          return Promise.reject(new Error("skill source unavailable"));
        }
        return originalExists(path);
      };

      await assertRejects(
        () => runWithRequestContext(requestContext, () => ensureProjectDiscovery(ctx)),
        Error,
        "skill source unavailable",
      );

      await runWithRequestContext(requestContext, async () => {
        assertExists(skillRegistry.get("stable-skill"));
      });
    });

    it("does not deduplicate release-less discovery across environments", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const firstCtx = createHandlerContext(
        "/shared-project-development",
        "shared-project",
        "production",
      );
      const secondCtx = createHandlerContext(
        "/shared-project-production",
        "shared-project",
        "production",
      );
      firstCtx.projectId = "shared-project-id";
      secondCtx.projectId = "shared-project-id";

      await writeSkillFile(firstCtx, "development-skill");
      await writeSkillFile(secondCtx, "production-skill");

      let markFirstDiscoveryStarted!: () => void;
      const firstDiscoveryStarted = new Promise<void>((resolve) => {
        markFirstDiscoveryStarted = resolve;
      });
      let releaseFirstDiscovery!: () => void;
      const holdFirstDiscovery = new Promise<void>((resolve) => {
        releaseFirstDiscovery = resolve;
      });
      const firstExists = firstCtx.adapter.fs.exists.bind(firstCtx.adapter.fs);
      let firstExistsCall = true;
      firstCtx.adapter.fs.exists = async (path: string) => {
        if (firstExistsCall) {
          firstExistsCall = false;
          markFirstDiscoveryStarted();
          await holdFirstDiscovery;
        }
        return firstExists(path);
      };

      const firstDiscovery = runWithRequestContext(
        {
          projectSlug: "shared-project",
          projectId: "shared-project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: "Development",
        },
        () => ensureProjectDiscovery(firstCtx),
      );
      await firstDiscoveryStarted;

      const secondDiscovery = runWithRequestContext(
        {
          projectSlug: "shared-project",
          projectId: "shared-project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: "Production",
        },
        () => ensureProjectDiscovery(secondCtx),
      );
      releaseFirstDiscovery();

      const [firstResult, secondResult] = await Promise.all([
        firstDiscovery,
        secondDiscovery,
      ]);
      assertEquals(firstResult.skills.has("development-skill"), true);
      assertEquals(secondResult.skills.has("production-skill"), true);

      await runWithRequestContext(
        {
          projectSlug: "shared-project",
          projectId: "shared-project-id",
          token: "<TOKEN>",
          productionMode: true,
          releaseId: null,
          environmentName: "Production",
        },
        async () => {
          assertExists(skillRegistry.get("production-skill"));
        },
      );
    });

    it("uses cache-key context to isolate production discovery by release", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/production-scope-project",
        "production-scope-project",
        "production",
        "release-stale",
      );
      const agentId = "production-scope-agent";

      await writeAgentFile(ctx, agentId, "FIRST");
      await runWithCacheKeyContext(
        { projectId: "proj-1", mode: "production", versionId: "release-1" },
        () => ensureProjectDiscovery(ctx),
      );

      const firstAgent = await runWithCacheKeyContext(
        { projectId: "proj-1", mode: "production", versionId: "release-1" },
        async () => getAgent(agentId),
      );
      assertExists(firstAgent);
      assertEquals(firstAgent.config.system, "FIRST");

      await writeAgentFile(ctx, agentId, "SECOND");
      await runWithCacheKeyContext(
        { projectId: "proj-1", mode: "production", versionId: "release-2" },
        () => ensureProjectDiscovery(ctx),
      );

      const updatedAgent = await runWithCacheKeyContext(
        { projectId: "proj-1", mode: "production", versionId: "release-2" },
        async () => getAgent(agentId),
      );
      assertExists(updatedAgent);
      assertEquals(updatedAgent.config.system, "SECOND");

      const originalReleaseAgent = await runWithCacheKeyContext(
        { projectId: "proj-1", mode: "production", versionId: "release-1" },
        async () => getAgent(agentId),
      );
      assertExists(originalReleaseAgent);
      assertEquals(originalReleaseAgent.config.system, "FIRST");
    });

    it("retires only the completed invocation discovery even with a source snapshot version", async () => {
      const ctx = createHandlerContext(
        "/snapshot-invocation",
        "snapshot-source",
        "production",
        "release-1",
      );
      ctx.adapter.fs.getSourceSnapshotVersion = () => 7;
      await writeAgentFile(ctx, "snapshot-agent", "Pinned source");
      const sourceCache = {
        projectId: "snapshot-source",
        mode: "production" as const,
        versionId: "release-1",
      };
      const within = <T>(namespace: string, fn: () => Promise<T>) =>
        runWithCacheKeyContext(sourceCache, () => runWithRegistryScopeNamespace(namespace, fn));
      let retiredScope = "";
      const first = await within("retired", async () => {
        retiredScope = tryGetRegistryScopeId()!;
        return await ensureProjectDiscovery(ctx);
      });
      const sibling = await within("live", () => ensureProjectDiscovery(ctx));
      assertStrictEquals(await within("retired", () => ensureProjectDiscovery(ctx)), first);
      clearProjectDiscoveryCacheForScope(retiredScope);
      assertNotStrictEquals(await within("retired", () => ensureProjectDiscovery(ctx)), first);
      assertStrictEquals(await within("live", () => ensureProjectDiscovery(ctx)), sibling);
      clearProjectDiscoveryCacheForProject("snapshot-source");
    });

    it("isolates captured module identities from ordinary source and other shared invocations", async () => {
      const ctx = createHandlerContext(
        "/shared-capture-project",
        "source-b",
        "production",
        "release-b",
      );
      const agentId = "shared-capture-agent";
      const marker = "__vf_capture_shared_discovery__";
      const globals = globalThis as Record<string, unknown>;
      globals[marker] = () =>
        JSON.stringify({
          secret: getProjectEnv("SOURCE_SECRET") ?? null,
          project: getRuntimeRequestContext()?.projectSlug,
          token: getRuntimeRequestContext()?.token,
        });
      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/agents/${agentId}.ts`,
        [
          'import { agent } from "veryfront/agent";',
          `const captured = globalThis.${marker}();`,
          `export default agent({ id: "${agentId}", system: captured });`,
        ].join("\n"),
      );
      const sourceCache = {
        projectId: "source-b",
        mode: "production" as const,
        versionId: "release-b",
      };
      const discover = (project: string, token: string, namespace?: string) =>
        runWithCacheKeyContext(sourceCache, () =>
          runWithRuntimeRequestContext({
            projectSlug: project,
            token,
            productionMode: false,
          }, () =>
            runWithProjectEnv(namespace ? {} : { SOURCE_SECRET: "b-secret" }, async () => {
              const read = async () => {
                assertEquals(tryGetCacheKeyContext(), sourceCache);
                await ensureProjectDiscovery(ctx);
                const result = getAgent(agentId);
                assertExists(result);
                return result.config.system;
              };
              return namespace
                ? await runWithRegistryScopeNamespace(namespace, read)
                : await read();
            })));
      try {
        assertEquals(
          await discover("source-b", "b-token"),
          JSON.stringify({ secret: "b-secret", project: "source-b", token: "b-token" }),
        );
        for (
          const [project, token, namespace] of [
            ["consumer-a", "a-token-1", "invocation-a1"],
            ["consumer-c", "c-token", "invocation-c"],
            ["consumer-a", "a-token-2", "invocation-a2"],
          ] as const
        ) {
          assertEquals(
            await discover(project, token, namespace),
            JSON.stringify({ secret: null, project, token }),
          );
        }
        assertEquals(
          await discover("source-b", "unused-new-b-token"),
          JSON.stringify({ secret: "b-secret", project: "source-b", token: "b-token" }),
        );
      } finally {
        delete globals[marker];
        clearProjectDiscoveryCacheForProject("source-b");
      }
    });

    it("respects configured custom discovery paths for request-time discovery", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext("/custom-paths-project", "custom-paths-project", "preview");
      ctx.config = {
        ai: {
          tools: { discovery: { paths: ["tooling"] } },
          agents: { discovery: { paths: ["crew"] } },
          skills: { discovery: { paths: ["custom-skills"] } },
        },
      } as HandlerContext["config"];

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tooling/get-weather.ts`,
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  description: "Return a deterministic weather report",',
          "  inputSchema: defineSchema((v) => v.object({ city: v.string() }))(),",
          '  execute: async ({ city }) => ({ city, forecast: "windy" }),',
          "});",
          "",
        ].join("\n"),
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/crew/custom-assistant.ts`,
        [
          'import { agent } from "veryfront/agent";',
          "",
          "export default agent({",
          '  id: "custom-assistant",',
          '  system: "Custom discovery agent",',
          '  skills: ["writer-helper"],',
          "  tools: { getWeather: true },",
          "});",
          "",
        ].join("\n"),
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/custom-skills/writer-helper/SKILL.md`,
        [
          "---",
          "name: writer-helper",
          "description: Custom skill path",
          "---",
          "Use custom skill discovery.",
          "",
        ].join("\n"),
      );

      await ensureProjectDiscovery(ctx);

      const discoveredAgent = getAgent("custom-assistant");
      assertExists(discoveredAgent);
      assertEquals(toolRegistry.has("getWeather"), true);
      assertExists(skillRegistry.get("writer-helper"));
    });

    it("uses relative discovery paths for API-backed project files", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/runtime/project",
        "api-backed-project",
        "preview",
      );
      ctx.config = {
        fs: { type: "veryfront-api" },
      } as HandlerContext["config"];

      await ctx.adapter.fs.writeFile(
        "tools/relative-tool.ts",
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "relative_tool",',
          '  description: "Uses API-backed relative discovery.",',
          "  inputSchema: defineSchema((v) => v.object({}))(),",
          "  execute: async () => ({ ok: true }),",
          "});",
          "",
        ].join("\n"),
      );

      const discovery = await ensureProjectDiscovery(ctx);

      assertEquals(discovery.tools.has("relative_tool"), true);
      assertEquals(toolRegistry.has("relative_tool"), true);
    });

    it("warns with safe diagnostics when primitive discovery succeeds partially", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/partial-discovery-project",
        "partial-discovery-project",
        "preview",
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tools/healthy-tool.ts`,
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "healthy_tool",',
          '  description: "Returns a healthy result",',
          "  inputSchema: defineSchema((v) => v.object({}))(),",
          "  execute: async () => ({ ok: true }),",
          "});",
          "",
        ].join("\n"),
      );
      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tools/broken-tool.ts`,
        'throw new Error("broken discovery fixture");\n',
      );

      const logEntries: LogEntry[] = [];
      __registerLogRecordEmitter((entry) => logEntries.push(entry));

      try {
        const discovery = await ensureProjectDiscovery(ctx);
        assertEquals(discovery.tools.has("healthy_tool"), true);
        assertEquals(discovery.errors.length, 1);
      } finally {
        __resetLogRecordEmitterForTests();
      }

      const partialWarning = logEntries.find((entry) =>
        entry.message === "Primitive discovery completed with errors"
      );
      assertExists(partialWarning);
      assertEquals(partialWarning.level, "warn");
      assertEquals(partialWarning.context?.failures, [{
        file: "tools/broken-tool.ts",
        sourceKind: "tool",
        message: "broken discovery fixture",
      }]);
      assertEquals(JSON.stringify(partialWarning).includes(ctx.projectDir), false);
    });

    it("retries partial discovery within the same source snapshot", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/partial-discovery-retry-project",
        "partial-discovery-retry-project",
        "preview",
      );
      (
        ctx.adapter.fs as typeof ctx.adapter.fs & {
          getSourceSnapshotVersion: () => number;
        }
      ).getSourceSnapshotVersion = () => 1;

      const toolPath = `${ctx.projectDir}/tools/recovered-tool.ts`;
      await ctx.adapter.fs.writeFile(
        toolPath,
        'throw new Error("temporary discovery failure");\n',
      );

      const partial = await ensureProjectDiscovery(ctx);
      assertEquals(partial.errors.length, 1);

      await ctx.adapter.fs.writeFile(
        toolPath,
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "recovered_tool",',
          '  description: "Recovers after a transient discovery failure",',
          "  inputSchema: defineSchema((v) => v.object({}))(),",
          "  execute: async () => ({ ok: true }),",
          "});",
          "",
        ].join("\n"),
      );

      const recovered = await ensureProjectDiscovery(ctx);
      assertEquals(recovered.errors.length, 0);
      assertEquals(recovered.tools.has("recovered_tool"), true);
    });

    it("does not import eval modules on the run path", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/run-path-evals-project",
        "run-path-evals-project",
        "production",
        "release-evals",
      );
      await writeAgentFile(ctx, "run-path-agent", "RUN");
      // Evals may read project files at import time, which fails where the
      // process CWD is not the project root.
      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/evals/reads-fixture.eval.ts`,
        "throw new Error(\"ENOENT: no such file or directory, open 'knowledge/x.md'\");\n",
      );

      const result = await ensureProjectDiscovery(ctx);

      assertEquals(result.errors.length, 0);
      assertEquals(result.agents.has("run-path-agent"), true);
    });

    it("reuses a production release discovery with errors until its retry window ends", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      let now = 1_000_000;
      __setProjectDiscoveryClockForTests(() => now);

      try {
        const ctx = createHandlerContext(
          "/release-partial-project",
          "release-partial-project",
          "production",
          "release-partial",
        );
        let sourceSnapshotVersion = 1;
        ctx.adapter.fs.getSourceSnapshotVersion = () => sourceSnapshotVersion;
        ctx.adapter.fs.getSourceSnapshotFingerprint = () =>
          Promise.resolve("release-partial-fingerprint");
        await ctx.adapter.fs.writeFile(
          `${ctx.projectDir}/tools/broken-tool.ts`,
          'throw new Error("persistent discovery failure");\n',
        );

        const first = await ensureProjectDiscovery(ctx);
        assertEquals(first.errors.length, 1);

        // A release cannot change, so every resume inside the window reuses it.
        now += PRODUCTION_DISCOVERY_ERROR_RETRY_MS - 1;
        sourceSnapshotVersion++;
        assertStrictEquals(await ensureProjectDiscovery(ctx), first);

        // A transient failure still gets retried once the window ends.
        now += 1;
        sourceSnapshotVersion++;
        const retried = await ensureProjectDiscovery(ctx);
        assertNotStrictEquals(retried, first);
        assertEquals(retried.errors.length, 1);
      } finally {
        __setProjectDiscoveryClockForTests(undefined);
      }
    });

    it("rethrows hard primitive discovery failures instead of returning an empty result", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/hard-failure-project",
        "hard-failure-project",
        "preview",
      );
      const exists = ctx.adapter.fs.exists.bind(ctx.adapter.fs);
      ctx.adapter.fs.exists = (path: string) => {
        if (path === `${ctx.projectDir}/skills`) {
          throw new Error("VFS unavailable");
        }
        return exists(path);
      };

      const error = await assertRejects(
        () => ensureProjectDiscovery(ctx),
        Error,
        "Runtime discovery failed: VFS unavailable",
      );
      assertExists(error);
    });

    it("wraps source fingerprint failures as discovery initialization errors", async () => {
      const ctx = createHandlerContext(
        "/fingerprint-failure-project",
        "fingerprint-failure-project",
        "preview",
      );
      ctx.adapter.fs.getSourceSnapshotVersion = () => 1;
      ctx.adapter.fs.getSourceSnapshotFingerprint = () =>
        Promise.reject(new Error("fingerprint unavailable"));

      await assertRejects(
        () => ensureProjectDiscovery(ctx),
        Error,
        "Runtime discovery failed: fingerprint unavailable",
      );
    });

    it("does not warn about zero agents and tools when AI primitive discovery is disabled", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/disabled-ai-discovery-project",
        "disabled-ai-discovery-project",
        "preview",
      );
      ctx.config = {
        ai: {
          tools: { discovery: { enabled: false } },
          agents: { discovery: { enabled: false } },
          skills: { discovery: { enabled: false } },
        },
      } as HandlerContext["config"];

      const logEntries = await captureDebugLogEntries(async () => {
        await ensureProjectDiscovery(ctx);
      });

      assertEquals(
        logEntries.some((entry) =>
          entry.message === "Primitive discovery found 0 agents and 0 tools"
        ),
        false,
        "disabled AI discovery must not report zero primitives",
      );
    });

    it("reports zero agents and tools when AI primitive discovery is enabled but empty", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/empty-ai-discovery-project",
        "empty-ai-discovery-project",
        "preview",
      );

      const logEntries = await captureDebugLogEntries(async () => {
        await ensureProjectDiscovery(ctx);
      });

      assertEquals(
        logEntries.some((entry) =>
          entry.message === "Primitive discovery found 0 agents and 0 tools" &&
          entry.level === "debug"
        ),
        true,
        "enabled discovery with no primitives must still report the empty result",
      );
    });

    it("keeps explicit tool ids available for request-time project-agent runs", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/explicit-tool-id-project",
        "explicit-tool-id-project",
        "preview",
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tools/write-report.ts`,
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "write-report",',
          '  description: "Persist a markdown report",',
          "  inputSchema: defineSchema((v) => v.object({ markdown: v.string() }))(),",
          "  execute: async ({ markdown }) => ({ ok: true, markdown }),",
          "});",
          "",
        ].join("\n"),
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/agents/demo-agent.ts`,
        [
          'import { agent } from "veryfront/agent";',
          "",
          "export default agent({",
          '  id: "demo-agent",',
          '  system: "Use the write-report tool when asked.",',
          "  skills: true,",
          '  tools: { "write-report": true },',
          "});",
          "",
        ].join("\n"),
      );

      await ensureProjectDiscovery(ctx);

      const discoveredAgent = getAgent("demo-agent");
      assertExists(discoveredAgent);
      assertEquals(toolRegistry.has("write-report"), true);
      assertEquals(toolRegistry.has("writeReport"), false);
      assertConfiguredSkillInfrastructure(discoveredAgent.config.tools);
      assertEquals(discoveredAgent.config.tools["write-report"], true);
    });

    it("keeps explicit generated-looking tool ids available for request-time project-agent runs", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/explicit-generated-looking-tool-id-project",
        "explicit-generated-looking-tool-id-project",
        "preview",
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tools/write-report.ts`,
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "export default tool({",
          '  id: "tool_2024_01",',
          '  description: "Persist a markdown report",',
          "  inputSchema: defineSchema((v) => v.object({ markdown: v.string() }))(),",
          "  execute: async ({ markdown }) => ({ ok: true, markdown }),",
          "});",
          "",
        ].join("\n"),
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/agents/demo-agent.ts`,
        [
          'import { agent } from "veryfront/agent";',
          "",
          "export default agent({",
          '  id: "demo-agent",',
          '  system: "Use the explicit tool id when asked.",',
          "  skills: true,",
          '  tools: { "tool_2024_01": true },',
          "});",
          "",
        ].join("\n"),
      );

      await ensureProjectDiscovery(ctx);

      const discoveredAgent = getAgent("demo-agent");
      assertExists(discoveredAgent);
      assertEquals(toolRegistry.has("tool_2024_01"), true);
      assertEquals(toolRegistry.has("writeReport"), false);
      assertConfiguredSkillInfrastructure(discoveredAgent.config.tools);
      assertEquals(discoveredAgent.config.tools.tool_2024_01, true);
    });

    it("keeps object-spread overridden tool ids available for request-time project-agent runs", async () => {
      agentRegistry.clearAll();
      toolRegistryInternal.clearAll();
      skillRegistryInternal.clearAll();

      const ctx = createHandlerContext(
        "/explicit-spread-tool-id-project",
        "explicit-spread-tool-id-project",
        "preview",
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/tools/write-report.ts`,
        [
          'import { tool } from "veryfront/tool";',
          'import { defineSchema } from "veryfront/schemas";',
          "",
          "const generated = tool({",
          '  description: "Persist a markdown report",',
          "  inputSchema: defineSchema((v) => v.object({ markdown: v.string() }))(),",
          "  execute: async ({ markdown }) => ({ ok: true, markdown }),",
          "});",
          "",
          'export default { ...generated, id: "my-tool" };',
          "",
        ].join("\n"),
      );

      await ctx.adapter.fs.writeFile(
        `${ctx.projectDir}/agents/demo-agent.ts`,
        [
          'import { agent } from "veryfront/agent";',
          "",
          "export default agent({",
          '  id: "demo-agent",',
          '  system: "Use the explicit tool id when asked.",',
          "  skills: true,",
          '  tools: { "my-tool": true },',
          "});",
          "",
        ].join("\n"),
      );

      await ensureProjectDiscovery(ctx);

      const discoveredAgent = getAgent("demo-agent");
      assertExists(discoveredAgent);
      assertEquals(toolRegistry.has("my-tool"), true);
      assertEquals(toolRegistry.has("writeReport"), false);
      assertConfiguredSkillInfrastructure(discoveredAgent.config.tools);
      assertEquals(discoveredAgent.config.tools["my-tool"], true);
    });
  },
);

Deno.test("exact entrypoints keep separate cached selections and retire with their source scope", async () => {
  const slug = `entrypoints-${crypto.randomUUID()}`;
  const ctx = createHandlerContext(`/project/${slug}`, slug, "production", "release-exact");
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/first.md`,
    "---\nname: First\n---\nFirst source.",
  );
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/second.md`,
    "---\nname: Second\n---\nSecond source.",
  );
  try {
    const first = await ensureProjectDiscovery(ctx, undefined, {
      agentEntrypoint: { path: "agents/first.md" },
    });
    const second = await ensureProjectDiscovery(ctx, undefined, {
      agentEntrypoint: { path: "agents/second.md" },
    });
    assertEquals([...first.agents.keys()], ["first"]);
    assertEquals([...second.agents.keys()], ["second"]);
    assertEquals([
      ...(await ensureProjectDiscovery(ctx, undefined, {
        agentEntrypoint: { path: "agents/first.md" },
      })).agents.keys(),
    ], ["first"]);
    assertEquals(agentRegistry.getAllIds(), ["first"]);
    clearProjectDiscoveryCacheForScope(`${slug}:release:release-exact`);
    await ctx.adapter.fs.writeFile(
      `${ctx.projectDir}/agents/first.md`,
      "---\nname: Refreshed\n---\nRefreshed source.",
    );
    const refreshed = await ensureProjectDiscovery(ctx, undefined, {
      agentEntrypoint: { path: "agents/first.md" },
    });
    assertEquals(refreshed.agents.get("first")?.config.name, "Refreshed");
  } finally {
    clearProjectDiscoveryCacheForScope(`${slug}:release:release-exact`);
  }
});

Deno.test("an exact entrypoint does not inherit the hard failure of the selection it waited for", async () => {
  const slug = `rejecting-entrypoints-${crypto.randomUUID()}`;
  const ctx = createHandlerContext(`/project/${slug}`, slug, "production", "release-exact");
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/first.md`,
    "---\nname: First\n---\nFirst source.",
  );
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/second.md`,
    "---\nname: Second\n---\nSecond source.",
  );
  const firstFailure = failNextDiscoveryOnRelease(ctx, "first selection filesystem unavailable");
  try {
    const firstRejection = assertRejects(
      () =>
        ensureProjectDiscovery(ctx, undefined, { agentEntrypoint: { path: "agents/first.md" } }),
      Error,
      "Runtime discovery failed: first selection filesystem unavailable",
    );
    await firstFailure.started;
    const secondOutcome = outcomeOf(
      ensureProjectDiscovery(ctx, undefined, { agentEntrypoint: { path: "agents/second.md" } }),
    );
    await nextMacrotask();
    firstFailure.release();

    await firstRejection;
    const outcome = await secondOutcome;
    if (outcome.error) throw outcome.error;
    assertEquals([...(outcome.value?.agents.keys() ?? [])], ["second"]);
  } finally {
    firstFailure.release();
    clearProjectDiscoveryCacheForScope(`${slug}:release:release-exact`);
  }
});

Deno.test("concurrent exact entrypoints never join another selection after fingerprinting", async () => {
  const slug = `concurrent-entrypoints-${crypto.randomUUID()}`;
  const ctx = createHandlerContext(`/project/${slug}`, slug, "production", "release-exact");
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/first.md`,
    "---\nname: First\n---\nFirst source.",
  );
  await ctx.adapter.fs.writeFile(
    `${ctx.projectDir}/agents/second.md`,
    "---\nname: Second\n---\nSecond source.",
  );
  let release!: () => void;
  let arrivals = 0;
  const bothFingerprinting = new Promise<void>((resolve) => {
    release = resolve;
  });
  ctx.adapter.fs.getSourceSnapshotFingerprint = async () => {
    if (++arrivals === 2) release();
    await bothFingerprinting;
    return "same-immutable-source";
  };
  try {
    const [first, second] = await Promise.all([
      ensureProjectDiscovery(ctx, undefined, { agentEntrypoint: { path: "agents/first.md" } }),
      ensureProjectDiscovery(ctx, undefined, { agentEntrypoint: { path: "agents/second.md" } }),
    ]);
    assertEquals([...first.agents.keys()], ["first"]);
    assertEquals([...second.agents.keys()], ["second"]);
  } finally {
    release();
    clearProjectDiscoveryCacheForScope(`${slug}:release:release-exact`);
  }
});

describe("server/handlers/request/api/project-discovery skills without running code", () => {
  const release = (projectId: string) => ({
    projectId,
    mode: "production" as const,
    versionId: "release-1",
  });
  const preview = (projectId: string) => ({
    projectId,
    mode: "preview" as const,
    versionId: "main",
  });

  /** A runtime that may not run project code, and a count of its skill file reads. */
  function createDeniedContext() {
    const ctx = createHandlerContext("/skills-only", "skills-only", "production", "release-1");
    ctx.isLocalProject = false;
    ctx.prepareHostedConfigContext = () => Promise.reject(new Error("must not be called"));
    let reads = 0;
    const readFile = ctx.adapter.fs.readFile.bind(ctx.adapter.fs);
    ctx.adapter.fs.readFile = (path) => {
      reads++;
      return readFile(path);
    };
    return { ctx, reads: () => reads };
  }
  const skillIds = () => [...skillRegistry.getAll().keys()].sort();

  beforeEach(() => skillRegistryInternal.clearAll());

  it("publishes each project's own skills and opens no code file", async () => {
    const first = createDeniedContext();
    const second = createDeniedContext();
    await writeSkillFile(first.ctx, "alpha");
    await writeSkillFile(second.ctx, "beta");
    await first.ctx.adapter.fs.writeFile("/skills-only/tools/send.ts", "throw new Error();");

    await Promise.all([
      runWithCacheKeyContext(release("skills-a"), () => ensureProjectSkills(first.ctx)),
      runWithCacheKeyContext(release("skills-b"), () => ensureProjectSkills(second.ctx)),
    ]);

    assertEquals(runWithCacheKeyContext(release("skills-a"), skillIds), ["alpha"]);
    assertEquals(runWithCacheKeyContext(release("skills-b"), skillIds), ["beta"]);
    assertEquals(first.reads(), 1);
  });

  it("rejects a request without a project scope", async () => {
    const { ctx, reads } = createDeniedContext();
    await writeSkillFile(ctx, "alpha");

    await assertRejects(() => ensureProjectSkills(ctx), Error, "project scope");

    assertEquals(reads(), 0);
    assertEquals(skillIds(), []);
  });

  it("reads a release once, until its scope or its project is cleared", async () => {
    const { ctx, reads } = createDeniedContext();
    await writeSkillFile(ctx, "alpha");
    let version = 1;
    ctx.adapter.fs.getSourceSnapshotVersion = () => version;

    await runWithCacheKeyContext(release("skills-cached"), async () => {
      await Promise.all([ensureProjectSkills(ctx), ensureProjectSkills(ctx)]);
      version++;
      await ensureProjectSkills(ctx);
      assertEquals(reads(), 1);

      clearRegistryScope(tryGetRegistryScopeId()!);
      assertEquals(skillIds(), []);
      await ensureProjectSkills(ctx);
      assertEquals(reads(), 2);
      assertEquals(skillIds(), ["alpha"]);

      clearProjectDiscoveryCacheForProject("skills-cached");
      await ensureProjectSkills(ctx);
      assertEquals(reads(), 3);
    });
  });

  it("follows the source of a preview, and never caches one without a version", async () => {
    const { ctx, reads } = createDeniedContext();
    await writeSkillFile(ctx, "alpha");

    await runWithCacheKeyContext(preview("skills-preview"), async () => {
      await ensureProjectSkills(ctx);
      await ensureProjectSkills(ctx);
      assertEquals(reads(), 2);

      let version = 1;
      ctx.adapter.fs.getSourceSnapshotVersion = () => version;
      await ensureProjectSkills(ctx);
      await ensureProjectSkills(ctx);
      assertEquals(reads(), 3);

      await writeSkillFile(ctx, "beta");
      version++;
      await ensureProjectSkills(ctx);
      assertEquals(skillIds(), ["alpha", "beta"]);
    });
  });

  it("retries a release with a broken skill only after the retry window", async () => {
    let now = 1_000_000;
    __setProjectDiscoveryClockForTests(() => now);
    try {
      const { ctx, reads } = createDeniedContext();
      await ctx.adapter.fs.writeFile("/skills-only/skills/broken/SKILL.md", "---\nname: [\n---\n");

      await runWithCacheKeyContext(release("skills-broken"), async () => {
        await ensureProjectSkills(ctx);
        now += PRODUCTION_DISCOVERY_ERROR_RETRY_MS - 1;
        await ensureProjectSkills(ctx);
        assertEquals(reads(), 1);
        now += 1;
        await ensureProjectSkills(ctx);
        assertEquals(reads(), 2);
      });
    } finally {
      __setProjectDiscoveryClockForTests(undefined);
    }
  });

  it("fails while the source cannot be read, and recovers on the next request", async () => {
    const { ctx } = createDeniedContext();
    await writeSkillFile(ctx, "alpha");
    const stat = ctx.adapter.fs.stat.bind(ctx.adapter.fs);
    ctx.adapter.fs.stat = () => Promise.reject(new Error("source unavailable"));

    await runWithCacheKeyContext(release("skills-unavailable"), async () => {
      await assertRejects(() => ensureProjectSkills(ctx), Error, "discovery failed");
      ctx.adapter.fs.stat = stat;
      await ensureProjectSkills(ctx);
      assertEquals(skillIds(), ["alpha"]);
    });
  });
});
