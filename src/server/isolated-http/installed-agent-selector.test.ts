import "#veryfront/schemas/_test-setup.ts";
import { createHash } from "node:crypto";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { agent, readAgentSelectorObservation } from "#veryfront/agent/factory.ts";
import { createRuntimeAgentDefinitionFromAgent } from "#veryfront/agent/project/agent-runtime.ts";
import {
  createInstalledSelectorCheck,
  type InstalledSelectorEvidence,
} from "./installed-agent-selector.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sdkRevision = "a".repeat(40);
const source =
  'import {agent} from "veryfront/agent"; import {getEnv} from "veryfront"; export default agent({id:"reader",system:"Synthetic",model:"openai/synthetic",knowledge:getEnv("ENABLE_READ") ? "knowledge/allowed/**" : false})';
const capture = (enabled: boolean) => {
  const identity = {
    projectId: crypto.randomUUID(),
    environmentId: crypto.randomUUID(),
    releaseId: crypto.randomUUID(),
  };
  const values = {
    ...identity,
    projectSlug: "example",
    environmentName: "staging",
    variables: { ENABLE_READ: enabled ? "yes" : "" },
  };
  const configurationId = "configuration-" + digest(JSON.stringify(values));
  return {
    prepareDeadlineAt: Date.now() + 30000,
    reference: { version: 1, ...identity, deploymentId: crypto.randomUUID(), configurationId },
    configuration: { ...values, configurationId },
    image: "example.org/installed@sha256:" + "c".repeat(64),
    agentEntrypoint: { path: "agents/reader.ts" },
    runId: "run-1",
    agentId: "reader",
    signal: new AbortController().signal,
  };
};
const evidence: InstalledSelectorEvidence = {
  sdkRevision,
  read(selection) {
    assertEquals(Object.hasOwn(selection.configuration, "variables"), false);
    return Promise.resolve({
      selection,
      source,
      sourceSha256: digest(source),
      sdkRevision,
      exportName: "default",
    });
  },
};
Deno.test("installed projection checks the captured selector before overrides", async () => {
  for (const enabled of [false, true]) {
    const input = capture(enabled);
    const verify = await createInstalledSelectorCheck(evidence)(input);
    const instance = agent({
      id: "reader",
      system: "Synthetic",
      model: "openai/synthetic",
      knowledge: enabled ? "knowledge/allowed/**" : false,
    });
    const definition = JSON.parse(
      JSON.stringify(await createRuntimeAgentDefinitionFromAgent(instance)),
    );
    assertEquals(verify(definition), readAgentSelectorObservation(instance));
    assertThrows(() => verify({ ...definition, knowledge: true }));
    assertThrows(() => verify({ ...definition, knowledge: undefined }));
    assertThrows(() => verify({ ...definition, id: "other" }));
  }
});
Deno.test("installed projection rejects mismatched release evidence", async () => {
  const input = capture(true);
  for (
    const change of [
      { source: source + " " },
      { sdkRevision: "b".repeat(40) },
      { exportName: "named" },
      ...[
        { runId: "other" },
        { agentId: "other" },
        { image: input.image + "1" },
        { entrypoint: "agents/other.ts" },
        { configuration: { ...input.reference, releaseId: crypto.randomUUID() } },
        { configuration: { ...input.reference, deploymentId: crypto.randomUUID() } },
      ].map((patch) => ({ patch })),
    ]
  ) {
    const check = createInstalledSelectorCheck({
      sdkRevision,
      async read(selection, signal) {
        const result = await evidence.read(selection, signal);
        return "patch" in change
          ? { ...result, selection: { ...selection, ...change.patch } } as typeof result
          : { ...result, ...change } as typeof result;
      },
    });
    await assertRejects(() => check(input), TypeError, "Installed selector evidence unavailable");
  }
});
Deno.test("invalid configuration, mutable images and ambiguous paths never reach the reader", async () => {
  const input = capture(false);
  let reads = 0;
  const check = createInstalledSelectorCheck({
    sdkRevision,
    read: () => {
      reads++;
      throw new Error("unexpected lookup");
    },
  });
  for (
    const change of [
      { reference: undefined },
      { configuration: undefined },
      { configuration: { ...input.configuration, variables: { ENABLE_READ: "yes" } } },
      { image: "example:latest" },
      { agentEntrypoint: undefined },
      { agentEntrypoint: { path: "../agents/reader.ts" } },
    ]
  ) {
    await assertRejects(() => check({ ...input, ...change }));
  }
  assertEquals(reads, 0);
});
Deno.test("selector lookup cancels even if the host reader ignores cancellation", async () => {
  const controller = new AbortController();
  const check = createInstalledSelectorCheck({ sdkRevision, read: () => new Promise(() => {}) });
  const result = check({ ...capture(true), signal: controller.signal });
  controller.abort(new Error("cancelled"));
  await assertRejects(() => result, Error, "cancelled");
});

Deno.test("selector preparation observes the original session deadline and clears its timer", async () => {
  let now = 10;
  let wake: (() => void) | undefined;
  const clock = {
    now: () => now,
    schedule(fn: () => void, delay: number) {
      assertEquals(delay, 15);
      wake = fn;
      return 1;
    },
    cancel() {
      wake = undefined;
    },
  };
  const input = { ...capture(true), clock, prepareDeadlineAt: 25 };
  await createInstalledSelectorCheck(evidence)(input);
  assertEquals(wake, undefined);
  const check = createInstalledSelectorCheck({ sdkRevision, read: () => new Promise(() => {}) });
  const waiting = check(input);
  if (!wake) throw new Error("Missing session deadline");
  now = 25;
  (wake as () => void)();
  await assertRejects(() => waiting, Error, "deadline");
  await assertRejects(() => check(input), Error, "deadline");
});
