import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { ProjectWorker } from "./project-worker.ts";
import {
  abandonWorkerHostCalls,
  callWorkerHost,
  holdWorkerRequest,
  installWorkerHostCallSender,
  runWithQueuedWorkerHostCalls,
  runWithWorkerHostCalls,
  settleWorkerHostCall,
  settleWorkerRequestHolds,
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

/**
 * A worker that makes as many host calls at once as one request may have in
 * flight, and answers with how many of them the host accepted.
 */
const FULL_BUDGET_WORKER = `
  // @ts-nocheck
  const accepted = new Map();
  self.onmessage = (event) => {
    const message = event.data;
    if (message.type === "ping") {
      self.postMessage({ type: "pong", id: message.id });
      return;
    }
    if (message.type === "host-call-result") {
      const state = accepted.get(message.id);
      state.settled++;
      if (message.ok) state.ok++;
      if (state.settled === state.sent) {
        self.postMessage({ type: "result", id: message.id, response: { hostResult: state.ok } });
      }
      return;
    }
    const sent = Number(message.method);
    accepted.set(message.id, { sent, settled: 0, ok: 0 });
    for (let index = 0; index < sent; index++) {
      self.postMessage({
        type: "host-call",
        id: message.id,
        callId: "call-" + index,
        service: "hold",
        payload: index,
      });
    }
  };
`;

describe("host service calls from a project worker", () => {
  workerIt("accepts every call of a request that uses its whole budget at once", async () => {
    const worker = new ProjectWorker({
      projectId: "host-call-budget-test",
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
      workerScriptUrl: `data:application/typescript,${encodeURIComponent(FULL_BUDGET_WORKER)}`,
    });
    worker.start();
    try {
      // Every call is held until the whole budget is in flight on the host.
      const inFlight: Array<() => void> = [];
      const accepted = await hostResultOf(
        worker,
        "full-budget",
        String(MAX_WORKER_HOST_CALLS_PER_REQUEST),
        {
          hold: () =>
            new Promise<null>((resolve) => {
              inFlight.push(() => resolve(null));
              if (inFlight.length === MAX_WORKER_HOST_CALLS_PER_REQUEST) {
                for (const release of inFlight) release();
              }
            }),
        },
      );

      assertEquals(inFlight.length, MAX_WORKER_HOST_CALLS_PER_REQUEST);
      assertEquals(accepted, MAX_WORKER_HOST_CALLS_PER_REQUEST);
    } finally {
      worker.terminate();
    }
  });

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

  bddIt("keeps a request open for the work it holds, and no other request", async () => {
    const releases: Array<() => void> = [];
    const hold = () =>
      holdWorkerRequest(
        new Promise<void>((resolve, reject) => {
          releases.push(releases.length === 0 ? resolve : () => reject(new Error("held work")));
        }),
      );
    let settled = false;
    const open = runWithWorkerHostCalls("request-6", async () => {
      hold();
      await settleWorkerRequestHolds();
      settled = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assertEquals(settled, false, "the request waits for the work it holds");
    await runWithWorkerHostCalls("request-7", () => settleWorkerRequestHolds());

    releases[0]!();
    await open;
    assertEquals(settled, true, "the request ends once its work settled");

    // Work that fails ends the wait as well; outside a request nothing is held.
    const failing = runWithWorkerHostCalls("request-8", async () => {
      hold();
      await settleWorkerRequestHolds();
    });
    releases[1]!();
    await failing;
    holdWorkerRequest(Promise.resolve());
    await settleWorkerRequestHolds();
  });

  bddIt("lets a caller keep part of the request's budget free for other calls", async () => {
    const sent = captureCalls();
    const reserved = 4;
    const share = MAX_WORKER_HOST_CALLS_PER_REQUEST - reserved;
    const calls: Promise<unknown>[] = [];
    const refused: Promise<unknown>[] = [];
    runWithWorkerHostCalls("request-5", () => {
      for (let index = 0; index < share; index++) {
        calls.push(callWorkerHost("echo", index, share));
      }
      refused.push(callWorkerHost("echo", "beyond the share", share));
      for (let index = 0; index < reserved; index++) {
        calls.push(callWorkerHost("echo", `reserved-${index}`));
      }
      refused.push(callWorkerHost("echo", "beyond the request's budget"));
      // A larger limit never raises the request's own.
      refused.push(callWorkerHost("echo", "raised", MAX_WORKER_HOST_CALLS_PER_REQUEST + 1));
    });

    assertEquals(sent.length, MAX_WORKER_HOST_CALLS_PER_REQUEST);
    assertEquals(sent.some((message) => message.payload === "beyond the share"), false);
    for (const call of refused) {
      await assertRejects(() => call, Error, "Too many concurrent host service calls");
    }

    // A settled call frees its place for a call within the share.
    settleWorkerHostCall(sent[0]!.callId, true, null);
    settleWorkerHostCall(sent[1]!.callId, true, null);
    await Promise.all(calls.slice(0, 2));
    runWithWorkerHostCalls("request-5", () => {
      calls.push(callWorkerHost("echo", "another request scope", share));
    });
    abandonWorkerHostCalls("request-5");
    await Promise.allSettled(calls);
  });

  bddIt("keeps the slots a waiting call left free for the calls that end the work", async () => {
    const sent = captureCalls();
    const waiting = runWithQueuedWorkerHostCalls("work-2", () => {
      const calls: Promise<unknown>[] = [];
      for (let index = 0; index < 3; index++) calls.push(callWorkerHost("model", index, 2));
      calls.push(callWorkerHost("finish", "a"));
      return calls;
    });
    assertEquals(sent.map((call) => call.payload), [0, 1, "a"]);
    settleWorkerHostCall(sent[2]!.callId, true, undefined);
    await waiting[3];
    assertEquals(sent.length, 3);
    settleWorkerHostCall(sent[0]!.callId, true, undefined);
    assertEquals(sent.at(-1)!.payload, 2);
    abandonWorkerHostCalls("work-2");
    await Promise.allSettled(waiting);
  });

  bddIt("queues calls above the limit for a request that asks for it, in order", async () => {
    const sent = captureCalls();
    const calls: Promise<unknown>[] = [];
    const callNow = runWithQueuedWorkerHostCalls("work-1", () => {
      for (let index = 0; index < MAX_WORKER_HOST_CALLS_PER_REQUEST + 3; index++) {
        calls.push(callWorkerHost("echo", index));
      }
      return AsyncLocalStorage.bind(() => callWorkerHost("echo", "late"));
    });
    assertEquals(sent.length, MAX_WORKER_HOST_CALLS_PER_REQUEST);

    settleWorkerHostCall(sent[3]!.callId, true, "third");
    assertEquals(await calls[3], "third");
    assertEquals(sent.length, MAX_WORKER_HOST_CALLS_PER_REQUEST + 1);
    assertEquals(sent.at(-1)!.payload, MAX_WORKER_HOST_CALLS_PER_REQUEST);

    // Calls still waiting when the request ends are never sent, nor are later ones.
    abandonWorkerHostCalls("work-1");
    const outcomes = await Promise.allSettled(calls);
    assertEquals(
      outcomes.filter((outcome) => outcome.status === "rejected").length,
      calls.length - 1,
    );
    await assertRejects(callNow, Error, "Request finished");
    assertEquals(sent.length, MAX_WORKER_HOST_CALLS_PER_REQUEST + 1);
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
