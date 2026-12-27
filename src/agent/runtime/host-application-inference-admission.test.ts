import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { registerModelProvider } from "#veryfront/provider/model-registry.ts";
import {
  __resetHostApplicationInferenceAdmissionForTests,
  admitApplicationInferenceRuntime,
  type ApplicationInferenceFinalizeStatus,
  type ApplicationInferenceRuntimeAdmission,
  createApplicationInferenceRuntimeAdmission,
  enableHostApplicationInferenceAdmission,
  mayRequireApplicationInferenceRuntime,
  type PrivateApplicationInferenceRuntime,
  runWithApplicationInferenceAdmission,
} from "./application-inference-admission.ts";

const AGENT_ID = "synthetic-agent";
const CLOUD_MODEL = "veryfront-cloud/openai/gpt-test";
/** A provider no gateway serves and no key is configured for. */
const OWN_PROVIDER_MODEL = "test/no-credentials";
const RUN_ID = "550e8400-e29b-41d4-a716-446655440000";
/** A provider the application registers its own runtime for. */
const OWN_RUNTIME_PROVIDER = "own-runtime";
const OWN_RUNTIME_MODEL = `${OWN_RUNTIME_PROVIDER}/synthetic-model`;

interface HostAdmitterCall {
  agentId: string;
  model: string | undefined;
  signal: AbortSignal | undefined;
}

/** Enable a host admitter that records what it is asked and answers `answer`. */
function enableRecordingAdmitter(
  answer: ApplicationInferenceRuntimeAdmission = createApplicationInferenceRuntimeAdmission(false),
): HostAdmitterCall[] {
  const asked: HostAdmitterCall[] = [];
  enableHostApplicationInferenceAdmission((agentId, model, signal) => {
    asked.push({ agentId, model, signal });
    return Promise.resolve(answer);
  });
  return asked;
}

/** Run `fn` inside an admission scope of this realm. */
function inLocalScope<T>(
  fn: () => Promise<T> | T,
  signal?: AbortSignal,
): Promise<{ result: T; admitted: string[]; finalized: ApplicationInferenceFinalizeStatus[] }> {
  const admitted: string[] = [];
  const finalized: ApplicationInferenceFinalizeStatus[] = [];
  return runWithApplicationInferenceAdmission(
    (agentId) => {
      admitted.push(agentId);
      return Promise.resolve({
        runId: RUN_ID,
        inferenceToken: "synthetic-inference-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        finalize: (status) => {
          finalized.push(status);
        },
      });
    },
    async () => ({ result: await fn(), admitted, finalized }),
    signal,
  );
}

