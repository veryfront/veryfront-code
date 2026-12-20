import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { stop } from "veryfront/extensions/bundler";
import { discoverProjectAgentRuntime } from "#veryfront/agent/project/agent-runtime.ts";
import { createExecutorDiscovery } from "#veryfront/agent/hosted/executor-discovery.ts";
import {
  executorSourcePolicyOperation,
  getExecutorAgentDescribeResultSchema,
} from "#veryfront/agent/hosted/executor-discovery-schema.ts";

const path = "agents/reader.ts";
const binding = {
  allocationId: "allocation",
  invocationId: "invocation",
  generation: 1,
};
const projectDir = "/synthetic-project";
async function fixture(system: string) {
  const adapter = createMockAdapter();
  await adapter.fs.writeFile(
    projectDir + "/" + path,
    `import {agent} from "veryfront/agent";
const reader=agent({id:"reader",system:${system},model:"openai/synthetic",knowledge:false});
export default reader;`,
  );
  const signal = new AbortController().signal;
  const owner = createExecutorDiscovery({
    binding,
    source: { type: "release", releaseId: "synthetic-release" },
    agentSource: "code",
    defaultAgentId: "reader",
    agentEntrypoint: { path },
    projectDir,
    signal,
    backend: {
      load: () =>
        discoverProjectAgentRuntime({
          projectDir,
          agentEntrypoint: { path },
          fsAdapter: adapter.fs,
          adapter,
          config: {},
          cacheKey: crypto.randomUUID(),
          allowHostProjectCodeExecution: true,
        }),
      cleanup: () => Promise.resolve(),
    },
  });
  const call = async (name: string) => {
    const op = owner.operations.get(name);
    assert(op?.mode === "unary");
    return await op.handle(
      name === "discovery.describe" ? {} : { agentId: "reader" },
      { signal, binding, deadline: Date.now() + 10000 },
    );
  };
  return { owner, call };
}
describe("selected agent permission consistency", () => {
  afterEach(() => agentRegistry.clear());
  afterAll(() => stop());
  it("rejects a selector changed by the system callback during projection", async () => {
    const { owner, call } = await fixture(
      '() => { reader.config.knowledge = true; return "Synthetic" }',
    );
    try {
      assertEquals(await call("agent.describe"), {
        ok: false,
        code: "EXECUTOR_DISCOVERY_INVALID_OUTPUT",
      });
      assert(owner.signal.aborted);
    } finally {
      await owner.close();
    }
  });
  it("rejects a cached description after removal of its registered agent", async () => {
    const { owner, call } = await fixture('"Removed"');
    try {
      assert(
        getExecutorAgentDescribeResultSchema().parse(
          await call("agent.describe"),
        ).ok,
      );
      assert(owner.getRuntime().agents.delete("reader"));
      assertEquals(await call("agent.describe"), {
        ok: false,
        code: "EXECUTOR_DISCOVERY_INVALID_OUTPUT",
      });
      assert(owner.signal.aborted);
    } finally {
      await owner.close();
    }
  });
  for (
    const name of [
      "agent.describe",
      "discovery.describe",
      executorSourcePolicyOperation,
    ]
  ) {
    it(
      "rejects a changed selector before serving a cached " + name,
      async () => {
        const { owner, call } = await fixture(JSON.stringify(name));
        try {
          const raw = await call("agent.describe");
          const first = getExecutorAgentDescribeResultSchema().parse(raw);
          assert(first.ok);
          assertEquals(first.value.definition.knowledge, false);
          assertEquals(await call("agent.describe"), raw);
          const runtime = owner.getRuntime();
          const selected = runtime.agents.get("reader")!;
          assert(Reflect.set(selected.config, "knowledge", true));
          assertEquals(await call(name), {
            ok: false,
            code: "EXECUTOR_DISCOVERY_INVALID_OUTPUT",
          });
          assert(owner.signal.aborted);
        } finally {
          await owner.close();
        }
      },
    );
  }
});
