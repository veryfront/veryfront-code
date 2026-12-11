import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { ProjectWorker } from "./project-worker.ts";
import {
  abandonWorkerHostCalls,
  callWorkerHost,
  installWorkerHostCallSender,
  runWithWorkerHostCalls,
  settleWorkerHostCall,
} from "./worker-host-call.ts";
import {
  MAX_WORKER_HOST_CALLS_PER_REQUEST,
  type WorkerHostCall,
  type WorkerHostServices,
  type WorkerRequest,
} from "./worker-types.ts";

function workerIt(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

/**
 * A worker that turns each request into host calls. The request's `method`
 * carries the script for the call: the service name, or a malformed call.
 */
const HOST_CALL_WORKER = `
  // @ts-nocheck
  self.onmessage = (event) => {
    const message = event.data;
    if (message.type === "ping") {
      self.postMessage({ type: "pong", id: message.id });
      return;
    }
    if (message.type === "host-call-result") {
      self.postMessage({ type: "result", id: message.id, response: { hostResult: message } });
      return;
    }
    if (message.method === "malformed") {
      self.postMessage({ type: "host-call", id: message.id, service: "echo" });
      return;
    }
    self.postMessage({
      type: "host-call",
      id: message.method === "stale" ? "no-such-request" : message.id,
      callId: "call-1",
      service: message.method,
      payload: { text: "from worker" },
    });
    if (message.method === "stale") {
      self.postMessage({ type: "result", id: message.id, response: { hostResult: null } });
    }
  };
`;

function createHostCallWorker(): ProjectWorker {
  return new ProjectWorker({
    projectId: "host-call-test",
    permissions: {
      read: false,
      write: false,
      net: false,
      env: false,
      run: false,
      ffi: false,
      sys: false,
      import: false,
    },
    requestTimeoutMs: 5_000,
    allowInternalEgress: false,
    workerScriptUrl: `data:application/typescript,${encodeURIComponent(HOST_CALL_WORKER)}`,
  });
}

function routeRequest(id: string, service: string): WorkerRequest {
  return {
    type: "execute-app-route",
    id,
    module: { source: "", sha256: "" },
    modulePath: "/project/route.ts",
    method: service,
    request: { url: "http://localhost/api/test", method: "GET", headers: [], body: null },
    params: {},
    projectDir: "/project",
    sourceIntegrationPolicy: { allow: {} },
    applicationIdentity: null,
  } as unknown as WorkerRequest;
}

async function hostResultOf(
  worker: ProjectWorker,
  id: string,
  service: string,
  hostServices?: WorkerHostServices,
): Promise<unknown> {
  const response = await worker.execute(routeRequest(id, service), { hostServices });
  return (response as unknown as { response: { hostResult: unknown } }).response.hostResult;
}

describe("host service calls from a project worker", () => {
  workerIt("runs the request's own service and returns its value", async () => {
    const worker = createHostCallWorker();
    worker.start();
    try {
      const payloads: unknown[] = [];
      const result = await hostResultOf(worker, "request-1", "echo", {
        echo: (payload) => {
          payloads.push(payload);
          return Promise.resolve({ answered: true });
        },
      });

      assertEquals(payloads, [{ text: "from worker" }]);
      assertEquals(result, {
        type: "host-call-result",
        id: "request-1",
        callId: "call-1",
        ok: true,
        value: { answered: true },
      });
    } finally {
      worker.terminate();
    }
  });

  workerIt("answers a failure without detail when the service is missing or throws", async () => {
    const worker = createHostCallWorker();
    worker.start();
    try {
      const failure = (id: string) => ({
        type: "host-call-result",
        id,
        callId: "call-1",
        ok: false,
      });
      assertEquals(await hostResultOf(worker, "no-services", "echo"), failure("no-services"));
      assertEquals(
        await hostResultOf(worker, "unknown", "toString", { echo: () => Promise.resolve(1) }),
        failure("unknown"),
      );
      assertEquals(
        await hostResultOf(worker, "throws", "echo", {
          echo: () => Promise.reject(new Error("secret host detail")),
        }),
        failure("throws"),
      );
      assertEquals(
        await hostResultOf(worker, "uncloneable", "echo", {
          echo: () => Promise.resolve(() => "not structured data"),
        }),
        failure("uncloneable"),
      );
    } finally {
      worker.terminate();
    }
  });

  workerIt("drops a call for a request that is not running", async () => {
    const worker = createHostCallWorker();
    worker.start();
    try {
      let called = false;
      const result = await hostResultOf(worker, "stale-request", "stale", {
        stale: () => {
          called = true;
          return Promise.resolve(1);
        },
      });
      assertEquals(result, null);
      assert(!called, "a call for an unknown request must not run a service");
    } finally {
      worker.terminate();
    }
  });

  workerIt("retires a worker that sends a malformed call", async () => {
    const worker = createHostCallWorker();
    worker.start();
    try {
      await assertRejects(() =>
        worker.execute(routeRequest("malformed-request", "malformed"), {
          hostServices: { echo: () => Promise.resolve(1) },
        })
      );
      assertEquals(worker.status, "crashed");
    } finally {
      worker.terminate();
    }
  });
});

describe("worker-side host calls", () => {
  function captureCalls(): WorkerHostCall[] {
    const sent: WorkerHostCall[] = [];
    installWorkerHostCallSender((message) => {
      sent.push(message);
    });
    return sent;
  }

  bddIt("rejects outside a running request", async () => {
    captureCalls();
    await assertRejects(
      () => callWorkerHost("echo", {}),
      Error,
      "only available while a request runs",
    );
  });

  bddIt("sends the running request's id and settles with the host's answer", async () => {
    const sent = captureCalls();
    const value = runWithWorkerHostCalls("request-1", () => callWorkerHost("echo", { n: 1 }));
    assertEquals(sent.length, 1);
    assertEquals(
      { ...sent[0], callId: "" },
      { type: "host-call", id: "request-1", callId: "", service: "echo", payload: { n: 1 } },
    );

    settleWorkerHostCall("unknown-call", true, "ignored");
    settleWorkerHostCall(sent[0]!.callId, true, { n: 2 });
    assertEquals(await value, { n: 2 });

    const failed = runWithWorkerHostCalls("request-2", () => callWorkerHost("echo", {}));
    settleWorkerHostCall(sent[1]!.callId, false, "never exposed");
    await assertRejects(() => failed, Error, "Host service call failed");
  });

  bddIt("bounds the calls one request has in flight and rejects them when it ends", async () => {
    const sent = captureCalls();
    const calls: Promise<unknown>[] = [];
    let overflow: Promise<unknown> | undefined;
    runWithWorkerHostCalls("request-3", () => {
      for (let index = 0; index < MAX_WORKER_HOST_CALLS_PER_REQUEST; index++) {
        calls.push(callWorkerHost("echo", index));
      }
      overflow = callWorkerHost("echo", "one too many");
    });
    assertEquals(sent.length, MAX_WORKER_HOST_CALLS_PER_REQUEST);
    await assertRejects(() => overflow!, Error, "Too many concurrent host service calls");

    abandonWorkerHostCalls("request-3");
    for (const call of calls) {
      await assertRejects(() => call, Error, "Request finished before the host service call");
    }
  });

  bddIt("rejects a payload that cannot be sent", async () => {
    installWorkerHostCallSender(() => {
      throw new Error("could not be cloned");
    });
    await assertRejects(
      () => runWithWorkerHostCalls("request-4", () => callWorkerHost("echo", () => {})),
      Error,
      "could not be sent",
    );
  });
});