describe("application inference admission through a host admitter", () => {
  afterEach(() => {
    __resetHostApplicationInferenceAdmissionForTests();
  });

  describe("mayRequireApplicationInferenceRuntime", () => {
    it("is false without a host admitter and without a scope", () => {
      assertEquals(mayRequireApplicationInferenceRuntime(CLOUD_MODEL), false);
      assertEquals(mayRequireApplicationInferenceRuntime(undefined), false);
    });

    it("is true for every model when only the host can decide", () => {
      enableRecordingAdmitter();

      assertEquals(mayRequireApplicationInferenceRuntime(CLOUD_MODEL), true);
      assertEquals(mayRequireApplicationInferenceRuntime(OWN_PROVIDER_MODEL), true);
      assertEquals(mayRequireApplicationInferenceRuntime(undefined), true);
    });

    it("is false for a model this realm reaches itself, though only the host can admit", () => {
      enableRecordingAdmitter();
      const unregister = registerModelProvider(OWN_RUNTIME_PROVIDER, () => {
        throw new Error("not used");
      });
      try {
        assertEquals(mayRequireApplicationInferenceRuntime("local/synthetic-model"), false);
        assertEquals(mayRequireApplicationInferenceRuntime(OWN_RUNTIME_MODEL), false);
        assertEquals(mayRequireApplicationInferenceRuntime("openai/gpt-test"), true);
      } finally {
        unregister();
      }
    });

    it("follows the scope of this realm when one is active", async () => {
      enableRecordingAdmitter();

      const { result } = await inLocalScope(() => ({
        cloud: mayRequireApplicationInferenceRuntime(CLOUD_MODEL),
        ownProvider: mayRequireApplicationInferenceRuntime(OWN_PROVIDER_MODEL),
      }));

      assertEquals(result, { cloud: true, ownProvider: false }, "the local scope decides");
    });
  });

  describe("admitApplicationInferenceRuntime", () => {
    it("requires nothing without a host admitter and without a scope", async () => {
      assertEquals(
        await admitApplicationInferenceRuntime(AGENT_ID, CLOUD_MODEL),
        { required: false },
      );
    });

    it("asks the host admitter when no scope is active and returns its answer", async () => {
      const runtime = { runId: RUN_ID } as PrivateApplicationInferenceRuntime;
      const answer = createApplicationInferenceRuntimeAdmission(true, runtime);
      const asked = enableRecordingAdmitter(answer);
      const signal = new AbortController().signal;

      const admission = await admitApplicationInferenceRuntime(
        AGENT_ID,
        OWN_PROVIDER_MODEL,
        signal,
      );

      assertEquals(admission.required, true, "the host's decision is returned");
      assert(admission.runtime === runtime, "the host's runtime is returned as is");
      assertEquals(
        asked,
        [{ agentId: AGENT_ID, model: OWN_PROVIDER_MODEL, signal }],
        "the host is asked once with the agent, the model and the signal",
      );
    });

    it("does not ask the host admitter for a model this realm reaches itself", async () => {
      const asked = enableRecordingAdmitter(
        createApplicationInferenceRuntimeAdmission(true, { runId: RUN_ID } as never),
      );
      const unregister = registerModelProvider(OWN_RUNTIME_PROVIDER, () => {
        throw new Error("not used");
      });
      try {
        for (const model of ["local/synthetic-model", OWN_RUNTIME_MODEL]) {
          assertEquals(
            await admitApplicationInferenceRuntime(AGENT_ID, model),
            { required: false },
            `${model} runs without an admitted runtime`,
          );
        }
        assertEquals(asked, [], "the host admitter must not be asked");

        await admitApplicationInferenceRuntime(AGENT_ID, "openai/gpt-test");
        await admitApplicationInferenceRuntime(AGENT_ID, undefined);
        assertEquals(
          asked.map((call) => call.model),
          ["openai/gpt-test", undefined],
          "every other model still goes to the host admitter",
        );
      } finally {
        unregister();
      }
    });

    it("admits through the scope of this realm, not the host admitter", async () => {
      const asked = enableRecordingAdmitter();

      const { result, admitted, finalized } = await inLocalScope(async () => {
        const admission = await admitApplicationInferenceRuntime(AGENT_ID, CLOUD_MODEL);
        admission.runtime?.finish("completed");
        return admission;
      });

      assertEquals(result.required, true, "the local scope requires the runtime");
      assertEquals(result.runtime?.runId, RUN_ID, "the local scope admits the run");
      assertEquals(admitted, [AGENT_ID], "the local scope is asked once");
      assertEquals(finalized, ["completed"], "the local admission is finalized");
      assertEquals(asked, [], "the host admitter must not be asked");
    });

    it("requires nothing in the scope of this realm for a model it does not serve", async () => {
      const asked = enableRecordingAdmitter();

      const { result, admitted } = await inLocalScope(() =>
        admitApplicationInferenceRuntime(AGENT_ID, OWN_PROVIDER_MODEL)
      );

      assertEquals(result, { required: false }, "the model keeps its own route");
      assertEquals(admitted, [], "nothing is admitted");
      assertEquals(asked, [], "the host admitter must not be asked");
    });

    it("reports a required admission that was cancelled, without a runtime", async () => {
      const caller = new AbortController();

      const { result, finalized } = await inLocalScope(() => {
        const pending = admitApplicationInferenceRuntime(AGENT_ID, CLOUD_MODEL, caller.signal);
        caller.abort(new Error("caller stopped"));
        return pending;
      });

      assertEquals(result, { required: true }, "the caller must not run without the admission");
      assertEquals(finalized, ["cancelled"], "the late admission is closed");
    });

    it("answers with a value that is never a thenable", async () => {
      const answers = [
        await admitApplicationInferenceRuntime(AGENT_ID, CLOUD_MODEL),
        (await inLocalScope(async () => {
          const admission = await admitApplicationInferenceRuntime(AGENT_ID, CLOUD_MODEL);
          admission.runtime?.finish("cancelled");
          return admission;
        })).result,
      ];

      for (const answer of answers) {
        assertEquals(Object.hasOwn(answer, "then"), true, "`then` is an own property");
        assertEquals(Reflect.get(answer, "then"), undefined, "`then` is undefined");
      }
    });
  });
});
